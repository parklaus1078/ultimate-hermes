// Read-only SQL and input schemas of the management dashboard's admin API
// (src/server/adminRoutes.ts, improvement 12, read-only part). Every function takes the
// Queryable to run on FIRST. Nothing here writes.
import { z } from "zod";
import type { AppConfig } from "../config/env.js";
import { configuredEmbeddingModel } from "../search/embedding-provider.js";
import type { Queryable } from "./db-types.js";
import { EdgeRepository, headsOnlyPredicate, legalSuccessorExclusionSql, type LifeEdge } from "./edges.js";
import { unlinkedProjectPredicate, entityTypeValues, type EntityRef } from "./entities.js";
import { ArchiveValidationError } from "./errors.js";
import { EvalRepository, type EvalRun } from "./evaluation.js";
import { latestBlobTextIdSql } from "./blobQueries.js";
import {
  buildEventFilters,
  summaryFromRow,
  summarySelect,
  type ArchivedMode,
  type EventFilterOptions,
  type LifeArchiveEventSummary
} from "./lifeArchive.js";
import { confidenceValues, sensitivityValues } from "./schemas.js";

// ---------------------------------------------------------------------------------------------
// Cursors

/** base64url(JSON) cursor. */
export function encodeCursor(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

/** Decodes a cursor and validates its shape; anything else is a 400. */
export function decodeCursor<T>(cursor: string, schema: z.ZodType<T>): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new ArchiveValidationError("Invalid cursor.");
  }
  const result = schema.safeParse(parsed);
  if (!result.success) throw new ArchiveValidationError("Invalid cursor.");
  return result.data;
}

const eventCursorSchema = z.object({ occurredAt: z.string().datetime({ offset: true }), id: z.string().min(1).max(200) }).strict();
const entityCursorSchema = z
  .object({ type: z.string().min(1).max(50), nameKey: z.string().max(400), id: z.string().min(1).max(200) })
  .strict();

// ---------------------------------------------------------------------------------------------
// Input schemas

/** Query-string boolean: true / false / 1 / 0 (real booleans from JSON bodies too). */
const queryBoolean = z
  .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
  .transform((value) => value === true || value === "true" || value === "1");

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** A real calendar date: 2026-02-31 or 2026-13-45 would otherwise reach the ::timestamptz cast (500). */
function isCalendarDate(value: string): boolean {
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
const dateBound = z
  .string()
  .trim()
  .refine((value) => (DATE_ONLY.test(value) && isCalendarDate(value)) || z.string().datetime({ offset: true }).safeParse(value).success, {
    message: "Use YYYY-MM-DD or an ISO 8601 timestamp with offset."
  });

const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .optional()
    .transform((value) => (value ? value : undefined));

const filterShape = {
  // Any short machine-like type: life_events.type has no CHECK and the Hermes plugin writes types
  // outside eventTypeValues, which the facets offer. Only ever used as a bound parameter.
  type: z.string().trim().min(1).max(50).regex(/^[a-z0-9_]+$/).optional(),
  project: optionalText(200),
  sensitivity: z.enum(sensitivityValues).optional(),
  confidence: z.enum(confidenceValues).optional(),
  entity: optionalText(200),
  from: dateBound.optional(),
  to: dateBound.optional(),
  archived: z.enum(["exclude", "include", "only"]).default("exclude"),
  history: queryBoolean.default(false)
};

export const ADMIN_EVENTS_MAX_LIMIT = 100;
export const ADMIN_SEARCH_MAX_LIMIT = 50;

/** GET /api/v1/admin/events query (filter-only listing; `q` is refused before this runs). */
export const adminEventsQuerySchema = z
  .object({
    ...filterShape,
    limit: z.coerce.number().int().min(1).max(ADMIN_EVENTS_MAX_LIMIT).default(50),
    cursor: z.string().max(1_000).optional()
  })
  .strict();
export type AdminEventsQuery = z.infer<typeof adminEventsQuerySchema>;

/** POST /api/v1/admin/events/search body (search text never travels in a URL). */
export const adminSearchBodySchema = z
  .object({
    q: z.string().trim().min(1).max(1_000),
    ...filterShape,
    limit: z.coerce.number().int().min(1).max(ADMIN_SEARCH_MAX_LIMIT).default(25)
  })
  .strict();
export type AdminSearchBody = z.infer<typeof adminSearchBodySchema>;

export const adminGraphQuerySchema = z
  .object({
    project: optionalText(200),
    limit: z.coerce.number().int().min(1).max(300).default(120)
  })
  .strict();

export const adminEntitySearchSchema = z
  .object({
    q: optionalText(200),
    type: z.enum(entityTypeValues).optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50),
    cursor: z.string().max(1_000).optional()
  })
  .strict();

/** Lower bound of a from/to filter as an ISO string; a date-only `to` covers the whole UTC day. */
export function dateBoundIso(value: string | undefined, edge: "from" | "to"): string | undefined {
  if (!value) return undefined;
  if (DATE_ONLY.test(value)) return edge === "from" ? `${value}T00:00:00Z` : `${value}T23:59:59.999999Z`;
  return value;
}

/** The repository filter options of a parsed dashboard filter set (entity ids resolved by the caller). */
export function eventFilterOptions(
  input: Pick<AdminEventsQuery, "type" | "project" | "sensitivity" | "confidence" | "from" | "to" | "archived" | "history">,
  entityIds?: string[]
): Omit<EventFilterOptions, "entityIds"> & { entityIds?: string[] } {
  return {
    eventType: input.type,
    project: input.project,
    sensitivity: input.sensitivity,
    confidence: input.confidence,
    occurredFrom: dateBoundIso(input.from, "from"),
    occurredTo: dateBoundIso(input.to, "to"),
    archived: input.archived as ArchivedMode,
    includeHistory: input.history,
    ...(entityIds ? { entityIds } : {})
  };
}

// ---------------------------------------------------------------------------------------------
// Event listing

export type AdminEventRow = LifeArchiveEventSummary & { isHead: boolean; archived: boolean };

function adminEventFromRow(row: Record<string, unknown>): AdminEventRow {
  const event = summaryFromRow(row);
  return {
    ...event,
    supersededBy: row.superseded_by == null ? null : String(row.superseded_by),
    isHead: row.superseded_by == null,
    archived: row.archived_at != null
  };
}

/**
 * Filter-only listing, newest first, keyset paginated on (occurred_at desc, id desc). The cursor
 * keeps the timestamp at microsecond precision (to_char in SQL) so no row is skipped.
 */
export async function listAdminEvents(
  db: Queryable,
  filters: EventFilterOptions,
  options: { limit: number; cursor?: string }
): Promise<{ events: AdminEventRow[]; nextCursor: string | null }> {
  const params: unknown[] = [];
  const where = buildEventFilters(filters, params);
  if (options.cursor) {
    const cursor = decodeCursor(options.cursor, eventCursorSchema);
    params.push(cursor.occurredAt, cursor.id);
    where.push(`(e.occurred_at, e.id) < ($${params.length - 1}::timestamptz, $${params.length})`);
  }
  params.push(options.limit + 1);
  const result = await db.query(
    `select ${summarySelect("e", true)},
            to_char(e.occurred_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_ts
     from life_events e
     where ${where.join(" and ")}
     order by e.occurred_at desc, e.id desc
     limit $${params.length}`,
    params
  );
  const rows = result.rows as Array<Record<string, unknown>>;
  const page = rows.slice(0, options.limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > options.limit && last ? encodeCursor({ occurredAt: String(last.cursor_ts), id: String(last.id) }) : null;
  return { events: page.map(adminEventFromRow), nextCursor };
}

// ---------------------------------------------------------------------------------------------
// Event detail extras

export type EmbeddingState = {
  model: string;
  chunks: number;
  contentHash: string | null;
  embeddedAt: Date | null;
  job: { status: string; attempts: number; lastError: string | null; nextAttemptAt: Date | null; updatedAt: Date | null } | null;
};

/** Embedding rows and the retry job of one event for the configured model. */
export async function eventEmbeddingState(db: Queryable, eventId: string, config: AppConfig): Promise<EmbeddingState> {
  const model = configuredEmbeddingModel(config);
  const result = await db.query(
    `select
       (select count(*)::bigint from life_embeddings
         where hermes_object_type = 'event' and hermes_object_id = $1 and embedding_model = $2) as chunks,
       (select max(content_hash) from life_embeddings
         where hermes_object_type = 'event' and hermes_object_id = $1 and embedding_model = $2) as content_hash,
       (select max(created_at) from life_embeddings
         where hermes_object_type = 'event' and hermes_object_id = $1 and embedding_model = $2) as embedded_at,
       j.status, j.attempts, j.last_error, j.next_attempt_at, j.updated_at as job_updated_at
     from (select 1) one
     left join life_embedding_jobs j
       on j.object_type = 'event' and j.object_id = $1 and j.embedding_model = $2`,
    [eventId, model]
  );
  const row = (result.rows[0] ?? {}) as Record<string, unknown>;
  return {
    model,
    chunks: Number(row.chunks ?? 0),
    contentHash: row.content_hash == null ? null : String(row.content_hash),
    embeddedAt: row.embedded_at == null ? null : (row.embedded_at as Date),
    job:
      row.status == null
        ? null
        : {
            status: String(row.status),
            attempts: Number(row.attempts ?? 0),
            lastError: row.last_error == null ? null : String(row.last_error).slice(0, 500),
            nextAttemptAt: row.next_attempt_at == null ? null : (row.next_attempt_at as Date),
            updatedAt: row.job_updated_at == null ? null : (row.job_updated_at as Date)
          }
  };
}

// ---------------------------------------------------------------------------------------------
// Facets

export type Facet = { value: string; count: number };

/** Filter values with counts over active (non-archived) events, all versions. */
export async function adminFacets(db: Queryable): Promise<{
  types: Facet[];
  sensitivities: Facet[];
  confidences: Facet[];
  projects: Facet[];
  entityTypes: Facet[];
}> {
  const grouped = async (sql: string): Promise<Facet[]> =>
    ((await db.query(sql)).rows as Array<Record<string, unknown>>).map((row) => ({
      value: String(row.value),
      count: Number(row.count ?? 0)
    }));
  return {
    types: await grouped(
      `select type as value, count(*)::bigint as count from life_events where archived_at is null group by type order by count desc, value asc`
    ),
    sensitivities: await grouped(
      `select sensitivity as value, count(*)::bigint as count from life_events where archived_at is null group by sensitivity order by count desc, value asc`
    ),
    confidences: await grouped(
      `select confidence as value, count(*)::bigint as count from life_events where archived_at is null group by confidence order by count desc, value asc`
    ),
    projects: await grouped(
      `select btrim(metadata->>'project') as value, count(*)::bigint as count
       from life_events
       where archived_at is null and coalesce(btrim(metadata->>'project'), '') <> ''
       group by btrim(metadata->>'project')
       order by count desc, value asc
       limit 200`
    ),
    entityTypes: await grouped(
      `select en.type as value, count(*)::bigint as count from life_entities en
       where not exists (select 1 from life_entity_merges m where m.from_entity_id = en.id)
       group by en.type order by count desc, value asc`
    )
  };
}

// ---------------------------------------------------------------------------------------------
// Graph

export type GraphNodeKind = "ticket" | "checkpoint" | "decision" | "other";

export type GraphNode = {
  id: string;
  title: string;
  type: string;
  occurredAt: Date;
  isHead: boolean;
  archived: boolean;
  kind: GraphNodeKind;
  /** BFS distance from the project's own events (0 = matched the project filter). */
  depth: number;
};

export type GraphEdge = { id: string; fromId: string; toId: string; relation: string };

export function graphNodeKind(type: string): GraphNodeKind {
  return type === "ticket" || type === "checkpoint" || type === "decision" ? type : "other";
}

/**
 * The project's newest active head events (or the newest heads overall without a project) plus
 * their one-hop neighbourhood with every version-chain member, capped at `limit` nodes. Edges
 * are returned only when both ends are nodes.
 */
export async function adminGraph(
  db: Queryable,
  options: { project?: string; limit: number }
): Promise<{ project: string | null; nodes: GraphNode[]; edges: GraphEdge[]; truncated: boolean }> {
  const seedLimit = Math.max(1, Math.min(options.limit, Math.ceil(options.limit / 2)));
  const params: unknown[] = [];
  const where = buildEventFilters({ project: options.project }, params);
  params.push(seedLimit);
  const seeds = await db.query(
    `select e.id from life_events e where ${where.join(" and ")} order by e.occurred_at desc, e.id desc limit $${params.length}`,
    params
  );
  const seedIds = (seeds.rows as Array<Record<string, unknown>>).map((row) => String(row.id));
  if (seedIds.length === 0) return { project: options.project ?? null, nodes: [], edges: [], truncated: false };

  const hood = await new EdgeRepository().neighborhood(db, seedIds, { depth: 1, limit: options.limit, includeHistory: true });
  const depthById = new Map(hood.nodes.map((node) => [node.id, node.depth]));
  const ids = [...depthById.keys()];
  const hydrated = await db.query(
    `select e.id, e.title, e.type, e.occurred_at, e.archived_at, ${headsOnlyPredicate("e")} as is_head
     from life_events e where e.id = any($1::text[])`,
    [ids]
  );
  const nodes = (hydrated.rows as Array<Record<string, unknown>>)
    .map(
      (row): GraphNode => ({
        id: String(row.id),
        title: String(row.title),
        type: String(row.type),
        occurredAt: row.occurred_at as Date,
        isHead: row.is_head === true || row.is_head === "t",
        archived: row.archived_at != null,
        kind: graphNodeKind(String(row.type)),
        depth: depthById.get(String(row.id)) ?? 0
      })
    )
    .sort((a, b) => new Date(a.occurredAt).getTime() - new Date(b.occurredAt).getTime() || a.id.localeCompare(b.id));
  const present = new Set(nodes.map((node) => node.id));
  const edges = hood.edges
    .filter((edge: LifeEdge) => present.has(edge.fromId) && present.has(edge.toId))
    .map((edge: LifeEdge) => ({ id: edge.id, fromId: edge.fromId, toId: edge.toId, relation: edge.relation }));
  return { project: options.project ?? null, nodes, edges, truncated: hood.truncated };
}

// ---------------------------------------------------------------------------------------------
// Entities

export type AdminEntityRow = EntityRef & { events: number; aliases: string[]; createdAt: Date };

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/**
 * Canonical entities (merged duplicates left out), optionally filtered by a name / alias
 * substring and a type, ordered by (type, name_key, id) with a keyset cursor.
 */
export async function searchEntities(
  db: Queryable,
  options: { q?: string; type?: string; limit: number; cursor?: string }
): Promise<{ entities: AdminEntityRow[]; nextCursor: string | null }> {
  const params: unknown[] = [];
  const where = ["not exists (select 1 from life_entity_merges m where m.from_entity_id = en.id)"];
  if (options.type) {
    params.push(options.type);
    where.push(`en.type = $${params.length}`);
  }
  if (options.q) {
    params.push(`%${escapeLike(options.q.toLowerCase())}%`);
    const p = `$${params.length}`;
    where.push(`(en.name_key like ${p} escape '\\' or exists (
      select 1 from life_entity_aliases a where a.entity_id = en.id and a.alias_key like ${p} escape '\\'))`);
  }
  if (options.cursor) {
    const cursor = decodeCursor(options.cursor, entityCursorSchema);
    params.push(cursor.type, cursor.nameKey, cursor.id);
    where.push(`(en.type, en.name_key, en.id) > ($${params.length - 2}, $${params.length - 1}, $${params.length})`);
  }
  params.push(options.limit + 1);
  const result = await db.query(
    `select en.id, en.type, en.name, en.name_key, en.created_at,
            (select count(distinct ee.event_id) from life_event_entities ee where ee.entity_id = en.id)::bigint as events,
            coalesce((select array_agg(a.alias order by a.created_at) from life_entity_aliases a where a.entity_id = en.id), '{}') as aliases
     from life_entities en
     where ${where.join(" and ")}
     order by en.type asc, en.name_key asc, en.id asc
     limit $${params.length}`,
    params
  );
  const rows = result.rows as Array<Record<string, unknown>>;
  const page = rows.slice(0, options.limit);
  const last = page[page.length - 1];
  return {
    entities: page.map((row) => ({
      id: String(row.id),
      type: String(row.type) as EntityRef["type"],
      name: String(row.name),
      events: Number(row.events ?? 0),
      aliases: Array.isArray(row.aliases) ? row.aliases.map(String) : [],
      createdAt: row.created_at as Date
    })),
    nextCursor:
      rows.length > options.limit && last
        ? encodeCursor({ type: String(last.type), nameKey: String(last.name_key), id: String(last.id) })
        : null
  };
}

// ---------------------------------------------------------------------------------------------
// Health

const HEALTH_LIST_LIMIT = 50;
const EVAL_HISTORY_RUNS = 12;
const RECALL_DAYS = 14;

export type AdminHealth = {
  schemaMigration: { required: string; latestApplied: string | null; ready: boolean };
  writesEnabled: boolean;
  limits: { uploadMaxBytes: number; uploadAllowedMime: string[] };
  counts: {
    activeEvents: number;
    headEvents: number;
    archivedEvents: number;
    sources: number;
    edges: number;
    entities: number;
    unlinkedProjectEvents: number;
    blobs: number;
    pendingExtractions: number;
    coreMemoryRows: number;
  };
  embeddings: {
    provider: string;
    explicit: boolean;
    model: string;
    embeddedEvents: number;
    eventsWithoutEmbeddings: number;
    chunks: number;
    jobsFailed: number;
    jobsDead: number;
    failedJobs: Array<{
      objectType: string;
      objectId: string;
      title: string | null;
      status: string;
      attempts: number;
      lastError: string | null;
      nextAttemptAt: Date | null;
      updatedAt: Date | null;
    }>;
  };
  eventsWithoutEmbeddings: Array<{ id: string; title: string; type: string; sensitivity: string; occurredAt: Date }>;
  evaluation: { golden: EvalRun[]; real: EvalRun[] };
  recall: { hits7d: number; zeroResultQueries7d: number; daily: Array<{ day: string; recalls: number; zeroResults: number }> };
  duplicates: { groups: number };
};

function num(row: Record<string, unknown> | undefined, key: string): number {
  return Number(row?.[key] ?? 0) || 0;
}

/**
 * Everything the Health view shows. `requiredSchemaMigration` is passed in so this module does
 * not import the db client. A recall "request" is one life_recall_hits row with rank 1 or
 * match_kind 'none' (each recall writes one row per result, or one 'none' row).
 */
export async function adminHealth(
  db: Queryable,
  config: AppConfig,
  requiredSchemaMigration: string,
  evalRepo: Pick<EvalRepository, "listRuns"> = new EvalRepository()
): Promise<AdminHealth> {
  const model = configuredEmbeddingModel(config);
  const includeLegal = config.embedLegalSensitive;
  const migration = await db.query(
    `select id, exists (select 1 from schema_migrations where id = $1) as ready
     from schema_migrations order by id desc limit 1`,
    [requiredSchemaMigration]
  );
  const migrationRow = migration.rows[0] as Record<string, unknown> | undefined;

  const counts = (
    await db.query(
      `select
         (select count(*)::bigint from life_events where archived_at is null) as active_events,
         (select count(*)::bigint from life_events e where e.archived_at is null and ${headsOnlyPredicate("e")}) as head_events,
         (select count(*)::bigint from life_events where archived_at is not null) as archived_events,
         (select count(*)::bigint from life_sources) as sources,
         (select count(*)::bigint from life_edges where archived_at is null) as edges,
         (select count(*)::bigint from life_entities en
           where not exists (select 1 from life_entity_merges m where m.from_entity_id = en.id)) as entities,
         (select count(*)::bigint from life_events e where ${unlinkedProjectPredicate("e")}) as unlinked_project_events,
         (select count(*)::bigint from life_blobs) as blobs,
         (select count(*)::bigint from life_blobs b
           where not exists (select 1 from life_blob_texts t where t.sha256 = b.sha256)
              or (select t.status from life_blob_texts t where t.id = ${latestBlobTextIdSql("b.sha256")}) = 'pending') as pending_extractions,
         (select count(*)::bigint from life_core_memory) as core_memory_rows,
         (select count(*)::bigint from (
           select e.content_hash from life_events e
           where e.archived_at is null and e.content_hash is not null and ${headsOnlyPredicate("e")}
           group by e.content_hash having count(*) >= 2
         ) dup) as duplicate_groups`
    )
  ).rows[0] as Record<string, unknown> | undefined;

  const embedding = (
    await db.query(
      `select
         (select count(distinct emb.hermes_object_id)::bigint from life_embeddings emb
           join life_events e on e.id = emb.hermes_object_id
           where emb.hermes_object_type = 'event' and emb.embedding_model = $1
             and e.archived_at is null
             and ($2::boolean or e.sensitivity <> 'legal_sensitive')) as embedded_events,
         (select count(*)::bigint from life_events e
           where e.archived_at is null
             and ($2::boolean or e.sensitivity <> 'legal_sensitive')
             and ${legalSuccessorExclusionSql("e", "$2")}
             and not exists (
               select 1 from life_embeddings emb
               where emb.hermes_object_type = 'event' and emb.hermes_object_id = e.id and emb.embedding_model = $1
             )) as events_without_embeddings,
         (select count(*)::bigint from life_embeddings
           where hermes_object_type = 'event' and embedding_model = $1) as chunks,
         (select count(*)::bigint from life_embedding_jobs where embedding_model = $1 and status = 'failed') as jobs_failed,
         (select count(*)::bigint from life_embedding_jobs where embedding_model = $1 and status = 'dead') as jobs_dead`,
      [model, includeLegal]
    )
  ).rows[0] as Record<string, unknown> | undefined;

  const failedJobs = await db.query(
    `select j.object_type, j.object_id, j.status, j.attempts, j.last_error, j.next_attempt_at, j.updated_at,
            e.title
     from life_embedding_jobs j
     left join life_events e on j.object_type = 'event' and e.id = j.object_id
     where j.embedding_model = $1
     order by (j.status = 'dead') desc, j.updated_at desc, j.object_id asc
     limit $2`,
    [model, HEALTH_LIST_LIMIT]
  );

  const missing = await db.query(
    `select e.id, e.title, e.type, e.sensitivity, e.occurred_at
     from life_events e
     where e.archived_at is null
       and ($2::boolean or e.sensitivity <> 'legal_sensitive')
       and ${legalSuccessorExclusionSql("e", "$2")}
       and not exists (
         select 1 from life_embeddings emb
         where emb.hermes_object_type = 'event' and emb.hermes_object_id = e.id and emb.embedding_model = $1
       )
     order by e.occurred_at desc, e.id desc
     limit $3`,
    [model, includeLegal, HEALTH_LIST_LIMIT]
  );

  const recall = (
    await db.query(
      `select
         count(*) filter (where rank = 1 or match_kind = 'none')::bigint as hits,
         count(*) filter (where match_kind = 'none')::bigint as zero_results
       from life_recall_hits
       where created_at >= now() - interval '7 days'`
    )
  ).rows[0] as Record<string, unknown> | undefined;

  const daily = await db.query(
    `select to_char(d.day, 'YYYY-MM-DD') as day,
            count(h.id) filter (where h.rank = 1 or h.match_kind = 'none')::bigint as recalls,
            count(h.id) filter (where h.match_kind = 'none')::bigint as zero_results
     from generate_series((now() at time zone 'UTC')::date - ($1::int - 1), (now() at time zone 'UTC')::date, interval '1 day') as d(day)
     left join life_recall_hits h
       on (h.created_at at time zone 'UTC')::date = d.day::date
      and h.created_at >= now() - make_interval(days => $1::int)
     group by d.day
     order by d.day asc`,
    [RECALL_DAYS]
  );

  return {
    schemaMigration: {
      required: requiredSchemaMigration,
      latestApplied: migrationRow?.id == null ? null : String(migrationRow.id),
      ready: migrationRow?.ready === true || migrationRow?.ready === "t"
    },
    writesEnabled: config.allowRemoteWrites,
    limits: { uploadMaxBytes: config.uploadMaxBytes, uploadAllowedMime: [...config.uploadAllowedMime] },
    counts: {
      activeEvents: num(counts, "active_events"),
      headEvents: num(counts, "head_events"),
      archivedEvents: num(counts, "archived_events"),
      sources: num(counts, "sources"),
      edges: num(counts, "edges"),
      entities: num(counts, "entities"),
      unlinkedProjectEvents: num(counts, "unlinked_project_events"),
      blobs: num(counts, "blobs"),
      pendingExtractions: num(counts, "pending_extractions"),
      coreMemoryRows: num(counts, "core_memory_rows")
    },
    embeddings: {
      provider: config.embeddingProvider,
      explicit: config.embeddingProviderExplicit,
      model,
      embeddedEvents: num(embedding, "embedded_events"),
      eventsWithoutEmbeddings: num(embedding, "events_without_embeddings"),
      chunks: num(embedding, "chunks"),
      jobsFailed: num(embedding, "jobs_failed"),
      jobsDead: num(embedding, "jobs_dead"),
      failedJobs: (failedJobs.rows as Array<Record<string, unknown>>).map((row) => ({
        objectType: String(row.object_type),
        objectId: String(row.object_id),
        title: row.title == null ? null : String(row.title),
        status: String(row.status),
        attempts: Number(row.attempts ?? 0),
        lastError: row.last_error == null ? null : String(row.last_error).slice(0, 300),
        nextAttemptAt: row.next_attempt_at == null ? null : (row.next_attempt_at as Date),
        updatedAt: row.updated_at == null ? null : (row.updated_at as Date)
      }))
    },
    eventsWithoutEmbeddings: (missing.rows as Array<Record<string, unknown>>).map((row) => ({
      id: String(row.id),
      title: String(row.title),
      type: String(row.type),
      sensitivity: String(row.sensitivity),
      occurredAt: row.occurred_at as Date
    })),
    evaluation: {
      golden: await evalRepo.listRuns("golden", EVAL_HISTORY_RUNS),
      real: await evalRepo.listRuns("real", EVAL_HISTORY_RUNS)
    },
    recall: {
      hits7d: num(recall, "hits"),
      zeroResultQueries7d: num(recall, "zero_results"),
      daily: (daily.rows as Array<Record<string, unknown>>).map((row) => ({
        day: String(row.day),
        recalls: Number(row.recalls ?? 0),
        zeroResults: Number(row.zero_results ?? 0)
      }))
    },
    duplicates: { groups: num(counts, "duplicate_groups") }
  };
}
