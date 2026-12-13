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

import { EvalRepository, resolveGoldenSampleSize } from "../../src/remote/evaluation.js";

const originalEnv = { ...process.env };

function candidate(id: string) {
  return { id, title: `t ${id}`, summary: null, body: "b", type: "event", occurred_at: new Date("2026-12-01T00:00:00Z") };
}

function sqlOf(index: number): string {
  return String(mocks.query.mock.calls[index]?.[0] ?? "");
}

function paramsOf(index: number): unknown[] {
  return (mocks.query.mock.calls[index]?.[1] ?? []) as unknown[];
}

describe.sequential("evaluation repository", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("resolves --n auto to 60 for the first set and 8 per refresh", () => {
    expect(resolveGoldenSampleSize("auto", 0)).toBe(60);
    expect(resolveGoldenSampleSize("auto", 75)).toBe(8);
    expect(resolveGoldenSampleSize("12", 75)).toBe(12);
    expect(() => resolveGoldenSampleSize("0", 0)).toThrow(/--n/);
    expect(() => resolveGoldenSampleSize("many", 0)).toThrow(/--n/);
  });

  it("samples the first golden set randomly, excluding legal_sensitive and hermes_turn events", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ count: "0" }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [candidate("a"), candidate("b")], rowCount: 2 });
    const sampled = await new EvalRepository().sampleEventsForGolden({ n: 60 });
    expect(sampled.map((item) => item.id)).toEqual(["a", "b"]);
    const sql = sqlOf(1);
    expect(sql).toContain("e.archived_at is null");
    expect(sql).toContain("e.source_kind <> 'hermes_turn'");
    expect(sql).toContain("($2::boolean or e.sensitivity <> 'legal_sensitive')");
    expect(sql).toContain("gq.kind = 'golden' and gq.expected_event_id = e.id");
    expect(sql).toContain("left(e.body, 1500)");
    expect(sql).toContain("order by random()");
    expect(paramsOf(1)).toEqual([60, false]);
  });

  it("refresh: takes events newer than the newest golden query first and stops when enough", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ count: "60" }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [candidate("n1"), candidate("n2")], rowCount: 2 });
    const sampled = await new EvalRepository().sampleEventsForGolden({ n: 2, includeLegal: true });
    expect(sampled.map((item) => item.id)).toEqual(["n1", "n2"]);
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(sqlOf(1)).toContain("e.created_at > (select max(created_at) from life_eval_queries where kind = 'golden')");
    expect(paramsOf(1)).toEqual([2, true]);
  });

  it("refresh: fills with random older events when too few new ones exist", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ count: "60" }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [candidate("n1")], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [candidate("o1"), candidate("o2")], rowCount: 2 });
    const sampled = await new EvalRepository().sampleEventsForGolden({ n: 3 });
    expect(sampled.map((item) => item.id)).toEqual(["n1", "o1", "o2"]);
    const sql = sqlOf(2);
    expect(sql).toContain("e.created_at <= (select max(created_at) from life_eval_queries where kind = 'golden')");
    expect(sql).toContain("not (e.id = any($3::text[]))");
    expect(sql).toContain("e.sensitivity <> 'legal_sensitive'");
    expect(paramsOf(2)).toEqual([2, false, ["n1"]]);
  });

  it("imports golden questions only for known events and ignores duplicates", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ id: "e1" }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    const result = await new EvalRepository().insertGoldenQueries(
      [
        { event_id: "e1", question: "what did we decide?" },
        { event_id: "missing", question: "where is it?" }
      ],
      "claude-weekly"
    );
    expect(result).toEqual({ inserted: 0, duplicates: 1, unknownEventIds: ["missing"] });
    expect(sqlOf(1)).toContain("on conflict do nothing");
    expect(paramsOf(1)[1]).toEqual(["what did we decide?"]);
    expect(paramsOf(1)[3]).toBe("claude-weekly");
  });

  it("samples real queries from logged recall tools only, excluding marker sessions, short/long and legal queries", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ count: "10" }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [{ query: "embedding provider", filters: { sensitivity: null } }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    await new EvalRepository().sampleRealQueries({ n: 20, max: 100 });
    const sql = sqlOf(1);
    expect(sql).toContain("h.tool = any($1::text[])");
    expect(paramsOf(1)[0]).toEqual(["recall_events", "life_recall"]);
    expect(sql).toContain("h.session_id not like 'eval:%'");
    expect(sql).toContain("h.session_id not like 'dashboard:%'");
    expect(sql).toContain("char_length(h.query) between 3 and 1000");
    expect(sql).toContain("coalesce(h.filters->>'sensitivity', '') <> 'legal_sensitive'");
    expect(sql).toContain("not exists (select 1 from life_eval_queries q where q.kind = 'real' and q.query = c.query)");
    expect(paramsOf(1)[2]).toBe(20);
    expect(sqlOf(2)).toContain("jsonb_build_object('filters', q.filters)");
    expect(sqlOf(3)).toContain("where kind = $1");
    expect(paramsOf(3)).toEqual(["real", 100]);
  });

  it("refreshes real queries without exceeding max", async () => {
    mocks.query
      .mockResolvedValueOnce({ rows: [{ count: "100" }], rowCount: 1 })
      .mockResolvedValueOnce({ rows: [], rowCount: 0 });
    await new EvalRepository().sampleRealQueries({ n: 20, max: 100 });
    expect(mocks.query).toHaveBeenCalledTimes(2);
    expect(sqlOf(1)).toContain("from life_eval_queries");
  });

  it("stores a run and its results in one transaction", async () => {
    mocks.transactionQuery.mockResolvedValue({ rows: [], rowCount: 1 });
    await new EvalRepository().insertRun(
      {
        id: "life_evalrun_1",
        kind: "golden",
        transport: "stdio",
        k: 10,
        metrics: { mrr: 1 },
        config: {},
        startedAt: new Date(),
        finishedAt: new Date()
      },
      [{ queryId: "q1", rank: 1, topIds: ["e1"] }]
    );
    expect(mocks.transactionQuery).toHaveBeenCalledTimes(2);
    expect(String(mocks.transactionQuery.mock.calls[0]![0])).toContain("insert into life_eval_runs");
    expect(mocks.transactionQuery.mock.calls[0]![1]![5]).toBe(1);
    expect(String(mocks.transactionQuery.mock.calls[1]![0])).toContain("insert into life_eval_results");
  });
});
