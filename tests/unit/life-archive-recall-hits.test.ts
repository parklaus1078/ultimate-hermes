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

import { remoteTools } from "../../src/remote/tools.js";
import { isUntrackedSession, LifeArchiveRepository, UNTRACKED_SESSION_PREFIXES } from "../../src/remote/lifeArchive.js";

const originalEnv = { ...process.env };

function eventRow(id: string) {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id,
    occurred_at: now,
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
    created_at: now,
    updated_at: now,
    archived_at: null,
    score: 0.5,
    match_kind: "keyword"
  };
}

/** Recall runs its candidate lists in one transaction: the FTS list returns `ids`, hydration returns their rows. */
function stubRecall(ids: string[]) {
  mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("from life_events e, q")) return { rows: ids.map((id) => ({ id, score: 0.5 })), rowCount: ids.length };
    if (sql.includes("= any($1::text[])")) {
      const wanted = params[0] as string[];
      return { rows: wanted.map((id) => eventRow(id)), rowCount: wanted.length };
    }
    return { rows: [], rowCount: 0 };
  });
}

function insertCalls() {
  return mocks.query.mock.calls.filter(([sql]) => String(sql).includes("insert into life_recall_hits"));
}

describe.sequential("recall hit instrumentation", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("recognises marker sessions", () => {
    expect(UNTRACKED_SESSION_PREFIXES).toEqual(["eval:", "dashboard:"]);
    expect(isUntrackedSession("eval:life_evalrun_1")).toBe(true);
    expect(isUntrackedSession("eval:real:abc")).toBe(true);
    expect(isUntrackedSession("dashboard:browse")).toBe(true);
    expect(isUntrackedSession("codex-session")).toBe(false);
    expect(isUntrackedSession(undefined)).toBe(false);
  });

  it("never logs recalls from evaluation sessions", async () => {
    stubRecall(["e1"]);
    const results = await new LifeArchiveRepository().recall("hermes", { sessionId: "eval:life_evalrun_1", tool: "recall_events" });
    expect(results).toHaveLength(1);
    expect(insertCalls()).toHaveLength(0);
  });

  it("logs rank, tool, fusion and filters for normal recalls", async () => {
    stubRecall(["e1", "e2"]);
    mocks.query.mockResolvedValueOnce({ rows: [], rowCount: 2 });
    await new LifeArchiveRepository().recall("hermes", {
      sessionId: "s1",
      tool: "recall_events",
      sensitivity: "personal",
      project: "archive"
    });
    const [sql, params] = insertCalls()[0]!;
    expect(sql).toContain("(id, query, event_id, match_kind, score, session_id, rank, tool, fusion, filters)");
    expect(params).toHaveLength(20);
    expect(params.slice(1, 10)).toEqual([
      "hermes",
      "e1",
      "keyword",
      1 / 61,
      "s1",
      1,
      "recall_events",
      "rrf",
      JSON.stringify({ type: null, sensitivity: "personal", project: "archive", entity: null })
    ]);
    expect(params[12]).toBe("e2");
    expect(params[16]).toBe(2);
  });

  it("writes one 'none' row when nothing matched", async () => {
    stubRecall([]);
    mocks.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });
    const results = await new LifeArchiveRepository().recall("nothing matches", { sessionId: "s1", tool: "timeline" });
    expect(results).toEqual([]);
    const [, params] = insertCalls()[0]!;
    expect(params).toHaveLength(10);
    expect(params[2]).toBeNull();
    expect(params[3]).toBe("none");
    expect(params[4]).toBe(0);
    expect(params[6]).toBeNull();
    expect(params[7]).toBe("timeline");
  });

  it("does not fail the read when the hit insert is rejected", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failure = new Error("permission denied for table life_recall_hits containing secret query");
    failure.name = "DatabaseError";
    stubRecall(["e1"]);
    mocks.query.mockRejectedValueOnce(failure);
    const results = await new LifeArchiveRepository().recall("hermes", { sessionId: "s1", tool: "recall_events" });
    expect(results).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toEqual({ event: "recall_hit_insert_failed", error: "DatabaseError" });
    expect(String(warn.mock.calls[0]![0])).not.toContain("hermes");
  });

  it("tags project_status recalls with their tool", async () => {
    stubRecall(["e1"]);
    mocks.query.mockResolvedValueOnce({ rows: [], rowCount: 1 });
    await new LifeArchiveRepository().projectStatus("archive", 5);
    const [, params] = insertCalls()[0]!;
    expect(params[7]).toBe("project_status");
  });

  it("passes the calling tool name from every recall handler", async () => {
    const seen: string[] = [];
    stubRecall(["e1"]);
    mocks.query.mockImplementation(async (sql: string, params: unknown[]) => {
      if (sql.includes("insert into life_recall_hits")) seen.push(String(params[7]));
      return { rows: [], rowCount: 1 };
    });
    await remoteTools.recall_events({ query: "hermes" });
    await remoteTools.timeline({ topic: "hermes" });
    await remoteTools.context_pack({ query: "hermes" });
    await remoteTools.project_status({ project: "hermes" });
    expect(seen).toEqual(["recall_events", "timeline", "context_pack", "project_status"]);
  });
});
