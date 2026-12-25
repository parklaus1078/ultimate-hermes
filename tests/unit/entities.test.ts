import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn(),
  log: [] as string[],
  client: null as unknown
}));

vi.mock("../../src/db/client.js", () => ({
  query: (...args: unknown[]) => {
    mocks.log.push("pool");
    return mocks.query(...args);
  },
  withTransaction: async (fn: (client: unknown) => Promise<unknown>) => {
    const client = { query: mocks.transactionQuery };
    mocks.client = client;
    mocks.log.push("begin");
    try {
      const result = await fn(client);
      mocks.log.push("commit");
      return result;
    } catch (error) {
      mocks.log.push("rollback");
      throw error;
    }
  }
}));

import { backfillProjectEntities } from "../../src/cli/commands/life-entities.js";
import { localContext } from "../../src/remote/context.js";
import {
  EntityRepository,
  PROJECT_ENTITY_SWEEP_STEP,
  cleanEntityName,
  normalizeEntityType,
  registerProjectEntitySweepStep
} from "../../src/remote/entities.js";
import { ArchiveValidationError } from "../../src/remote/errors.js";
import { buildEventFilters, LifeArchiveRepository } from "../../src/remote/lifeArchive.js";
import { entityInputSchema, parseCaptureArgs, parseEntityContextArgs } from "../../src/remote/schemas.js";
import { clearSweepSteps, registeredSweepSteps, runSweepOnce } from "../../src/remote/sweeper.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };

type Call = [string, unknown[]];
const db = () => ({ query: mocks.transactionQuery });
const calls = (): Call[] => mocks.transactionQuery.mock.calls.map(([sql, params]) => [String(sql), (params ?? []) as unknown[]]);
const poolCalls = (): Call[] => mocks.query.mock.calls.map(([sql, params]) => [String(sql), (params ?? []) as unknown[]]);

function eventRow(id: string, metadata: Record<string, unknown> = {}) {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id,
    occurred_at: now,
    type: "decision",
    sensitivity: "personal",
    title: "title",
    summary: null,
    body: null,
    confidence: "agent_inferred",
    created_by_profile: "codex",
    session_id: null,
    platform: "remote_mcp",
    source_kind: "manual_note",
    metadata,
    created_at: now,
    updated_at: now,
    archived_at: null
  };
}

/**
 * Transaction stub: echoes event and entity inserts; `known` maps a lower-case name to the
 * entity row the resolve query returns.
 */
function stubCapture(known: Record<string, { id: string; type: string; name: string }> = {}) {
  mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("insert into life_events")) return { rows: [eventRow(String(params[0]), JSON.parse(String(params[12])))], rowCount: 1 };
    if (sql.includes("with recursive matched")) {
      const hit = known[String(params[0]).trim().toLowerCase()];
      return { rows: hit ? [{ ...hit, created_at: new Date(), pref: 0, exact: true }] : [], rowCount: hit ? 1 : 0 };
    }
    if (sql.includes("insert into life_entities")) return { rows: [{ id: params[0], type: params[1], name: params[2] }], rowCount: 1 };
    if (sql.includes("insert into life_edges")) {
      const rows = [];
      for (let index = 0; index < params.length; index += 7) {
        rows.push({ id: params[index], from_id: params[index + 1], to_id: params[index + 2], relation: params[index + 3], created_at: new Date(), metadata: {}, created_by_profile: params[index + 5], created_by: params[index + 6], archived_at: null });
      }
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 1 };
  });
}

describe.sequential("entities", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    mocks.log.length = 0;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    clearSweepSteps();
  });

  describe("types and input validation", () => {
    it("normalises 'Person' to 'person' and rejects unknown types in every repository entry point", async () => {
      expect(normalizeEntityType(" Person ")).toBe("person");
      expect(() => normalizeEntityType("animal")).toThrow(ArchiveValidationError);
      expect(entityInputSchema.parse({ name: "Kay", type: "Person" }).type).toBe("person");
      expect(() => entityInputSchema.parse({ name: "Cat", type: "animal" })).toThrow();
      expect(() => entityInputSchema.parse({ name: "x", relation: "Uses" })).toThrow();
      expect(() => entityInputSchema.parse({ name: "x", aliases: Array.from({ length: 11 }, (_, index) => `a${index}`) })).toThrow();

      const repo = new EntityRepository();
      await expect(repo.resolve(db(), { name: "Cat", type: "animal" })).rejects.toThrow(ArchiveValidationError);
      await expect(repo.resolveOrCreate(db(), { name: "Cat", type: "animal" })).rejects.toThrow(ArchiveValidationError);
      await expect(repo.list(db(), { type: "animal" })).rejects.toThrow(ArchiveValidationError);
      await expect(repo.candidates(db(), "Cat", { type: "animal" })).rejects.toThrow(ArchiveValidationError);
      expect(mocks.transactionQuery).not.toHaveBeenCalled();
    });

    it("caps names at 200 characters and keeps whitespace-only names that SQL btrim keeps", () => {
      expect(cleanEntityName(` ${"x".repeat(300)} `)).toHaveLength(200);
      expect(cleanEntityName("\n")).toBe("\n");
      expect(() => cleanEntityName("   ")).toThrow(ArchiveValidationError);
    });

    it("declares entities on capture_event (max 20) and validates entity_context arguments", () => {
      expect(parseCaptureArgs({ title: "t", entities: [{ name: "Kay", type: "PERSON" }] }).entities).toEqual([{ name: "Kay", type: "person" }]);
      expect(() => parseCaptureArgs({ title: "t", entities: Array.from({ length: 21 }, (_, index) => ({ name: `e${index}` })) })).toThrow();
      expect(parseEntityContextArgs({ name: " Kay ", limit: "5", includeHistory: "true" })).toEqual({ name: "Kay", limit: 5, include_history: true });
      expect(() => parseEntityContextArgs({ name: "Kay", limit: 51 })).toThrow();
      expect(() => parseEntityContextArgs({ name: "" })).toThrow();
    });
  });

  describe("resolution", () => {
    it("matches name_key or alias_key, follows merges (depth 10) and reports ambiguity", async () => {
      mocks.transactionQuery.mockResolvedValueOnce({
        rows: [
          { id: "ent_kay", type: "person", name: "Kay", created_at: new Date(), pref: 1, exact: false },
          { id: "ent_tool", type: "tool", name: "kay", created_at: new Date(), pref: 0, exact: false }
        ],
        rowCount: 2
      });
      const result = await new EntityRepository().resolve(db(), { name: " KK " });
      const [sql, params] = calls()[0]!;
      expect(sql).toContain("en.name_key = lower(btrim($1))");
      expect(sql).toContain("a.alias_key = lower(btrim($1))");
      expect(sql).toContain("join life_entity_merges m on m.from_entity_id = c.id");
      expect(sql).toContain("where c.depth < 10");
      expect(sql).toContain("order by exact desc, min(m.pref) asc, ce.created_at asc, ce.id asc");
      expect(params).toEqual(["KK", null]);
      expect(result).toEqual({
        entity: { id: "ent_kay", type: "person", name: "Kay" },
        matchedBy: "alias",
        ambiguousWith: [{ id: "ent_tool", type: "tool", name: "kay" }]
      });
    });

    it("canonicalIds maps merged ids to the last redirect and unknown ids to themselves", async () => {
      mocks.transactionQuery.mockResolvedValueOnce({ rows: [{ start_id: "dup", canonical_id: "main" }], rowCount: 1 });
      const map = await new EntityRepository().canonicalIds(db(), ["dup", "other", "dup"]);
      expect(calls()[0]![1]).toEqual([["dup", "other"]]);
      expect(map).toEqual(new Map([["dup", "main"], ["other", "other"]]));
    });

    it("falls back to a select when the insert hits the (type, name_key) conflict", async () => {
      mocks.transactionQuery
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // resolve: nothing yet
        .mockResolvedValueOnce({ rows: [], rowCount: 0 }) // insert ... on conflict do nothing: lost the race
        .mockResolvedValueOnce({ rows: [{ id: "ent_race", type: "concept", name: "Rust" }], rowCount: 1 });
      const entity = await new EntityRepository().resolveOrCreate(db(), { name: "Rust" });
      const sql = calls().map(([text]) => text);
      expect(sql[1]).toContain("insert into life_entities (id, type, name, metadata)");
      expect(sql[1]).toContain("on conflict (type, name_key) do nothing");
      expect(calls()[1]![1]!.slice(1, 3)).toEqual(["concept", "Rust"]);
      expect(sql[2]).toContain("where type = $1 and name_key = lower(btrim($2))");
      expect(entity).toEqual({ id: "ent_race", type: "concept", name: "Rust", created: false });
    });

    it("dedupes aliases (case-insensitively, without the name) into one insert with on conflict do nothing", async () => {
      mocks.transactionQuery
        .mockResolvedValueOnce({ rows: [{ id: "ent_kay", type: "person", name: "Kay", created_at: new Date(), pref: 0, exact: true }], rowCount: 1 })
        .mockResolvedValue({ rows: [], rowCount: 1 });
      const entity = await new EntityRepository().resolveOrCreate(db(), { name: "Kay", type: "person", aliases: ["KK", " KK ", "kay", "Kay Kim"] });
      expect(entity).toEqual({ id: "ent_kay", type: "person", name: "Kay", created: false });
      const [sql, params] = calls()[1]!;
      expect(sql).toContain("insert into life_entity_aliases (id, entity_id, alias)");
      expect(sql).toContain("on conflict (entity_id, alias_key) do nothing");
      expect([params[1], params[2], params[4], params[5]]).toEqual(["ent_kay", "KK", "ent_kay", "Kay Kim"]);
      expect(params).toHaveLength(6);
      expect(calls()).toHaveLength(2);
    });
  });

  describe("capture", () => {
    it("links entities and the project on the capture transaction client and returns them", async () => {
      stubCapture({ kay: { id: "ent_kay", type: "person", name: "Kay" } });
      const result = (await remoteTools.capture_event(
        { title: "Kay picked Postgres", project: " Archive ", entities: [{ name: "kay" }, { name: "Postgres", type: "tool", relation: "uses", aliases: ["pg"] }] },
        localContext()
      )) as { event: { id: string }; entities: unknown[] };
      expect(mocks.query).not.toHaveBeenCalled();
      expect(mocks.log).toEqual(["begin", "commit"]);
      expect(result.entities).toEqual([
        { id: "ent_kay", type: "person", name: "Kay", relation: "related", created: false },
        { id: expect.stringMatching(/^life_ent_[0-9a-f]{32}$/), type: "tool", name: "Postgres", relation: "uses", created: true },
        { id: expect.stringMatching(/^life_ent_[0-9a-f]{32}$/), type: "project", name: "Archive", relation: "project", created: true }
      ]);
      const links = calls().filter(([sql]) => sql.includes("insert into life_event_entities"));
      expect(links.map(([, params]) => [params[0], params[2]])).toEqual([
        [result.event.id, "related"],
        [result.event.id, "uses"],
        [result.event.id, "project"]
      ]);
      expect(links[0]![0]).toContain("on conflict do nothing");
      const entityInsert = calls().find(([sql]) => sql.includes("insert into life_entities"))!;
      expect(JSON.parse(String(entityInsert[1][3]))).toMatchObject({ createdByProfile: "remote_agent", auth: { sub: "local-cli" } });
      // The new tool entity got its alias.
      expect(calls().some(([sql, params]) => sql.includes("insert into life_entity_aliases") && params.includes("pg"))).toBe(true);
    });

    it("writes no entity SQL without entities and project", async () => {
      stubCapture();
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "plain" }));
      expect(result.entities).toEqual([]);
      // Only the content-hash dedupe check (lock + lookup) and the event insert.
      expect(calls().filter(([sql]) => !sql.includes("life_event_content_hash"))).toHaveLength(1);
    });

    it("refuses secrets in entity names before anything is written", async () => {
      stubCapture();
      await expect(
        new LifeArchiveRepository().capture(parseCaptureArgs({ title: "t", entities: [{ name: "x", aliases: ["ghp_abcdefghijklmnopqrstuvwxyz0123456789"] }] }))
      ).rejects.toThrow(ArchiveValidationError);
      expect(mocks.log).toEqual(["begin", "rollback"]);
    });

    it("a supersede copies the predecessor's entity links in the same transaction, after the sources", async () => {
      stubCapture();
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "v2", supersedes: "life_evt_old" }));
      const sql = calls().map(([text]) => text);
      // An archived predecessor is refused before anything is written.
      expect(sql[0]).toContain("select archived_at, sensitivity from life_events where id = $1");
      expect(sql[3]).toContain("insert into life_sources");
      expect(sql[3]).toContain("o.archived_at is null");
      expect(sql[4]).toContain("insert into life_event_entities (event_id, entity_id, relation)");
      expect(sql[4]).toContain("select $1, ee.entity_id, ee.relation");
      expect(sql[4]).toContain("where ee.event_id = $2");
      expect(sql[4]).toContain("ee.relation <> 'project'");
      expect(sql[4]).toContain("on conflict do nothing");
      expect(calls()[4]![1]).toEqual([result.event.id, "life_evt_old"]);
      expect(mocks.log).toEqual(["begin", "commit"]);
    });

    it("entity_context reads the new head through its inherited link, heads-only", async () => {
      // Resolution -> getEntity (canonical, row, merged family, aliases) -> expandMerged -> events -> related.
      mocks.query.mockImplementation(async (sql: string) => {
        if (sql.includes("with recursive matched")) return { rows: [{ id: "ent_t", type: "concept", name: "Tomatoes", created_at: new Date(), pref: 0, exact: true }], rowCount: 1 };
        if (sql.includes("select id, type, name, created_at from life_entities where id = $1")) return { rows: [{ id: "ent_t", type: "concept", name: "Tomatoes", created_at: new Date() }], rowCount: 1 };
        if (sql.includes("from life_events e")) return { rows: [{ ...eventRow("life_evt_v2"), body_excerpt: null, body_chars: 0 }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      });
      const result = (await remoteTools.entity_context({ name: "tomatoes", limit: 5 })) as { entity: { id: string }; events: Array<{ id: string }> };
      expect(result.entity.id).toBe("ent_t");
      expect(result.events.map((event) => event.id)).toEqual(["life_evt_v2"]);
      const [eventsSql, eventsParams] = poolCalls().find(([sql]) => sql.includes("from life_events e") && sql.includes("order by e.occurred_at desc"))!;
      expect(eventsSql).toContain("exists (select 1 from life_event_entities ee where ee.event_id = e.id and ee.entity_id = any($1::text[]))");
      expect(eventsSql).toContain("not exists (select 1 from life_edges s where s.relation = 'supersedes' and s.to_id = e.id and s.archived_at is null)");
      expect(eventsSql).toContain("left(e.body, 280) as body_excerpt");
      expect(eventsSql).not.toMatch(/e\.summary, e\.body,/);
      expect(eventsParams).toEqual([["ent_t"], 5]);
      // Read-only: nothing inserted.
      expect(poolCalls().every(([sql]) => !/\b(insert into|update [a-z_]+ set|delete from)\b/i.test(sql))).toBe(true);
    });

    it("entity_context for an unknown name returns entity null and trigram candidates", async () => {
      mocks.query.mockImplementation(async (sql: string) => {
        if (sql.includes("similarity(en.name, $1)")) return { rows: [{ id: "ent_pg", type: "tool", name: "Postgres", similarity: 0.61234 }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      });
      const result = await remoteTools.entity_context({ name: "Postgre" });
      expect(result).toMatchObject({ sourceTable: "life_entities", entity: null, events: [], relatedEntities: [], candidates: [{ id: "ent_pg", name: "Postgres", similarity: 0.612 }] });
    });
  });

  describe("recall entity filter", () => {
    it("buildEventFilters adds the entity predicate with the ids as one array parameter", () => {
      const params: unknown[] = ["q"];
      const filters = buildEventFilters({ entityIds: ["a", "b"] }, params);
      expect(filters).toContain("exists (select 1 from life_event_entities ee where ee.event_id = e.id and ee.entity_id = any($2::text[]))");
      expect(params).toEqual(["q", ["a", "b"]]);
    });

    it("recall_events resolves the entity (canonical + merged ids) and passes the ids to every list", async () => {
      mocks.query.mockImplementation(async (sql: string) => {
        if (sql.includes("with recursive matched")) return { rows: [{ id: "ent_kay", type: "person", name: "Kay", created_at: new Date(), pref: 0, exact: true }], rowCount: 1 };
        if (sql.includes("with recursive merged")) return { rows: [{ id: "ent_kay" }, { id: "ent_dup" }], rowCount: 2 };
        return { rows: [], rowCount: 0 };
      });
      mocks.transactionQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      const result = await remoteTools.recall_events({ query: "pricing", entity: "Kay", sessionId: "eval:test" });
      expect(result).toMatchObject({ entityResolved: true, entityMatches: [{ id: "ent_kay", type: "person", name: "Kay" }], results: [] });
      const lists = calls().filter(([sql]) => sql.includes("from life_events e"));
      expect(lists.length).toBeGreaterThanOrEqual(3);
      for (const [sql, params] of lists) {
        expect(sql).toContain("ee.entity_id = any(");
        expect(params).toContainEqual(["ent_kay", "ent_dup"]);
      }
    });

    it("an unknown entity returns no results without running recall", async () => {
      mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
      const result = await remoteTools.timeline({ topic: "pricing", entity: "Nobody" });
      expect(result).toMatchObject({ entityResolved: false, entityMatches: [], events: [] });
      expect(mocks.transactionQuery).not.toHaveBeenCalled();
      expect(poolCalls().some(([sql]) => sql.includes("life_recall_hits"))).toBe(false);
    });

    it("rejects an over-long entity filter", async () => {
      await expect(remoteTools.recall_events({ query: "x", entity: "y".repeat(201) })).rejects.toThrow(ArchiveValidationError);
    });
  });

  describe("project backfill", () => {
    it("selects only events lacking a 'project' link and only inserts", async () => {
      mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (sql.includes("select e.id, btrim(e.metadata->>'project') as project")) {
          return { rows: [{ id: "e1", project: "Garden" }, { id: "e2", project: "garden" }, { id: "e3", project: "Shop" }], rowCount: 3 };
        }
        if (sql.includes("insert into life_entities")) return { rows: [{ id: params[0], type: params[1], name: params[2] }], rowCount: 1 };
        return { rows: [], rowCount: 1 };
      });
      const result = await new EntityRepository().backfillProjects(db(), { limit: 50 });
      expect(result).toEqual({ linked: 3, scanned: 3 });
      const [selectSql, selectParams] = calls()[0]!;
      expect(selectSql).toContain("coalesce(btrim(e.metadata->>'project'), '') <> ''");
      expect(selectSql).toContain("jsonb_typeof(e.metadata->'project') = 'string'");
      expect(selectSql).toContain("where ee.event_id = e.id and ee.relation = 'project' and en.type = 'project'");
      expect(selectSql).not.toContain("archived_at");
      expect(selectParams).toEqual([50]);
      for (const [sql] of calls()) expect(sql).not.toMatch(/\b(update|delete)\b/i);
      // One resolve-or-create per distinct (case-insensitive) project name.
      expect(calls().filter(([sql]) => sql.includes("insert into life_entities")).map(([, params]) => params[2])).toEqual(["Garden", "Shop"]);
      const links = calls().filter(([sql]) => sql.includes("insert into life_event_entities"));
      expect(links.map(([, params]) => [params[0], params[2]])).toEqual([["e1", "project"], ["e2", "project"], ["e3", "project"]]);
    });

    it("the CLI loops in separate transactions until a round links nothing", async () => {
      const repo = new EntityRepository();
      const backfill = vi
        .spyOn(repo, "backfillProjects")
        .mockResolvedValueOnce({ linked: 2, scanned: 2 })
        .mockResolvedValueOnce({ linked: 1, scanned: 1 })
        .mockResolvedValueOnce({ linked: 0, scanned: 0 });
      vi.spyOn(repo, "unlinkedProjectEvents").mockResolvedValue(0);
      const lines: string[] = [];
      expect(await backfillProjectEntities({ limit: "2" }, repo, (line) => lines.push(line))).toEqual({ rounds: 3, linked: 3, remaining: 0 });
      expect(backfill).toHaveBeenCalledTimes(3);
      expect(backfill.mock.calls[0]![1]).toEqual({ limit: 2 });
      expect(mocks.log.filter((entry) => entry === "begin")).toHaveLength(3);
      expect(lines[0]).toBe("round 1: linked 2 of 2 events");
      await expect(backfillProjectEntities({ limit: "0" }, repo, () => {})).rejects.toThrow();
    });

    it("registers the 'project-entities' sweep step, which runs backfillProjects in a transaction", async () => {
      clearSweepSteps();
      const repo = new EntityRepository();
      const backfill = vi.spyOn(repo, "backfillProjects").mockResolvedValue({ linked: 0, scanned: 0 });
      registerProjectEntitySweepStep(repo);
      expect(registeredSweepSteps()).toEqual([PROJECT_ENTITY_SWEEP_STEP]);
      expect(PROJECT_ENTITY_SWEEP_STEP).toBe("project-entities");
      await runSweepOnce();
      expect(backfill).toHaveBeenCalledWith(mocks.client, { limit: 200 });
      expect(mocks.log).toEqual(["begin", "commit"]);
    });

    it("the server registers the step independently of the embedding provider", async () => {
      const { readFile } = await import("node:fs/promises");
      const source = await readFile(new URL("../../src/server/index.ts", import.meta.url), "utf8");
      expect(source).toContain("registerProjectEntitySweepStep();");
    });
  });
});
