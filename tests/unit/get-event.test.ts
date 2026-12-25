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

import type { ToolContext } from "../../src/remote/context.js";
import { ArchiveNotFoundError } from "../../src/remote/errors.js";
import { EdgeRepository } from "../../src/remote/edges.js";
import { remoteTools } from "../../src/remote/tools.js";
import { parseGetEventArgs } from "../../src/remote/schemas.js";

const originalEnv = { ...process.env };
const at = new Date("2026-12-01T00:00:00Z");

const readCtx: ToolContext = { principal: { subject: "auth0|reader", clientId: "c", requestId: null, scopes: ["memory:read"] } };
const adminCtx: ToolContext = {
  principal: { subject: "auth0|owner", clientId: "c", requestId: null, scopes: ["memory:read", "memory:admin"] }
};

function fullRow(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    occurred_at: at,
    type: "decision",
    sensitivity: "personal",
    title: `title ${id}`,
    summary: null,
    body: "Full body text.",
    confidence: "agent_inferred",
    created_by_profile: "test",
    session_id: null,
    platform: "remote_mcp",
    source_kind: "manual_note",
    metadata: { project: "Hermes", checkpoint: { goal: "g" } },
    created_at: at,
    updated_at: at,
    archived_at: null,
    superseded_by: null,
    ...overrides
  };
}

type Store = { events: Record<string, Record<string, unknown>>; sources?: Array<Record<string, unknown>> };

function stub(store: Store) {
  mocks.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("from life_events e where e.id = $1")) {
      const row = store.events[String(params[0])];
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("from life_sources")) return { rows: store.sources ?? [], rowCount: (store.sources ?? []).length };
    if (sql.includes("select id, title, type, archived_at from life_events")) {
      const rows = (params[0] as string[]).map((id) => store.events[id]).filter(Boolean);
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  });
}

function edge(id: string, fromId: string, toId: string, relation: string) {
  return { id, fromId, toId, relation, createdAt: at, metadata: {}, createdByProfile: null, createdBy: null, archivedAt: null };
}

describe.sequential("get_event", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    vi.spyOn(EdgeRepository.prototype, "headsOf").mockImplementation(async (_db, ids) => new Map(ids.map((id) => [id, id])));
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("validates arguments: include defaults, comma lists, unknown values and the id length", () => {
    expect(parseGetEventArgs({ id: "life_evt_1" })).toEqual({ id: "life_evt_1" });
    expect(parseGetEventArgs({ id: "x", include: "body, EDGES,body" }).include).toEqual(["body", "edges"]);
    expect(parseGetEventArgs({ id: "x", include: ["history", "sources"] }).include).toEqual(["history", "sources"]);
    expect(() => parseGetEventArgs({ id: "x", include: ["everything"] })).toThrow();
    expect(() => parseGetEventArgs({ id: "" })).toThrow();
    expect(() => parseGetEventArgs({ id: "x".repeat(201) })).toThrow();
  });

  it("returns the body and sources by default, with full metadata and summary fields", async () => {
    stub({
      events: { e1: fullRow("e1") },
      sources: [{ id: "s1", kind: "url", source_uri: "https://example.com", external_id: null, sha256: null, captured_at: at, metadata: {} }]
    });
    const result = (await remoteTools.get_event({ id: "e1" }, readCtx)) as Record<string, any>;
    expect(result).toMatchObject({ sourceTable: "life_events", archived: false, supersededBy: null, headId: "e1" });
    expect(result.event).toMatchObject({
      id: "e1",
      body: "Full body text.",
      summary: "Full body text.",
      summaryIsExcerpt: true,
      bodyChars: 15,
      project: "Hermes",
      metadata: { project: "Hermes", checkpoint: { goal: "g" } }
    });
    expect(result.sources).toEqual([expect.objectContaining({ id: "s1", sourceUri: "https://example.com" })]);
    expect(result).not.toHaveProperty("edges");
    expect(result).not.toHaveProperty("history");
    const sql = String(mocks.query.mock.calls[0]![0]);
    expect(sql).not.toContain("e.*");
    expect(sql).not.toContain("search_vector");
  });

  it("include controls body, sources, edges and history", async () => {
    stub({ events: { e1: fullRow("e1"), e2: fullRow("e2", { type: "ticket", title: "Ticket" }), e0: fullRow("e0", { title: "Old" }) } });
    vi.spyOn(EdgeRepository.prototype, "edgesFor").mockResolvedValue([
      edge("ed1", "e1", "e2", "touches"),
      edge("ed2", "e3", "e1", "follows")
    ]);
    const chain = vi.spyOn(EdgeRepository.prototype, "versionChain").mockResolvedValue([
      { id: "e0", title: "Old", type: "decision", confidence: "agent_inferred", occurredAt: at, createdAt: at, archivedAt: null, isHead: false },
      { id: "e1", title: "title e1", type: "decision", confidence: "agent_inferred", occurredAt: at, createdAt: at, archivedAt: null, isHead: true }
    ]);
    const result = (await remoteTools.get_event({ id: "e1", include: ["edges", "history"] }, readCtx)) as Record<string, any>;
    expect(result.event).not.toHaveProperty("body");
    expect(result).not.toHaveProperty("sources");
    expect(result.edges.out).toEqual([expect.objectContaining({ edgeId: "ed1", relation: "touches", id: "e2", title: "Ticket", type: "ticket" })]);
    // e3 is unknown: its title is not shown.
    expect(result.edges.in).toEqual([expect.objectContaining({ edgeId: "ed2", relation: "follows", id: "e3", title: null })]);
    expect(result.history.map((entry: { id: string }) => entry.id)).toEqual(["e0", "e1"]);
    expect(chain).toHaveBeenCalledTimes(1);
  });

  it("drops edges to archived events for a read principal; an admin sees them flagged", async () => {
    stub({ events: { e1: fullRow("e1"), gone: fullRow("gone", { archived_at: new Date("2026-12-05T00:00:00Z") }) } });
    vi.spyOn(EdgeRepository.prototype, "edgesFor").mockResolvedValue([edge("ed1", "e1", "gone", "touches"), edge("ed2", "gone", "e1", "follows")]);
    const limited = (await remoteTools.get_event({ id: "e1", include: ["edges"] }, readCtx)) as Record<string, any>;
    expect(limited.edges).toEqual({ out: [], in: [] });
    expect(JSON.stringify(limited)).not.toContain("gone");
    const full = (await remoteTools.get_event({ id: "e1", include: ["edges"] }, adminCtx)) as Record<string, any>;
    expect(full.edges.out).toEqual([expect.objectContaining({ id: "gone", title: "title gone", type: "decision", archived: true })]);
    expect(full.edges.in).toEqual([expect.objectContaining({ id: "gone", archived: true })]);
  });

  it("fetches a superseded version explicitly and points at the head", async () => {
    stub({ events: { old: fullRow("old", { superseded_by: "mid" }) } });
    vi.spyOn(EdgeRepository.prototype, "headsOf").mockResolvedValue(new Map([["old", "head"]]));
    const result = (await remoteTools.get_event({ id: "old" }, readCtx)) as Record<string, any>;
    expect(result).toMatchObject({ archived: false, supersededBy: "mid", headId: "head" });
    expect(result.event.body).toBe("Full body text.");
  });

  it("returns only metadata of an archived event to a read principal and the full record to an admin", async () => {
    const archivedAt = new Date("2026-12-05T00:00:00Z");
    stub({
      events: { gone: fullRow("gone", { archived_at: archivedAt }) },
      sources: [{ id: "s1", kind: "url", source_uri: "u", external_id: null, sha256: null, captured_at: at, metadata: {} }]
    });
    const edgesFor = vi.spyOn(EdgeRepository.prototype, "edgesFor").mockResolvedValue([]);
    const limited = (await remoteTools.get_event({ id: "gone", include: ["body", "sources", "edges"] }, readCtx)) as Record<string, any>;
    expect(limited).toMatchObject({ archived: true, headId: "gone" });
    expect(limited.event).toEqual({ id: "gone", type: "decision", title: "title gone", occurredAt: at, archivedAt });
    expect(limited).not.toHaveProperty("sources");
    expect(limited).not.toHaveProperty("edges");
    expect(JSON.stringify(limited)).not.toContain("Full body text.");
    expect(edgesFor).not.toHaveBeenCalled();
    expect(mocks.query.mock.calls.some(([sql]) => String(sql).includes("from life_sources"))).toBe(false);

    const full = (await remoteTools.get_event({ id: "gone", include: ["body", "sources"] }, adminCtx)) as Record<string, any>;
    expect(full).toMatchObject({ archived: true, event: { body: "Full body text." } });
    expect(full.sources).toHaveLength(1);

    // No principal (e.g. an internal caller without context) is treated like a read principal.
    const anonymous = (await remoteTools.get_event({ id: "gone" })) as Record<string, any>;
    expect(anonymous.event).not.toHaveProperty("body");
  });

  it("throws ArchiveNotFoundError for an unknown id", async () => {
    stub({ events: {} });
    await expect(remoteTools.get_event({ id: "life_evt_missing" }, readCtx)).rejects.toBeInstanceOf(ArchiveNotFoundError);
  });
});
