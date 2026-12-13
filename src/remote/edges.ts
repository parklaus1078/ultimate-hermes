// Graph edges and version chains (improvements 2 and 3) on public.life_edges.
// Direction: from_id = newer / subject event, to_id = target. `supersedes`: from = new version,
// to = old version. Every method takes the Queryable to run on FIRST, so it can run inside a
// caller's transaction; nothing here opens a transaction or maps errors.
import { randomUUID } from "node:crypto";
import type { Queryable } from "./db-types.js";
import type { EdgeRelation } from "./schemas.js";

/** Depth cap for every version-chain walk. */
export const VERSION_CHAIN_MAX_DEPTH = 200;

export type LifeEdge = {
  id: string;
  fromId: string;
  toId: string;
  relation: string;
  createdAt: Date;
  metadata: Record<string, unknown>;
  createdByProfile: string | null;
  createdBy: string | null;
  archivedAt: Date | null;
};

export type EdgeInput = { id: string; relation: EdgeRelation | string; metadata?: Record<string, unknown> };

export type EdgeDirection = "out" | "in" | "both";

export type VersionChainEntry = {
  id: string;
  title: string;
  type: string;
  confidence: string;
  occurredAt: Date;
  createdAt: Date;
  archivedAt: Date | null;
  isHead: boolean;
};

export type NeighborhoodOptions = {
  /** BFS depth 1..3, default 1. */
  depth?: number;
  /** Maximum reported nodes, default 100. */
  limit?: number;
  /** Only follow these relations (supersedes is always handled by chain expansion). */
  relations?: readonly string[];
  /** Report every chain member instead of chain heads, and include supersedes edges. */
  includeHistory?: boolean;
};

export type NeighborhoodNode = { id: string; depth: number };

export type Neighborhood = { nodes: NeighborhoodNode[]; edges: LifeEdge[]; truncated: boolean };

const EDGE_COLUMNS = "id, from_id, to_id, relation, created_at, metadata, created_by_profile, created_by, archived_at";

export function edgeFromRow(row: Record<string, unknown>): LifeEdge {
  return {
    id: String(row.id),
    fromId: String(row.from_id),
    toId: String(row.to_id),
    relation: String(row.relation),
    createdAt: row.created_at as Date,
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdByProfile: row.created_by_profile == null ? null : String(row.created_by_profile),
    createdBy: row.created_by == null ? null : String(row.created_by),
    archivedAt: row.archived_at == null ? null : (row.archived_at as Date)
  };
}

/** SQL predicate: the event aliased `alias` has no active successor (it is a chain head). */
export function headsOnlyPredicate(alias = "e"): string {
  return `not exists (select 1 from life_edges s where s.relation = 'supersedes' and s.to_id = ${alias}.id and s.archived_at is null)`;
}

/**
 * SQL predicate (with `$includeLegal` a boolean parameter): unless legal_sensitive text may be
 * embedded, drop events whose active successor is legal_sensitive. A sensitivity upgrade deletes
 * the superseded copy's vectors, so the sweeper never re-embeds it and coverage counts skip it.
 */
export function legalSuccessorExclusionSql(alias: string, includeLegalParam: string): string {
  return `(${includeLegalParam}::boolean or not exists (
           select 1 from life_edges s join life_events n on n.id = s.from_id
           where s.relation = 'supersedes' and s.to_id = ${alias}.id and s.archived_at is null
             and n.sensitivity = 'legal_sensitive'
         ))`;
}

/** SQL expression: the id of the active successor of `alias`, or null. */
export function supersededBySelect(alias = "e"): string {
  return `(select s.from_id from life_edges s where s.relation = 'supersedes' and s.to_id = ${alias}.id and s.archived_at is null limit 1) as superseded_by`;
}

type ChainRow = { startId: string; id: string; pos: number; isHead: boolean };

export class EdgeRepository {
  /**
   * Inserts edges from `fromId` to each target. Duplicate active triples are ignored
   * (`on conflict ... do nothing`); a second active `supersedes` edge to the same target raises
   * 23505 on life_edges_one_successor_idx and an unknown id raises 23503 (callers map them).
   */
  async insertEdges(
    db: Queryable,
    fromId: string,
    relations: readonly EdgeInput[],
    stamp: { createdByProfile?: string | null; createdBy?: string | null } = {}
  ): Promise<LifeEdge[]> {
    const seen = new Set<string>();
    const unique = relations.filter((item) => {
      const key = `${item.id}\u0000${item.relation}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (unique.length === 0) return [];
    const values: unknown[] = [];
    const rows = unique.map((item) => {
      values.push(
        `life_edge_${randomUUID().replaceAll("-", "")}`,
        fromId,
        item.id,
        item.relation,
        JSON.stringify(item.metadata ?? {}),
        stamp.createdByProfile ?? null,
        stamp.createdBy ?? null
      );
      const base = values.length - 7;
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb, $${base + 6}, $${base + 7})`;
    });
    const result = await db.query(
      `insert into life_edges (id, from_id, to_id, relation, metadata, created_by_profile, created_by)
       values ${rows.join(", ")}
       on conflict (from_id, to_id, relation) where archived_at is null do nothing
       returning ${EDGE_COLUMNS}`,
      values
    );
    return result.rows.map(edgeFromRow);
  }

  /** Active edges touching the ids: outgoing (from), incoming (to) or both. */
  async edgesFor(db: Queryable, ids: readonly string[], direction: EdgeDirection = "both"): Promise<LifeEdge[]> {
    if (ids.length === 0) return [];
    const condition =
      direction === "out" ? "from_id = any($1::text[])" : direction === "in" ? "to_id = any($1::text[])" : "(from_id = any($1::text[]) or to_id = any($1::text[]))";
    const result = await db.query(
      `select ${EDGE_COLUMNS} from life_edges
       where ${condition} and archived_at is null
       order by created_at asc, id asc`,
      [[...ids]]
    );
    return result.rows.map(edgeFromRow);
  }

  /**
   * Walks the supersedes chain of each start id in both directions (depth cap 200). `pos` is
   * negative for older versions, positive for newer ones and 0 for the start; isHead = no
   * active successor.
   */
  private async walkChains(db: Queryable, ids: readonly string[]): Promise<ChainRow[]> {
    if (ids.length === 0) return [];
    const result = await db.query(
      `with recursive walk(start_id, id, dir, depth) as (
         select x, x, 0, 0 from unnest($1::text[]) as x
         union all
         select w.start_id,
                case when s.from_id = w.id then s.to_id else s.from_id end,
                case when s.from_id = w.id then -1 else 1 end,
                w.depth + 1
         from walk w
         join life_edges s
           on s.relation = 'supersedes' and s.archived_at is null
          and ((w.dir <= 0 and s.from_id = w.id) or (w.dir >= 0 and s.to_id = w.id))
         where w.depth < $2
       )
       select w.start_id, w.id, min(w.dir * w.depth) as pos,
              not exists (
                select 1 from life_edges h
                where h.relation = 'supersedes' and h.to_id = w.id and h.archived_at is null
              ) as is_head
       from walk w
       group by w.start_id, w.id
       order by w.start_id, pos`,
      [[...new Set(ids)], VERSION_CHAIN_MAX_DEPTH]
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      startId: String(row.start_id),
      id: String(row.id),
      pos: Number(row.pos),
      isHead: row.is_head === true || row.is_head === "t"
    }));
  }

  /** The whole version chain of an event, oldest -> newest. Empty when the id is unknown. */
  async versionChain(db: Queryable, id: string): Promise<VersionChainEntry[]> {
    const chain = await this.walkChains(db, [id]);
    if (chain.length === 0) return [];
    const result = await db.query(
      `select id, title, type, confidence, occurred_at, created_at, archived_at
       from life_events where id = any($1::text[])`,
      [chain.map((item) => item.id)]
    );
    const events = new Map(result.rows.map((row: Record<string, unknown>) => [String(row.id), row]));
    return chain
      .filter((item) => events.has(item.id))
      .sort((a, b) => a.pos - b.pos)
      .map((item) => {
        const row = events.get(item.id)!;
        return {
          id: item.id,
          title: String(row.title),
          type: String(row.type),
          confidence: String(row.confidence),
          occurredAt: row.occurred_at as Date,
          createdAt: row.created_at as Date,
          archivedAt: row.archived_at == null ? null : (row.archived_at as Date),
          isHead: item.isHead
        };
      });
  }

  /** Maps each id to the head of its chain (the id itself when nothing supersedes it). */
  async headsOf(db: Queryable, ids: readonly string[]): Promise<Map<string, string>> {
    const heads = new Map<string, string>();
    const headPos = new Map<string, number>();
    for (const row of await this.walkChains(db, ids)) {
      if (!row.isHead || row.pos < 0) continue;
      if (row.pos > (headPos.get(row.startId) ?? -1)) {
        heads.set(row.startId, row.id);
        headPos.set(row.startId, row.pos);
      }
    }
    for (const id of ids) if (!heads.has(id)) heads.set(id, id);
    return heads;
  }

  /**
   * Breadth-first neighbourhood over active edges. Expanding a node expands its whole version
   * chain; reached nodes are reported as chain heads unless includeHistory.
   */
  async neighborhood(db: Queryable, startIds: readonly string[], options: NeighborhoodOptions = {}): Promise<Neighborhood> {
    const depth = Math.min(Math.max(Math.floor(options.depth ?? 1), 1), 3);
    const limit = Math.min(Math.max(Math.floor(options.limit ?? 100), 1), 1_000);
    const relations = options.relations && options.relations.length > 0 ? new Set(options.relations) : null;
    const includeHistory = options.includeHistory === true;

    const reported = new Map<string, number>();
    const expanded = new Set<string>();
    const edges = new Map<string, LifeEdge>();
    let truncated = false;
    let frontier = [...new Set(startIds)];

    const report = (id: string, level: number) => {
      if (reported.has(id)) return;
      if (reported.size >= limit) {
        truncated = true;
        return;
      }
      reported.set(id, level);
    };

    for (let level = 0; level <= depth && frontier.length > 0; level += 1) {
      const chains = await this.walkChains(db, frontier);
      const members = new Set<string>();
      for (const row of chains) {
        members.add(row.id);
        expanded.add(row.id);
      }
      for (const start of frontier) {
        const chain = chains.filter((row) => row.startId === start).sort((a, b) => a.pos - b.pos);
        if (chain.length === 0) continue;
        if (includeHistory) {
          for (const row of chain) report(row.id, level);
        } else {
          const head = [...chain].reverse().find((row) => row.isHead && row.pos >= 0) ?? chain[chain.length - 1]!;
          report(head.id, level);
        }
      }
      if (level === depth || truncated) break;

      const next = new Set<string>();
      for (const edge of await this.edgesFor(db, [...members], "both")) {
        if (edge.relation === "supersedes") {
          if (includeHistory) edges.set(edge.id, edge);
          continue;
        }
        if (relations && !relations.has(edge.relation)) continue;
        edges.set(edge.id, edge);
        const other = members.has(edge.fromId) ? edge.toId : edge.fromId;
        if (!expanded.has(other)) next.add(other);
      }
      frontier = [...next];
    }

    return {
      nodes: [...reported.entries()].map(([id, level]) => ({ id, depth: level })),
      edges: [...edges.values()],
      truncated
    };
  }

  /** Who already superseded `toId`, and the current head of that chain. */
  async describeSupersedeConflict(db: Queryable, toId: string): Promise<{ successorId: string | null; headId: string }> {
    const result = await db.query(
      `select from_id from life_edges where to_id = $1 and relation = 'supersedes' and archived_at is null limit 1`,
      [toId]
    );
    const successorId = result.rows[0]?.from_id == null ? null : String(result.rows[0].from_id);
    const heads = await this.headsOf(db, [toId]);
    return { successorId, headId: heads.get(toId) ?? toId };
  }
}
