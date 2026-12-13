// The dashboard's admin read SQL (src/remote/adminQueries.ts) against an in-memory PGlite
// database with all migrations applied, executed as the hermes_runtime role.
import { readdir, readFile } from "node:fs/promises";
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
    requiredSchemaMigration: "0015_audit_log.sql",
    query: (text: string, params?: unknown[]) => run(holder.db, text, params),
    withTransaction: (fn: (client: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) =>
      holder.db.transaction((tx) => fn({ query: (text: string, params?: unknown[]) => run(tx, text, params) }))
  };
});

import { loadConfig } from "../../src/config/env.js";
import {
  adminFacets,
  adminGraph,
  adminHealth,
  eventEmbeddingState,
  eventFilterOptions,
  listAdminEvents,
  searchEntities
} from "../../src/remote/adminQueries.js";
import type { ToolContext } from "../../src/remote/context.js";
import type { Queryable } from "../../src/remote/db-types.js";
import { resetLifeEmbeddingProvider } from "../../src/remote/embeddingPipeline.js";
import { LifeArchiveRepository, resetRecallCaches } from "../../src/remote/lifeArchive.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };
const writer: ToolContext = {
  principal: { subject: "auth0|owner", clientId: "claude", requestId: "req-1", scopes: ["memory:read", "memory:write"] }
};
const db: Queryable = {
  query: async (text, params) => {
    const result = await holder.db.query<Row>(text, params ?? []);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  }
};

type Captured = { event: { id: string } };

const baseFilters = { archived: "exclude" as const, history: false };

describe.sequential("admin read SQL on PGlite", () => {
  const ids: Record<string, string> = {};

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
    // Owner-side seed rows the runtime role cannot write (an archived event, recall hits, a job).
    await pg.exec("set role hermes_runtime");

    const capture = async (args: Record<string, unknown>) => ((await remoteTools.capture_event(args, writer)) as Captured).event.id;
    ids.ticket = await capture({ type: "ticket", title: "ENG-9 Dashboard", project: "Hermes", occurredAt: "2026-12-01T09:00:00Z", confidence: "imported" });
    ids.v1 = await capture({ type: "decision", title: "Stack v1", project: "Hermes", occurredAt: "2026-12-02T09:00:00Z" });
    ids.v2 = await capture({ type: "decision", title: "Stack v2", project: "Hermes", occurredAt: "2026-12-03T09:00:00Z", supersedes: ids.v1, relates_to: [{ id: ids.ticket, relation: "part_of" }] });
    ids.other = await capture({ type: "research", title: "Unrelated note", project: "Elsewhere", occurredAt: "2026-11-15T09:00:00Z", entities: [{ name: "Alpha Corp", type: "organization", aliases: ["AC"] }] });
    const checkpoint = (await remoteTools.save_checkpoint({ project: "Hermes", goal: "Ship", state: "Read views", touched: [ids.ticket], sessionId: "s-1" }, writer)) as Captured;
    ids.checkpoint = checkpoint.event.id;

    await pg.exec("reset role");
    await pg.query("update life_events set archived_at = now() where id = $1", [ids.other]);
    await pg.query(
      `insert into life_embedding_jobs (object_type, object_id, embedding_model, status, attempts, last_error)
       values ('event', $1, 'text-embedding-3-small', 'dead', 8, 'boom')`,
      [ids.ticket]
    );
    await pg.query(
      `insert into life_recall_hits (id, query, event_id, match_kind, score, rank, tool)
       values ('h1', 'q1', $1, 'keyword', 1, 1, 'recall_events'), ('h2', 'q1', $2, 'keyword', 0.5, 2, 'recall_events'),
              ('h3', 'q2', null, 'none', 0, null, 'recall_events')`,
      [ids.ticket, ids.v2]
    );
    await pg.exec("set role hermes_runtime");
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    await holder.db.close();
  });

  it("lists heads newest first and pages with the cursor", async () => {
    const all = await listAdminEvents(db, eventFilterOptions(baseFilters), { limit: 100 });
    expect(all.events.map((event) => event.id)).toEqual([ids.checkpoint, ids.v2, ids.ticket]);
    expect(all.events.find((event) => event.id === ids.v1)).toBeUndefined();

    const page1 = await listAdminEvents(db, eventFilterOptions({ ...baseFilters, history: true }), { limit: 2 });
    expect(page1.events).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = await listAdminEvents(db, eventFilterOptions({ ...baseFilters, history: true }), { limit: 2, cursor: page1.nextCursor! });
    const page3 = page2.nextCursor ? await listAdminEvents(db, eventFilterOptions({ ...baseFilters, history: true }), { limit: 2, cursor: page2.nextCursor }) : { events: [], nextCursor: null };
    const seen = [...page1.events, ...page2.events, ...page3.events].map((event) => event.id);
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining([ids.v1, ids.v2, ids.ticket, ids.checkpoint]));
    expect(seen).not.toContain(ids.other);
    const old = [...page1.events, ...page2.events, ...page3.events].find((event) => event.id === ids.v1)!;
    expect(old).toMatchObject({ isHead: false, supersededBy: ids.v2 });
  });

  it("filters by archived mode, confidence, dates and entity ids", async () => {
    const archivedOnly = await listAdminEvents(db, eventFilterOptions({ ...baseFilters, archived: "only" }), { limit: 10 });
    expect(archivedOnly.events.map((event) => event.id)).toEqual([ids.other]);
    expect(archivedOnly.events[0]!.archived).toBe(true);

    const imported = await listAdminEvents(db, eventFilterOptions({ ...baseFilters, confidence: "imported" }), { limit: 10 });
    expect(imported.events.map((event) => event.id)).toEqual([ids.ticket]);

    const range = await listAdminEvents(db, eventFilterOptions({ ...baseFilters, archived: "include", from: "2026-11-01", to: "2026-12-01" }), { limit: 10 });
    expect(range.events.map((event) => event.id).sort()).toEqual([ids.other, ids.ticket].sort());

    const entityRow = (await db.query("select entity_id from life_event_entities where event_id = $1 and relation <> 'project'", [ids.other])).rows[0]!;
    const byEntity = await listAdminEvents(db, eventFilterOptions({ ...baseFilters, archived: "include" }, [String(entityRow.entity_id)]), { limit: 10 });
    expect(byEntity.events.map((event) => event.id)).toEqual([ids.other]);
  });

  it("recalls with the dashboard filters (archived included) without logging the query", async () => {
    const before = await holder.db.query<{ count: number }>("select count(*)::int as count from life_recall_hits");
    const results = await new LifeArchiveRepository().recall("Unrelated", {
      ...eventFilterOptions({ ...baseFilters, archived: "include" }),
      sessionId: "dashboard:req-x",
      tool: "dashboard",
      limit: 10
    });
    expect(results.map((item) => item.event.id)).toContain(ids.other);
    const after = await holder.db.query<{ count: number }>("select count(*)::int as count from life_recall_hits");
    expect(after.rows[0]!.count).toBe(before.rows[0]!.count);
  });

  it("returns facets, the graph, entity search and the embedding state", async () => {
    const facets = await adminFacets(db);
    expect(facets.projects.find((facet) => facet.value === "Hermes")?.count).toBeGreaterThanOrEqual(4);
    expect(facets.types.map((facet) => facet.value)).toContain("decision");

    const graph = await adminGraph(db, { project: "Hermes", limit: 50 });
    const nodeIds = graph.nodes.map((node) => node.id);
    expect(nodeIds).toEqual(expect.arrayContaining([ids.ticket, ids.v2, ids.v1, ids.checkpoint]));
    expect(graph.nodes.find((node) => node.id === ids.v1)).toMatchObject({ isHead: false, kind: "decision" });
    expect(graph.nodes.find((node) => node.id === ids.ticket)).toMatchObject({ isHead: true, kind: "ticket" });
    expect(graph.edges).toEqual(expect.arrayContaining([expect.objectContaining({ fromId: ids.v2, toId: ids.v1, relation: "supersedes" })]));
    for (const edge of graph.edges) {
      expect(nodeIds).toContain(edge.fromId);
      expect(nodeIds).toContain(edge.toId);
    }

    const entities = await searchEntities(db, { q: "ac", limit: 10 });
    expect(entities.entities.map((entity) => entity.name)).toContain("Alpha Corp");
    const paged = await searchEntities(db, { limit: 1 });
    expect(paged.nextCursor).not.toBeNull();
    const next = await searchEntities(db, { limit: 1, cursor: paged.nextCursor! });
    expect(next.entities[0]!.id).not.toBe(paged.entities[0]!.id);

    const state = await eventEmbeddingState(db, ids.ticket!, loadConfig());
    expect(state).toMatchObject({ chunks: 0, job: { status: "dead", attempts: 8, lastError: "boom" } });
  });

  it("builds the health payload", async () => {
    const health = await adminHealth(db, loadConfig(), "0015_audit_log.sql");
    expect(health.schemaMigration.ready).toBe(true);
    expect(health.counts.archivedEvents).toBe(1);
    expect(health.counts.activeEvents).toBe(4);
    expect(health.counts.headEvents).toBe(3);
    expect(health.embeddings.jobsDead).toBe(1);
    expect(health.embeddings.failedJobs[0]).toMatchObject({ objectId: ids.ticket, title: "ENG-9 Dashboard", status: "dead" });
    expect(health.eventsWithoutEmbeddings.length).toBe(4);
    expect(health.recall.hits7d).toBe(2);
    expect(health.recall.zeroResultQueries7d).toBe(1);
    expect(health.recall.daily).toHaveLength(14);
    expect(health.recall.daily[13]).toMatchObject({ recalls: 2, zeroResults: 1 });
    expect(health.evaluation).toEqual({ golden: [], real: [] });
  });
});
