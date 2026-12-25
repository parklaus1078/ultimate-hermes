// GET /api/v1/admin/export: admin-only NDJSON export with start / finish audit rows.
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn(),
  order: [] as string[]
}));

vi.mock("../../src/db/client.js", () => ({
  requiredSchemaMigration: "0015_audit_log.sql",
  query: mocks.query,
  withTransaction: async (fn: (client: { query: typeof mocks.transactionQuery }) => Promise<unknown>) =>
    fn({ query: mocks.transactionQuery })
}));

import { createApp } from "../../src/server/app.js";
import {
  AuthorizationError,
  LIFE_ARCHIVE_ADMIN_SCOPE,
  LIFE_ARCHIVE_READ_SCOPE,
  type AccessTokenVerifier
} from "../../src/remote/auth0.js";
import { exportTables } from "../../src/remote/exporter.js";

const originalEnv = { ...process.env };

function verifierWith(scopes: string[]): AccessTokenVerifier {
  return async (token) => {
    if (token !== "test-token") throw new AuthorizationError("Invalid test access token.");
    return {
      id: null,
      keyId: "auth0:test-owner",
      label: "test-owner",
      deviceName: "test-client",
      agentType: "other",
      canManageClients: false,
      authentication: "auth0-oauth",
      subject: "auth0|test-owner",
      scopes,
      permissions: scopes,
      authInfo: {
        token,
        clientId: "test-client",
        scopes,
        expiresAt: Math.floor(Date.now() / 1_000) + 3_600,
        resource: new URL("https://life-archive.example.com/mcp")
      }
    };
  };
}

const reader = verifierWith([LIFE_ARCHIVE_READ_SCOPE]);
const admin = verifierWith([LIFE_ARCHIVE_READ_SCOPE, LIFE_ARCHIVE_ADMIN_SCOPE]);

async function listen(verifyAccessToken: AccessTokenVerifier, exportStallTimeoutMs?: number) {
  const listener = createApp({ verifyAccessToken, exportStallTimeoutMs }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const { port } = listener.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        listener.closeAllConnections?.();
        listener.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

function get(baseUrl: string, query = "") {
  return fetch(`${baseUrl}/api/v1/admin/export${query}`, { headers: { authorization: "Bearer test-token" } });
}

function auditCalls() {
  return mocks.query.mock.calls.filter((call) => String(call[0]).includes("insert into life_audit_log"));
}

/** Answers export page queries: one row for life_events, nothing elsewhere. */
function pageRows(text: string): Record<string, unknown>[] {
  if (text.includes("from public.life_events t") && !text.includes("t.id >")) return [{ id: "life_evt_1", title: "제목", sensitivity: "personal" }];
  return [];
}

describe.sequential("GET /api/v1/admin/export", () => {
  beforeEach(() => {
    process.env.NODE_ENV = "test";
    process.env.HERMES_HOST = "127.0.0.1";
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    mocks.order.length = 0;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    mocks.query.mockImplementation(async (text: string) => {
      if (text.includes("insert into life_audit_log")) mocks.order.push("audit");
      return { rows: [], rowCount: 1 };
    });
    mocks.transactionQuery.mockImplementation(async (text: string) => {
      mocks.order.push("tx");
      const rows = pageRows(text);
      return { rows, rowCount: rows.length };
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("403 without memory:admin, 401 without a token", async () => {
    const app = await listen(reader);
    try {
      expect((await get(app.baseUrl)).status).toBe(403);
      expect((await fetch(`${app.baseUrl}/api/v1/admin/export`)).status).toBe(401);
      expect(mocks.transactionQuery).not.toHaveBeenCalled();
      expect(auditCalls()).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it("streams NDJSON (manifest, rows, done), excludes legal_sensitive by default and audits start before the first byte and finish after", async () => {
    const app = await listen(admin);
    try {
      const response = await get(app.baseUrl);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toMatch(/^application\/x-ndjson/);
      expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="life-archive-export-.*\.ndjson"$/);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const lines = (await response.text()).trim().split("\n").map((line) => JSON.parse(line));
      expect(lines[0].manifest).toMatchObject({
        formatVersion: 1,
        options: { format: "jsonl", excludeSensitivity: ["legal_sensitive"], includeEmbeddings: false, includeTelemetry: false },
        tables: [...exportTables]
      });
      expect(lines[1]).toEqual({ table: "life_events", row: { id: "life_evt_1", title: "제목", sensitivity: "personal" } });
      expect(lines.at(-1)).toEqual({ done: true, counts: expect.objectContaining({ life_events: 1, life_sources: 0 }) });

      // The start audit row came before any export query; the export ran in the read-only snapshot.
      expect(mocks.order[0]).toBe("audit");
      expect(mocks.transactionQuery.mock.calls[0]![0]).toBe("set transaction isolation level repeatable read, read only");
      const eventQuery = mocks.transactionQuery.mock.calls.find((call) => String(call[0]).includes("from public.life_events t"))!;
      expect(eventQuery[0]).toContain("xe.sensitivity = any($1::text[])");
      expect(eventQuery[1][0]).toEqual(["legal_sensitive"]);

      await vi.waitFor(() => expect(auditCalls()).toHaveLength(2));
      const [start, finish] = auditCalls();
      expect(start![1].slice(1, 4)).toEqual(["auth0|test-owner", "archive.export.start", "archive"]);
      expect(start![1][5]).toMatch(/^[0-9a-f-]{36}$/);
      expect(JSON.parse(start![1][6])).toMatchObject({ excludeSensitivity: ["legal_sensitive"] });
      expect(finish![1][2]).toBe("archive.export.finish");
      expect(JSON.parse(finish![1][7]).counts).toMatchObject({ life_events: 1 });
    } finally {
      await app.close();
    }
  });

  it("include_legal=true exports legal_sensitive; exclude_sensitivity adds to the exclusions", async () => {
    const app = await listen(admin);
    try {
      const response = await get(app.baseUrl, "?include_legal=true&include_telemetry=true");
      expect(response.status).toBe(200);
      const first = JSON.parse((await response.text()).split("\n")[0]!);
      expect(first.manifest.options.excludeSensitivity).toEqual([]);
      expect(first.manifest.tables).toContain("life_recall_hits");
      expect(mocks.transactionQuery.mock.calls.some((call) => String(call[0]).includes("xe.sensitivity"))).toBe(false);

      mocks.transactionQuery.mockClear();
      const second = await get(app.baseUrl, "?exclude_sensitivity=confidential");
      expect(JSON.parse((await second.text()).split("\n")[0]!).manifest.options.excludeSensitivity).toEqual(["confidential", "legal_sensitive"]);
    } finally {
      await app.close();
    }
  });

  it("does not start when the start audit row cannot be written", async () => {
    mocks.query.mockImplementation(async (text: string) => {
      if (text.includes("insert into life_audit_log")) throw new Error("permission denied for table life_audit_log");
      return { rows: [], rowCount: 0 };
    });
    const app = await listen(admin);
    try {
      const response = await get(app.baseUrl);
      expect(response.status).toBe(500);
      expect(response.headers.get("content-type")).toMatch(/application\/json/);
      expect(mocks.transactionQuery).not.toHaveBeenCalled();
      // The lock was released: the next request is not refused with 429.
      mocks.query.mockResolvedValue({ rows: [], rowCount: 1 });
      expect((await get(app.baseUrl)).status).toBe(200);
    } finally {
      await app.close();
    }
  });

  it("429 for a second export while one is in flight", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mocks.transactionQuery.mockImplementation(async (text: string) => {
      if (text.startsWith("set transaction")) await gate;
      const rows = pageRows(text);
      return { rows, rowCount: rows.length };
    });
    const app = await listen(admin);
    try {
      const first = get(app.baseUrl);
      await vi.waitFor(() => expect(mocks.transactionQuery).toHaveBeenCalled());
      const second = await get(app.baseUrl);
      expect(second.status).toBe(429);
      expect(second.headers.get("retry-after")).toBe("60");
      release();
      const done = await first;
      expect(done.status).toBe(200);
      expect((await done.text()).trim().split("\n").at(-1)).toContain('"done":true');
      expect((await get(app.baseUrl)).status).toBe(200);
    } finally {
      release();
      await app.close();
    }
  });

  it("stops on client disconnect and audits archive.export.aborted", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let pages = 0;
    mocks.transactionQuery.mockImplementation(async (text: string) => {
      if (!text.includes("from public.life_events t")) return { rows: [], rowCount: 0 };
      pages += 1;
      if (pages > 1) await gate;
      const rows = Array.from({ length: 500 }, (_, index) => ({ id: `life_evt_${pages}_${String(index).padStart(3, "0")}` }));
      return { rows, rowCount: rows.length };
    });
    const app = await listen(admin);
    try {
      const controller = new AbortController();
      const response = await fetch(`${app.baseUrl}/api/v1/admin/export`, {
        headers: { authorization: "Bearer test-token" },
        signal: controller.signal
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      await reader.read();
      await vi.waitFor(() => expect(pages).toBe(2));
      controller.abort();
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();
      await vi.waitFor(() => expect(auditCalls()).toHaveLength(2));
      const aborted = auditCalls()[1]!;
      expect(aborted[1][2]).toBe("archive.export.aborted");
      expect(JSON.parse(aborted[1][7])).toMatchObject({ reason: "client_disconnected" });
      expect(pages).toBe(2);
    } finally {
      release();
      await app.close();
    }
  });

  it("gives up on a client that stops reading: audits client_stalled and frees the export lock", async () => {
    let pages = 0;
    const filler = "x".repeat(8_000);
    mocks.transactionQuery.mockImplementation(async (text: string) => {
      if (!text.includes("from public.life_events t")) return { rows: [], rowCount: 0 };
      pages += 1;
      if (pages > 1_000) return { rows: [], rowCount: 0 };
      const rows = Array.from({ length: 500 }, (_, index) => ({
        id: `life_evt_${String(pages).padStart(4, "0")}_${String(index).padStart(3, "0")}`,
        body: filler
      }));
      return { rows, rowCount: rows.length };
    });
    const app = await listen(admin, 200);
    let request: http.ClientRequest | undefined;
    try {
      // A client that keeps the connection open but never reads the body.
      request = http.get(`${app.baseUrl}/api/v1/admin/export`, { headers: { authorization: "Bearer test-token" }, agent: false }, (response) => {
        response.pause();
      });
      request.on("error", () => {});
      await vi.waitFor(() => expect(auditCalls()).toHaveLength(2), { timeout: 10_000 });
      const aborted = auditCalls()[1]!;
      expect(aborted[1][2]).toBe("archive.export.aborted");
      expect(JSON.parse(aborted[1][7])).toMatchObject({ reason: "client_stalled" });
      expect(pages).toBeLessThan(1_000);
      mocks.transactionQuery.mockImplementation(async (text: string) => {
        const rows = pageRows(text);
        return { rows, rowCount: rows.length };
      });
      expect((await get(app.baseUrl)).status).toBe(200);
    } finally {
      request?.destroy();
      await app.close();
    }
  }, 20_000);

  it("400 for an invalid query", async () => {
    const app = await listen(admin);
    try {
      for (const query of ["?format=markdown", "?include_legal=yes", "?exclude_sensitivity=secret", "?unknown=1"]) {
        const response = await get(app.baseUrl, query);
        expect(response.status, query).toBe(400);
      }
      expect(auditCalls()).toHaveLength(0);
      expect(mocks.transactionQuery).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
