// Dashboard write actions (src/remote/adminActions.ts): statement sequences on the audit
// transaction client, the append-only rule (no row update except archived_at), conflicts and
// cycle rejection, and withAudit atomicity (a rejected audit insert rolls the write back).
import type express from "express";
import { readFile } from "node:fs/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn(),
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

import {
  addEdge,
  archiveEdge,
  archiveEvent,
  confirmEvent,
  editEvent,
  mergeEntities,
  mergeEvents,
  newVersionInput,
  restoreEvent,
  revertCoreMemory,
  triggerReason
} from "../../src/remote/adminActions.js";
import { withAudit } from "../../src/remote/audit.js";
import { persistBlobRows } from "../../src/remote/blobs.js";
import type { ToolContext } from "../../src/remote/context.js";
import type { Queryable } from "../../src/remote/db-types.js";
import { ArchiveConflictError, ArchiveNotFoundError } from "../../src/remote/errors.js";

type Row = Record<string, unknown>;
type Handler = (sql: string, params: unknown[]) => Row[] | undefined;

const ctx: ToolContext = {
  principal: { subject: "auth0|owner", clientId: "dashboard-spa", requestId: "req-9", scopes: ["memory:read", "memory:write", "memory:admin"] }
};
const who = { actor: "auth0|owner", ctx };

function eventRow(overrides: Row = {}): Row {
  return {
    id: "life_evt_old",
    type: "decision",
    sensitivity: "personal",
    title: "Pick the stack",
    summary: "Plain ES modules",
    body: "We use plain ES modules.",
    confidence: "agent_inferred",
    occurred_at: new Date("2026-12-01T10:00:00Z"),
    session_id: "s-1",
    platform: "codex",
    source_kind: "manual_note",
    metadata: { project: "life-archive", auth: { sub: "someone-else" }, note: "x" },
    archived_at: null,
    superseded_by: null,
    created_by_profile: "codex",
    created_at: new Date("2026-12-01T10:00:00Z"),
    updated_at: new Date("2026-12-01T10:00:00Z"),
    ...overrides
  };
}

/** A recording Queryable: the first handler that returns rows answers; else empty. */
function recordingDb(...handlers: Handler[]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const db: Queryable = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      for (const handler of handlers) {
        const rows = handler(sql, params);
        if (rows) return { rows, rowCount: rows.length || 1 };
      }
      return { rows: [], rowCount: 0 };
    })
  };
  return { db, calls };
}

/** Answers the statements captureInTransaction and the chain helpers issue for a new version. */
const captureHandlers: Handler[] = [
  (sql) => (sql.includes("superseded_by") && sql.includes("from life_events e where e.id = $1") ? [eventRow()] : undefined),
  (sql, params) =>
    sql.startsWith("insert into life_events")
      ? [
          eventRow({
            id: params[0],
            type: params[2],
            sensitivity: params[3],
            title: params[4],
            summary: params[5],
            body: params[6],
            confidence: params[7],
            created_by_profile: params[8],
            metadata: JSON.parse(String(params[12]))
          })
        ]
      : undefined,
  (sql, params) =>
    sql.startsWith("insert into life_edges")
      ? [{ id: "life_edge_1", from_id: params[1], to_id: params[2], relation: params[3], created_at: new Date(), metadata: {}, created_by_profile: params[5], created_by: params[6], archived_at: null }]
      : undefined,
  (sql, params) => (sql.startsWith("insert into life_entities") ? [{ id: params[0], type: params[1], name: params[2] }] : undefined)
];

function statementsOf(calls: Array<{ sql: string }>): string[] {
  return calls.map((call) => call.sql.replace(/\s+/g, " ").trim());
}

describe("triggerReason (the archive trigger copies it verbatim)", () => {
  it("keeps short reasons, digests long ones and refuses credentials", () => {
    expect(triggerReason("  wrong capture ")).toBe("wrong capture");
    expect(triggerReason(undefined)).toBe("");
    const long = "x".repeat(65);
    expect(triggerReason(long)).toMatch(/^\[digest chars=65 sha256=[0-9a-f]{64}\]$/);
    expect(triggerReason(long)).not.toContain("xxx");
    expect(() => triggerReason("leaked key AKIAABCDEFGHIJKLMNOP here")).toThrow(/credential/);
  });

  it("uses the auditDigest rule: UTF-16 length and NUL are digested", () => {
    const emoji = "\u{1F600}".repeat(40); // 40 code points, 80 UTF-16 units
    expect(triggerReason(emoji)).toMatch(/^\[digest chars=/);
    expect(triggerReason("a\u0000b")).toMatch(/^\[digest chars=3 sha256=/);
  });
});

describe.sequential("admin actions", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_EMBED_LEGAL_SENSITIVE = "false";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    mocks.log.length = 0;
  });

  describe("edit", () => {
    it("writes a new version through captureInTransaction with supersedes and never updates life_events", async () => {
      const { db, calls } = recordingDb(...captureHandlers);
      const result = await editEvent(db, "life_evt_old", { title: "Pick the dashboard stack", body: "Plain ES modules, no build chain." }, who, {
        embedLegalSensitive: false
      });
      expect(result.unchanged).toBe(false);
      expect(result.changed).toEqual(["title", "body"]);
      const sql = statementsOf(calls);
      expect(sql.some((text) => /^update life_events/i.test(text))).toBe(false);
      expect(sql.some((text) => /\be\.\*/.test(text))).toBe(false);
      const insert = calls.find((call) => call.sql.startsWith("insert into life_events"))!;
      // idempotency_key (last parameter) is never copied.
      expect(insert.params[13]).toBeNull();
      expect(insert.params[4]).toBe("Pick the dashboard stack");
      expect(insert.params[5]).toBe("Plain ES modules");
      expect(insert.params[7]).toBe("agent_inferred");
      expect(insert.params[8]).toBe("dashboard:auth0|owner");
      expect(insert.params[9]).toBe("s-1");
      const metadata = JSON.parse(String(insert.params[12]));
      expect(metadata).toMatchObject({ project: "life-archive", note: "x", editedFrom: "life_evt_old" });
      expect(metadata.auth).toEqual({ sub: "auth0|owner", clientId: "dashboard-spa", requestId: "req-9" });
      const edge = calls.find((call) => call.sql.startsWith("insert into life_edges"))!;
      expect(edge.params.slice(1, 4)).toEqual([insert.params[0], "life_evt_old", "supersedes"]);
      expect(edge.params[6]).toBe("auth0|owner");
      // Chain inheritance copies sources and entity links (no separate copy code).
      expect(sql.some((text) => text.startsWith("insert into life_sources") && text.includes("copiedFrom"))).toBe(true);
      expect(sql.some((text) => text.startsWith("insert into life_event_entities"))).toBe(true);
      // Dedupe is skipped (supersedes is set): no content-hash lookup.
      expect(sql.some((text) => text.includes("content_hash ="))).toBe(false);
    });

    it("builds the copy from an explicit field list without id, idempotency key or hash columns", () => {
      const input = newVersionInput(
        {
          id: "life_evt_old",
          type: "decision",
          sensitivity: "personal",
          title: "T",
          summary: null,
          body: "B",
          confidence: "imported",
          occurredAt: new Date("2026-12-01T10:00:00Z"),
          sessionId: null,
          platform: null,
          sourceKind: "file",
          metadata: { project: "p", auth: { sub: "x" } },
          archivedAt: null,
          supersededBy: null
        },
        { project: null },
        "owner",
        { editedFrom: "life_evt_old" }
      ) as unknown as Record<string, unknown>;
      expect(Object.keys(input).sort()).toEqual(
        ["body", "confidence", "createdByProfile", "metadata", "occurredAt", "onDuplicate", "platform", "sensitivity", "sessionId", "sourceKind", "summary", "supersedes", "title", "type"].sort()
      );
      for (const key of ["id", "idempotencyKey", "idempotency_key", "contentHash", "content_hash", "searchVector", "createdAt", "updatedAt", "archivedAt"]) {
        expect(input).not.toHaveProperty(key);
      }
      expect(input.metadata).toEqual({ editedFrom: "life_evt_old" });
      expect(input.supersedes).toBe("life_evt_old");
      expect(input.onDuplicate).toBe("allow");
    });

    it("refuses a non-head with a conflict naming the current head", async () => {
      const { db } = recordingDb(
        (sql) => (sql.includes("superseded_by") && sql.includes("from life_events e where e.id = $1") ? [eventRow({ superseded_by: "life_evt_v2" })] : undefined),
        (sql) => (sql.includes("with recursive walk") ? [{ start_id: "life_evt_old", id: "life_evt_old", pos: 0, is_head: false }, { start_id: "life_evt_old", id: "life_evt_v3", pos: 2, is_head: true }] : undefined)
      );
      const error = await editEvent(db, "life_evt_old", { title: "New" }, who, { embedLegalSensitive: false }).catch((caught) => caught);
      expect(error).toBeInstanceOf(ArchiveConflictError);
      expect(error.message).toContain("life_evt_v3");
    });

    it("refuses an archived event and reports an unknown one as 404", async () => {
      const archived = recordingDb((sql) => (sql.includes("superseded_by") ? [eventRow({ archived_at: new Date() })] : undefined));
      await expect(editEvent(archived.db, "life_evt_old", { title: "x" }, who, { embedLegalSensitive: false })).rejects.toBeInstanceOf(ArchiveConflictError);
      const missing = recordingDb();
      await expect(editEvent(missing.db, "nope", { title: "x" }, who, { embedLegalSensitive: false })).rejects.toBeInstanceOf(ArchiveNotFoundError);
    });

    it("is a no-op when nothing differs", async () => {
      const { db, calls } = recordingDb(...captureHandlers);
      const result = await editEvent(db, "life_evt_old", { title: "Pick the stack" }, who, { embedLegalSensitive: false });
      expect(result).toMatchObject({ unchanged: true, event: null });
      expect(calls.some((call) => call.sql.startsWith("insert"))).toBe(false);
    });

    it("deletes the old version's event vectors when the new version is legal_sensitive", async () => {
      const { db, calls } = recordingDb(...captureHandlers);
      await editEvent(db, "life_evt_old", { sensitivity: "legal_sensitive" }, who, { embedLegalSensitive: false });
      const deletion = calls.find((call) => call.sql.includes("delete from life_embeddings where hermes_object_type = 'event' and hermes_object_id = $1"));
      expect(deletion?.params).toEqual(["life_evt_old"]);
    });
  });

  describe("confirm", () => {
    it("writes a human_confirmed version", async () => {
      const { db, calls } = recordingDb(...captureHandlers);
      const result = await confirmEvent(db, "life_evt_old", who);
      expect(result.unchanged).toBe(false);
      const insert = calls.find((call) => call.sql.startsWith("insert into life_events"))!;
      expect(insert.params[7]).toBe("human_confirmed");
      expect(insert.params[4]).toBe("Pick the stack");
    });

    it("is a no-op for an already confirmed head", async () => {
      const { db, calls } = recordingDb((sql) => (sql.includes("superseded_by") ? [eventRow({ confidence: "human_confirmed" })] : undefined));
      const result = await confirmEvent(db, "life_evt_old", who);
      expect(result).toMatchObject({ unchanged: true, event: null });
      expect(calls.some((call) => call.sql.startsWith("insert"))).toBe(false);
    });
  });

  describe("archive / restore", () => {
    it("sets the reason, updates only archived_at and deletes the derived vectors", async () => {
      const { db, calls } = recordingDb(
        (sql) => (sql.startsWith("select id, archived_at from life_events") ? [{ id: "life_evt_old", archived_at: null }] : undefined),
        (sql) => (sql.startsWith("update life_events set archived_at = now()") ? [{ archived_at: new Date("2026-12-11T00:00:00Z") }] : undefined)
      );
      const result = await archiveEvent(db, "life_evt_old", "duplicate note");
      expect(result.unchanged).toBe(false);
      const sql = statementsOf(calls);
      expect(sql[0]).toBe("select set_config('life_archive.reason', $1, true)");
      expect(calls[0]!.params).toEqual(["duplicate note"]);
      expect(sql).toContain("update life_events set archived_at = now() where id = $1 and archived_at is null returning archived_at");
      expect(sql.some((text) => text.startsWith("delete from life_embeddings where hermes_object_type = 'event'"))).toBe(true);
      expect(sql.some((text) => text.startsWith("delete from life_embedding_jobs where object_type = 'event'"))).toBe(true);
      const blob = sql.find((text) => text.includes("hermes_object_type = 'blob_text'"))!;
      expect(blob).toContain("oe.archived_at is null");
    });

    it("reports unknown ids as 404 and an archived event as unchanged", async () => {
      await expect(archiveEvent(recordingDb().db, "nope")).rejects.toBeInstanceOf(ArchiveNotFoundError);
      const archived = recordingDb((sql) => (sql.startsWith("select id, archived_at") ? [{ id: "e", archived_at: new Date() }] : undefined));
      expect((await archiveEvent(archived.db, "e")).unchanged).toBe(true);
      expect(archived.calls.some((call) => call.sql.startsWith("update"))).toBe(false);
    });

    it("restores with archived_at = null", async () => {
      const { db, calls } = recordingDb((sql) => (sql.startsWith("select id, archived_at") ? [{ id: "e", archived_at: new Date() }] : undefined));
      expect((await restoreEvent(db, "e")).unchanged).toBe(false);
      expect(calls.some((call) => call.sql.startsWith("update life_events set archived_at = null"))).toBe(true);
    });

    it("archives an edge through archived_at only", async () => {
      const edge = { id: "life_edge_1", from_id: "a", to_id: "b", relation: "relates_to", created_at: new Date(), metadata: {}, created_by_profile: null, created_by: null, archived_at: null };
      const { db, calls } = recordingDb(
        (sql) => (sql.startsWith("select id, from_id") ? [edge] : undefined),
        (sql) => (sql.startsWith("update life_edges set archived_at = now()") ? [{ ...edge, archived_at: new Date() }] : undefined)
      );
      const result = await archiveEdge(db, "life_edge_1", "wrong link");
      expect(result.unchanged).toBe(false);
      expect(calls[0]!.params).toEqual(["wrong link"]);
    });
  });

  describe("edges", () => {
    it("rejects a supersedes edge inside one version chain (cycle)", async () => {
      const { db, calls } = recordingDb(
        (sql) => (sql.startsWith("select id, archived_at from life_events where id = any") ? [{ id: "life_evt_v1", archived_at: null }, { id: "life_evt_v2", archived_at: null }] : undefined),
        (sql) =>
          sql.includes("with recursive walk")
            ? [
                { start_id: "life_evt_v2", id: "life_evt_v2", pos: 0, is_head: true },
                { start_id: "life_evt_v2", id: "life_evt_v1", pos: -1, is_head: false }
              ]
            : undefined,
        (sql) =>
          sql.startsWith("select id, title, type, confidence")
            ? [
                { id: "life_evt_v1", title: "v1", type: "decision", confidence: "agent_inferred", occurred_at: new Date(), created_at: new Date(), archived_at: null },
                { id: "life_evt_v2", title: "v2", type: "decision", confidence: "agent_inferred", occurred_at: new Date(), created_at: new Date(), archived_at: null }
              ]
            : undefined
      );
      // v1 -> supersedes -> v2 would close the loop v2 -> v1.
      await expect(addEdge(db, { fromId: "life_evt_v1", toId: "life_evt_v2", relation: "supersedes" }, who)).rejects.toBeInstanceOf(ArchiveConflictError);
      expect(calls.some((call) => call.sql.startsWith("insert into life_edges"))).toBe(false);
    });

    it("adds an edge stamped with the actor and inherits on a supersedes edge", async () => {
      const { db, calls } = recordingDb(
        (sql) => (sql.startsWith("select id, archived_at from life_events where id = any") ? [{ id: "a", archived_at: null }, { id: "b", archived_at: null }] : undefined),
        (sql) => (sql.includes("with recursive walk") ? [{ start_id: "b", id: "b", pos: 0, is_head: true }] : undefined),
        (sql) => (sql.startsWith("select id, title, type, confidence") ? [{ id: "b", title: "b", type: "event", confidence: "agent_inferred", occurred_at: new Date(), created_at: new Date(), archived_at: null }] : undefined),
        captureHandlers[2]!
      );
      const result = await addEdge(db, { fromId: "a", toId: "b", relation: "supersedes" }, who);
      expect(result.unchanged).toBe(false);
      const insert = calls.find((call) => call.sql.startsWith("insert into life_edges"))!;
      expect(insert.params[5]).toBe("dashboard:auth0|owner");
      expect(insert.params[6]).toBe("auth0|owner");
      expect(calls.some((call) => call.sql.startsWith("insert into life_sources"))).toBe(true);
    });
  });

  describe("merge", () => {
    it("adds duplicate_of, copies sources and links, re-creates edges, then archives each loser", async () => {
      const heads: Handler = (sql, params) =>
        sql.includes("superseded_by") && sql.includes("from life_events e where e.id = $1") ? [eventRow({ id: params[0] })] : undefined;
      const loserEdges: Handler = (sql, params) =>
        sql.startsWith("select id, from_id, to_id, relation, created_at") && sql.includes("from_id = any($1::text[]) or to_id = any($1::text[])")
          ? (params[0] as string[]).includes("life_evt_l1")
            ? [
                { id: "e_dup", from_id: "life_evt_l1", to_id: "life_evt_w", relation: "duplicate_of", created_at: new Date(), metadata: {}, created_by_profile: null, created_by: null, archived_at: null },
                { id: "e_out", from_id: "life_evt_l1", to_id: "life_evt_x", relation: "relates_to", created_at: new Date(), metadata: {}, created_by_profile: null, created_by: null, archived_at: null },
                { id: "e_in", from_id: "life_evt_y", to_id: "life_evt_l1", relation: "blocks", created_at: new Date(), metadata: {}, created_by_profile: null, created_by: null, archived_at: null },
                { id: "e_sup", from_id: "life_evt_l1", to_id: "life_evt_old", relation: "supersedes", created_at: new Date(), metadata: {}, created_by_profile: null, created_by: null, archived_at: null }
              ]
            : []
          : undefined;
      const { db, calls } = recordingDb(heads, loserEdges, captureHandlers[2]!);
      const result = await mergeEvents(db, { winnerId: "life_evt_w", loserIds: ["life_evt_l1"] }, who);
      expect(result.losers[0]).toMatchObject({ loserId: "life_evt_l1", recreatedEdges: 2 });
      const sql = statementsOf(calls);
      const order = [
        sql.findIndex((text) => text.startsWith("insert into life_edges")),
        sql.findIndex((text) => text.startsWith("insert into life_sources")),
        sql.findIndex((text) => text.startsWith("insert into life_event_entities")),
        sql.findIndex((text) => text.startsWith("update life_events set archived_at = now()")),
        sql.findIndex((text) => text.startsWith("delete from life_embeddings"))
      ];
      expect(order.every((index) => index >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      const edgeInserts = calls.filter((call) => call.sql.startsWith("insert into life_edges")).map((call) => call.params.slice(1, 4));
      expect(edgeInserts).toEqual([
        ["life_evt_l1", "life_evt_w", "duplicate_of"],
        ["life_evt_w", "life_evt_x", "relates_to"],
        ["life_evt_y", "life_evt_w", "blocks"]
      ]);
      const sources = calls.find((call) => call.sql.startsWith("insert into life_sources"))!;
      expect(sources.sql).toContain("w.sha256 is not distinct from s.sha256");
      expect(sources.params).toEqual(["life_evt_w", "life_evt_l1"]);
    });

    it("refuses a winner among the losers and non-head ids", async () => {
      await expect(mergeEvents(recordingDb().db, { winnerId: "a", loserIds: ["a"] }, who)).rejects.toThrow(/winner/);
      const { db } = recordingDb((sql) => (sql.includes("superseded_by") ? [eventRow({ superseded_by: "z" })] : undefined));
      await expect(mergeEvents(db, { winnerId: "a", loserIds: ["b"] }, who)).rejects.toBeInstanceOf(ArchiveConflictError);
    });
  });

  describe("entity merge", () => {
    it("rejects a merge that would create a cycle", async () => {
      // B was merged into A earlier; merging A into B would loop.
      const { db, calls } = recordingDb(
        (sql, params) => (sql.startsWith("select id, name from life_entities") ? [{ id: params[0], name: String(params[0]).toUpperCase() }] : undefined),
        (sql) => (sql.includes("canon as") ? [{ start_id: "life_ent_b", canonical_id: "life_ent_a" }] : undefined)
      );
      const error = await mergeEntities(db, { intoId: "life_ent_b", fromIds: ["life_ent_a"] }, who).catch((caught) => caught);
      expect(error).toBeInstanceOf(ArchiveConflictError);
      expect(calls.some((call) => call.sql.startsWith("insert into life_entity_merges"))).toBe(false);
    });

    it("rejects an already merged entity", async () => {
      const { db } = recordingDb(
        (sql, params) => (sql.startsWith("select id, name from life_entities") ? [{ id: params[0], name: "n" }] : undefined),
        (sql) => (sql.startsWith("select into_entity_id from life_entity_merges") ? [{ into_entity_id: "life_ent_c" }] : undefined)
      );
      await expect(mergeEntities(db, { intoId: "life_ent_a", fromIds: ["life_ent_b"] }, who)).rejects.toThrow(/already merged/);
    });

    it("writes the redirect to the canonical target and the from name as an alias", async () => {
      const { db, calls } = recordingDb(
        (sql, params) => (sql.startsWith("select id, name from life_entities") ? [{ id: params[0], name: params[0] === "life_ent_b" ? "Hermes Agent" : "Hermes" }] : undefined),
        (sql) => (sql.includes("canon as") ? [{ start_id: "life_ent_a2", canonical_id: "life_ent_a" }] : undefined)
      );
      const result = await mergeEntities(db, { intoId: "life_ent_a2", fromIds: ["life_ent_b"] }, who);
      expect(result.intoId).toBe("life_ent_a");
      const merge = calls.find((call) => call.sql.startsWith("insert into life_entity_merges"))!;
      expect(merge.params).toEqual(["life_ent_b", "life_ent_a", "auth0|owner"]);
      const alias = calls.find((call) => call.sql.startsWith("insert into life_entity_aliases"))!;
      expect(alias.params.slice(1)).toEqual(["life_ent_a", "Hermes Agent"]);
    });
  });

  describe("core memory revert", () => {
    it("appends a new slot row with the old content", async () => {
      const { db, calls } = recordingDb(
        (sql) => (sql.startsWith("select id, slot, content from life_core_memory") ? [{ id: "life_core_old", slot: "identity", content: "Kay, Seoul" }] : undefined),
        (sql, params) =>
          sql.startsWith("insert into life_core_memory")
            ? [{ id: params[0], slot: params[1], content: params[2], created_by_profile: params[3], metadata: JSON.parse(String(params[4])), created_at: new Date() }]
            : undefined
      );
      const result = await revertCoreMemory(db, { slot: "identity", toId: "life_core_old" }, who);
      expect(result.scope).toBe("profile");
      const insert = calls.find((call) => call.sql.startsWith("insert into life_core_memory"))!;
      expect(insert.params.slice(1, 4)).toEqual(["identity", "Kay, Seoul", "dashboard:auth0|owner"]);
      expect(calls.some((call) => /^\s*update/i.test(call.sql))).toBe(false);
    });

    it("404s a history row of another slot", async () => {
      await expect(revertCoreMemory(recordingDb().db, { slot: "notes", toId: "x" }, who)).rejects.toBeInstanceOf(ArchiveNotFoundError);
    });
  });

  describe("withAudit atomicity", () => {
    const req = { method: "POST", path: "/api/v1/admin/events/e/archive" } as express.Request;
    const res = {
      locals: { hermesClient: { subject: "auth0|owner", keyId: "k", scopes: [] } },
      getHeader: (name: string) => (name.toLowerCase() === "x-hermes-request-id" ? "req-9" : undefined)
    } as unknown as express.Response;

    it("runs the action and the audit insert on the same transaction client, audit last", async () => {
      mocks.transactionQuery.mockImplementation(async (sql: string) => {
        if (sql.startsWith("select id, archived_at")) return { rows: [{ id: "e", archived_at: null }], rowCount: 1 };
        if (sql.startsWith("update life_events")) return { rows: [{ archived_at: new Date() }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      });
      await withAudit(req, res, "event.archive", (db) => archiveEvent(db, "e", "r"));
      const sql = mocks.transactionQuery.mock.calls.map((call) => String(call[0]));
      expect(sql[0]).toContain("set_config('life_archive.actor'");
      expect(sql.some((text) => text.startsWith("update life_events set archived_at"))).toBe(true);
      expect(sql.at(-1)).toContain("insert into life_audit_log");
      expect(mocks.query).not.toHaveBeenCalled();
      expect(mocks.log).toEqual(["begin", "commit"]);
    });

    it("rolls back the upload's event and source rows when the audit insert is rejected", async () => {
      mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("insert into life_audit_log")) throw new Error("audit insert rejected");
        if (sql.startsWith("insert into life_events")) {
          return { rows: [eventRow({ id: params[0], title: params[4], confidence: "imported", metadata: JSON.parse(String(params[12])) })], rowCount: 1 };
        }
        return { rows: [], rowCount: 1 };
      });
      const prepared = { sha256: "a".repeat(64), byteSize: 3, mime: "text/plain", filename: "a.txt", storageKey: `sha256/aa/${"a".repeat(64)}`, stored: "stored" as const };
      await expect(
        withAudit(req, res, "file.upload", (db) => persistBlobRows(db, prepared, { newEvent: { title: "Upload" }, createdByProfile: "life-archive-dashboard" }, ctx))
      ).rejects.toThrow("audit insert rejected");
      const sql = mocks.transactionQuery.mock.calls.map((call) => String(call[0]));
      expect(sql.some((text) => text.startsWith("insert into life_events"))).toBe(true);
      expect(sql.some((text) => text.startsWith("insert into life_sources"))).toBe(true);
      expect(mocks.log).toEqual(["begin", "rollback"]);
    });
  });

  it("source scan: adminActions.ts never deletes events and updates life_events only in archived_at", async () => {
    const source = await readFile(new URL("../../src/remote/adminActions.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/delete\s+from\s+life_events\b/i);
    expect(source).not.toMatch(/delete\s+from\s+life_edges\b/i);
    const updates = [...source.matchAll(/update\s+(life_events|life_edges)\s+set\s+([a-z_]+)/gi)];
    expect(updates.length).toBeGreaterThan(0);
    for (const match of updates) expect(match[2]).toBe("archived_at");
    expect(source).not.toMatch(/update\s+life_(sources|entities|event_entities|core_memory|project_snapshots|audit_log)/i);
  });
});
