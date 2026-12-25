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
  bodyExcerpt,
  capSummaryMetadata,
  DETAIL_HINT,
  LifeArchiveRepository,
  summaryColumns,
  summaryFromRow,
  SUMMARY_METADATA_MAX_CHARS
} from "../../src/remote/lifeArchive.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };
const at = new Date("2026-12-01T00:00:00Z");

/** A summary row as the list SQL returns it (no body column). */
function summaryRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    occurred_at: at,
    type: "decision",
    sensitivity: "personal",
    title: `title ${id}`,
    summary: null,
    confidence: "agent_inferred",
    created_by_profile: "test",
    session_id: null,
    platform: "remote_mcp",
    source_kind: "manual_note",
    metadata: { project: "Hermes" },
    created_at: at,
    updated_at: at,
    archived_at: null,
    body_excerpt: "The body starts here.",
    body_chars: 21,
    ...overrides
  };
}

/** Everything a list query may read except the excerpt helpers. */
function assertSummarySql(sql: string) {
  expect(sql).not.toContain("e.*");
  expect(sql).not.toContain("search_vector");
  const stripped = sql.replace("left(e.body, 280) as body_excerpt", "").replace("char_length(coalesce(e.body, '')) as body_chars", "");
  expect(stripped).not.toMatch(/\be\.body\b/);
  expect(sql).toContain("left(e.body, 280) as body_excerpt");
  expect(sql).toContain("char_length(coalesce(e.body, '')) as body_chars");
}

describe.sequential("summary-first list reads", () => {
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

  it("selects explicit summary columns: no e.*, no body, no search_vector", () => {
    assertSummarySql(`select ${summaryColumns("e")} from life_events e`);
    expect(summaryColumns("e")).toContain("e.updated_at");
  });

  it("recent() returns summaries with the excerpt fallback and updatedAt, never a body", async () => {
    mocks.query.mockResolvedValue({ rows: [summaryRow("a"), summaryRow("b", { summary: "Stored summary" })], rowCount: 2 });
    const events = await new LifeArchiveRepository().recent(5);
    assertSummarySql(String(mocks.query.mock.calls[0]![0]));
    expect(events[0]).toMatchObject({
      id: "a",
      summary: "The body starts here.",
      summaryIsExcerpt: true,
      bodyChars: 21,
      project: "Hermes",
      updatedAt: at
    });
    expect(events[0]).not.toHaveProperty("body");
    expect(events[0]).not.toHaveProperty("body_excerpt");
    expect(events[1]).toMatchObject({ summary: "Stored summary", summaryIsExcerpt: false });
  });

  it("adds an ellipsis to a cut excerpt and returns null without summary or body", () => {
    expect(bodyExcerpt("x".repeat(280), 5_000)).toBe(`${"x".repeat(280)}...`);
    expect(bodyExcerpt("short", 5)).toBe("short");
    expect(bodyExcerpt("", 0)).toBeNull();
    const empty = summaryFromRow(summaryRow("c", { body_excerpt: null, body_chars: 0 }));
    expect(empty).toMatchObject({ summary: null, summaryIsExcerpt: false, bodyChars: 0 });
    const blankSummary = summaryFromRow(summaryRow("d", { summary: "   " }));
    expect(blankSummary).toMatchObject({ summary: "The body starts here.", summaryIsExcerpt: true });
  });

  it("caps metadata above 2000 JSON characters to project, source_system, external_id and auth", () => {
    const big = {
      project: "Hermes",
      source_system: "linear",
      external_id: "ENG-1",
      auth: { sub: "auth0|owner", clientId: null, requestId: null },
      checkpoint: { state: "x".repeat(SUMMARY_METADATA_MAX_CHARS) }
    };
    expect(capSummaryMetadata(big)).toEqual({
      metadata: { project: "Hermes", source_system: "linear", external_id: "ENG-1", auth: big.auth },
      metadataTruncated: true
    });
    expect(capSummaryMetadata({ project: "small" })).toEqual({ metadata: { project: "small" } });
    const row = summaryFromRow(summaryRow("e", { metadata: big }));
    expect(row.metadataTruncated).toBe(true);
    expect(row.metadata).not.toHaveProperty("checkpoint");
    const small = summaryFromRow(summaryRow("f"));
    expect(small).not.toHaveProperty("metadataTruncated");
  });

  it("recall hydration, timeline and project_status return summaries; blockers are found in the excerpt", async () => {
    mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("from life_events e, q")) return { rows: [{ id: "a" }, { id: "b" }], rowCount: 2 };
      if (sql.includes("= any($1::text[])")) {
        return {
          rows: (params[0] as string[]).map((id) =>
            summaryRow(id, id === "b" ? { summary: "All fine", body_excerpt: "Deploy is blocked on review", body_chars: 27 } : {})
          ),
          rowCount: 2
        };
      }
      return { rows: [], rowCount: 0 };
    });
    mocks.query.mockResolvedValue({ rows: [], rowCount: 1 });
    const repo = new LifeArchiveRepository();
    const recall = await repo.recall("hermes", { sessionId: "eval:t" });
    const hydrate = mocks.transactionQuery.mock.calls.find(([sql]) => String(sql).includes("= any($1::text[])"))!;
    assertSummarySql(String(hydrate[0]));
    expect(recall.map((item) => item.event)).toEqual([
      expect.objectContaining({ id: "a", summaryIsExcerpt: true }),
      expect.objectContaining({ id: "b", summary: "All fine" })
    ]);
    for (const item of recall) expect(item.event).not.toHaveProperty("body");

    const timeline = await repo.timeline("hermes", { sessionId: "eval:t" });
    expect(timeline[0]).not.toHaveProperty("body");

    const status = await repo.projectStatus("hermes", 5, { sessionId: "eval:t" });
    expect(status.possibleBlockers.map((event) => event.id)).toEqual(["b"]);
    expect(status.recentEvents[0]).not.toHaveProperty("body");
  });

  it("list tool responses keep their shape and add the get_event hint", async () => {
    mocks.query.mockResolvedValue({ rows: [summaryRow("a")], rowCount: 1 });
    const recent = (await remoteTools.recent_events({ limit: 1 })) as Record<string, unknown>;
    expect(recent).toMatchObject({ sourceTable: "life_events", detail: DETAIL_HINT });
    expect((recent.events as Array<Record<string, unknown>>)[0]).not.toHaveProperty("body");
  });

  it("latestCheckpoint and latestByType still select the FULL metadata and body", async () => {
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const db = { query: mocks.query };
    const repo = new LifeArchiveRepository();
    await repo.latestCheckpoint(db, "Hermes");
    await repo.latestByType(db, "Hermes", ["ticket"], 1);
    for (const [sql] of mocks.query.mock.calls) {
      expect(String(sql)).toContain("e.body");
      expect(String(sql)).toContain("e.metadata");
      expect(String(sql)).not.toContain("body_excerpt");
    }
  });
});
