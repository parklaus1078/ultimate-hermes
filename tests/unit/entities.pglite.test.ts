// Entities against an in-memory PGlite database with all migrations applied, executed as the
// hermes_runtime role: capture-time resolution, aliases, merges, chain inheritance of entity
// links, the entity recall filter, entity_context, get_event include entities and the backfill.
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

import { backfillProjectEntities, listEntities } from "../../src/cli/commands/life-entities.js";
import { localContext } from "../../src/remote/context.js";
import { resetLifeEmbeddingProvider } from "../../src/remote/embeddingPipeline.js";
import { EntityRepository, resolveEntityFilter } from "../../src/remote/entities.js";
import { ArchiveValidationError } from "../../src/remote/errors.js";
import { resetRecallCaches } from "../../src/remote/lifeArchive.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };
const pool = {
  query: (text: string, params?: unknown[]) =>
    holder.db.query<Row>(text, params).then((result) => ({ rows: result.rows, rowCount: result.affectedRows ?? result.rows.length }))
};

type Captured = {
  event: { id: string };
  entities: Array<{ id: string; type: string; name: string; relation: string; created: boolean }>;
};

async function capture(args: Record<string, unknown>): Promise<Captured> {
  return (await remoteTools.capture_event(args, localContext())) as Captured;
}

describe.sequential("entities on PGlite as hermes_runtime", () => {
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
    // Plugin-style rows: a project in metadata but no entity link (the backfill's job).
    await db.exec(`
      insert into life_events (id, type, title, summary, metadata, occurred_at, created_at) values
        ('plug1', 'event', 'Plugin turn one', 'auto-captured', '{"project":"Garden"}', now() - interval '5 days', now() - interval '5 days'),
        ('plug2', 'event', 'Plugin turn two', 'auto-captured', '{"project":" garden "}', now() - interval '4 days', now() - interval '4 days'),
        ('plug3', 'event', 'Plugin turn three', 'no project', '{"project":"  "}', now() - interval '3 days', now() - interval '3 days');
      set role hermes_runtime;
    `);
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    await holder.db.close();
  });

  it("resolves entities at capture time: get-or-create, aliases, type normalisation and the automatic project link", async () => {
    const first = await capture({
      title: "Kay chose Postgres for the archive",
      type: "decision",
      project: "Life Archive",
      entities: [
        { name: " Kay ", type: "Person", aliases: ["KK", "kay"] },
        { name: "Postgres", type: "tool", relation: "uses" }
      ]
    });
    expect(first.entities.map((item) => [item.type, item.name, item.relation, item.created])).toEqual([
      ["person", "Kay", "related", true],
      ["tool", "Postgres", "uses", true],
      ["project", "Life Archive", "project", true]
    ]);

    // Same entity by name (other case), by alias, and the project by its (case-insensitive) name.
    const second = await capture({ title: "Kay reviewed the schema", project: "life archive", entities: [{ name: "kay" }, { name: "kk" }] });
    const kayId = first.entities[0]!.id;
    expect(second.entities.map((item) => [item.id, item.relation, item.created])).toEqual([
      [kayId, "related", false],
      [first.entities[2]!.id, "project", false]
    ]);

    const rows = (await holder.db.query<Row>("select type, name from life_entities order by type, name")).rows;
    expect(rows).toEqual([
      { type: "person", name: "Kay" },
      { type: "project", name: "Life Archive" },
      { type: "tool", name: "Postgres" }
    ]);
    const aliases = (await holder.db.query<Row>("select alias from life_entity_aliases where entity_id = $1", [kayId])).rows;
    expect(aliases).toEqual([{ alias: "KK" }]);

    const invalid = await capture({ title: "bad", entities: [{ name: "Cat", type: "animal" }] }).catch((error: unknown) => error);
    expect((invalid as Error).name).toBe("ZodError");
    const secret = await capture({ title: "bad", entities: [{ name: "sk-proj-abcdefghijklmnopqrstuvwxyz0123456789" }] }).catch((error: unknown) => error);
    expect(secret).toBeInstanceOf(ArchiveValidationError);
  });

  it("keeps entity links across supersedes and finds the new head through entity_context", async () => {
    const original = await capture({ title: "Garden plan v1", project: "Garden", entities: [{ name: "Tomatoes", type: "concept" }] });
    const revised = await capture({ title: "Garden plan v2", supersedes: original.event.id });
    // No entities passed: the links come from the predecessor (inheritFromPredecessor).
    const links = (await holder.db.query<Row>("select relation from life_event_entities where event_id = $1 order by relation", [revised.event.id])).rows;
    expect(links).toEqual([{ relation: "project" }, { relation: "related" }]);

    const context = (await remoteTools.entity_context({ name: "tomatoes" })) as {
      entity: { name: string; type: string } | null;
      events: Array<{ id: string }>;
      relatedEntities: Array<{ name: string; sharedEvents: number }>;
    };
    expect(context.entity).toMatchObject({ name: "Tomatoes", type: "concept" });
    expect(context.events.map((event) => event.id)).toEqual([revised.event.id]);
    expect(context.relatedEntities).toEqual([expect.objectContaining({ name: "Garden", sharedEvents: 1 })]);

    const history = (await remoteTools.entity_context({ name: "Tomatoes", include_history: true })) as { events: Array<{ id: string }> };
    expect(history.events.map((event) => event.id).sort()).toEqual([original.event.id, revised.event.id].sort());

    const detail = (await remoteTools.get_event({ id: revised.event.id, include: ["entities"] })) as { entities: Array<{ name: string; relation: string }> };
    expect(detail.entities.map((entity) => [entity.name, entity.relation])).toEqual([["Garden", "project"], ["Tomatoes", "related"]]);
  });

  it("follows merges: resolution, filters and entity_context include the merged duplicate", async () => {
    const dup = await capture({ title: "Notes from KimKay", entities: [{ name: "Kay Kim", type: "person" }] });
    const dupId = dup.entities[0]!.id;
    const kayId = (await new EntityRepository().resolve(pool, { name: "Kay", type: "person" })).entity!.id;
    // Merges are written by the dashboard (P12); the runtime role may insert them.
    await holder.db.query("insert into life_entity_merges (from_entity_id, into_entity_id, created_by) values ($1, $2, 'test')", [dupId, kayId]);

    const repo = new EntityRepository();
    expect((await repo.canonicalIds(pool, [dupId])).get(dupId)).toBe(kayId);
    expect((await repo.resolve(pool, { name: "kay kim" })).entity?.id).toBe(kayId);
    expect((await repo.expandMerged(pool, [kayId])).sort()).toEqual([dupId, kayId].sort());

    const entity = (await remoteTools.entity_context({ name: "Kay Kim" })) as { entity: { id: string; aliases: string[]; mergedFrom: string[] }; events: Array<{ title: string }> };
    expect(entity.entity.id).toBe(kayId);
    expect(entity.entity.mergedFrom).toEqual([dupId]);
    expect(entity.entity.aliases).toEqual(expect.arrayContaining(["KK", "Kay Kim"]));
    expect(entity.events.map((event) => event.title)).toEqual(
      expect.arrayContaining(["Notes from KimKay", "Kay reviewed the schema", "Kay chose Postgres for the archive"])
    );

    // A capture naming the merged duplicate links the canonical entity.
    const later = await capture({ title: "Kay Kim again", entities: [{ name: "Kay Kim", type: "person" }] });
    expect(later.entities[0]!.id).toBe(kayId);

    const filter = await resolveEntityFilter(pool, "KK");
    expect(filter.resolved).toBe(true);
    expect(filter.entityIds.sort()).toEqual([dupId, kayId].sort());
  });

  it("filters recall_events, timeline and context_pack by entity; unknown entity -> no results", async () => {
    const recall = (await remoteTools.recall_events({ query: "Kay", entity: "kay", sessionId: "eval:pglite" })) as {
      entityResolved: boolean;
      results: Array<{ event: { title: string } }>;
    };
    expect(recall.entityResolved).toBe(true);
    expect(recall.results.length).toBeGreaterThan(0);
    expect(recall.results.every((item) => item.event.title.includes("Kay"))).toBe(true);

    const noKay = (await remoteTools.recall_events({ query: "Garden", entity: "Kay", sessionId: "eval:pglite" })) as { results: unknown[] };
    expect(noKay.results).toEqual([]);

    const unknown = (await remoteTools.recall_events({ query: "Kay", entity: "Nobody", sessionId: "eval:pglite" })) as {
      entityResolved: boolean;
      results: unknown[];
    };
    expect(unknown).toMatchObject({ entityResolved: false, results: [] });

    const timeline = (await remoteTools.timeline({ topic: "Garden", entity: "Garden", sessionId: "eval:pglite" })) as { events: Array<{ title: string }> };
    expect(timeline.events.map((event) => event.title)).toEqual(["Garden plan v2"]);

    const pack = String(await remoteTools.context_pack({ query: "Garden", entity: "Nobody", sessionId: "eval:pglite" }));
    expect(pack).toContain('Entity filter: no entity named "Nobody"');
    expect(pack).not.toContain("## Relevant Records");
    expect(pack).not.toContain("## Recent Events");

    // The recent layer follows the entity filter: no unrelated (non-Garden) events pad the pack.
    const garden = String(await remoteTools.context_pack({ query: "zzz-no-match", entity: "Garden", sessionId: "eval:pglite" }));
    const recentSection = garden.split("## Recent Events")[1] ?? "";
    expect(recentSection).toContain("Garden");
    expect(recentSection).not.toMatch(/Kay/);
  });

  it("entity_context for an unknown name returns candidates", async () => {
    const result = (await remoteTools.entity_context({ name: "Postgre" })) as { entity: null; candidates: Array<{ name: string }> };
    expect(result.entity).toBeNull();
    expect(result.candidates.map((candidate) => candidate.name)).toContain("Postgres");
  });

  it("backfills project links for plugin-written events, idempotently, and reports what is left", async () => {
    const repo = new EntityRepository();
    expect(await repo.unlinkedProjectEvents(pool)).toBe(2);
    const memoryBefore = (await remoteTools.memory_status({})) as { unlinkedProjectEvents: number; entities: number };
    expect(memoryBefore.unlinkedProjectEvents).toBe(2);

    const summary = await backfillProjectEntities({ limit: 1 }, repo, () => {});
    expect(summary).toEqual({ rounds: 3, linked: 2, remaining: 0 });
    const linked = (
      await holder.db.query<Row>(
        `select ee.event_id, en.name from life_event_entities ee join life_entities en on en.id = ee.entity_id
         where ee.relation = 'project' and ee.event_id like 'plug%' order by ee.event_id`
      )
    ).rows;
    // Both spellings resolve to the Garden project entity created by the earlier capture.
    expect(linked).toEqual([
      { event_id: "plug1", name: "Garden" },
      { event_id: "plug2", name: "Garden" }
    ]);
    expect(await withTx((db) => repo.backfillProjects(db, { limit: 200 }))).toEqual({ linked: 0, scanned: 0 });

    const list = await listEntities({ type: "Project" });
    expect(list.map((item) => item.name)).toEqual(["Garden", "Life Archive"]);
    const garden = list.find((item) => item.name === "Garden")!;
    expect(garden.events).toBe(4);
  });

  it("does not inherit the old project link when a supersede moves the event to another project", async () => {
    const projectLinks = async (eventId: string) =>
      (
        await holder.db.query<Row>(
          `select en.name from life_event_entities ee join life_entities en on en.id = ee.entity_id
           where ee.event_id = $1 and ee.relation = 'project' order by en.name`,
          [eventId]
        )
      ).rows.map((row) => row.name);

    const original = await capture({ title: "Shed roof plan", project: "Shed", entities: [{ name: "Cedar", type: "concept" }] });
    const moved = await capture({ title: "Shed roof plan (moved)", project: "Workshop", supersedes: original.event.id });
    expect(await projectLinks(moved.event.id)).toEqual(["Workshop"]);
    // Non-project links are still inherited.
    const related = (await holder.db.query<Row>("select count(*)::int as n from life_event_entities where event_id = $1 and relation = 'related'", [moved.event.id])).rows;
    expect(related).toEqual([{ n: 1 }]);
    const shed = (await remoteTools.entity_context({ name: "Shed" })) as { events: Array<{ id: string }> };
    expect(shed.events.map((event) => event.id)).not.toContain(moved.event.id);

    // Same project under lower(btrim()): still exactly one project link.
    const kept = await capture({ title: "Shed roof plan v3", project: " workshop ", supersedes: moved.event.id });
    expect(await projectLinks(kept.event.id)).toEqual(["Workshop"]);
  });

  it("project_status finds events filed under the project whose text never names it, and no look-alike projects", async () => {
    const filed = await capture({ title: "Mulch delivery booked", summary: "Two cubic metres on Friday.", project: "Orchard" });
    const lookAlike = await capture({ title: "Orchard ideas", project: "Ultimate Orchard" });
    const status = (await remoteTools.project_status({ project: "orchard", sessionId: "eval:pglite" })) as { recentEvents: Array<{ id: string }> };
    expect(status.recentEvents.map((event) => event.id)).toContain(filed.event.id);
    expect(status.recentEvents.map((event) => event.id)).not.toContain(lookAlike.event.id);
  });

  it("the project backfill ignores non-string metadata.project values, like capture does", async () => {
    await holder.db.exec(`
      reset role;
      insert into life_events (id, type, title, metadata) values
        ('plugnum', 'event', 'Numeric project', '{"project":123}'),
        ('plugobj', 'event', 'Object project', '{"project":{"name":"x"}}');
      set role hermes_runtime;
    `);
    expect(await new EntityRepository().unlinkedProjectEvents(pool)).toBe(0);
  });
});

async function withTx<T>(fn: (db: typeof pool) => Promise<T>): Promise<T> {
  return holder.db.transaction((tx) =>
    fn({ query: (text: string, params?: unknown[]) => tx.query<Row>(text, params).then((result) => ({ rows: result.rows, rowCount: result.affectedRows ?? result.rows.length })) })
  );
}
