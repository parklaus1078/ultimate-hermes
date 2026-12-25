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

import { buildContextPack, checkpointBlock, estimateTokens, inferProject } from "../../src/remote/contextPack.js";
import { CORE_MEMORY_FRAME_LINE, CoreMemoryRepository } from "../../src/remote/coreMemory.js";
import { EdgeRepository, type Neighborhood } from "../../src/remote/edges.js";
import {
  LifeArchiveRepository,
  type LifeArchiveEvent,
  type LifeArchiveEventSummary,
  type RecallResult
} from "../../src/remote/lifeArchive.js";

const originalEnv = { ...process.env };
const at = new Date("2026-12-01T00:00:00Z");

function summary(id: string, overrides: Partial<LifeArchiveEventSummary> = {}): LifeArchiveEventSummary {
  return {
    id,
    occurredAt: at,
    type: "document",
    sensitivity: "personal",
    title: `title ${id}`,
    summary: `summary of ${id}`,
    summaryIsExcerpt: false,
    bodyChars: 100,
    confidence: "agent_inferred",
    createdByProfile: "test",
    sessionId: null,
    platform: "remote_mcp",
    sourceKind: "manual_note",
    project: null,
    metadata: {},
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    ...overrides
  };
}

function hit(event: LifeArchiveEventSummary): RecallResult {
  return { event, matchKind: "keyword", score: 0.03, matchedBy: ["fts"], reason: "test" };
}

function fullEvent(id: string, overrides: Partial<LifeArchiveEvent> = {}): LifeArchiveEvent {
  return {
    id,
    occurredAt: at,
    type: "checkpoint",
    sensitivity: "personal",
    title: `Checkpoint ${id}`,
    summary: "Goal: g",
    body: "## Goal\ng",
    confidence: "agent_inferred",
    createdByProfile: "test",
    sessionId: "s1",
    platform: "cli",
    sourceKind: "checkpoint",
    metadata: { project: "Hermes" },
    createdAt: at,
    updatedAt: at,
    archivedAt: null,
    ...overrides
  };
}

type Setup = {
  results?: RecallResult[];
  recent?: LifeArchiveEventSummary[];
  checkpoint?: LifeArchiveEvent | null;
  tickets?: LifeArchiveEvent[];
  neighborhood?: Neighborhood;
  trailRows?: Array<Record<string, unknown>>;
  archivedIds?: string[];
  identity?: string;
};

function setup(options: Setup = {}) {
  const recall = vi.spyOn(LifeArchiveRepository.prototype, "recall").mockResolvedValue(options.results ?? []);
  const recent = vi.spyOn(LifeArchiveRepository.prototype, "recent").mockResolvedValue(options.recent ?? []);
  const latestCheckpoint = vi.spyOn(LifeArchiveRepository.prototype, "latestCheckpoint").mockResolvedValue(options.checkpoint ?? null);
  const latestByType = vi.spyOn(LifeArchiveRepository.prototype, "latestByType").mockResolvedValue(options.tickets ?? []);
  const neighborhood = vi
    .spyOn(EdgeRepository.prototype, "neighborhood")
    .mockResolvedValue(options.neighborhood ?? { nodes: [], edges: [], truncated: false });
  const headsOf = vi.spyOn(EdgeRepository.prototype, "headsOf").mockImplementation(async (_db, ids) => new Map(ids.map((id) => [id, id])));
  vi.spyOn(CoreMemoryRepository.prototype, "getProfile").mockResolvedValue({
    identity: options.identity ? { content: options.identity, updatedAt: at } : null,
    preferences: null,
    active_projects: null,
    notes: null
  });
  vi.spyOn(CoreMemoryRepository.prototype, "latestSnapshots").mockResolvedValue([]);
  vi.spyOn(CoreMemoryRepository.prototype, "getSnapshot").mockResolvedValue(null);
  mocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes("from life_events where id = any($1::text[]) and archived_at is null")) {
      return { rows: options.trailRows ?? [], rowCount: (options.trailRows ?? []).length };
    }
    if (sql.includes("from life_events where id = any($1::text[]) and archived_at is not null")) {
      const rows = (options.archivedIds ?? []).map((id) => ({ id }));
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  });
  return { recall, recent, latestCheckpoint, latestByType, neighborhood, headsOf };
}

function edge(id: string, fromId: string, toId: string, relation: string) {
  return { id, fromId, toId, relation, createdAt: at, metadata: {}, createdByProfile: null, createdBy: null, archivedAt: null };
}

describe.sequential("context_pack", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("estimates tokens: 4 ASCII characters or 1.5 other characters per token", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("abcd")).toBe(1);
    expect(estimateTokens("abcde")).toBe(2);
    expect(estimateTokens("프로젝트")).toBe(3);
    expect(estimateTokens("ab 가나")).toBe(Math.ceil(3 / 4 + 2 / 1.5));
  });

  it("layers core memory, project state, decisions first, then recent events; no hardcoded boilerplate", async () => {
    const spies = setup({
      identity: "Kay",
      results: [
        hit(summary("doc1", { project: "Hermes" })),
        hit(summary("dec1", { type: "decision", confidence: "human_confirmed", project: "Hermes" }))
      ],
      recent: [summary("doc1"), summary("r1", { title: "Recent one" })],
      checkpoint: fullEvent("cp1")
    });
    const pack = await buildContextPack({ query: "hermes", project: "Hermes", sessionId: "eval:t" });
    expect(pack.startsWith("# Life Archive Context Pack: hermes\n")).toBe(true);
    expect(pack).not.toMatch(/Source of Truth|Notion|Linear/);
    const order = ["## Core Memory", "## Project State: Hermes", "## Relevant Records", "### Relevant decisions", "### Other relevant records", "## Recent Events"];
    const positions = order.map((heading) => pack.indexOf(heading));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    expect(pack).toContain(`## Core Memory\n${CORE_MEMORY_FRAME_LINE}`);
    expect(pack).toContain("- [dec1] 2026-12-01 decision/human_confirmed: title dec1 - summary of dec1");
    expect(pack).toContain("- [r1] 2026-12-01 document: Recent one");
    expect(pack).toMatch(/\nSemantic recall: disabled\. Token estimate: \d+\/4000\. Use get_event\(id\) for full detail\.$/);
    const footerTokens = Number(/Token estimate: (\d+)\//.exec(pack)![1]);
    expect(footerTokens).toBe(estimateTokens(pack));
    // Only layer 3 recalls (and so writes life_recall_hits).
    expect(spies.recall).toHaveBeenCalledTimes(1);
    expect(spies.recall.mock.calls[0]![1]).toMatchObject({ tool: "context_pack", limit: 12, project: "Hermes", sessionId: "eval:t" });
    expect(spies.latestCheckpoint.mock.calls[0]![1]).toBe("Hermes");
    expect(spies.latestByType.mock.calls[0]!.slice(1)).toEqual(["Hermes", ["ticket"], 1]);
  });

  it("does not repeat an event across layers", async () => {
    setup({
      results: [hit(summary("cp1", { type: "checkpoint" })), hit(summary("doc1"))],
      recent: [summary("cp1"), summary("doc1"), summary("new1")],
      checkpoint: fullEvent("cp1")
    });
    const pack = await buildContextPack({ query: "hermes", project: "Hermes" });
    expect(pack.match(/\[cp1\]/g)).toHaveLength(1);
    expect(pack.match(/\[doc1\]/g)).toHaveLength(1);
    expect(pack).toContain("[new1]");
  });

  it("cuts layers to a tiny budget and says how many records were left out", async () => {
    const many = Array.from({ length: 12 }, (_, index) =>
      hit(summary(`doc${index}`, { summary: "한국어 요약 ".repeat(40), title: `긴 제목 ${index}` }))
    );
    setup({ results: many, recent: Array.from({ length: 10 }, (_, index) => summary(`r${index}`)) });
    const pack = await buildContextPack({ query: "hermes", tokenBudget: 500 });
    expect(pack).toMatch(/\(\+\d+ more - narrow the query or call get_event\)/);
    const footerTokens = Number(/Token estimate: (\d+)\/500/.exec(pack)![1]);
    expect(footerTokens).toBeLessThanOrEqual(500);
    expect(estimateTokens(pack)).toBeLessThanOrEqual(500);
  });

  it("rolls unused shares forward: without core memory and project the records get more room", async () => {
    const many = Array.from({ length: 12 }, (_, index) => hit(summary(`doc${index}`, { summary: "x".repeat(240) })));
    setup({ results: many });
    const pack = await buildContextPack({ query: "hermes", tokenBudget: 4000 });
    expect(pack).not.toContain("more - narrow the query");
    for (let index = 0; index < 12; index += 1) expect(pack).toContain(`[doc${index}]`);
  });

  it("infers the project when at least half of the top hits share it", async () => {
    let spies = setup({
      results: [hit(summary("a", { project: "Hermes" })), hit(summary("b", { project: "hermes" })), hit(summary("c", { project: "Other" }))],
      checkpoint: fullEvent("cp1")
    });
    let pack = await buildContextPack({ query: "what next" });
    expect(pack).toContain("## Project State: Hermes (inferred from the top results)");
    expect(spies.latestCheckpoint.mock.calls[0]![1]).toBe("Hermes");
    expect(spies.recall.mock.calls[0]![1]).toMatchObject({ project: undefined });
    vi.restoreAllMocks();

    spies = setup({
      results: [hit(summary("a", { project: "Hermes" })), hit(summary("b", { project: "Other" })), hit(summary("c")), hit(summary("d"))]
    });
    // 1 of 4 is not enough; exactly half is (checked through inferProject directly).
    pack = await buildContextPack({ query: "what next" });
    expect(pack).not.toContain("## Project State");
    expect(spies.latestCheckpoint).not.toHaveBeenCalled();
    expect(inferProject([hit(summary("a", { project: "X" })), hit(summary("b"))])).toBe("X");
    expect(inferProject([])).toBeUndefined();
  });

  it("renders the checkpoint from the full metadata.checkpoint", () => {
    const block = checkpointBlock(
      fullEvent("cp1", {
        metadata: {
          project: "Hermes",
          checkpoint: { goal: "Ship P06", state: "Tests  green\nDocs pending", openQuestions: ["Budget split?"], nextSteps: ["Write docs", "Run eval"] }
        }
      })
    );
    expect(block).toContain("### Latest checkpoint\n- [cp1] 2026-12-01 checkpoint: Checkpoint cp1");
    expect(block).toContain("  - Goal: Ship P06");
    expect(block).toContain("  - State: Tests green Docs pending");
    expect(block).toContain("  - Open questions: Budget split?");
    expect(block).toContain("  - Next steps: 1. Write docs 2. Run eval");
  });

  it("walks the edges from the latest checkpoint and ticket (resume traversal) and lists them by relation", async () => {
    const spies = setup({
      checkpoint: fullEvent("cp1", { metadata: { project: "Hermes", checkpoint: { goal: "Resume", state: "Half done", nextSteps: ["Finish"] } } }),
      tickets: [fullEvent("t1", { type: "ticket", title: "ENG-1 Build pack", summary: "ticket summary" })],
      neighborhood: {
        nodes: [
          { id: "cp1", depth: 0 },
          { id: "t1", depth: 0 },
          { id: "dec9", depth: 1 },
          { id: "proj", depth: 1 },
          { id: "gone", depth: 1 }
        ],
        edges: [
          edge("e1", "cp1", "dec9", "touches"),
          edge("e2", "t1", "proj", "part_of"),
          edge("e3", "cp1", "gone", "touches"),
          edge("e4", "cp1", "t1", "touches")
        ],
        truncated: false
      },
      // "gone" is archived: the hydration query filters it out.
      trailRows: [
        { id: "dec9", type: "decision", title: "Use RRF", occurred_at: at },
        { id: "proj", type: "project", title: "Hermes", occurred_at: at }
      ]
    });
    const pack = await buildContextPack({ query: "resume", project: "Hermes" });
    expect(spies.neighborhood).toHaveBeenCalledTimes(1);
    expect(spies.neighborhood.mock.calls[0]![1]).toEqual(["cp1", "t1"]);
    expect(spies.neighborhood.mock.calls[0]![2]).toEqual({ depth: 2, limit: 40 });
    expect(pack).toContain("  - Next steps: 1. Finish");
    expect(pack).toContain("### Latest ticket\n- [t1] 2026-12-01 ticket/agent_inferred: ENG-1 Build pack - ticket summary");
    expect(pack).toContain("### Resume trail (edges from the latest checkpoint and ticket)\n**touches**\n- [dec9] 2026-12-01 decision: Use RRF (touches from cp1)");
    expect(pack).toContain("**part_of**\n- [proj] 2026-12-01 project: Hermes (part_of from t1)");
    expect(pack).not.toContain("[gone]");
    const hydrate = mocks.query.mock.calls.find(([sql]) => String(sql).includes("archived_at is null"))!;
    expect(hydrate[1]).toEqual([["dec9", "proj", "gone"]]);
  });

  it("never walks through an archived event: neither its id nor a neighbour reached only through it is listed", async () => {
    setup({
      checkpoint: fullEvent("cp1", { metadata: { project: "Hermes", checkpoint: { goal: "Resume", state: "s", nextSteps: [] } } }),
      neighborhood: {
        nodes: [
          { id: "cp1", depth: 0 },
          { id: "gone", depth: 1 },
          { id: "behind", depth: 2 },
          { id: "kept", depth: 1 }
        ],
        edges: [edge("e1", "cp1", "gone", "touches"), edge("e2", "gone", "behind", "caused_by"), edge("e3", "cp1", "kept", "touches")],
        truncated: false
      },
      archivedIds: ["gone"],
      trailRows: [
        { id: "behind", type: "decision", title: "Only via the removed event", occurred_at: at },
        { id: "kept", type: "decision", title: "Direct", occurred_at: at }
      ]
    });
    const pack = await buildContextPack({ query: "resume", project: "Hermes" });
    expect(pack).toContain("- [kept] 2026-12-01 decision: Direct (touches from cp1)");
    expect(pack).not.toContain("gone");
    expect(pack).not.toContain("behind");
    const hydrate = mocks.query.mock.calls.find(([sql]) => String(sql).includes("and archived_at is null"))!;
    expect(hydrate[1]).toEqual([["kept"]]);
  });

  it("validates tokenBudget and accepts the token_budget alias", async () => {
    setup({});
    await expect(buildContextPack({ query: "x", tokenBudget: 100 })).rejects.toThrow();
    await expect(buildContextPack({ query: "x", tokenBudget: 20_001 })).rejects.toThrow();
    await expect(buildContextPack({ query: "" })).rejects.toThrow();
    expect(await buildContextPack({ query: "x", token_budget: 700 })).toMatch(/Token estimate: \d+\/700\./);
    expect(await buildContextPack({ query: "x", tokenBudget: "900" })).toMatch(/Token estimate: \d+\/900\./);
  });

  it("still answers when the project state cannot be read", async () => {
    setup({ results: [hit(summary("doc1"))] });
    vi.spyOn(LifeArchiveRepository.prototype, "latestCheckpoint").mockRejectedValue(new Error("boom"));
    const pack = await buildContextPack({ query: "hermes", project: "Hermes" });
    expect(pack).toContain("[doc1]");
  });
});
