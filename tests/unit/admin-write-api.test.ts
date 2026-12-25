// Write API of the dashboard (/api/v1/admin/* non-GET): guards (memory:write on top of
// memory:admin, remote-writes switch, Origin allowlist), validation, conflict mapping, upload
// limits, the audit row on the transaction client, the backfill pass-through, a source scan that
// every admin write goes through adminWrite, and reads of archived events afterwards.
import http from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn(),
  sweep: vi.fn(),
  log: [] as string[]
}));

vi.mock("../../src/db/client.js", () => ({
  requiredSchemaMigration: "0016_dashboard_write.sql",
  query: mocks.query,
  withTransaction: async (fn: (client: { query: typeof mocks.transactionQuery }) => Promise<unknown>) => {
    mocks.log.push("begin");
    try {
      const result = await fn({ query: mocks.transactionQuery });
      mocks.log.push("commit");
      return result;
    } catch (error) {
      mocks.log.push("rollback");
      throw error;
    }
  }
}));

vi.mock("../../src/remote/embeddingPipeline.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/remote/embeddingPipeline.js")>();
  return { ...actual, runEmbeddingSweep: mocks.sweep };
});

import { createApp } from "../../src/server/app.js";
import { ADMIN_READ_ONLY_POSTS, ADMIN_WRITE_ROUTES, editAuditInput } from "../../src/server/adminRoutes.js";
import {
  AuthorizationError,
  LIFE_ARCHIVE_ADMIN_SCOPE,
  LIFE_ARCHIVE_READ_SCOPE,
  LIFE_ARCHIVE_WRITE_SCOPE,
  type AccessTokenVerifier
} from "../../src/remote/auth0.js";

const originalEnv = { ...process.env };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asAny = (value: unknown): any => value;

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
        clientId: "dashboard-spa",
        scopes,
        expiresAt: Math.floor(Date.now() / 1_000) + 3_600,
        resource: new URL("https://life-archive.example.com/mcp")
      }
    };
  };
}

const reader = verifierWith([LIFE_ARCHIVE_READ_SCOPE]);
const readAdmin = verifierWith([LIFE_ARCHIVE_READ_SCOPE, LIFE_ARCHIVE_ADMIN_SCOPE]);
const writeAdmin = verifierWith([LIFE_ARCHIVE_READ_SCOPE, LIFE_ARCHIVE_WRITE_SCOPE, LIFE_ARCHIVE_ADMIN_SCOPE]);

async function listen(verifyAccessToken: AccessTokenVerifier) {
  const listener = createApp({ verifyAccessToken }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const { port } = listener.address() as AddressInfo;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        listener.closeAllConnections?.();
        listener.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

function call(baseUrl: string, method: string, path: string, body?: unknown, extraHeaders: Record<string, string> = {}, token: string | null = "test-token") {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...extraHeaders
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

const EVENT_ROW = {
  id: "life_evt_1",
  type: "decision",
  sensitivity: "personal",
  title: "Pick the dashboard stack",
  summary: null,
  body: "Plain ES modules",
  confidence: "agent_inferred",
  occurred_at: new Date("2026-12-01T10:00:00Z"),
  session_id: null,
  platform: "codex",
  source_kind: "manual_note",
  metadata: { project: "life-archive" },
  archived_at: null,
  superseded_by: null,
  created_by_profile: "codex",
  created_at: new Date("2026-12-01T10:00:00Z"),
  updated_at: new Date("2026-12-01T10:00:00Z")
};

const WRITE_ROUTES: Array<{ method: string; path: string; body: unknown }> = [
  { method: "POST", path: "/api/v1/admin/events/life_evt_1/edit", body: { title: "New" } },
  { method: "POST", path: "/api/v1/admin/events/life_evt_1/confirm", body: {} },
  { method: "POST", path: "/api/v1/admin/events/life_evt_1/archive", body: {} },
  { method: "POST", path: "/api/v1/admin/events/life_evt_1/restore", body: {} },
  { method: "POST", path: "/api/v1/admin/events/merge", body: { winnerId: "a", loserIds: ["b"] } },
  { method: "POST", path: "/api/v1/admin/edges", body: { fromId: "a", toId: "b", relation: "relates_to" } },
  { method: "POST", path: "/api/v1/admin/edges/life_edge_1/archive", body: {} },
  { method: "POST", path: "/api/v1/admin/entities/merge", body: { intoId: "a", fromIds: ["b"] } },
  { method: "PUT", path: "/api/v1/admin/core-memory", body: { scope: "profile", slot: "notes", content: "x" } },
  { method: "POST", path: "/api/v1/admin/core-memory/revert", body: { slot: "notes", toId: "life_core_1" } },
  { method: "POST", path: "/api/v1/admin/embeddings/backfill", body: {} }
];

describe.sequential("dashboard write API", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "admin-write-"));
    process.env = { ...originalEnv };
    process.env.NODE_ENV = "test";
    process.env.HERMES_HOST = "127.0.0.1";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_ALLOWED_ORIGINS = "https://dash.example.com";
    process.env.LIFE_ARCHIVE_BLOB_STORE = "local";
    process.env.LIFE_ARCHIVE_BLOB_LOCAL_DIR = dir;
    delete process.env.HERMES_UPLOAD_MAX_BYTES;
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_PUBLIC_BASE_URL;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    mocks.sweep.mockReset();
    mocks.log.length = 0;
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
    mocks.transactionQuery.mockResolvedValue({ rows: [], rowCount: 0 });
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    await rm(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("401 without a token, 403 for read-only, read+admin without memory:write, and with writes disabled", async () => {
    for (const verifier of [reader, readAdmin]) {
      const app = await listen(verifier);
      try {
        expect((await call(app.baseUrl, "POST", "/api/v1/admin/events/life_evt_1/archive", {}, {}, null)).status).toBe(401);
        for (const route of WRITE_ROUTES) {
          const response = await call(app.baseUrl, route.method, route.path, route.body);
          expect(response.status, `${route.method} ${route.path}`).toBe(403);
          const body = asAny(await response.json());
          expect(body.requiredScopes, route.path).toEqual(verifier === reader ? [LIFE_ARCHIVE_ADMIN_SCOPE] : [LIFE_ARCHIVE_WRITE_SCOPE]);
        }
        const upload = await fetch(`${app.baseUrl}/api/v1/admin/uploads`, {
          method: "POST",
          headers: { authorization: "Bearer test-token", "content-type": "application/octet-stream" },
          body: "x"
        });
        expect(upload.status).toBe(403);
      } finally {
        await app.close();
      }
    }
    expect(mocks.transactionQuery).not.toHaveBeenCalled();

    process.env.HERMES_ALLOW_REMOTE_WRITES = "false";
    const app = await listen(writeAdmin);
    try {
      for (const route of WRITE_ROUTES) {
        const response = await call(app.baseUrl, route.method, route.path, route.body);
        expect(response.status, route.path).toBe(403);
        expect(asAny(await response.json()).error).toMatch(/Remote writes are disabled/);
      }
    } finally {
      await app.close();
    }
    expect(mocks.transactionQuery).not.toHaveBeenCalled();
  });

  it("400 for invalid bodies before any transaction", async () => {
    const app = await listen(writeAdmin);
    try {
      const invalid: Array<[string, string, unknown]> = [
        ["POST", "/api/v1/admin/events/life_evt_1/edit", {}],
        ["POST", "/api/v1/admin/events/life_evt_1/edit", { title: "" }],
        ["POST", "/api/v1/admin/events/life_evt_1/edit", { title: "x", id: "other" }],
        ["POST", "/api/v1/admin/events/life_evt_1/edit", { sensitivity: "secret" }],
        ["POST", "/api/v1/admin/events/life_evt_1/archive", { reason: "r".repeat(501) }],
        ["POST", "/api/v1/admin/events/merge", { winnerId: "a", loserIds: [] }],
        ["POST", "/api/v1/admin/events/merge", { winnerId: "a", loserIds: Array.from({ length: 11 }, (_, i) => `l${i}`) }],
        ["POST", "/api/v1/admin/edges", { fromId: "a", toId: "b", relation: "likes" }],
        ["POST", "/api/v1/admin/entities/merge", { intoId: "a", fromIds: [] }],
        ["PUT", "/api/v1/admin/core-memory", { scope: "profile", content: "x" }],
        ["POST", "/api/v1/admin/core-memory/revert", { slot: "notes" }],
        ["POST", "/api/v1/admin/embeddings/backfill", { limit: 0 }],
        ["POST", "/api/v1/admin/embeddings/backfill", { limit: 501 }]
      ];
      for (const [method, route, body] of invalid) {
        const response = await call(app.baseUrl, method, route, body);
        expect(response.status, `${route} ${JSON.stringify(body).slice(0, 60)}`).toBe(400);
      }
      expect(mocks.transactionQuery).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("archives in one audited transaction and answers with the audit id", async () => {
    mocks.transactionQuery.mockImplementation(async (sql: string) => {
      if (sql.startsWith("select id, archived_at from life_events")) return { rows: [{ id: "life_evt_1", archived_at: null }], rowCount: 1 };
      if (sql.startsWith("update life_events set archived_at = now()")) return { rows: [{ archived_at: new Date("2026-12-11T00:00:00Z") }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const app = await listen(writeAdmin);
    try {
      const response = await call(app.baseUrl, "POST", "/api/v1/admin/events/life_evt_1/archive", { reason: "duplicate" });
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const body = asAny(await response.json());
      expect(body).toMatchObject({ ok: true, id: "life_evt_1", unchanged: false });
      expect(body.auditId).toMatch(/^life_audit_[0-9a-f]{32}$/);
      const sql = mocks.transactionQuery.mock.calls.map((entry) => String(entry[0]));
      expect(sql[0]).toContain("set_config('life_archive.actor', $1, true)");
      expect(mocks.transactionQuery.mock.calls[0]![1]).toEqual(["auth0|test-owner", expect.any(String)]);
      expect(sql[1]).toBe("select set_config('life_archive.reason', $1, true)");
      const audit = mocks.transactionQuery.mock.calls.find((entry) => String(entry[0]).includes("insert into life_audit_log"))!;
      expect(audit[1]).toEqual([body.auditId, "auth0|test-owner", "event.archive", "event", "life_evt_1", expect.any(String), expect.any(String), expect.any(String)]);
      expect(JSON.parse(String(audit[1][6]))).toEqual({ reason: "duplicate" });
      expect(mocks.log).toEqual(["begin", "commit"]);
      // The pool is never used for the write.
      expect(mocks.query.mock.calls.some((entry) => /^\s*(insert|update|delete)/i.test(String(entry[0])))).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("never keeps edit or edge metadata values verbatim in the audit row", async () => {
    const edit = editAuditInput({ title: "New", project: "acme", sensitivity: "private", metadata: { apiKey: "sk-short1" } });
    expect(edit.fields).toEqual(["metadata", "project", "sensitivity", "title"]);
    expect(edit.values.sensitivity).toBe("private");
    expect(edit.values.project).toMatchObject({ chars: 4, sha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const serialized = JSON.stringify(edit);
    for (const secret of ["sk-short1", "acme", "\"New\""]) expect(serialized).not.toContain(secret);

    mocks.transactionQuery.mockImplementation(async (sql: string) => {
      if (sql.startsWith("select id, archived_at from life_events where id = any")) return { rows: [{ id: "a", archived_at: null }, { id: "b", archived_at: null }], rowCount: 2 };
      if (sql.includes("insert into life_edges")) {
        return {
          rows: [{ id: "life_edge_9", from_id: "a", to_id: "b", relation: "references", created_at: new Date(), metadata: {}, created_by_profile: "dashboard", created_by: "auth0|test-owner", archived_at: null }],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 0 };
    });
    const app = await listen(writeAdmin);
    try {
      const response = await call(app.baseUrl, "POST", "/api/v1/admin/edges", { fromId: "a", toId: "b", relation: "references", metadata: { token: "sk-short2" } });
      expect(response.status).toBe(201);
      const audit = mocks.transactionQuery.mock.calls.find((entry) => String(entry[0]).includes("insert into life_audit_log"))!;
      expect(audit[1][2]).toBe("edge.add");
      expect(String(audit[1][6])).not.toContain("sk-short2");
      expect(JSON.parse(String(audit[1][6]))).toMatchObject({ metadataKeys: ["token"], metadata: { chars: expect.any(Number) } });
    } finally {
      await app.close();
    }
  });

  it("maps conflicts to 409: editing a non-head and a second supersedes successor", async () => {
    mocks.transactionQuery.mockImplementation(async (sql: string) => {
      if (sql.includes("superseded_by") && sql.includes("from life_events e where e.id = $1")) return { rows: [{ ...EVENT_ROW, superseded_by: "life_evt_2" }], rowCount: 1 };
      if (sql.includes("with recursive walk")) return { rows: [{ start_id: "life_evt_1", id: "life_evt_2", pos: 1, is_head: true }], rowCount: 1 };
      if (sql.startsWith("select id, archived_at from life_events where id = any")) return { rows: [{ id: "a", archived_at: null }, { id: "b", archived_at: null }], rowCount: 2 };
      if (sql.startsWith("insert into life_edges")) throw Object.assign(new Error("duplicate key"), { code: "23505", constraint: "life_edges_one_successor_idx" });
      return { rows: [], rowCount: 0 };
    });
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.startsWith("select from_id from life_edges")) return { rows: [{ from_id: "c" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const app = await listen(writeAdmin);
    try {
      const edit = await call(app.baseUrl, "POST", "/api/v1/admin/events/life_evt_1/edit", { title: "New" });
      expect(edit.status).toBe(409);
      expect(asAny(await edit.json()).error).toContain("life_evt_2");
      const edge = await call(app.baseUrl, "POST", "/api/v1/admin/edges", { fromId: "a", toId: "b", relation: "supersedes" });
      expect(edge.status).toBe(409);
      expect(asAny(await edge.json()).error).toMatch(/already superseded by c/);
      expect(mocks.log.filter((entry) => entry === "rollback").length).toBe(2);
      expect(mocks.transactionQuery.mock.calls.some((entry) => String(entry[0]).includes("insert into life_audit_log"))).toBe(false);
    } finally {
      await app.close();
    }
  });

  it("accepts an allowed Origin and refuses a foreign one", async () => {
    mocks.transactionQuery.mockImplementation(async (sql: string) =>
      sql.startsWith("select id, archived_at from life_events") ? { rows: [{ id: "life_evt_1", archived_at: new Date() }], rowCount: 1 } : { rows: [], rowCount: 0 }
    );
    const app = await listen(writeAdmin);
    try {
      const allowed = await call(app.baseUrl, "POST", "/api/v1/admin/events/life_evt_1/archive", {}, { origin: "https://dash.example.com" });
      expect(allowed.status).toBe(200);
      expect(asAny(await allowed.json()).unchanged).toBe(true);
      const foreign = await call(app.baseUrl, "POST", "/api/v1/admin/events/life_evt_1/archive", {}, { origin: "https://evil.example.com" });
      expect(foreign.status).toBe(403);
    } finally {
      await app.close();
    }
  });

  it("passes limit and retryDead through to the embedding sweep after the audited commit", async () => {
    mocks.sweep.mockResolvedValue({ attempted: 3, stored: 3, failed: 0, remaining: 0, resetDead: 2 });
    const app = await listen(writeAdmin);
    try {
      const response = await call(app.baseUrl, "POST", "/api/v1/admin/embeddings/backfill", { limit: 25, retryDead: true });
      expect(response.status).toBe(200);
      const body = asAny(await response.json());
      expect(body).toMatchObject({ ok: true, limit: 25, retryDead: true, result: { attempted: 3, resetDead: 2 } });
      expect(mocks.sweep).toHaveBeenCalledWith({ limit: 25, retryDead: true });
      const audit = mocks.transactionQuery.mock.calls.find((entry) => String(entry[0]).includes("insert into life_audit_log"))!;
      expect(audit[1][2]).toBe("embeddings.backfill");
      expect(JSON.parse(String(audit[1][6]))).toEqual({ limit: 25, retryDead: true });
      expect(mocks.log).toEqual(["begin", "commit"]);
    } finally {
      await app.close();
    }
  });

  it("core memory PUT is not limited by LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES and audits digests only", async () => {
    process.env.LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES = "none";
    mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) =>
      sql.startsWith("insert into life_core_memory")
        ? { rows: [{ id: params[0], slot: params[1], content: params[2], created_by_profile: params[3], metadata: {}, created_at: new Date() }], rowCount: 1 }
        : { rows: [], rowCount: 0 }
    );
    const app = await listen(writeAdmin);
    try {
      const response = await call(app.baseUrl, "PUT", "/api/v1/admin/core-memory", { scope: "profile", slot: "identity", content: "Kay lives in Seoul." });
      expect(response.status).toBe(200);
      const audit = mocks.transactionQuery.mock.calls.find((entry) => String(entry[0]).includes("insert into life_audit_log"))!;
      expect(audit[1][2]).toBe("core_memory.update");
      expect(String(audit[1][6])).not.toContain("Seoul");
      expect(JSON.parse(String(audit[1][6])).content).toMatchObject({ chars: 19 });
      const secret = await call(app.baseUrl, "PUT", "/api/v1/admin/core-memory", { scope: "profile", slot: "notes", content: "token sk-proj-abcdefghijklmnopqrstuvwxyz0123456789" });
      expect(secret.status).toBe(400);

      // A project snapshot: the project name is digested and the target is the snapshot row.
      mocks.transactionQuery.mockClear();
      mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) =>
        sql.startsWith("insert into life_project_snapshots")
          ? {
              rows: [{ id: params[0], project_key: params[1], title: params[2], summary: params[3], status: params[4], metadata: {}, created_at: new Date(), seq: 1 }],
              rowCount: 1
            }
          : { rows: [], rowCount: 0 }
      );
      const project = await call(app.baseUrl, "PUT", "/api/v1/admin/core-memory", { scope: "project", project: "Secret Garden", content: "Planting." });
      expect(project.status).toBe(200);
      const projectAudit = mocks.transactionQuery.mock.calls.find((entry) => String(entry[0]).includes("insert into life_audit_log"))!;
      expect(JSON.stringify(projectAudit[1])).not.toMatch(/secret.garden/i);
      expect(JSON.parse(String(projectAudit[1][6])).project).toMatchObject({ chars: 13 });
    } finally {
      await app.close();
    }
  });

  describe("uploads", () => {
    function upload(baseUrl: string, body: string, header: Record<string, unknown>, contentType = "application/octet-stream") {
      return fetch(`${baseUrl}/api/v1/admin/uploads`, {
        method: "POST",
        headers: {
          authorization: "Bearer test-token",
          "content-type": contentType,
          "x-life-archive-upload-meta": Buffer.from(JSON.stringify(header)).toString("base64url")
        },
        body
      });
    }

    it("stores, persists in the audited transaction and answers 201; enforces type and size limits", async () => {
      process.env.HERMES_UPLOAD_MAX_BYTES = "1024";
      mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql.startsWith("select id, archived_at from life_events")) return { rows: [{ id: "life_evt_1", archived_at: null }], rowCount: 1 };
        return { rows: [], rowCount: params.length ? 1 : 0 };
      });
      const app = await listen(writeAdmin);
      try {
        const ok = await upload(app.baseUrl, "hello file", { mime: "text/plain", filename: "a.txt", event_id: "life_evt_1" });
        expect(ok.status).toBe(201);
        const body = asAny(await ok.json());
        expect(body).toMatchObject({ ok: true, event: { id: "life_evt_1", created: false }, extraction: { status: "pending" } });
        expect(body.auditId).toMatch(/^life_audit_/);
        const sql = mocks.transactionQuery.mock.calls.map((entry) => String(entry[0]));
        const sourceIndex = sql.findIndex((text) => text.includes("insert into life_sources"));
        const auditIndex = sql.findIndex((text) => text.includes("insert into life_audit_log"));
        expect(sourceIndex).toBeGreaterThan(0);
        expect(auditIndex).toBeGreaterThan(sourceIndex);
        const audit = mocks.transactionQuery.mock.calls[auditIndex]!;
        expect(audit[1][2]).toBe("file.upload");
        expect(String(audit[1][6])).not.toContain("hello");

        expect((await upload(app.baseUrl, "x".repeat(2048), { mime: "text/plain", event_id: "life_evt_1" })).status).toBe(413);
        expect((await upload(app.baseUrl, "x", { mime: "application/x-msdownload", event_id: "life_evt_1" })).status).toBe(415);
        expect((await upload(app.baseUrl, "x", { mime: "text/plain", event_id: "life_evt_1" }, "text/plain")).status).toBe(415);
        expect((await upload(app.baseUrl, "x", { mime: "text/plain" })).status).toBe(400);
      } finally {
        await app.close();
      }
    });

    it("rolls the rows back when the audit insert fails", async () => {
      mocks.transactionQuery.mockImplementation(async (sql: string) => {
        if (sql.includes("insert into life_audit_log")) throw new Error("audit insert rejected");
        if (sql.startsWith("select id, archived_at from life_events")) return { rows: [{ id: "life_evt_1", archived_at: null }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      });
      const app = await listen(writeAdmin);
      try {
        const response = await upload(app.baseUrl, "hello", { mime: "text/plain", event_id: "life_evt_1" });
        expect(response.status).toBe(500);
        expect(mocks.log).toEqual(["begin", "rollback"]);
      } finally {
        await app.close();
      }
    });

    it("429 while another upload (public or admin) is in flight", async () => {
      mocks.transactionQuery.mockImplementation(async (sql: string) =>
        sql.startsWith("select id, archived_at from life_events") ? { rows: [{ id: "life_evt_1", archived_at: null }], rowCount: 1 } : { rows: [], rowCount: 1 }
      );
      const app = await listen(writeAdmin);
      try {
        const header = Buffer.from(JSON.stringify({ mime: "text/plain", event_id: "life_evt_1" })).toString("base64url");
        const first = http.request({
          host: "127.0.0.1",
          port: app.port,
          method: "POST",
          path: "/api/v1/admin/uploads",
          headers: { authorization: "Bearer test-token", "content-type": "application/octet-stream", "content-length": "10", "x-life-archive-upload-meta": header }
        });
        const firstDone = new Promise<number>((resolve, reject) => {
          first.on("response", (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          });
          first.on("error", reject);
        });
        first.write("hello");
        await new Promise((resolve) => setTimeout(resolve, 100));
        const second = await upload(app.baseUrl, "other", { mime: "text/plain", event_id: "life_evt_1" });
        expect(second.status).toBe(429);
        first.end("world");
        expect(await firstDone).toBe(201);
      } finally {
        await app.close();
      }
    });
  });

  describe("reads after an archive", () => {
    it("a read principal gets metadata only for an archived event and 404 for its blob", async () => {
      const sha = "d".repeat(64);
      mocks.query.mockImplementation(async (sql: string) => {
        if (sql.includes("from life_events e") && sql.includes("where e.id = $1")) return { rows: [{ ...EVENT_ROW, archived_at: new Date("2026-12-11T00:00:00Z") }], rowCount: 1 };
        if (sql.includes("from life_blobs")) return { rows: [{ mime_type: "text/plain", original_filename: "a.txt", byte_size: 3, active_owner: false }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      });
      const app = await listen(reader);
      try {
        const event = asAny(await (await call(app.baseUrl, "GET", "/api/v1/events/life_evt_1")).json());
        expect(event.archived).toBe(true);
        expect(event.event).not.toHaveProperty("body");
        expect(event.event).not.toHaveProperty("summary");
        const blob = await call(app.baseUrl, "GET", `/api/v1/blobs/${sha}`);
        expect(blob.status).toBe(404);
      } finally {
        await app.close();
      }
    });
  });

  it("source scan: every non-GET admin route is registered through adminWrite (except the read-only searches)", async () => {
    const routes = await readFile(new URL("../../src/server/adminRoutes.ts", import.meta.url), "utf8");
    const direct = [...routes.matchAll(/app\.(post|put|patch|delete)\(\s*"([^"]+)"/g)].map((match) => match[2]);
    expect(direct.sort()).toEqual([...ADMIN_READ_ONLY_POSTS].sort());
    expect(routes).toContain("app[spec.method](spec.path, ...writeGuards");
    const app = await readFile(new URL("../../src/server/app.ts", import.meta.url), "utf8");
    expect(app).not.toMatch(/app\.(post|put|patch|delete)\(\s*"\/api\/v1\/admin/);
    // Every write route registered at runtime has an audit action.
    createApp({ verifyAccessToken: writeAdmin });
    const paths = ADMIN_WRITE_ROUTES.map((route) => `${route.method} ${route.path}`).sort();
    expect(paths).toEqual(
      [
        "POST /api/v1/admin/core-memory/revert",
        "POST /api/v1/admin/edges",
        "POST /api/v1/admin/edges/:id/archive",
        "POST /api/v1/admin/embeddings/backfill",
        "POST /api/v1/admin/entities/merge",
        "POST /api/v1/admin/events/:id/archive",
        "POST /api/v1/admin/events/:id/confirm",
        "POST /api/v1/admin/events/:id/edit",
        "POST /api/v1/admin/events/:id/restore",
        "POST /api/v1/admin/events/merge",
        "POST /api/v1/admin/uploads",
        "PUT /api/v1/admin/core-memory"
      ].sort()
    );
    for (const route of ADMIN_WRITE_ROUTES) expect(route.action, route.path).toMatch(/^[a-z_]+\.[a-z_.]+$/);
  });
});
