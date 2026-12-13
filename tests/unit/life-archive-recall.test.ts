import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn()
}));

vi.mock("../../src/db/client.js", () => ({
  query: mocks.query,
  withTransaction: async (fn: (client: { query: typeof mocks.transactionQuery }) => Promise<unknown>) =>
    fn({ query: mocks.transactionQuery })
}));

import {
  buildEventFilters,
  escapeLikePattern,
  LifeArchiveRepository,
  recallEfSearch,
  recallPoolSize,
  resetRecallCaches,
  supportsIterativeScan
} from "../../src/remote/lifeArchive.js";

const originalEnv = { ...process.env };

function eventRow(id: string, occurredAt = "2026-12-01T00:00:00Z") {
  const date = new Date(occurredAt);
  return {
    id,
    occurred_at: date,
    type: "decision",
    sensitivity: "personal",
    title: `title ${id}`,
    summary: "summary",
    body: "body",
    confidence: "agent_inferred",
    created_by_profile: "test",
    session_id: null,
    platform: "remote_mcp",
    source_kind: "manual_note",
    metadata: {},
    created_at: date,
    updated_at: date,
    archived_at: null
  };
}

type Lists = { fts?: string[]; trigram?: string[]; substring?: string[]; semantic?: string[] };

function stub(lists: Lists) {
  mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    const rows = (ids: string[] = []) => ({ rows: ids.map((id) => ({ id, score: 1 })), rowCount: ids.length });
    if (sql.includes("from life_events e, q")) return rows(lists.fts);
    if (sql.includes("<% e.title")) return rows(lists.trigram);
    if (sql.includes("e.body ilike any($1::text[])")) return rows(lists.substring);
    if (sql.includes("from life_embeddings emb")) return rows(lists.semantic);
    if (sql.includes("= any($1::text[])")) {
      // hydration returns rows in arbitrary order; recall must restore the fused order
      const wanted = [...(params[0] as string[])].reverse();
      return { rows: wanted.map((id) => eventRow(id)), rowCount: wanted.length };
    }
    return { rows: [], rowCount: 0 };
  });
}

function txSql(): string[] {
  return mocks.transactionQuery.mock.calls.map(([sql]) => String(sql));
}

function callFor(fragment: string) {
  return mocks.transactionQuery.mock.calls.find(([sql]) => String(sql).includes(fragment));
}

describe.sequential("life archive recall (RRF over candidate lists)", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_SEMANTIC_MIN_SIMILARITY;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    mocks.query.mockResolvedValue({ rows: [{ extversion: "0.8.2" }], rowCount: 1 });
    resetRecallCaches();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("sizes the pool and ef_search", () => {
    expect(recallPoolSize(10)).toBe(50);
    expect(recallPoolSize(50)).toBe(200);
    expect(recallPoolSize(250)).toBe(400);
    expect(recallEfSearch(50)).toBe(200);
    expect(recallEfSearch(400)).toBe(1000);
    expect(supportsIterativeScan("0.8.2")).toBe(true);
    expect(supportsIterativeScan("0.7.4")).toBe(false);
    expect(supportsIterativeScan(null)).toBe(false);
  });

  it("escapes LIKE wildcards and builds shared filters", () => {
    expect(escapeLikePattern("50%_a\\b")).toBe("50\\%\\_a\\\\b");
    const params: unknown[] = ["q"];
    expect(buildEventFilters({ eventType: "ticket", sensitivity: "personal", project: "hermes" }, params)).toEqual([
      "e.archived_at is null",
      "not exists (select 1 from life_edges s where s.relation = 'supersedes' and s.to_id = e.id and s.archived_at is null)",
      "e.type = $2",
      "e.sensitivity = $3",
      "(e.metadata->>'project' ilike $4 or e.title ilike $4 or coalesce(e.summary, '') ilike $4)"
    ]);
    expect(params).toEqual(["q", "ticket", "personal", "%hermes%"]);
  });

  it("sets trigram thresholds and ef_search first, then runs three lexical lists", async () => {
    stub({ fts: ["a"], trigram: ["b"], substring: ["a"] });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await new LifeArchiveRepository().recall("프로젝트를", { sessionId: "eval:x" });
    const sql = txSql();
    expect(sql[0]).toContain("set_config('pg_trgm.similarity_threshold', '0.12', true)");
    expect(sql[0]).toContain("set_config('pg_trgm.word_similarity_threshold', '0.5', true)");
    expect(sql[0]).toContain("set_config('hnsw.ef_search', $1, true)");
    expect(sql[0]).not.toContain("hnsw.iterative_scan");
    expect(mocks.transactionQuery.mock.calls[0]![1]).toEqual(["200"]);
    expect(sql.some((text) => text.includes("from life_embeddings"))).toBe(false);
    expect(mocks.query).not.toHaveBeenCalled();
  });

  it("uses an OR tsquery that is null for stop-word-only input", async () => {
    stub({});
    await new LifeArchiveRepository().recall("alpha beta", { sessionId: "eval:x" });
    const fts = callFor("from life_events e, q")!;
    expect(String(fts[0])).toContain("case when numnode(plainto_tsquery('simple', $1)) = 0 then null");
    expect(String(fts[0])).toContain("to_tsquery('simple', replace(plainto_tsquery('simple', $1)::text, ' & ', ' | '))");
    expect(String(fts[0])).toContain("order by score desc, e.occurred_at desc");
    expect(fts[1]).toEqual(["alpha beta", 50]);
  });

  it("uses index-friendly trigram operators on bare columns", async () => {
    stub({});
    await new LifeArchiveRepository().recall("hermes", { sessionId: "eval:x" });
    const trigram = String(callFor("<% e.title")![0]);
    expect(trigram).toContain("(e.title % $1 or e.summary % $1 or $1 <% e.title or $1 <% e.summary)");
    expect(trigram).not.toMatch(/similarity\([^)]*\) > 0\.12/);
  });

  it("passes an escaped substring pattern and skips it for one-character queries", async () => {
    stub({});
    await new LifeArchiveRepository().recall("50%_off", { sessionId: "eval:x", eventType: "ticket" });
    const substring = callFor("e.body ilike any($1::text[])")!;
    expect(String(substring[0])).toContain("(e.title ilike any($1::text[]) or e.summary ilike any($1::text[]) or e.body ilike any($1::text[]))");
    expect(substring[1]).toEqual([["%50\\%\\_off%"], "ticket", 50]);
    mocks.transactionQuery.mockClear();
    await new LifeArchiveRepository().recall("x", { sessionId: "eval:x" });
    expect(txSql().some((text) => text.includes("e.body ilike"))).toBe(false);
    // Korean particles add the stem as another pattern.
    mocks.transactionQuery.mockClear();
    await new LifeArchiveRepository().recall("마이그레이션은 일정", { sessionId: "eval:x" });
    expect(callFor("e.body ilike any($1::text[])")![1]).toEqual([["%마이그레이션은 일정%", "%마이그레이션%"], 50]);
  });

  it("adds the semantic list only with an embedding, limiting the inner KNN to least(pool*4, ef)", async () => {
    stub({ fts: ["a", "b"], semantic: ["c", "a"] });
    process.env.HERMES_SEMANTIC_MIN_SIMILARITY = "0.3";
    const results = await new LifeArchiveRepository().recall("hermes", {
      sessionId: "eval:x",
      limit: 10,
      embedding: [0.5, 0.5],
      embeddingModel: "text-embedding-3-small",
      project: "archive"
    });
    expect(txSql()[0]).toContain("set_config('hnsw.iterative_scan', 'relaxed_order', true)");
    const semantic = callFor("from life_embeddings emb")!;
    const text = String(semantic[0]);
    expect(text).toContain("order by emb.embedding <=> $1::vector");
    expect(text).toContain("limit $3");
    expect(text).toContain("select id, min(distance) as distance from knn group by id");
    expect(text).toContain("1 - best.distance >= $4");
    expect(semantic[1]).toEqual(["[0.50000000,0.50000000]", "text-embedding-3-small", 200, 0.3, "%archive%", 50]);
    expect(results.map((item) => [item.event.id, item.matchKind, item.matchedBy])).toEqual([
      ["a", "keyword+semantic", ["fts", "semantic"]],
      ["c", "semantic", ["semantic"]],
      ["b", "keyword", ["fts"]]
    ]);
    expect(results[0]!.score).toBeCloseTo(1 / 61 + 1 / 62, 12);
  });

  it("hydrates fused ids once with explicit columns and keeps the fused order", async () => {
    stub({ fts: ["a", "b"], trigram: ["b"], substring: ["c"] });
    const results = await new LifeArchiveRepository().recall("hermes", { sessionId: "eval:x" });
    const hydrate = callFor("= any($1::text[])")!;
    // Summary projection: no body, a body excerpt and its length instead (P06).
    expect(String(hydrate[0])).toContain("select e.id, e.occurred_at, e.type, e.sensitivity, e.title, e.summary, e.confidence");
    expect(String(hydrate[0])).toContain("left(e.body, 280) as body_excerpt");
    const withoutExcerpt = String(hydrate[0]).replace("left(e.body, 280)", "").replace("coalesce(e.body, '')", "");
    expect(withoutExcerpt).not.toMatch(/e\.body|search_vector/);
    expect(String(hydrate[0])).not.toContain("e.*");
    expect(hydrate[1]).toEqual([["b", "a", "c"]]);
    expect(results.map((item) => item.event.id)).toEqual(["b", "a", "c"]);
    expect(results[0]!.reason).toContain("fts #2");
  });

  it("does not run candidate SQL for an empty query and returns recent events with score 0", async () => {
    mocks.query.mockReset();
    mocks.query.mockResolvedValueOnce({ rows: [eventRow("r1")], rowCount: 1 });
    const results = await new LifeArchiveRepository().recall("   ");
    expect(results).toEqual([expect.objectContaining({ matchKind: "recent", score: 0, matchedBy: [] })]);
    expect(String(mocks.query.mock.calls[0]![0])).not.toContain("select *");
    expect(mocks.transactionQuery).not.toHaveBeenCalled();
  });

  it("lets timeline ask for up to 250 events and project_status for up to 100", async () => {
    stub({});
    const repo = new LifeArchiveRepository();
    await repo.timeline("hermes", { limit: 250, sessionId: "eval:x" });
    expect(callFor("from life_events e, q")![1]).toEqual(["hermes", 400]);
    expect(mocks.transactionQuery.mock.calls[0]![1]).toEqual(["1000"]);
    mocks.transactionQuery.mockClear();
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 }); // no exact project match: fuzzy fallback
    await repo.projectStatus("hermes", 100, { sessionId: "eval:x" });
    expect(callFor("from life_events e, q")![1]).toEqual(["hermes", "%hermes%", 400]);
    mocks.transactionQuery.mockClear();
    await repo.recall("hermes", { limit: 250, sessionId: "eval:x" });
    expect(callFor("from life_events e, q")![1]).toEqual(["hermes", 200]);
  });

  it("returns chain heads only by default and every version with include_history", async () => {
    const heads = "not exists (select 1 from life_edges s where s.relation = 'supersedes' and s.to_id = e.id and s.archived_at is null)";
    stub({ fts: ["a"], trigram: ["a"], substring: ["a"] });
    const repo = new LifeArchiveRepository();
    await repo.recall("hermes", { sessionId: "eval:x", project: "hermes" });
    for (const fragment of ["from life_events e, q", "<% e.title", "e.body ilike any($1"]) {
      expect(String(callFor(fragment)![0])).toContain(heads);
    }
    expect(String(callFor("= any($1::text[])")![0])).not.toContain("superseded_by");

    mocks.transactionQuery.mockClear();
    const results = await repo.recall("hermes", { sessionId: "eval:x", includeHistory: true });
    for (const fragment of ["from life_events e, q", "<% e.title", "e.body ilike any($1"]) {
      expect(String(callFor(fragment)![0])).not.toContain(heads);
    }
    expect(String(callFor("= any($1::text[])")![0])).toContain("as superseded_by");
    expect(results.map((item) => item.event.id)).toEqual(["a"]);

    mocks.query.mockReset();
    mocks.query.mockResolvedValue({ rows: [eventRow("r1")], rowCount: 1 });
    await repo.recent(5);
    expect(String(mocks.query.mock.calls[0]![0])).toContain(heads);
    mocks.query.mockClear();
    const recent = await repo.recent(5, { includeHistory: true });
    expect(String(mocks.query.mock.calls[0]![0])).not.toContain(heads);
    expect(String(mocks.query.mock.calls[0]![0])).toContain("as superseded_by");
    expect(recent[0]).not.toHaveProperty("supersededBy");

    mocks.query.mockResolvedValue({ rows: [{ ...eventRow("old"), superseded_by: "new" }], rowCount: 1 });
    expect((await repo.recent(5, { includeHistory: true }))[0]!.supersededBy).toBe("new");
  });

  it("applies heads-only to timeline and project_status unless include_history", async () => {
    const heads = "s.relation = 'supersedes' and s.to_id = e.id";
    stub({});
    const repo = new LifeArchiveRepository();
    await repo.timeline("hermes", { sessionId: "eval:x" });
    expect(String(callFor("from life_events e, q")![0])).toContain(heads);
    mocks.transactionQuery.mockClear();
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
    await repo.projectStatus("hermes", 10, { sessionId: "eval:x", includeHistory: true });
    expect(String(callFor("from life_events e, q")![0])).not.toContain(heads);
  });

  it("project_status selects by exact project key or project-entity link before any fuzzy recall", async () => {
    stub({});
    mocks.query.mockResolvedValue({ rows: [{ ...eventRow("p1"), body_excerpt: "we are blocked on review" }], rowCount: 1 });
    const status = await new LifeArchiveRepository().projectStatus("  Hermes ", 10, { sessionId: "eval:x" });
    expect(mocks.transactionQuery).not.toHaveBeenCalled();
    const [sql, params] = mocks.query.mock.calls[0]!;
    expect(String(sql)).toContain("lower(btrim(e.metadata->>'project')) = lower(btrim($1::text))");
    expect(String(sql)).toContain("en.type = 'project' and en.name_key = lower(btrim($1::text))");
    expect(String(sql)).toContain("from life_entity_merges m");
    expect(String(sql)).toContain("s.relation = 'supersedes' and s.to_id = e.id");
    expect(String(sql)).not.toContain("ilike");
    expect((params as unknown[])[0]).toBe("Hermes");
    expect((params as unknown[]).at(-1)).toBe(10);
    expect(status.recentEvents.map((event) => event.id)).toEqual(["p1"]);
    expect(status.possibleBlockers.map((event) => event.id)).toEqual(["p1"]);
  });
});
