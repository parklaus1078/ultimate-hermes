// Storage for the recall evaluation harness (improvement 10): golden/real queries, runs, results.
// All SQL is parameterised; the runtime role has select + insert only on these tables.
import { randomUUID } from "node:crypto";
import { query, withTransaction } from "../db/client.js";

export type EvalKind = "golden" | "real";

export type GoldenCandidate = {
  id: string;
  title: string;
  summary: string | null;
  body: string | null;
  type: string;
  occurredAt: Date;
};

export type EvalQuery = {
  id: string;
  kind: EvalKind;
  query: string;
  expectedEventId: string | null;
  source: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
};

export type EvalRunInput = {
  id: string;
  kind: EvalKind;
  label?: string | null;
  transport: string;
  k: number;
  metrics: Record<string, unknown>;
  config: Record<string, unknown>;
  startedAt: Date;
  finishedAt: Date;
};

export type EvalResultInput = {
  queryId: string;
  rank: number | null;
  topIds: string[];
  grades?: unknown;
};

export type EvalRun = {
  id: string;
  kind: EvalKind;
  label: string | null;
  transport: string;
  k: number;
  queryCount: number;
  metrics: Record<string, unknown>;
  config: Record<string, unknown>;
  startedAt: Date;
  finishedAt: Date | null;
};

/** Tools whose logged queries are real user recalls (NULL tool = legacy row, excluded). */
const REAL_QUERY_TOOLS = ["recall_events", "life_recall"];

const goldenEventFilters = `e.archived_at is null
         and e.source_kind <> 'hermes_turn'
         and ($2::boolean or e.sensitivity <> 'legal_sensitive')
         and not exists (
           select 1 from life_eval_queries gq
           where gq.kind = 'golden' and gq.expected_event_id = e.id
         )`;

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

function candidateFromRow(row: Record<string, unknown>): GoldenCandidate {
  return {
    id: String(row.id),
    title: String(row.title),
    summary: row.summary == null ? null : String(row.summary),
    body: row.body == null ? null : String(row.body),
    type: String(row.type),
    occurredAt: row.occurred_at as Date
  };
}

function queryFromRow(row: Record<string, unknown>): EvalQuery {
  return {
    id: String(row.id),
    kind: row.kind as EvalKind,
    query: String(row.query),
    expectedEventId: row.expected_event_id == null ? null : String(row.expected_event_id),
    source: String(row.source),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: row.created_at as Date
  };
}

function runFromRow(row: Record<string, unknown>): EvalRun {
  return {
    id: String(row.id),
    kind: row.kind as EvalKind,
    label: row.label == null ? null : String(row.label),
    transport: String(row.transport),
    k: Number(row.k),
    queryCount: Number(row.query_count),
    metrics: (row.metrics ?? {}) as Record<string, unknown>,
    config: (row.config ?? {}) as Record<string, unknown>,
    startedAt: row.started_at as Date,
    finishedAt: row.finished_at == null ? null : (row.finished_at as Date)
  };
}

export class EvalRepository {
  async goldenCount(): Promise<number> {
    const result = await query("select count(*)::bigint as count from life_eval_queries where kind = 'golden'");
    return Number(result.rows[0]?.count ?? 0);
  }

  /**
   * Events a model should write golden questions for. REFRESH RULE: once golden queries exist,
   * events created after the newest golden query come first; only if there are fewer than n of
   * them are random older events added. Existing golden queries are never regenerated.
   */
  async sampleEventsForGolden(options: { n: number; includeLegal?: boolean }): Promise<GoldenCandidate[]> {
    const n = Math.max(0, Math.floor(options.n));
    if (n === 0) return [];
    const includeLegal = options.includeLegal === true;
    const columns = "e.id, e.title, e.summary, left(e.body, 1500) as body, e.type, e.occurred_at";

    if ((await this.goldenCount()) === 0) {
      const result = await query(
        `select ${columns}
         from life_events e
         where ${goldenEventFilters}
         order by random()
         limit $1`,
        [n, includeLegal]
      );
      return result.rows.map(candidateFromRow);
    }

    const fresh = await query(
      `select ${columns}
       from life_events e
       where ${goldenEventFilters}
         and e.created_at > (select max(created_at) from life_eval_queries where kind = 'golden')
       order by random()
       limit $1`,
      [n, includeLegal]
    );
    const picked = fresh.rows.map(candidateFromRow);
    if (picked.length >= n) return picked;

    const older = await query(
      `select ${columns}
       from life_events e
       where ${goldenEventFilters}
         and e.created_at <= (select max(created_at) from life_eval_queries where kind = 'golden')
         and not (e.id = any($3::text[]))
       order by random()
       limit $1`,
      [n - picked.length, includeLegal, picked.map((item) => item.id)]
    );
    return [...picked, ...older.rows.map(candidateFromRow)];
  }

  /** Inserts golden questions for existing, non-archived events. Duplicates are ignored. */
  async insertGoldenQueries(items: Array<{ event_id: string; question: string }>, source: string) {
    const ids = [...new Set(items.map((item) => item.event_id))];
    const known = await query("select id from life_events where id = any($1::text[]) and archived_at is null", [ids]);
    const knownIds = new Set(known.rows.map((row) => String(row.id)));
    const accepted = items.filter((item) => knownIds.has(item.event_id));
    const unknownEventIds = ids.filter((id) => !knownIds.has(id));
    if (accepted.length === 0) return { inserted: 0, duplicates: 0, unknownEventIds };

    const result = await query(
      `insert into life_eval_queries (id, kind, query, expected_event_id, source)
       select q.id, 'golden', q.query, q.expected_event_id, $4
       from unnest($1::text[], $2::text[], $3::text[]) as q(id, query, expected_event_id)
       on conflict do nothing`,
      [
        accepted.map(() => newId("life_evalq")),
        accepted.map((item) => item.question.trim()),
        accepted.map((item) => item.event_id),
        source
      ]
    );
    const inserted = result.rowCount ?? 0;
    return { inserted, duplicates: accepted.length - inserted, unknownEventIds };
  }

  async listQueries(kind: EvalKind, limit = 10_000): Promise<EvalQuery[]> {
    const result = await query(
      `select id, kind, query, expected_event_id, source, metadata, created_at
       from life_eval_queries
       where kind = $1
       order by created_at asc, id asc
       limit $2`,
      [kind, limit]
    );
    return result.rows.map(queryFromRow);
  }

  /**
   * Golden queries to score: only those whose expected event is still active. Recall never returns
   * archived events, so scoring them would turn every archive into a permanent miss and break
   * run-to-run comparability. `skippedArchived` is recorded in the run config.
   */
  async listGoldenForRun(limit = 10_000): Promise<{ queries: EvalQuery[]; skippedArchived: number }> {
    const result = await query(
      `select q.id, q.kind, q.query, q.expected_event_id, q.source, q.metadata, q.created_at
       from life_eval_queries q
       join life_events e on e.id = q.expected_event_id
       where q.kind = 'golden' and e.archived_at is null
       order by q.created_at asc, q.id asc
       limit $1`,
      [limit]
    );
    const skipped = await query(
      `select count(*)::int as n
       from life_eval_queries q
       join life_events e on e.id = q.expected_event_id
       where q.kind = 'golden' and e.archived_at is not null`
    );
    return { queries: result.rows.map(queryFromRow), skippedArchived: Number(skipped.rows[0]?.n ?? 0) };
  }

  async getQueries(ids: string[]): Promise<EvalQuery[]> {
    if (ids.length === 0) return [];
    const result = await query(
      `select id, kind, query, expected_event_id, source, metadata, created_at
       from life_eval_queries
       where id = any($1::text[])`,
      [ids]
    );
    return result.rows.map(queryFromRow);
  }

  /**
   * Real queries for relevance grading. Samples distinct logged recall_events / life_recall
   * queries (legacy rows without a tool, marker sessions, legal-sensitive filters and truncated
   * or trivial queries are excluded), registers up to n new ones as kind 'real' and returns ALL
   * registered real queries, oldest first, capped at max (refreshed, not regenerated).
   */
  async sampleRealQueries(options: { n: number; max: number; days?: number }): Promise<EvalQuery[]> {
    const days = Math.max(1, Math.floor(options.days ?? 30));
    const max = Math.max(1, Math.floor(options.max));
    const existing = await query("select count(*)::bigint as count from life_eval_queries where kind = 'real'");
    const room = Math.max(0, max - Number(existing.rows[0]?.count ?? 0));
    const n = Math.min(Math.max(0, Math.floor(options.n)), room);

    if (n > 0) {
      const candidates = await query(
        `select c.query, c.filters
         from (
           select distinct on (h.query) h.query, coalesce(h.filters, '{}'::jsonb) as filters
           from life_recall_hits h
           where h.tool = any($1::text[])
             and (h.session_id is null or (h.session_id not like 'eval:%' and h.session_id not like 'dashboard:%'))
             and char_length(h.query) between 3 and 1000
             and coalesce(h.filters->>'sensitivity', '') <> 'legal_sensitive'
             and h.created_at > now() - make_interval(days => $2)
           order by h.query, h.created_at desc
         ) c
         where not exists (select 1 from life_eval_queries q where q.kind = 'real' and q.query = c.query)
         order by random()
         limit $3`,
        [REAL_QUERY_TOOLS, days, n]
      );
      if (candidates.rows.length > 0) {
        await query(
          `insert into life_eval_queries (id, kind, query, source, metadata)
           select q.id, 'real', q.query, 'life_recall_hits', jsonb_build_object('filters', q.filters)
           from unnest($1::text[], $2::text[], $3::jsonb[]) as q(id, query, filters)
           on conflict do nothing`,
          [
            candidates.rows.map(() => newId("life_evalq")),
            candidates.rows.map((row) => String(row.query)),
            candidates.rows.map((row) => JSON.stringify(row.filters ?? {}))
          ]
        );
      }
    }
    return this.listQueries("real", max);
  }

  /** Stores a finished run and its per-query results in one transaction (no later updates). */
  async insertRun(run: EvalRunInput, results: EvalResultInput[]): Promise<void> {
    await withTransaction(async (client) => {
      await client.query(
        `insert into life_eval_runs (id, kind, label, transport, k, query_count, metrics, config, started_at, finished_at)
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10)`,
        [
          run.id,
          run.kind,
          run.label ?? null,
          run.transport,
          run.k,
          results.length,
          JSON.stringify(run.metrics),
          JSON.stringify(run.config),
          run.startedAt,
          run.finishedAt
        ]
      );
      if (results.length === 0) return;
      await client.query(
        `insert into life_eval_results (id, run_id, query_id, rank, top_ids, grades)
         select r.id, $1, r.query_id, r.rank, r.top_ids, r.grades
         from unnest($2::text[], $3::text[], $4::integer[], $5::jsonb[], $6::jsonb[]) as r(id, query_id, rank, top_ids, grades)`,
        [
          run.id,
          results.map(() => newId("life_evalres")),
          results.map((item) => item.queryId),
          results.map((item) => item.rank),
          results.map((item) => JSON.stringify(item.topIds)),
          results.map((item) => (item.grades === undefined ? null : JSON.stringify(item.grades)))
        ]
      );
    });
  }

  async listRuns(kind?: EvalKind, limit = 10): Promise<EvalRun[]> {
    const params: unknown[] = [];
    let where = "";
    if (kind) {
      params.push(kind);
      where = `where kind = $${params.length}`;
    }
    params.push(limit);
    const result = await query(
      `select id, kind, label, transport, k, query_count, metrics, config, started_at, finished_at
       from life_eval_runs
       ${where}
       order by started_at desc
       limit $${params.length}`,
      params
    );
    return result.rows.map(runFromRow);
  }

  async latestRun(kind: EvalKind, transport: string): Promise<EvalRun | null> {
    const result = await query(
      `select id, kind, label, transport, k, query_count, metrics, config, started_at, finished_at
       from life_eval_runs
       where kind = $1 and transport = $2
       order by started_at desc
       limit 1`,
      [kind, transport]
    );
    return result.rows[0] ? runFromRow(result.rows[0]) : null;
  }
}

export { newId as newEvalId };

/** `--n auto`: 60 for the first golden set, then 8 new questions per weekly refresh. */
export function resolveGoldenSampleSize(nOption: string | number, goldenCount: number): number {
  if (nOption === "auto") return goldenCount === 0 ? 60 : 8;
  const parsed = typeof nOption === "number" ? nOption : Number.parseInt(nOption, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
    throw new Error("--n must be 'auto' or an integer between 1 and 500.");
  }
  return parsed;
}
