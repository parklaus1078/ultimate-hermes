// Edges, version chains and heads-only reads against an in-memory PGlite database with all
// migrations applied, executed as the hermes_runtime role.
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
    query: (text: string, params?: unknown[]) => run(holder.db, text, params),
    withTransaction: (fn: (client: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) =>
      holder.db.transaction((tx) => fn({ query: (text: string, params?: unknown[]) => run(tx, text, params) }))
  };
});

import { localContext } from "../../src/remote/context.js";
import { EdgeRepository } from "../../src/remote/edges.js";
import { ArchiveConflictError, ArchiveNotFoundError } from "../../src/remote/errors.js";
import { LifeArchiveRepository, resetRecallCaches } from "../../src/remote/lifeArchive.js";
import { resetLifeEmbeddingProvider } from "../../src/remote/embeddingPipeline.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };
const pool = { query: (text: string, params?: unknown[]) => holder.db.query<Row>(text, params).then((result) => ({ rows: result.rows, rowCount: result.affectedRows ?? result.rows.length })) };

type Captured = { event: { id: string; supersededBy?: string | null }; edges: Array<{ relation: string; toId: string; createdBy: string | null }> };

describe.sequential("edges and version chains on PGlite as hermes_runtime", () => {
  beforeAll(async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    resetLifeEmbeddingProvider();
    resetRecallCaches();
    const db = await PGlite.create({ extensions: { vector, pg_trgm } });
    holder.db = db;
    for (const role of ["anon", "authenticated", "service_role"]) await db.exec(`create role ${role} nologin`);
    await db.exec("create table schema_migrations (id text primary key, applied_at timestamptz not null default now())");
    const dir = new URL("../../src/db/migrations/", import.meta.url);
    for (const file of (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(file, dir), "utf8"));
    }
    await db.exec(`
      insert into life_events (id, type, title, summary, metadata, occurred_at) values
        ('v1', 'decision', 'Pricing decision', 'members get 10% off', '{"project":"shop"}', now() - interval '3 days'),
        ('t1', 'ticket', 'Checkout ticket', 'implement discount', '{"project":"shop"}', now() - interval '2 days');
      insert into life_sources (id, event_id, kind, source_uri, metadata) values
        ('src_v1', 'v1', 'url', 'https://example.com/pricing', '{"note":"original"}');
      set role hermes_runtime;
    `);
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    await holder.db.close();
  });

  it("supersedes an event, copies its sources and hides the old version from recall", async () => {
    const result = (await remoteTools.capture_event(
      { title: "Pricing decision (revised)", summary: "members get 15% off", type: "decision", project: "shop", supersedes: "v1", relates_to: [{ id: "t1", relation: "touches" }] },
      localContext()
    )) as Captured;
    const v2 = result.event.id;
    expect(result.edges.map((edge) => edge.relation).sort()).toEqual(["supersedes", "touches"]);
    expect(result.edges.every((edge) => edge.createdBy === "local-cli")).toBe(true);

    const sources = (await holder.db.query<Row>("select source_uri, metadata from life_sources where event_id = $1", [v2])).rows;
    expect(sources).toEqual([{ source_uri: "https://example.com/pricing", metadata: { note: "original", copiedFrom: "src_v1" } }]);

    const recall = (await remoteTools.recall_events({ query: "Pricing decision", sessionId: "eval:pglite" })) as { results: Array<{ event: { id: string } }> };
    expect(recall.results.map((item) => item.event.id)).toEqual([v2]);
    const history = (await remoteTools.recall_events({ query: "Pricing decision", sessionId: "eval:pglite", include_history: true })) as {
      results: Array<{ event: { id: string; supersededBy: string | null } }>;
    };
    expect(history.results.map((item) => [item.event.id, item.event.supersededBy]).sort()).toEqual([[v2, null], ["v1", v2]].sort());

    const recent = (await remoteTools.recent_events({})) as { events: Array<{ id: string }> };
    expect(recent.events.map((event) => event.id)).not.toContain("v1");
    const status = (await remoteTools.project_status({ project: "Pricing", sessionId: "eval:pglite" })) as { recentEvents: Array<{ id: string }> };
    expect(status.recentEvents.map((event) => event.id)).toEqual([v2]);
    const timeline = (await remoteTools.timeline({ topic: "Pricing", sessionId: "eval:pglite", includeHistory: true })) as { events: Array<{ id: string }> };
    expect(timeline.events.map((event) => event.id)).toEqual(["v1", v2]);

    const repo = new EdgeRepository();
    expect((await repo.versionChain(pool, "v1")).map((entry) => [entry.id, entry.isHead])).toEqual([["v1", false], [v2, true]]);
    expect((await repo.headsOf(pool, ["v1", "t1"])).get("v1")).toBe(v2);
    const neighborhood = await repo.neighborhood(pool, ["t1"], { depth: 1 });
    expect(neighborhood.nodes).toEqual([{ id: "t1", depth: 0 }, { id: v2, depth: 1 }]);

    const memory = (await remoteTools.memory_status({})) as { activeEvents: number; headEvents: number; edges: number };
    expect(memory.activeEvents - memory.headEvents).toBe(1);
    expect(memory.edges).toBe(2);
  });

  it("rejects a second successor with a conflict naming the current head, and unknown ids with 404", async () => {
    const head = (await new EdgeRepository().headsOf(pool, ["v1"])).get("v1")!;
    const conflict = await new LifeArchiveRepository()
      .capture({ title: "competing", type: "decision", sensitivity: "personal", confidence: "agent_inferred", supersedes: "v1" })
      .catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(ArchiveConflictError);
    expect((conflict as Error).message).toBe(`Event v1 was already superseded by ${head}. Supersede the current head ${head} instead.`);

    const missing = await new LifeArchiveRepository()
      .capture({ title: "dangling", type: "event", sensitivity: "personal", confidence: "agent_inferred", relates_to: [{ id: "nope", relation: "relates_to" }] })
      .catch((error: unknown) => error);
    expect(missing).toBeInstanceOf(ArchiveNotFoundError);

    const titles = (await holder.db.query<Row>("select title from life_events where title in ('competing', 'dangling')")).rows;
    expect(titles).toEqual([]);
  });

  it("superseding the current head extends the chain", async () => {
    const head = (await new EdgeRepository().headsOf(pool, ["v1"])).get("v1")!;
    const v3 = (await remoteTools.capture_event({ title: "Pricing decision v3", supersedes: head }, localContext())) as Captured;
    const chain = await new EdgeRepository().versionChain(pool, "v1");
    expect(chain.map((entry) => entry.id)).toEqual(["v1", head, v3.event.id]);
    const sources = (await holder.db.query<Row>("select count(*)::int as n from life_sources where event_id = $1", [v3.event.id])).rows;
    expect(sources[0]!.n).toBe(1);
  });
});
