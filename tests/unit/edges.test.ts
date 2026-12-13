import { describe, expect, it, vi } from "vitest";
import type { Queryable } from "../../src/remote/db-types.js";
import { EdgeRepository, headsOnlyPredicate, supersededBySelect } from "../../src/remote/edges.js";

type Edge = { from: string; to: string; relation: string };

function edgeRow(edge: Edge, index: number) {
  return {
    id: `edge_${index}`,
    from_id: edge.from,
    to_id: edge.to,
    relation: edge.relation,
    created_at: new Date("2026-12-01T00:00:00Z"),
    metadata: {},
    created_by_profile: null,
    created_by: null,
    archived_at: null
  };
}

/**
 * In-memory Queryable that answers the two statements neighborhood/headsOf issue: the
 * recursive chain walk (computed in JS from the edge list) and edgesFor.
 */
function graphDb(edges: Edge[]) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const supersedes = edges.filter((edge) => edge.relation === "supersedes");
  const successor = (id: string) => supersedes.find((edge) => edge.to === id)?.from;
  const predecessors = (id: string) => supersedes.filter((edge) => edge.from === id).map((edge) => edge.to);
  const db: Queryable = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (sql.includes("with recursive walk")) {
        const rows: Array<Record<string, unknown>> = [];
        for (const start of params[0] as string[]) {
          rows.push({ start_id: start, id: start, pos: 0, is_head: !successor(start) });
          let pos = 0;
          for (let next = successor(start); next; next = successor(next)) rows.push({ start_id: start, id: next, pos: ++pos, is_head: !successor(next) });
          const older = (id: string, depth: number) => {
            for (const prev of predecessors(id)) {
              rows.push({ start_id: start, id: prev, pos: -depth, is_head: false });
              older(prev, depth + 1);
            }
          };
          older(start, 1);
        }
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("from life_edges") && sql.includes("from_id = any($1::text[]) or to_id = any($1::text[])")) {
        const ids = new Set(params[0] as string[]);
        const rows = edges.map(edgeRow).filter((row) => ids.has(row.from_id) || ids.has(row.to_id));
        return { rows, rowCount: rows.length };
      }
      if (sql.includes("select from_id from life_edges")) {
        const from = successor(String(params[0]));
        return { rows: from ? [{ from_id: from }] : [], rowCount: from ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    })
  };
  return { db, calls };
}

describe("EdgeRepository", () => {
  it("inserts deduplicated edges in one statement with on conflict do nothing", async () => {
    const query = vi.fn(async () => ({ rows: [edgeRow({ from: "new", to: "a", relation: "relates_to" }, 1)], rowCount: 1 }));
    const edges = await new EdgeRepository().insertEdges(
      { query },
      "new",
      [
        { id: "a", relation: "relates_to" },
        { id: "a", relation: "relates_to" },
        { id: "old", relation: "supersedes", metadata: { why: "fix" } }
      ],
      { createdByProfile: "codex", createdBy: "auth0|owner" }
    );
    expect(query).toHaveBeenCalledTimes(1);
    const [sql, params] = query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain("insert into life_edges (id, from_id, to_id, relation, metadata, created_by_profile, created_by)");
    expect(sql).toContain("on conflict (from_id, to_id, relation) where archived_at is null do nothing");
    expect(sql).toContain("($8, $9, $10, $11, $12::jsonb, $13, $14)");
    expect(params).toHaveLength(14);
    expect(params[0]).toMatch(/^life_edge_[0-9a-f]{32}$/);
    expect(params.slice(1, 7)).toEqual(["new", "a", "relates_to", "{}", "codex", "auth0|owner"]);
    expect(params.slice(8, 14)).toEqual(["new", "old", "supersedes", '{"why":"fix"}', "codex", "auth0|owner"]);
    expect(edges[0]).toMatchObject({ fromId: "new", toId: "a", relation: "relates_to" });
  });

  it("skips the insert when there is nothing to link", async () => {
    const query = vi.fn();
    expect(await new EdgeRepository().insertEdges({ query }, "new", [])).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });

  it("builds heads-only and supersededBy SQL fragments", () => {
    expect(headsOnlyPredicate("e")).toBe(
      "not exists (select 1 from life_edges s where s.relation = 'supersedes' and s.to_id = e.id and s.archived_at is null)"
    );
    expect(supersededBySelect("e")).toContain("as superseded_by");
  });

  it("walks the version chain with a depth cap and reports heads", async () => {
    const { db, calls } = graphDb([
      { from: "v2", to: "v1", relation: "supersedes" },
      { from: "v3", to: "v2", relation: "supersedes" }
    ]);
    const heads = await new EdgeRepository().headsOf(db, ["v1", "v2", "v3", "lonely"]);
    expect(Object.fromEntries(heads)).toEqual({ v1: "v3", v2: "v3", v3: "v3", lonely: "lonely" });
    expect(calls[0]!.sql).toContain("with recursive walk");
    expect(calls[0]!.sql).toContain("where w.depth < $2");
    expect(calls[0]!.params[1]).toBe(200);
  });

  it("expands whole version chains and reports reached nodes as heads", async () => {
    const { db } = graphDb([
      { from: "t2", to: "t1", relation: "supersedes" },
      // an edge from the OLD ticket version still connects the chain
      { from: "t1", to: "p", relation: "part_of" },
      { from: "c1", to: "t2", relation: "touches" },
      { from: "n2", to: "n1", relation: "supersedes" },
      { from: "p", to: "n1", relation: "references" }
    ]);
    const repo = new EdgeRepository();

    const one = await repo.neighborhood(db, ["t2"], { depth: 1 });
    expect(one.nodes).toEqual([
      { id: "t2", depth: 0 },
      { id: "p", depth: 1 },
      { id: "c1", depth: 1 }
    ]);
    expect(one.edges.map((edge) => edge.relation).sort()).toEqual(["part_of", "touches"]);

    const two = await repo.neighborhood(db, ["t1"], { depth: 2 });
    // t1 is reported as its head t2; n1 is reached through p and reported as its head n2
    expect(two.nodes).toEqual([
      { id: "t2", depth: 0 },
      { id: "p", depth: 1 },
      { id: "c1", depth: 1 },
      { id: "n2", depth: 2 }
    ]);

    const history = await repo.neighborhood(db, ["t2"], { depth: 1, includeHistory: true });
    expect(history.nodes.map((node) => node.id)).toEqual(["t1", "t2", "p", "c1"]);
    expect(history.edges.some((edge) => edge.relation === "supersedes")).toBe(true);

    const filtered = await repo.neighborhood(db, ["t2"], { depth: 1, relations: ["touches"] });
    expect(filtered.nodes.map((node) => node.id)).toEqual(["t2", "c1"]);

    const limited = await repo.neighborhood(db, ["t2"], { depth: 1, limit: 2 });
    expect(limited.nodes).toHaveLength(2);
    expect(limited.truncated).toBe(true);
  });

  it("describes a supersede conflict with the successor and the current head", async () => {
    const { db } = graphDb([
      { from: "v2", to: "v1", relation: "supersedes" },
      { from: "v3", to: "v2", relation: "supersedes" }
    ]);
    expect(await new EdgeRepository().describeSupersedeConflict(db, "v1")).toEqual({ successorId: "v2", headId: "v3" });
  });
});

describe("chain-aware golden scoring", () => {
  it("accepts the expected id or the head of its chain", async () => {
    const { expectedWithHead } = await import("../../src/cli/commands/life-eval.js");
    const { rankOf } = await import("../../src/remote/evalMetrics.js");
    const heads = new Map([["v1", "v3"], ["x", "x"]]);
    expect(expectedWithHead("v1", heads)).toEqual(["v1", "v3"]);
    expect(expectedWithHead("x", heads)).toEqual(["x"]);
    expect(expectedWithHead("unknown", heads)).toEqual(["unknown"]);
    expect(rankOf(expectedWithHead("v1", heads), ["a", "v3"])).toBe(2);
  });
});
