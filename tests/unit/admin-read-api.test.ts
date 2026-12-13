// Read-only admin API of the dashboard: guards, validation, search privacy, cursors, shapes.
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn()
}));

vi.mock("../../src/db/client.js", () => ({
  requiredSchemaMigration: "0015_audit_log.sql",
  query: mocks.query,
  withTransaction: async (fn: (client: { query: typeof mocks.transactionQuery }) => Promise<unknown>) =>
    fn({ query: mocks.transactionQuery })
}));

import { createApp } from "../../src/server/app.js";
import { decodeCursor, encodeCursor } from "../../src/remote/adminQueries.js";
import {
  AuthorizationError,
  LIFE_ARCHIVE_ADMIN_SCOPE,
  LIFE_ARCHIVE_READ_SCOPE,
  type AccessTokenVerifier
} from "../../src/remote/auth0.js";
import { LifeArchiveRepository } from "../../src/remote/lifeArchive.js";
import { z } from "zod";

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
const admin = verifierWith([LIFE_ARCHIVE_READ_SCOPE, LIFE_ARCHIVE_ADMIN_SCOPE]);

async function listen(verifyAccessToken: AccessTokenVerifier) {
  const listener = createApp({ verifyAccessToken }).listen(0, "127.0.0.1");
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

function call(baseUrl: string, method: string, path: string, body?: unknown, token: string | null = "test-token") {
  return fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
}

const EVENT_ROW = {
  id: "life_evt_1",
  occurred_at: new Date("2026-12-01T10:00:00.123Z"),
  type: "decision",
  sensitivity: "personal",
  title: "Pick the dashboard stack",
  summary: "Plain ES modules",
  confidence: "agent_inferred",
  created_by_profile: "codex",
  session_id: null,
  platform: "codex",
  source_kind: "manual",
  metadata: { project: "life-archive" },
  created_at: new Date("2026-12-01T10:00:00Z"),
  updated_at: new Date("2026-12-01T10:00:00Z"),
  archived_at: null,
  body_excerpt: "",
  body_chars: 0,
  superseded_by: null,
  cursor_ts: "2026-12-01T10:00:00.123456Z"
};

/** Default answers by SQL fragment; everything else is empty. */
function defaultQuery(text: string) {
  if (text.includes("from schema_migrations")) return { rows: [{ id: "0015_audit_log.sql", ready: true }], rowCount: 1 };
  return { rows: [], rowCount: 0 };
}

const ROUTES: Array<{ method: string; path: string; body?: unknown }> = [
  { method: "GET", path: "/api/v1/admin/events" },
  { method: "POST", path: "/api/v1/admin/events/search", body: { q: "dashboard" } },
  { method: "GET", path: "/api/v1/admin/events/life_evt_1" },
  { method: "GET", path: "/api/v1/admin/facets" },
  { method: "GET", path: "/api/v1/admin/graph?project=life-archive" },
  { method: "POST", path: "/api/v1/admin/entities/search", body: {} },
  { method: "GET", path: "/api/v1/admin/entities/life_ent_1" },
  { method: "GET", path: "/api/v1/admin/core-memory" },
  { method: "GET", path: "/api/v1/admin/health" }
];

describe.sequential("admin read API", () => {
  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.NODE_ENV = "test";
    process.env.HERMES_HOST = "127.0.0.1";
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_PUBLIC_BASE_URL;
    delete process.env.HERMES_ALLOWED_ORIGINS;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    mocks.query.mockImplementation(async (text: string) => defaultQuery(text));
    mocks.transactionQuery.mockImplementation(async () => ({ rows: [], rowCount: 0 }));
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("answers 401 without a token on every route", async () => {
    const server = await listen(admin);
    try {
      for (const route of ROUTES) {
        const response = await call(server.baseUrl, route.method, route.path, route.body, null);
        expect({ route: route.path, status: response.status }).toEqual({ route: route.path, status: 401 });
      }
    } finally {
      await server.close();
    }
  });

  it("answers 403 to a read-only principal on every route", async () => {
    const server = await listen(reader);
    try {
      for (const route of ROUTES) {
        const response = await call(server.baseUrl, route.method, route.path, route.body);
        expect({ route: route.path, status: response.status }).toEqual({ route: route.path, status: 403 });
        expect((await response.json().then(asAny)).requiredScopes).toEqual([LIFE_ARCHIVE_ADMIN_SCOPE]);
      }
      expect(mocks.query).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("answers 200 with ok:true and no-store to an admin on the listing routes", async () => {
    const server = await listen(admin);
    try {
      for (const route of ROUTES.filter((item) => !item.path.includes("life_evt_1") && !item.path.includes("life_ent_1"))) {
        const response = await call(server.baseUrl, route.method, route.path, route.body);
        expect({ route: route.path, status: response.status }).toEqual({ route: route.path, status: 200 });
        expect(response.headers.get("cache-control")).toBe("no-store");
        expect((await response.json().then(asAny)).ok).toBe(true);
      }
    } finally {
      await server.close();
    }
  });

  it("answers 404 for an unknown event or entity", async () => {
    const server = await listen(admin);
    try {
      expect((await call(server.baseUrl, "GET", "/api/v1/admin/events/life_evt_missing")).status).toBe(404);
      expect((await call(server.baseUrl, "GET", "/api/v1/admin/entities/life_ent_missing")).status).toBe(404);
    } finally {
      await server.close();
    }
  });

  it("validates the query and body with 400", async () => {
    const server = await listen(admin);
    try {
      for (const [method, path, body] of [
        ["GET", "/api/v1/admin/events?limit=0"],
        ["GET", "/api/v1/admin/events?limit=101"],
        ["GET", "/api/v1/admin/events?type=Not-A-Type"],
        ["GET", "/api/v1/admin/events?from=2026-02-31"],
        ["GET", "/api/v1/admin/events?to=2026-13-45"],
        ["GET", "/api/v1/admin/events?archived=sometimes"],
        ["GET", "/api/v1/admin/events?from=yesterday"],
        ["GET", "/api/v1/admin/events?unknown=1"],
        ["GET", "/api/v1/admin/events?cursor=not-a-cursor"],
        ["GET", "/api/v1/admin/graph?limit=301"],
        ["POST", "/api/v1/admin/events/search", {}],
        ["POST", "/api/v1/admin/events/search", { q: "" }],
        ["POST", "/api/v1/admin/events/search", { q: "x".repeat(1001) }],
        ["POST", "/api/v1/admin/events/search", { q: "x", limit: 51 }],
        ["POST", "/api/v1/admin/events/search", { q: "x", extra: true }],
        ["POST", "/api/v1/admin/entities/search", { type: "planet" }],
        ["GET", "/api/v1/admin/core-memory?project=a&other=b"]
      ] as Array<[string, string, unknown?]>) {
        const response = await call(server.baseUrl, method, path, body);
        expect({ path, body, status: response.status }).toEqual({ path, body, status: 400 });
      }
    } finally {
      await server.close();
    }
  });

  it("refuses search text in the URL of the listing", async () => {
    const server = await listen(admin);
    try {
      const response = await call(server.baseUrl, "GET", "/api/v1/admin/events?q=secret-plan");
      expect(response.status).toBe(400);
      expect((await response.json().then(asAny)).error).toContain("POST /api/v1/admin/events/search");
      expect(mocks.query).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("searches with a dashboard: session id and never logs the query text", async () => {
    const recall = vi.spyOn(LifeArchiveRepository.prototype, "recall");
    const logs: string[] = [];
    const capture = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    const secret = "very-private-search-phrase";
    mocks.transactionQuery.mockImplementation(async (text: string) => {
      if (text.includes("plainto_tsquery") && !text.includes("life_blob_texts")) return { rows: [{ id: "life_evt_1", score: 1 }], rowCount: 1 };
      if (text.includes("where e.id = any($1::text[])")) return { rows: [EVENT_ROW], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const server = await listen(admin);
    try {
      const response = await call(server.baseUrl, "POST", "/api/v1/admin/events/search", {
        q: secret,
        type: "decision",
        confidence: "agent_inferred",
        from: "2026-11-01",
        to: "2026-12-31",
        archived: "include",
        limit: 10
      });
      expect(response.status).toBe(200);
      const body = await response.json().then(asAny);
      expect(body.results).toHaveLength(1);
      expect(body.results[0].event.id).toBe("life_evt_1");
      expect(body.semanticRecall).toBe("disabled");

      expect(recall).toHaveBeenCalledTimes(1);
      const [queryText, recallOptions] = recall.mock.calls[0]!;
      const options = recallOptions!;
      expect(queryText).toBe(secret);
      expect(options.sessionId).toMatch(/^dashboard:[0-9a-f-]{36}$/);
      expect(options.sessionId).toBe(`dashboard:${response.headers.get("x-hermes-request-id")}`);
      expect(options).toMatchObject({
        eventType: "decision",
        confidence: "agent_inferred",
        occurredFrom: "2026-11-01T00:00:00Z",
        occurredTo: "2026-12-31T23:59:59.999999Z",
        archived: "include",
        limit: 10
      });

      // The filters reach the SQL; archived 'include' drops the archived_at filter.
      const fts = mocks.transactionQuery.mock.calls.find((c) => String(c[0]).includes("plainto_tsquery") && !String(c[0]).includes("life_blob_texts"))!;
      expect(String(fts[0])).toContain("e.confidence = $");
      expect(String(fts[0])).toContain("e.occurred_at >= $");
      expect(String(fts[0])).not.toContain("e.archived_at is null");
      expect(fts[1]).toEqual(expect.arrayContaining(["agent_inferred", "2026-11-01T00:00:00Z", "2026-12-31T23:59:59.999999Z"]));

      // Never written to life_recall_hits, never in a logged line or path.
      expect(mocks.query.mock.calls.some((c) => String(c[0]).includes("life_recall_hits"))).toBe(false);
      expect(logs.some((line) => line.includes("mcp_request"))).toBe(true);
      expect(logs.join("\n")).not.toContain(secret);
    } finally {
      await server.close();
    }
  });

  it("returns empty results for an unknown entity filter without recalling", async () => {
    const recall = vi.spyOn(LifeArchiveRepository.prototype, "recall");
    const server = await listen(admin);
    try {
      const response = await call(server.baseUrl, "POST", "/api/v1/admin/events/search", { q: "x", entity: "Nobody" });
      expect(response.status).toBe(200);
      expect(await response.json().then(asAny)).toMatchObject({ ok: true, results: [], entityResolved: false, semanticRecall: "skipped" });
      expect(recall).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  it("pages the listing with a keyset cursor (round trip)", async () => {
    const rows = [
      { ...EVENT_ROW, id: "life_evt_3", cursor_ts: "2026-12-03T00:00:00.000001Z" },
      { ...EVENT_ROW, id: "life_evt_2", cursor_ts: "2026-12-02T00:00:00.000002Z" },
      { ...EVENT_ROW, id: "life_evt_1", cursor_ts: "2026-12-01T00:00:00.000003Z" }
    ];
    mocks.query.mockImplementation(async (text: string, params: unknown[] = []) => {
      if (text.includes("cursor_ts")) {
        const hasCursor = text.includes("(e.occurred_at, e.id) <");
        const limit = Number(params[params.length - 1]);
        const start = hasCursor ? rows.findIndex((row) => row.id === params[params.length - 2]) + 1 : 0;
        return { rows: rows.slice(start, start + limit), rowCount: limit };
      }
      return defaultQuery(text);
    });
    const server = await listen(admin);
    try {
      const first = await (await call(server.baseUrl, "GET", "/api/v1/admin/events?limit=2&project=life-archive&history=true")).json().then(asAny);
      expect(first.events.map((event: { id: string }) => event.id)).toEqual(["life_evt_3", "life_evt_2"]);
      expect(first.events[0]).toMatchObject({ isHead: true, archived: false, project: "life-archive" });
      expect(first.nextCursor).toEqual(expect.any(String));
      expect(decodeCursor(first.nextCursor, z.object({ occurredAt: z.string(), id: z.string() }))).toEqual({
        occurredAt: "2026-12-02T00:00:00.000002Z",
        id: "life_evt_2"
      });

      const second = await (
        await call(server.baseUrl, "GET", `/api/v1/admin/events?limit=2&project=life-archive&history=true&cursor=${encodeURIComponent(first.nextCursor)}`)
      ).json().then(asAny);
      expect(second.events.map((event: { id: string }) => event.id)).toEqual(["life_evt_1"]);
      expect(second.nextCursor).toBeNull();

      const listCalls = mocks.query.mock.calls.filter((c) => String(c[0]).includes("cursor_ts"));
      const [sql, params] = listCalls[1]!;
      expect(String(sql)).toContain("order by e.occurred_at desc, e.id desc");
      expect(String(sql)).toContain("e.archived_at is null");
      // history=true: no heads-only predicate.
      expect(String(sql)).not.toContain("not exists (select 1 from life_edges s where s.relation = 'supersedes'");
      expect(params).toEqual(["%life-archive%", "2026-12-02T00:00:00.000002Z", "life_evt_2", 3]);
    } finally {
      await server.close();
    }
  });

  it("lists heads only and archived-only on request", async () => {
    const server = await listen(admin);
    try {
      await call(server.baseUrl, "GET", "/api/v1/admin/events?archived=only&confidence=imported");
      const [sql, params] = mocks.query.mock.calls.find((c) => String(c[0]).includes("cursor_ts"))!;
      expect(String(sql)).toContain("e.archived_at is not null");
      expect(String(sql)).toContain("not exists (select 1 from life_edges s where s.relation = 'supersedes'");
      expect(params).toEqual(["imported", 51]);
    } finally {
      await server.close();
    }
  });

  it("returns the full event detail with the embedding state", async () => {
    mocks.query.mockImplementation(async (text: string) => {
      if (text.includes("from life_events e where e.id = $1")) return { rows: [{ ...EVENT_ROW, body: "full body text", archived_at: new Date("2026-12-05T00:00:00Z") }], rowCount: 1 };
      if (text.includes("left join life_embedding_jobs j")) {
        return { rows: [{ chunks: "2", content_hash: "abc", embedded_at: null, status: "failed", attempts: 3, last_error: "timeout", next_attempt_at: null, job_updated_at: null }], rowCount: 1 };
      }
      return defaultQuery(text);
    });
    const server = await listen(admin);
    try {
      const response = await call(server.baseUrl, "GET", "/api/v1/admin/events/life_evt_1");
      expect(response.status).toBe(200);
      const body = await response.json().then(asAny);
      // Admin principal: the archived event comes back in full.
      expect(body).toMatchObject({ ok: true, archived: true, event: { id: "life_evt_1", body: "full body text" } });
      expect(body.sources).toEqual([]);
      expect(body.edges).toEqual({ out: [], in: [] });
      expect(body.embedding).toMatchObject({ model: "text-embedding-3-small", chunks: 2, job: { status: "failed", attempts: 3, lastError: "timeout" } });
    } finally {
      await server.close();
    }
  });

  it("returns the health payload", async () => {
    mocks.query.mockImplementation(async (text: string) => {
      if (text.includes("as archived_events")) return { rows: [{ active_events: "10", head_events: "8", archived_events: "2", duplicate_groups: "1", blobs: "3" }], rowCount: 1 };
      if (text.includes("from life_eval_runs")) {
        return {
          rows: [{ id: "run1", kind: "golden", label: null, transport: "direct", k: 10, query_count: 5, metrics: { mrr: 0.5, recallAt: { "5": 0.8 } }, config: {}, started_at: new Date(), finished_at: null }],
          rowCount: 1
        };
      }
      if (text.includes("generate_series")) return { rows: [{ day: "2026-12-11", recalls: "4", zero_results: "1" }], rowCount: 1 };
      return defaultQuery(text);
    });
    const server = await listen(admin);
    try {
      const body = await (await call(server.baseUrl, "GET", "/api/v1/admin/health")).json().then(asAny);
      expect(body).toMatchObject({
        ok: true,
        schemaMigration: { required: "0015_audit_log.sql", latestApplied: "0015_audit_log.sql", ready: true },
        writesEnabled: false,
        limits: { uploadMaxBytes: 20_971_520 },
        counts: { activeEvents: 10, headEvents: 8, archivedEvents: 2, blobs: 3 },
        embeddings: { provider: "disabled", explicit: true, failedJobs: [] },
        eventsWithoutEmbeddings: [],
        recall: { daily: [{ day: "2026-12-11", recalls: 4, zeroResults: 1 }] },
        duplicates: { groups: 1 }
      });
      expect(body.evaluation.golden[0]).toMatchObject({ id: "run1", metrics: { mrr: 0.5 } });
      expect(body.limits.uploadAllowedMime).toContain("application/pdf");
    } finally {
      await server.close();
    }
  });

  it("returns the project graph with kinds and edges between nodes only", async () => {
    mocks.query.mockImplementation(async (text: string, params: unknown[] = []) => {
      if (text.startsWith("select e.id from life_events e where")) return { rows: [{ id: "t1" }, { id: "c1" }], rowCount: 2 };
      if (text.includes("with recursive walk")) {
        const ids = params[0] as string[];
        return { rows: ids.map((id) => ({ start_id: id, id, pos: 0, is_head: true })), rowCount: ids.length };
      }
      if (text.includes("as is_head")) {
        return {
          rows: [
            { id: "t1", title: "Ticket", type: "ticket", occurred_at: new Date("2026-12-01T00:00:00Z"), archived_at: null, is_head: true },
            { id: "c1", title: "Checkpoint", type: "checkpoint", occurred_at: new Date("2026-12-02T00:00:00Z"), archived_at: null, is_head: true }
          ],
          rowCount: 2
        };
      }
      if (text.includes("from life_edges") && text.includes("archived_at is null")) {
        return {
          rows: [
            { id: "edge1", from_id: "c1", to_id: "t1", relation: "touches", created_at: new Date(), metadata: {}, created_by_profile: null, created_by: null, archived_at: null },
            { id: "edge2", from_id: "c1", to_id: "zz", relation: "touches", created_at: new Date(), metadata: {}, created_by_profile: null, created_by: null, archived_at: null }
          ],
          rowCount: 2
        };
      }
      return defaultQuery(text);
    });
    const server = await listen(admin);
    try {
      const body = await (await call(server.baseUrl, "GET", "/api/v1/admin/graph?project=life-archive&limit=10")).json().then(asAny);
      expect(body.ok).toBe(true);
      expect(body.project).toBe("life-archive");
      expect(body.nodes.map((node: { id: string; kind: string }) => [node.id, node.kind])).toEqual([
        ["t1", "ticket"],
        ["c1", "checkpoint"]
      ]);
      expect(body.edges).toEqual([{ id: "edge1", fromId: "c1", toId: "t1", relation: "touches" }]);
    } finally {
      await server.close();
    }
  });

  it("round-trips entity search cursors", async () => {
    mocks.query.mockImplementation(async (text: string) => {
      if (text.includes("from life_entities en") && text.includes("en.name_key")) {
        return {
          rows: [
            { id: "e1", type: "project", name: "Alpha", name_key: "alpha", created_at: new Date(), events: "2", aliases: ["A"] },
            { id: "e2", type: "project", name: "Beta", name_key: "beta", created_at: new Date(), events: "1", aliases: [] }
          ],
          rowCount: 2
        };
      }
      return defaultQuery(text);
    });
    const server = await listen(admin);
    try {
      const body = await (await call(server.baseUrl, "POST", "/api/v1/admin/entities/search", { q: "a_%", type: "project", limit: 1 })).json().then(asAny);
      expect(body.entities).toEqual([expect.objectContaining({ id: "e1", events: 2, aliases: ["A"] })]);
      expect(decodeCursor(body.nextCursor, z.object({ type: z.string(), nameKey: z.string(), id: z.string() }))).toEqual({ type: "project", nameKey: "alpha", id: "e1" });
      await call(server.baseUrl, "POST", "/api/v1/admin/entities/search", { q: "a_%", type: "project", limit: 1, cursor: body.nextCursor });
      const calls = mocks.query.mock.calls.filter((c) => String(c[0]).includes("en.name_key"));
      expect(calls[0]![1]).toEqual(["project", "%a\\_\\%%", 2]);
      expect(calls[1]![1]).toEqual(["project", "%a\\_\\%%", "project", "alpha", "e1", 2]);
    } finally {
      await server.close();
    }
  });

  it("encodes cursors as base64url JSON", () => {
    const cursor = encodeCursor({ occurredAt: "2026-12-01T00:00:00.000001Z", id: "x" });
    expect(cursor).not.toMatch(/[+/=]/);
  });
});
