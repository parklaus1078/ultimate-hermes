// Dashboard write actions and the purge against an in-memory PGlite database with all migrations
// applied. Actions run as hermes_runtime inside withAudit (actor set), so the 0016 grants, the
// archive audit trigger and the append-only rule are exercised for real; the purge runs as the
// owner role.
import { readdir, readFile } from "node:fs/promises";
import type express from "express";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

vi.mock("../../src/db/client.js", () => {
  const run = async (target: { query: PGlite["query"] }, text: string, params: unknown[] = []) => {
    const result = await target.query<Row>(text, params);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  return {
    requiredSchemaMigration: "0016_dashboard_write.sql",
    query: (text: string, params?: unknown[]) => run(holder.db, text, params),
    withTransaction: (fn: (client: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) =>
      holder.db.transaction((tx) => fn({ query: (text: string, params?: unknown[]) => run(tx, text, params) }))
  };
});

import {
  addEdge,
  archiveEdge,
  archiveEvent,
  confirmEvent,
  editEvent,
  listAuditLog,
  mergeEntities,
  mergeEvents,
  nearDuplicatePairs,
  restoreEvent,
  revertCoreMemory
} from "../../src/remote/adminActions.js";
import { withAudit } from "../../src/remote/audit.js";
import { blobAccess } from "../../src/remote/blobs.js";
import type { ToolContext } from "../../src/remote/context.js";
import { CoreMemoryRepository } from "../../src/remote/coreMemory.js";
import type { Queryable } from "../../src/remote/db-types.js";
import { resetLifeEmbeddingProvider } from "../../src/remote/embeddingPipeline.js";
import { LifeArchiveRepository, resetRecallCaches } from "../../src/remote/lifeArchive.js";
import { runPurge, type PurgeConnection } from "../../src/remote/purge.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };
const ctx: ToolContext = {
  principal: { subject: "auth0|owner", clientId: "dashboard-spa", requestId: "req-p12", scopes: ["memory:read", "memory:write", "memory:admin"] }
};
const who = { actor: "auth0|owner", ctx };
const db: Queryable = {
  query: async (text, params) => {
    const result = await holder.db.query<Row>(text, params ?? []);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  }
};

function audited<T>(action: string, fn: (tx: Queryable) => Promise<T>): Promise<T> {
  const req = { method: "POST", path: `/api/v1/admin/${action}` } as express.Request;
  const res = {
    locals: { hermesClient: { subject: "auth0|owner", keyId: "k", scopes: [] } },
    getHeader: (name: string) => (name.toLowerCase() === "x-hermes-request-id" ? "req-p12" : undefined)
  } as unknown as express.Response;
  return withAudit(req, res, action, (tx) => fn(tx));
}

type Captured = { event: { id: string } };
const capture = async (args: Record<string, unknown>) => ((await remoteTools.capture_event(args, ctx)) as Captured).event.id;

describe.sequential("admin actions on PGlite (hermes_runtime)", () => {
  beforeAll(async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    resetLifeEmbeddingProvider();
    resetRecallCaches();
    const pg = await PGlite.create({ extensions: { vector, pg_trgm } });
    holder.db = pg;
    for (const role of ["anon", "authenticated", "service_role"]) await pg.exec(`create role ${role} nologin`);
    await pg.exec("create table schema_migrations (id text primary key, applied_at timestamptz not null default now())");
    const dir = new URL("../../src/db/migrations/", import.meta.url);
    for (const file of (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort()) {
      await pg.exec(await readFile(new URL(file, dir), "utf8"));
      await pg.query("insert into schema_migrations (id) values ($1)", [file]);
    }
    await pg.exec("set role hermes_runtime");
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    await holder.db.close();
  });

  it("refuses an archived_at update without an actor (runtime role)", async () => {
    const id = await capture({ type: "event", title: "No actor", project: "P12" });
    await expect(db.query("update life_events set archived_at = now() where id = $1", [id])).rejects.toThrow(/life_archive\.actor must be set/);
    await expect(db.query("update life_events set title = 'x' where id = $1", [id])).rejects.toThrow(/permission denied/);
  });

  it("edits by writing a new version; the old row is untouched and both rows are audited", async () => {
    const id = await capture({ type: "decision", title: "Stack v1", body: "Old body", project: "P12", idempotencyKey: "p12-edit-key-1" });
    await db.query("insert into life_sources (id, event_id, kind, source_uri) values ('src_p12_1', $1, 'url', 'https://example.com/a')", [id]);
    const result = await audited("event.edit", (tx) => editEvent(tx, id, { title: "Stack v2", body: "New body" }, who));
    const newId = result.event!.id;
    const rows = (await db.query("select id, title, body, idempotency_key, archived_at from life_events where id = any($1::text[]) order by created_at", [[id, newId]])).rows;
    expect(rows.find((row) => row.id === id)).toMatchObject({ title: "Stack v1", body: "Old body", idempotency_key: "p12-edit-key-1", archived_at: null });
    expect(rows.find((row) => row.id === newId)).toMatchObject({ title: "Stack v2", body: "New body", idempotency_key: null });
    const edge = (await db.query("select from_id, to_id, created_by from life_edges where relation = 'supersedes' and to_id = $1", [id])).rows[0];
    expect(edge).toMatchObject({ from_id: newId, created_by: "auth0|owner" });
    const sources = (await db.query("select source_uri from life_sources where event_id = $1", [newId])).rows;
    expect(sources).toEqual([{ source_uri: "https://example.com/a" }]);
    const audit = (await db.query("select profile, action, request_id from life_audit_log where action = 'event.edit'")).rows;
    expect(audit).toEqual([{ profile: "auth0|owner", action: "event.edit", request_id: "req-p12" }]);
    // Editing the old version now conflicts and names the head.
    await expect(audited("event.edit", (tx) => editEvent(tx, id, { title: "again" }, who))).rejects.toThrow(newId);
    expect((await db.query("select count(*)::int as n from life_audit_log where action = 'event.edit'")).rows[0]!.n).toBe(1);
  });

  it("confirms with a new human_confirmed version and is a no-op the second time", async () => {
    const id = await capture({ type: "decision", title: "Confirm me", project: "P12" });
    const first = await audited("event.confirm", (tx) => confirmEvent(tx, id, who));
    expect(first.unchanged).toBe(false);
    const confirmed = (await db.query("select confidence from life_events where id = $1", [first.event!.id])).rows[0];
    expect(confirmed).toEqual({ confidence: "human_confirmed" });
    const second = await audited("event.confirm", (tx) => confirmEvent(tx, first.event!.id, who));
    expect(second.unchanged).toBe(true);
  });

  it("archives and restores through the trigger (reason and actor in the audit rows)", async () => {
    const id = await capture({ type: "event", title: "Archive me", project: "P12" });
    const archived = await audited("event.archive", (tx) => archiveEvent(tx, id, "wrong capture"));
    expect(archived.unchanged).toBe(false);
    const rows = (await db.query("select profile, action, input, request_id from life_audit_log where target_id = $1 order by created_at, action", [id])).rows;
    const trigger = rows.find((row) => (row.input as Row).reason === "wrong capture" && !(row.input as Row).route);
    expect(trigger).toMatchObject({ profile: "auth0|owner", action: "event.archive", request_id: "req-p12" });
    expect((await audited("event.archive", (tx) => archiveEvent(tx, id))).unchanged).toBe(true);
    const restored = await audited("event.restore", (tx) => restoreEvent(tx, id));
    expect(restored.unchanged).toBe(false);
    expect((await db.query("select archived_at from life_events where id = $1", [id])).rows[0]).toEqual({ archived_at: null });
    expect((await db.query("select count(*)::int as n from life_audit_log where target_id = $1 and action = 'event.restore'", [id])).rows[0]!.n).toBe(1); // the trigger row (this helper sets no request-level target)
  });

  it("refuses to supersede an archived event, so its blob stays unreachable", async () => {
    const id = await capture({ type: "event", title: "Archived with a file", project: "P12" });
    const sha = "a1".repeat(32);
    await holder.db.exec("reset role");
    await holder.db.query("insert into life_blobs (sha256, storage_key, byte_size, mime_type) values ($1, $2, 3, 'text/plain')", [sha, `sha256/a1/${sha}`]);
    await holder.db.query("insert into life_sources (id, event_id, kind, source_uri, sha256) values ('src_p12_archived_blob', $1, 'file', 'blob:x', $2)", [id, sha]);
    await holder.db.exec("set role hermes_runtime");
    await audited("event.archive", (tx) => archiveEvent(tx, id, "bad file"));
    expect((await blobAccess(db, sha))?.activeOwner).toBe(false);
    await expect(remoteTools.capture_event({ type: "event", title: "Revive it", supersedes: id }, ctx)).rejects.toThrow(/is archived\. Restore it first/);
    await expect(
      remoteTools.capture_event({ type: "event", title: "Revive via relation", relates_to: [{ id, relation: "supersedes" }] }, ctx)
    ).rejects.toThrow(/is archived/);
    expect((await blobAccess(db, sha))?.activeOwner).toBe(false);
    expect((await db.query("select count(*)::int as n from life_sources where sha256 = $1", [sha])).rows[0]!.n).toBe(1);
  });

  it("adds and archives edges; refuses a supersedes cycle", async () => {
    const a = await capture({ type: "event", title: "Edge A", project: "P12" });
    const b = await capture({ type: "event", title: "Edge B", project: "P12" });
    const added = await audited("edge.add", (tx) => addEdge(tx, { fromId: a, toId: b, relation: "blocks" }, who));
    expect(added.edge).toMatchObject({ fromId: a, toId: b, relation: "blocks", createdBy: "auth0|owner" });
    const again = await audited("edge.add", (tx) => addEdge(tx, { fromId: a, toId: b, relation: "blocks" }, who));
    expect(again.unchanged).toBe(true);
    const removed = await audited("edge.archive", (tx) => archiveEdge(tx, added.edge!.id, "not blocking"));
    expect(removed.unchanged).toBe(false);
    expect((await db.query("select count(*)::int as n from life_audit_log where action = 'edge.archive' and target_id = $1", [added.edge!.id])).rows[0]!.n).toBe(1);

    await audited("edge.add", (tx) => addEdge(tx, { fromId: b, toId: a, relation: "supersedes" }, who));
    await expect(audited("edge.add", (tx) => addEdge(tx, { fromId: a, toId: b, relation: "supersedes" }, who))).rejects.toThrow(/cycle/);
    // b already supersedes a: a second predecessor would fork the chain.
    const c = await capture({ type: "event", title: "Edge C", project: "P12" });
    await expect(audited("edge.add", (tx) => addEdge(tx, { fromId: b, toId: c, relation: "supersedes" }, who))).rejects.toThrow(/already supersedes/);
  });

  it("refuses a supersedes edge from a version that was already superseded (evidence must reach the head)", async () => {
    const a = await capture({ type: "event", title: "Non-head A", project: "P12h" });
    const b = ((await remoteTools.capture_event({ type: "event", title: "Non-head B", project: "P12h", supersedes: a }, ctx)) as Captured).event.id;
    const c = await capture({ type: "event", title: "Non-head C standalone", project: "P12h" });
    await db.query("insert into life_sources (id, event_id, kind, source_uri) values ('src_p12_nonhead', $1, 'url', 'https://example.com/c')", [c]);
    await expect(audited("edge.add", (tx) => addEdge(tx, { fromId: a, toId: c, relation: "supersedes" }, who))).rejects.toThrow(/already superseded by/);
    expect((await db.query("select count(*)::int as n from life_edges where from_id = $1 and to_id = $2", [a, c])).rows[0]!.n).toBe(0);
    expect((await db.query("select count(*)::int as n from life_sources where event_id = $1", [a])).rows[0]!.n).toBe(0);
    expect(b).not.toBe(a);
  });

  it("an archive reason with NUL is digested, not handed to set_config", async () => {
    const id = await capture({ type: "event", title: "NUL reason", project: "P12n" });
    const result = await audited("event.archive", (tx) => archiveEvent(tx, id, "bad\u0000reason"));
    expect(result.unchanged).toBe(false);
    const row = (await db.query("select input->>'reason' as reason from life_audit_log where action = 'event.archive' and target_id = $1 and input ? 'reason' order by created_at desc limit 1", [id])).rows[0];
    expect(String(row?.reason ?? "")).toMatch(/^\[digest chars=/);
    await audited("event.restore", (tx) => restoreEvent(tx, id));
  });

  it("a merge copies a 'project' entity link only when the winner keeps that project", async () => {
    const winner = await capture({ type: "research", title: "Project merge winner", project: "Alpha" });
    const loser = await capture({ type: "research", title: "Project merge loser", project: "Beta", entities: [{ name: "Gamma", type: "tool" }] });
    await audited("event.merge", (tx) => mergeEvents(tx, { winnerId: winner, loserIds: [loser] }, who, { embedLegalSensitive: false }));
    const links = (
      await db.query(
        "select en.name, ee.relation from life_event_entities ee join life_entities en on en.id = ee.entity_id where ee.event_id = $1 order by en.name",
        [winner]
      )
    ).rows;
    expect(links).toEqual([
      { name: "Alpha", relation: "project" },
      { name: "Gamma", relation: "related" }
    ]);
  });

  it("merges duplicate events: duplicate_of edge, copied sources, re-created edges, archived loser", async () => {
    const winner = await capture({ type: "research", title: "Merge winner", project: "P12" });
    const loser = await capture({ type: "research", title: "Merge loser", project: "P12", onDuplicate: "allow" });
    const other = await capture({ type: "event", title: "Merge neighbour", project: "P12" });
    await db.query("insert into life_sources (id, event_id, kind, source_uri) values ('src_p12_loser', $1, 'url', 'https://example.com/loser')", [loser]);
    await audited("edge.add", (tx) => addEdge(tx, { fromId: other, toId: loser, relation: "references" }, who));
    const result = await audited("event.merge", (tx) => mergeEvents(tx, { winnerId: winner, loserIds: [loser] }, who));
    expect(result.losers[0]).toMatchObject({ copiedSources: 1, recreatedEdges: 1 });
    expect((await db.query("select archived_at is not null as archived from life_events where id = $1", [loser])).rows[0]).toEqual({ archived: true });
    expect((await db.query("select 1 from life_edges where from_id = $1 and to_id = $2 and relation = 'duplicate_of'", [loser, winner])).rows).toHaveLength(1);
    expect((await db.query("select 1 from life_edges where from_id = $1 and to_id = $2 and relation = 'references'", [other, winner])).rows).toHaveLength(1);
    expect((await db.query("select source_uri from life_sources where event_id = $1", [winner])).rows).toEqual([{ source_uri: "https://example.com/loser" }]);
  });

  it("drops blob_text vectors when a merge or a supersedes edge gives a blob a legal_sensitive owner", async () => {
    const vec = `[${Array.from({ length: 1536 }, () => "0.1").join(",")}]`;
    const noLegal = { embedLegalSensitive: false };
    const seedBlob = async (eventId: string, sha: string, tag: string) => {
      await holder.db.exec("reset role");
      await holder.db.query("insert into life_blobs (sha256, storage_key, byte_size, mime_type) values ($1, $2, 3, 'text/plain')", [sha, `sha256/${sha.slice(0, 2)}/${sha}`]);
      await holder.db.query("insert into life_sources (id, event_id, kind, source_uri, sha256) values ($1, $2, 'file', $3, $4)", [`src_${tag}`, eventId, `blob:${tag}`, sha]);
      await holder.db.query(
        "insert into life_embeddings (id, hermes_object_type, hermes_object_id, embedding_model, embedding, content_hash, sensitivity) values ($1, 'blob_text', $2, 'm', $3, 'h', 'personal')",
        [`emb_${tag}`, sha, vec]
      );
      await holder.db.exec("set role hermes_runtime");
    };
    const blobVectors = async (sha: string) => (await db.query("select count(*)::int as n from life_embeddings where hermes_object_type = 'blob_text' and hermes_object_id = $1", [sha])).rows[0]!.n;

    const winner = await capture({ type: "research", title: "Legal merge winner", project: "P12", sensitivity: "legal_sensitive" });
    const loser = await capture({ type: "research", title: "Personal merge loser", project: "P12", onDuplicate: "allow" });
    const mergeSha = "d".repeat(64);
    await seedBlob(loser, mergeSha, "p12_merge_legal");
    expect(await blobVectors(mergeSha)).toBe(1);
    await audited("event.merge", (tx) => mergeEvents(tx, { winnerId: winner, loserIds: [loser] }, who, noLegal));
    expect(await blobVectors(mergeSha)).toBe(0);

    const head = await capture({ type: "decision", title: "Legal successor", project: "P12", sensitivity: "legal_sensitive" });
    const predecessor = await capture({ type: "decision", title: "Personal predecessor", project: "P12" });
    const edgeSha = "e".repeat(64);
    await seedBlob(predecessor, edgeSha, "p12_edge_legal");
    expect(await blobVectors(edgeSha)).toBe(1);
    await audited("edge.add", (tx) => addEdge(tx, { fromId: head, toId: predecessor, relation: "supersedes" }, who, noLegal));
    expect(await blobVectors(edgeSha)).toBe(0);
  });

  it("merges entities with a redirect and an alias, and refuses the reverse merge", async () => {
    await capture({ type: "event", title: "Entity one", entities: [{ name: "Hermes Agent", type: "tool" }] });
    await capture({ type: "event", title: "Entity two", entities: [{ name: "Hermes CLI", type: "tool" }] });
    const ids = Object.fromEntries((await db.query("select name, id from life_entities where name in ('Hermes Agent', 'Hermes CLI')")).rows.map((row) => [row.name, row.id]));
    const merged = await audited("entity.merge", (tx) => mergeEntities(tx, { intoId: String(ids["Hermes Agent"]), fromIds: [String(ids["Hermes CLI"])] }, who));
    expect(merged.merged[0]).toMatchObject({ aliasAdded: true });
    expect((await db.query("select alias from life_entity_aliases where entity_id = $1", [ids["Hermes Agent"]])).rows).toEqual([{ alias: "Hermes CLI" }]);
    await expect(audited("entity.merge", (tx) => mergeEntities(tx, { intoId: String(ids["Hermes CLI"]), fromIds: [String(ids["Hermes Agent"])] }, who))).rejects.toThrow(/cycle|merge target/);
  });

  it("reverts core memory by appending a copy of the old row", async () => {
    const repo = new CoreMemoryRepository();
    const first = await audited("core_memory.update", (tx) => repo.setSlot(tx, "identity", "First identity", { auth: null }));
    await audited("core_memory.update", (tx) => repo.setSlot(tx, "identity", "Second identity", { auth: null }));
    await audited("core_memory.revert", (tx) => revertCoreMemory(tx, { slot: "identity", toId: first.id }, who));
    const profile = await repo.getProfile();
    expect(profile.identity?.content).toBe("First identity");
    expect((await repo.slotHistory("identity")).length).toBe(3);
  });

  it("lists the audit log newest first with a working cursor and filters", async () => {
    const page1 = await listAuditLog(db, { limit: 3 });
    expect(page1.entries).toHaveLength(3);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await listAuditLog(db, { limit: 3, cursor: page1.nextCursor! });
    const ids = [...page1.entries, ...page2.entries].map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    const merges = await listAuditLog(db, { limit: 50, action: "event.merge" });
    expect(merges.entries.every((entry) => entry.action === "event.merge")).toBe(true);
    expect(merges.entries.length).toBeGreaterThan(0);
  });

  it("runs the near-duplicate pair SQL", async () => {
    expect(await nearDuplicatePairs(db, "text-embedding-3-small", 0.9)).toEqual([]);
  });

  it("purges an event chain as the owner, refuses the runtime role, and audits the purge", async () => {
    const v1 = await capture({ type: "decision", title: "Secret v1", body: "token-like text", project: "P12" });
    const v2 = (await audited("event.edit", (tx) => editEvent(tx, v1, { body: "still secret" }, who))).event!.id;
    const sha = "c".repeat(64);
    await holder.db.exec("reset role");
    await holder.db.query("insert into life_blobs (sha256, storage_key, byte_size, mime_type) values ($1, $2, 3, 'text/plain')", [sha, `sha256/cc/${sha}`]);
    await holder.db.query("insert into life_sources (id, event_id, kind, source_uri, sha256) values ('src_p12_blob', $1, 'file', 'blob:x', $2)", [v1, sha]);
    await holder.db.query("insert into life_blob_texts (id, sha256, extractor, status) values ('btx_p12', $1, 'pending', 'pending')", [sha]);
    await holder.db.query("insert into life_recall_hits (id, query, event_id, match_kind, score) values ('hit_p12', 'q', $1, 'keyword', 1)", [v2]);

    const connection: PurgeConnection = { query: db.query, end: async () => {} };
    const env = { HERMES_MIGRATION_DATABASE_URL: "postgres://owner@localhost/db", HERMES_RUNTIME_DATABASE_URL: "postgres://runtime@localhost/db" };
    const deleted: string[] = [];
    await holder.db.exec("set role hermes_runtime");
    await expect(runPurge({ eventId: v2, confirm: v2, wholeChain: true }, { env, connect: async () => connection, deleteObject: async () => "deleted" })).rejects.toThrow(/hermes_runtime/);
    await holder.db.exec("reset role");
    const result = await runPurge(
      { eventId: v2, confirm: v2, wholeChain: true },
      { env, connect: async () => connection, deleteObject: async (key) => (deleted.push(key), "deleted") }
    );
    expect(result.eventIds.sort()).toEqual([v1, v2].sort());
    expect(result.orphanedBlobs).toEqual([{ sha256: sha, storageKey: `sha256/cc/${sha}` }]);
    expect(deleted).toEqual([`sha256/cc/${sha}`]);
    for (const [table, column] of [["life_events", "id"], ["life_sources", "event_id"], ["life_recall_hits", "event_id"]] as const) {
      expect((await holder.db.query(`select 1 from ${table} where ${column} = any($1::text[])`, [[v1, v2]])).rows, table).toHaveLength(0);
    }
    expect((await holder.db.query("select 1 from life_blobs where sha256 = $1", [sha])).rows).toHaveLength(0);
    expect((await holder.db.query("select 1 from life_edges where from_id = any($1::text[]) or to_id = any($1::text[])", [[v1, v2]])).rows).toHaveLength(0);
    const audit = (await holder.db.query<Row>("select profile, output from life_audit_log where action = 'event.purge'")).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0]!.profile).toBe("owner:purge");
    expect(JSON.stringify(audit[0]!.output)).not.toContain("secret");
    await holder.db.exec("set role hermes_runtime");
  });

  it("refuses a single-event purge in the middle of a chain; purging the head re-exposes its predecessor", async () => {
    const v1 = await capture({ type: "decision", title: "Chain v1", project: "P12" });
    const v2 = (await audited("event.edit", (tx) => editEvent(tx, v1, { title: "Chain v2" }, who))).event!.id;
    const v3 = (await audited("event.edit", (tx) => editEvent(tx, v2, { title: "Chain v3" }, who))).event!.id;
    const connection: PurgeConnection = { query: db.query, end: async () => {} };
    const env = { HERMES_MIGRATION_DATABASE_URL: "postgres://owner@localhost/db" };
    await holder.db.exec("reset role");
    await expect(runPurge({ eventId: v2, confirm: v2 }, { env, connect: async () => connection, deleteObject: async () => "deleted" })).rejects.toThrow(/--whole-chain/);
    expect((await holder.db.query("select 1 from life_events where id = $1", [v2])).rows).toHaveLength(1);
    const result = await runPurge({ eventId: v3, confirm: v3 }, { env, connect: async () => connection, deleteObject: async () => "deleted" });
    expect(result.eventIds).toEqual([v3]);
    expect((await holder.db.query("select 1 from life_edges where relation = 'supersedes' and from_id = $1 and to_id = $2 and archived_at is null", [v2, v1])).rows).toHaveLength(1);
    expect((await holder.db.query("select 1 from life_edges where to_id = $1 and archived_at is null", [v2])).rows).toHaveLength(0);
    await holder.db.exec("set role hermes_runtime");
  });

  it("keeps working recall after the writes", async () => {
    const results = await new LifeArchiveRepository().recall("Stack v2", { limit: 5, sessionId: "eval:p12" });
    expect(results.map((item) => item.event.title)).toContain("Stack v2");
  });
});
