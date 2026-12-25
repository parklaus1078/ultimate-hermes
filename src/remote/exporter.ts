// Full archive export (improvement 11): JSONL (one file per table, restorable in exportTables
// order), Markdown (one file per event plus index / entities / core memory) and optionally the
// blob bytes. Every read runs inside ONE read-only REPEATABLE READ transaction, so the tables of
// one export are a consistent snapshot. Rows are read with keyset pagination (500 per page) on a
// stable key, with explicit column lists: no search_vector or other generated columns; vectors
// only with includeEmbeddings. Archived and superseded rows are always included.
//
// EXCLUSION: excludeSensitivity names event sensitivities to leave out. ONE predicate,
// excludedEventPredicate(), is applied to every table that references events (directly or
// through blobs, entities or eval queries), so an excluded event leaves no trace in the export.
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants as fsConstants, type WriteStream } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { z } from "zod";
import { requiredSchemaMigration, withTransaction } from "../db/client.js";
import { BlobIntegrityError, getVerified, SHA256_PATTERN, type BlobStore } from "./blobStore.js";
import type { Queryable } from "./db-types.js";
import { sensitivityValues, type Sensitivity } from "./schemas.js";

export const EXPORT_FORMAT_VERSION = 1;
export const EXPORT_PAGE_SIZE = 500;

/** Restore order: a table only references tables listed before it. */
export const exportTables = [
  "life_events",
  "life_sources",
  "life_edges",
  "life_entities",
  "life_entity_aliases",
  "life_entity_merges",
  "life_event_entities",
  "life_external_refs",
  "life_core_memory",
  "life_project_snapshots",
  "life_blobs",
  "life_blob_texts",
  "life_audit_log"
] as const;
export const embeddingExportTables = ["life_embeddings"] as const;
export const telemetryExportTables = ["life_recall_hits", "life_eval_queries", "life_eval_runs", "life_eval_results"] as const;

export type ExportTable =
  | (typeof exportTables)[number]
  | (typeof embeddingExportTables)[number]
  | (typeof telemetryExportTables)[number];

export const exportFormatValues = ["jsonl", "markdown", "both"] as const;

export const exportOptionsSchema = z
  .object({
    format: z.enum(exportFormatValues).default("both"),
    excludeSensitivity: z.array(z.enum(sensitivityValues)).default([]),
    includeEmbeddings: z.boolean().default(false),
    includeTelemetry: z.boolean().default(false),
    since: z.string().datetime({ offset: true }).optional()
  })
  .strict();
export type ExportOptions = z.infer<typeof exportOptionsSchema>;

export function parseExportOptions(input: unknown): ExportOptions {
  const parsed = exportOptionsSchema.parse(input ?? {});
  return { ...parsed, excludeSensitivity: [...new Set(parsed.excludeSensitivity)].sort() as Sensitivity[] };
}

/** Comma-separated sensitivity list (CLI flag / HTTP query value) to a validated array. */
export function parseSensitivityCsv(value: string | undefined | null): Sensitivity[] {
  if (value === undefined || value === null) return [];
  const items = value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return [...new Set(z.array(z.enum(sensitivityValues)).parse(items))];
}

/** Tables of one export, in restore order. */
export function tablesFor(options: Pick<ExportOptions, "includeEmbeddings" | "includeTelemetry">): ExportTable[] {
  return [
    ...exportTables,
    ...(options.includeEmbeddings ? embeddingExportTables : []),
    ...(options.includeTelemetry ? telemetryExportTables : [])
  ];
}

// ---------------------------------------------------------------------------------------------
// SQL building

type Column = string | { name: string; kind: "ts" | "vector" };
const ts = (name: string): Column => ({ name, kind: "ts" });

type Filter = (sql: FilterSql) => string;
type FilterSql = {
  /** True when the event id expression names an excluded event. */
  excluded: (idExpr: string) => string;
  includedEntity: (idExpr: string) => string;
  includedBlob: (shaExpr: string) => string;
};

type TableSpec = {
  columns: Column[];
  /** Stable keyset key (the primary key). */
  key: string[];
  /** Timestamp expression compared with `since` (alias t). `$S` is replaced by the parameter. */
  since: string;
  filter?: Filter;
  /**
   * Rows per page when it differs from EXPORT_PAGE_SIZE. A page is held in memory whole, so tables
   * with large rows (extracted text up to HERMES_EXTRACT_MAX_CHARS, vector text) use small pages.
   */
  pageSize?: number;
};

const TABLES: Record<ExportTable, TableSpec> = {
  life_events: {
    columns: [
      "id", ts("occurred_at"), "type", "sensitivity", "title", "summary", "body", "confidence", "created_by_profile",
      "session_id", "platform", "source_kind", "metadata", ts("created_at"), ts("updated_at"), ts("archived_at"), "idempotency_key"
    ],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) => `not ${sql.excluded("t.id")}`
  },
  life_sources: {
    columns: ["id", "event_id", "kind", "source_uri", "external_id", "sha256", ts("captured_at"), "metadata"],
    key: ["id"],
    since: "(t.captured_at >= $S or exists (select 1 from life_events se where se.id = t.event_id and se.created_at >= $S))",
    filter: (sql) => `not ${sql.excluded("t.event_id")}`
  },
  life_edges: {
    columns: ["id", "from_id", "to_id", "relation", "metadata", "created_by_profile", "created_by", ts("created_at"), ts("archived_at")],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) => `not ${sql.excluded("t.from_id")} and not ${sql.excluded("t.to_id")}`
  },
  life_entities: {
    columns: ["id", "type", "name", "aliases", "sensitivity", "metadata", ts("created_at"), ts("updated_at")],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) => sql.includedEntity("t.id")
  },
  life_entity_aliases: {
    columns: ["id", "entity_id", "alias", ts("created_at")],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) => sql.includedEntity("t.entity_id")
  },
  life_entity_merges: {
    columns: ["from_entity_id", "into_entity_id", "created_by", ts("created_at")],
    key: ["from_entity_id"],
    since: "t.created_at >= $S",
    filter: (sql) => `${sql.includedEntity("t.from_entity_id")} and ${sql.includedEntity("t.into_entity_id")}`
  },
  life_event_entities: {
    columns: ["event_id", "entity_id", "relation"],
    key: ["event_id", "entity_id", "relation"],
    since: "exists (select 1 from life_events se where se.id = t.event_id and se.created_at >= $S)",
    filter: (sql) => `not ${sql.excluded("t.event_id")}`
  },
  life_external_refs: {
    columns: [
      "id", "hermes_object_type", "hermes_object_id", "system", "external_id", "external_url", "sync_direction",
      ts("last_synced_at"), "metadata", ts("created_at")
    ],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) => `not ${sql.excluded("t.hermes_object_id")}`
  },
  life_core_memory: {
    columns: ["id", "seq", "slot", "content", "created_by_profile", "metadata", ts("created_at")],
    key: ["id"],
    since: "t.created_at >= $S"
  },
  life_project_snapshots: {
    columns: ["id", "seq", "project_key", "title", "summary", "status", "metadata", ts("created_at")],
    key: ["id"],
    since: "t.created_at >= $S"
  },
  life_blobs: {
    columns: ["sha256", "storage_key", "byte_size", "mime_type", "original_filename", "created_by", ts("created_at")],
    key: ["sha256"],
    since: "t.created_at >= $S",
    filter: (sql) => sql.includedBlob("t.sha256")
  },
  life_blob_texts: {
    columns: ["id", "sha256", "extractor", "status", "skip_reason", "text", "error", "char_count", ts("created_at")],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) => sql.includedBlob("t.sha256"),
    pageSize: 20
  },
  life_audit_log: {
    columns: ["id", "profile", "action", "target_type", "target_id", "request_id", "input", "output", ts("created_at")],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) => `not ${sql.excluded("t.target_id")}`
  },
  life_embeddings: {
    columns: [
      "id", "hermes_object_type", "hermes_object_id", "embedding_model", "chunk_index", "chunk_count", "content_hash",
      "sensitivity", { name: "embedding", kind: "vector" }, ts("created_at")
    ],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) =>
      `((t.hermes_object_type = 'blob_text' and ${sql.includedBlob("t.hermes_object_id")}) or ` +
      `(t.hermes_object_type <> 'blob_text' and not ${sql.excluded("t.hermes_object_id")}))`,
    pageSize: 100
  },
  life_recall_hits: {
    columns: ["id", "query", "event_id", "match_kind", "score", "rank", "tool", "fusion", "filters", "session_id", ts("created_at")],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) => `not ${sql.excluded("t.event_id")}`
  },
  life_eval_queries: {
    columns: ["id", "kind", "query", "expected_event_id", "source", "metadata", ts("created_at")],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) => `not ${sql.excluded("t.expected_event_id")}`
  },
  life_eval_runs: {
    columns: ["id", "kind", "label", "transport", "k", "query_count", "metrics", "config", ts("started_at"), ts("finished_at")],
    key: ["id"],
    since: "t.started_at >= $S"
  },
  life_eval_results: {
    columns: ["id", "run_id", "query_id", "rank", "top_ids", "grades", ts("created_at")],
    key: ["id"],
    since: "t.created_at >= $S",
    filter: (sql) => `not exists (select 1 from life_eval_queries rq where rq.id = t.query_id and ${sql.excluded("rq.expected_event_id")})`
  }
};

/**
 * THE exclusion predicate: true when `idExpr` is the id of an event whose sensitivity is in the
 * text[] parameter `param`. A null or non-event id never matches.
 */
export function excludedEventPredicate(idExpr: string, param = "$1"): string {
  return `exists (select 1 from life_events xe where xe.id = ${idExpr} and xe.sensitivity = any(${param}::text[]))`;
}

function filterSql(param: string): FilterSql {
  const excluded = (idExpr: string) => excludedEventPredicate(idExpr, param);
  return {
    excluded,
    // An entity is exported when it is linked to at least one included event, or linked to none.
    includedEntity: (idExpr) =>
      `(exists (select 1 from life_event_entities ie where ie.entity_id = ${idExpr} and not ${excluded("ie.event_id")}) or ` +
      `not exists (select 1 from life_event_entities ie0 where ie0.entity_id = ${idExpr}))`,
    // A blob is exported when at least one owning event is included; an ownerless blob counts as
    // personal (as blobSensitivity does).
    includedBlob: (shaExpr) =>
      `(exists (select 1 from life_sources bs where bs.sha256 = ${shaExpr} and not ${excluded("bs.event_id")}) or ` +
      `(not exists (select 1 from life_sources bs0 where bs0.sha256 = ${shaExpr}) and not ('personal' = any(${param}::text[]))))`
  };
}

function selectList(columns: Column[]): string {
  return columns
    .map((column) => {
      if (typeof column === "string") return `t.${column}`;
      // to_json keeps microseconds and the offset; a JS Date would drop the microseconds.
      if (column.kind === "ts") return `to_json(t.${column.name}) #>> '{}' as ${column.name}`;
      return `t.${column.name}::text as ${column.name}`;
    })
    .join(", ");
}

export type ExportQueryOptions = Pick<ExportOptions, "excludeSensitivity" | "since">;

/** Default rows per page of `table` (smaller for tables with large rows). */
export function pageSizeOf(table: ExportTable): number {
  return TABLES[table].pageSize ?? EXPORT_PAGE_SIZE;
}

/** The page query of `table` after `cursor` (null = first page). Exported for tests. */
export function buildPageQuery(
  table: ExportTable,
  options: ExportQueryOptions,
  cursor: unknown[] | null,
  pageSize = pageSizeOf(table)
): { text: string; params: unknown[] } {
  const spec = TABLES[table];
  const params: unknown[] = [];
  const where: string[] = [];
  if (options.excludeSensitivity.length > 0 && spec.filter) {
    params.push(options.excludeSensitivity);
    where.push(spec.filter(filterSql(`$${params.length}`)));
  }
  if (options.since) {
    params.push(options.since);
    const placeholder = `$${params.length}::timestamptz`;
    where.push(spec.since.replaceAll("$S", () => placeholder));
  }
  const keyList = spec.key.map((column) => `t.${column}`);
  if (cursor) {
    const placeholders = cursor.map((value) => {
      params.push(value);
      return `$${params.length}`;
    });
    where.push(
      keyList.length === 1 ? `${keyList[0]} > ${placeholders[0]}` : `(${keyList.join(", ")}) > (${placeholders.join(", ")})`
    );
  }
  params.push(pageSize);
  const text =
    `select ${selectList(spec.columns)} from public.${table} t` +
    (where.length ? ` where ${where.join(" and ")}` : "") +
    ` order by ${keyList.join(", ")} limit $${params.length}`;
  return { text, params };
}

/** Pages of `table` (keyset pagination), each at most `pageSize` rows. */
export async function* exportPages(
  db: Queryable,
  table: ExportTable,
  options: ExportQueryOptions,
  pageSize = pageSizeOf(table)
): AsyncGenerator<Record<string, unknown>[]> {
  const spec = TABLES[table];
  let cursor: unknown[] | null = null;
  for (;;) {
    const { text, params } = buildPageQuery(table, options, cursor, pageSize);
    const result = await db.query(text, params);
    const rows = result.rows as Record<string, unknown>[];
    if (rows.length > 0) yield rows;
    if (rows.length < pageSize) return;
    const last = rows[rows.length - 1]!;
    cursor = spec.key.map((column) => last[column]);
  }
}

/** Rows of `table`, one at a time (see exportPages). */
export async function* exportRows(
  db: Queryable,
  table: ExportTable,
  options: ExportQueryOptions,
  pageSize = pageSizeOf(table)
): AsyncGenerator<Record<string, unknown>> {
  for await (const page of exportPages(db, table, options, pageSize)) yield* page;
}

/**
 * Runs `fn` in one read-only REPEATABLE READ transaction (a consistent snapshot of every table).
 * SET TRANSACTION is the first statement after BEGIN, as Postgres requires. The snapshot also gets a
 * transaction-local idle_in_transaction_session_timeout so a stalled export cannot hold it forever.
 */
export async function withExportSnapshot<T>(fn: (db: Queryable) => Promise<T>): Promise<T> {
  return withTransaction(async (client) => {
    await client.query("set transaction isolation level repeatable read, read only");
    // Backstop for a stuck consumer: Postgres ends the session if the snapshot sits idle this long.
    // Nothing slow runs inside it (blob downloads happen after commit; the HTTP stream waits on
    // one page's backpressure at most).
    await client.query("set local idle_in_transaction_session_timeout = '15min'");
    return fn(client);
  });
}

/** Latest applied migration of the database (falls back to the one this build requires). */
/**
 * The newest applied migration. Runs inside the export's snapshot transaction, so a failure is
 * not swallowed: on Postgres it would abort the transaction and every later export query would
 * fail with a misleading "current transaction is aborted".
 */
export async function schemaMigrationOf(db: Queryable): Promise<string> {
  const result = await db.query("select id from public.schema_migrations order by id desc limit 1");
  const id = result.rows[0]?.id;
  return typeof id === "string" && id ? id : requiredSchemaMigration;
}

// ---------------------------------------------------------------------------------------------
// Private files and streams

const PRIVATE_FILE_FLAGS = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | (fsConstants.O_NOFOLLOW ?? 0);

/** Creates `dir` (and parents) with mode 0700 and makes sure the leaf is 0700. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await chmod(dir, 0o700);
}

/** Writes a whole file with mode 0600 (replacing an existing file, never following a symlink). */
export async function writePrivateFile(file: string, content: string): Promise<void> {
  const handle = await open(file, PRIVATE_FILE_FLAGS, 0o600);
  try {
    await handle.chmod(0o600);
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

/** A 0600 write stream with backpressure-aware line writes and a running sha256. */
class PrivateLineWriter {
  private readonly hash = createHash("sha256");
  rows = 0;
  private constructor(private readonly stream: WriteStream) {}

  static async open(file: string): Promise<PrivateLineWriter> {
    const handle = await open(file, PRIVATE_FILE_FLAGS, 0o600);
    await handle.chmod(0o600);
    return new PrivateLineWriter(handle.createWriteStream({ encoding: "utf8" }));
  }

  async line(text: string): Promise<void> {
    const chunk = `${text}\n`;
    this.hash.update(chunk, "utf8");
    this.rows += 1;
    if (!this.stream.write(chunk)) await once(this.stream, "drain");
  }

  /** Ends the stream, waits until every byte is flushed and returns the file digest. */
  async close(): Promise<{ rows: number; sha256: string }> {
    this.stream.end();
    await finished(this.stream);
    return { rows: this.rows, sha256: this.hash.digest("hex") };
  }

  destroy(): void {
    this.stream.destroy();
  }
}

// ---------------------------------------------------------------------------------------------
// JSONL

export type TableDigest = { rows: number; sha256: string };

const LINE_SEPARATOR = String.fromCharCode(0x2028);
const PARAGRAPH_SEPARATOR = String.fromCharCode(0x2029);

/** JSON text of one row on one line, with U+2028/2029 escaped (safe for line-oriented readers). */
export function jsonLine(value: unknown): string {
  return JSON.stringify(value).replaceAll(LINE_SEPARATOR, "\\u2028").replaceAll(PARAGRAPH_SEPARATOR, "\\u2029");
}

/** Writes `<dir>/jsonl/<table>.jsonl` for every table of the export; returns rows + sha256 per table. */
export async function writeJsonlExport(dir: string, options: ExportOptions, db: Queryable): Promise<Record<string, TableDigest>> {
  const jsonlDir = path.join(dir, "jsonl");
  await ensurePrivateDir(jsonlDir);
  const tables: Record<string, TableDigest> = {};
  for (const table of tablesFor(options)) {
    const writer = await PrivateLineWriter.open(path.join(jsonlDir, `${table}.jsonl`));
    try {
      for await (const row of exportRows(db, table, options)) await writer.line(jsonLine(row));
    } catch (error) {
      writer.destroy();
      throw error;
    }
    tables[table] = await writer.close();
  }
  return tables;
}

// ---------------------------------------------------------------------------------------------
// Markdown

/** A file-name-safe form of an id: [A-Za-z0-9_-] only, never empty, with a hash suffix when changed. */
export function safeFileId(id: string): string {
  const cleaned = id.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 120);
  if (cleaned === id && cleaned.length > 0) return cleaned;
  const suffix = createHash("sha256").update(id, "utf8").digest("hex").slice(0, 12);
  return `${cleaned || "id"}_${suffix}`;
}

/** YAML scalar / flow value (YAML 1.2 is a JSON superset; U+2028/2029 are escaped). */
export function yamlValue(value: unknown): string {
  return jsonLine(value === undefined ? null : value);
}

function oneLine(text: string, max = 300): string {
  const flat = text.replace(/[\r\n\t]+/g, " ").replace(/\s{2,}/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function markdownLinkText(text: string): string {
  return oneLine(text).replace(/([\\[\]*_`<>])/g, "\\$1");
}

function isoOf(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

/** UTC year and month of a timestamp (for the events/<YYYY>/<MM> folders). */
export function yearMonth(value: unknown): { year: string; month: string } {
  const date = value instanceof Date ? value : new Date(String(value ?? ""));
  if (Number.isNaN(date.getTime())) return { year: "unknown", month: "00" };
  return { year: String(date.getUTCFullYear()).padStart(4, "0"), month: String(date.getUTCMonth() + 1).padStart(2, "0") };
}

type EventExtras = {
  sources: { id: string; kind: string; uri: string | null; externalId: string | null; sha256: string | null }[];
  edges: { id: string; relation: string; direction: "out" | "in"; other: string; archived: boolean }[];
  entities: { id: string; type: string; name: string; relation: string }[];
};

async function loadEventExtras(db: Queryable, ids: string[], options: ExportQueryOptions): Promise<Map<string, EventExtras>> {
  const extras = new Map<string, EventExtras>(ids.map((id) => [id, { sources: [], edges: [], entities: [] }]));
  const sources = await db.query(
    `select s.id, s.event_id, s.kind, s.source_uri, s.external_id, s.sha256
     from life_sources s where s.event_id = any($1::text[]) order by s.event_id, s.captured_at, s.id`,
    [ids]
  );
  for (const row of sources.rows) {
    extras.get(row.event_id)?.sources.push({
      id: row.id,
      kind: row.kind,
      uri: row.source_uri ?? null,
      externalId: row.external_id ?? null,
      sha256: row.sha256 ?? null
    });
  }
  const params: unknown[] = [ids];
  let edgeFilter = "";
  if (options.excludeSensitivity.length > 0) {
    params.push(options.excludeSensitivity);
    edgeFilter = ` and not ${excludedEventPredicate("t.from_id", "$2")} and not ${excludedEventPredicate("t.to_id", "$2")}`;
  }
  const edges = await db.query(
    `select t.id, t.from_id, t.to_id, t.relation, (t.archived_at is not null) as archived
     from life_edges t where (t.from_id = any($1::text[]) or t.to_id = any($1::text[]))${edgeFilter}
     order by t.created_at, t.id`,
    params
  );
  for (const row of edges.rows) {
    const archived = Boolean(row.archived);
    extras.get(row.from_id)?.edges.push({ id: row.id, relation: row.relation, direction: "out", other: row.to_id, archived });
    if (row.to_id !== row.from_id) {
      extras.get(row.to_id)?.edges.push({ id: row.id, relation: row.relation, direction: "in", other: row.from_id, archived });
    }
  }
  const entities = await db.query(
    `select ee.event_id, ee.relation, e.id, e.type, e.name
     from life_event_entities ee join life_entities e on e.id = ee.entity_id
     where ee.event_id = any($1::text[]) order by ee.event_id, e.name, e.id`,
    [ids]
  );
  for (const row of entities.rows) {
    extras.get(row.event_id)?.entities.push({ id: row.id, type: row.type, name: row.name, relation: row.relation });
  }
  return extras;
}

/** Markdown file of one event: YAML front matter, title, summary blockquote, body, edges. */
export function renderEventMarkdown(event: Record<string, unknown>, extras: EventExtras): string {
  const metadata = (event.metadata && typeof event.metadata === "object" ? event.metadata : {}) as Record<string, unknown>;
  const project = typeof metadata.project === "string" ? metadata.project : null;
  const live = extras.edges.filter((edge) => edge.relation === "supersedes" && !edge.archived);
  const front: [string, unknown][] = [
    ["id", event.id],
    ["type", event.type],
    ["occurredAt", isoOf(event.occurred_at)],
    ["sensitivity", event.sensitivity],
    ["confidence", event.confidence],
    ["project", project],
    ["createdByProfile", event.created_by_profile ?? null],
    ["archivedAt", isoOf(event.archived_at)],
    ["supersedes", live.filter((edge) => edge.direction === "out").map((edge) => edge.other)],
    ["supersededBy", live.filter((edge) => edge.direction === "in").map((edge) => edge.other)],
    ["entities", extras.entities.map((entity) => ({ name: entity.name, type: entity.type, id: entity.id, relation: entity.relation }))],
    ["sources", extras.sources.map((source) => ({ kind: source.kind, uri: source.uri, externalId: source.externalId, sha256: source.sha256 }))]
  ];
  const lines = ["---", ...front.map(([key, value]) => `${key}: ${yamlValue(value)}`), "---", ""];
  lines.push(`# ${oneLine(String(event.title ?? ""), 500) || "(untitled)"}`, "");
  const summary = typeof event.summary === "string" ? event.summary.trim() : "";
  if (summary) {
    lines.push(...summary.split(/\r?\n/).map((line) => (line ? `> ${line}` : ">")), "");
  }
  const body = typeof event.body === "string" ? event.body.trim() : "";
  if (body) lines.push(body, "");
  if (extras.edges.length > 0) {
    lines.push("## Edges", "");
    for (const edge of extras.edges) {
      const arrow = edge.direction === "out" ? `${edge.relation} -> \`${edge.other}\`` : `${edge.relation} <- \`${edge.other}\``;
      lines.push(`- ${arrow}${edge.archived ? " (archived)" : ""}`);
    }
    lines.push("");
  }
  return lines.join("\n");
}

export type MarkdownSummary = { events: number; entities: number };

/**
 * Writes `<dir>/markdown/`: events/<YYYY>/<MM>/<id>.md (UTC month of occurredAt), index.md
 * (newest first), entities.md and core-memory.md. File names come from sanitised ids only.
 */
export async function writeMarkdownExport(dir: string, options: ExportOptions, db: Queryable): Promise<MarkdownSummary> {
  const root = path.join(dir, "markdown");
  await ensurePrivateDir(path.join(root, "events"));
  const created = new Set<string>();
  const index: { occurredAt: string; month: string; day: string; type: string; title: string; file: string; archived: boolean }[] = [];
  let events = 0;
  for await (const page of exportPages(db, "life_events", options)) {
    const extras = await loadEventExtras(db, page.map((row) => String(row.id)), options);
    for (const event of page) {
      const id = String(event.id);
      const { year, month } = yearMonth(event.occurred_at);
      const relDir = path.posix.join("events", year, month);
      if (!created.has(relDir)) {
        await ensurePrivateDir(path.join(root, relDir));
        created.add(relDir);
      }
      const file = path.posix.join(relDir, `${safeFileId(id)}.md`);
      await writePrivateFile(path.join(root, file), renderEventMarkdown(event, extras.get(id) ?? { sources: [], edges: [], entities: [] }));
      const occurredAt = isoOf(event.occurred_at) ?? "";
      const parsed = new Date(occurredAt);
      index.push({
        occurredAt,
        month: year === "unknown" ? "unknown" : `${year}-${month}`,
        day: Number.isNaN(parsed.getTime()) ? "unknown" : parsed.toISOString().slice(0, 10),
        type: String(event.type ?? ""),
        title: String(event.title ?? ""),
        file,
        archived: event.archived_at !== null && event.archived_at !== undefined
      });
      events += 1;
    }
  }

  index.sort((a, b) => (Date.parse(b.occurredAt) || 0) - (Date.parse(a.occurredAt) || 0) || a.file.localeCompare(b.file));
  const indexLines = ["# Life Archive export", "", `${events} events, newest first (UTC months); archived events are marked.`];
  let currentMonth = "";
  for (const item of index) {
    if (item.month !== currentMonth) {
      indexLines.push("", `## ${item.month}`, "");
      currentMonth = item.month;
    }
    indexLines.push(
      `- ${item.day} · ${item.type} · [${markdownLinkText(item.title) || "(untitled)"}](${item.file})${item.archived ? " (archived)" : ""}`
    );
  }
  await writePrivateFile(path.join(root, "index.md"), `${indexLines.join("\n")}\n`);

  const entityLines = ["# Entities", ""];
  let entities = 0;
  for await (const page of exportPages(db, "life_entities", options)) {
    const ids = page.map((row) => String(row.id));
    const aliases = await db.query(
      "select entity_id, alias from life_entity_aliases where entity_id = any($1::text[]) order by entity_id, alias",
      [ids]
    );
    // Same rule as the JSONL life_entity_merges filter: never name an excluded entity.
    const merges =
      options.excludeSensitivity.length > 0
        ? await db.query(
            `select m.from_entity_id, m.into_entity_id from life_entity_merges m
             where m.from_entity_id = any($1::text[]) and ${filterSql("$2").includedEntity("m.into_entity_id")}`,
            [ids, options.excludeSensitivity]
          )
        : await db.query("select from_entity_id, into_entity_id from life_entity_merges where from_entity_id = any($1::text[])", [ids]);
    const aliasMap = new Map<string, string[]>();
    for (const row of aliases.rows) aliasMap.set(row.entity_id, [...(aliasMap.get(row.entity_id) ?? []), String(row.alias)]);
    const mergeMap = new Map<string, string>(merges.rows.map((row) => [String(row.from_entity_id), String(row.into_entity_id)]));
    for (const entity of page) {
      const id = String(entity.id);
      const names = aliasMap.get(id) ?? [];
      const merged = mergeMap.get(id);
      entityLines.push(
        `- **${markdownLinkText(String(entity.name ?? ""))}** (${String(entity.type ?? "")}) \`${id}\`` +
          (names.length ? ` - aliases: ${names.map((name) => markdownLinkText(name)).join(", ")}` : "") +
          (merged ? ` - merged into \`${merged}\`` : "")
      );
      entities += 1;
    }
  }
  if (entities === 0) entityLines.push("_No entities._");
  await writePrivateFile(path.join(root, "entities.md"), `${entityLines.join("\n")}\n`);

  const slots = await db.query(
    "select distinct on (slot) slot, content, to_json(created_at) #>> '{}' as created_at from life_core_memory order by slot, seq desc"
  );
  const snapshots = await db.query(
    `select distinct on (project_key) project_key, title, summary, status, metadata, to_json(created_at) #>> '{}' as created_at
     from life_project_snapshots order by project_key, seq desc`
  );
  const coreLines = ["# Core memory", "", "Latest row per slot and per project (the JSONL export has the full history).", ""];
  for (const row of slots.rows) {
    const content = typeof row.content === "string" ? row.content.trim() : "";
    if (!content) continue;
    coreLines.push(`## ${oneLine(String(row.slot))}`, "", `_Updated ${row.created_at ?? ""}_`, "", content, "");
  }
  if (snapshots.rows.length > 0) coreLines.push("## Project snapshots", "");
  for (const row of snapshots.rows) {
    const metadata = (row.metadata && typeof row.metadata === "object" ? row.metadata : {}) as Record<string, unknown>;
    const name = typeof metadata.project === "string" && metadata.project ? metadata.project : String(row.project_key);
    coreLines.push(`### ${oneLine(name)} (${oneLine(String(row.status ?? ""))})`, "");
    if (row.title) coreLines.push(`**${oneLine(String(row.title))}**`, "");
    if (typeof row.summary === "string" && row.summary.trim()) coreLines.push(row.summary.trim(), "");
    coreLines.push(`_Updated ${row.created_at ?? ""}_`, "");
  }
  await writePrivateFile(path.join(root, "core-memory.md"), `${coreLines.join("\n")}\n`);
  return { events, entities };
}

// ---------------------------------------------------------------------------------------------
// Blobs

export type BlobProblem = { sha256: string; problem: "missing" | "integrity_failed" | "error"; error?: string };
export type BlobCopySummary = { count: number; copied: number; bytes: number; problems: BlobProblem[] };

/**
 * The sha256 of every exported blob (same filter as life_blobs). Reads only; run it inside the
 * snapshot so the blob set matches the JSONL export.
 */
export async function listExportBlobs(db: Queryable, options: ExportQueryOptions): Promise<string[]> {
  const shas: string[] = [];
  for await (const row of exportRows(db, "life_blobs", options)) shas.push(String(row.sha256));
  return shas;
}

/**
 * Copies the given blobs into `<dir>/blobs/<sha256>`, each verified against its sha256. Missing or
 * corrupt objects are reported, never fatal. Takes no database handle on purpose: it runs after the
 * snapshot transaction has committed, so slow downloads never leave that transaction idle (blobs are
 * immutable and content-addressed, so the copy still matches the snapshot).
 */
export async function copyExportBlobs(dir: string, shas: readonly string[], store: BlobStore): Promise<BlobCopySummary> {
  const blobDir = path.join(dir, "blobs");
  await ensurePrivateDir(blobDir);
  const summary: BlobCopySummary = { count: 0, copied: 0, bytes: 0, problems: [] };
  for (const sha256 of shas) {
    summary.count += 1;
    if (!SHA256_PATTERN.test(sha256)) {
      summary.problems.push({ sha256: sha256.slice(0, 64), problem: "error", error: "invalid sha256" });
      continue;
    }
    try {
      const object = await getVerified(store, sha256);
      if (!object) {
        summary.problems.push({ sha256, problem: "missing" });
        continue;
      }
      const handle = await open(path.join(blobDir, sha256), PRIVATE_FILE_FLAGS, 0o600);
      try {
        await handle.chmod(0o600);
        await handle.writeFile(object.bytes);
      } finally {
        await handle.close();
      }
      summary.copied += 1;
      summary.bytes += object.bytes.byteLength;
    } catch (error) {
      if (error instanceof BlobIntegrityError) summary.problems.push({ sha256, problem: "integrity_failed" });
      else summary.problems.push({ sha256, problem: "error", error: (error instanceof Error ? error.message : String(error)).slice(0, 200) });
    }
  }
  return summary;
}

// ---------------------------------------------------------------------------------------------
// Whole export + verification

export type ExportManifest = {
  formatVersion: number;
  exportedAt: string;
  schemaMigration: string;
  options: ExportOptions & { withBlobs: boolean };
  tables: Record<string, TableDigest>;
  markdown?: MarkdownSummary;
  blobs?: { count: number; copied: number; bytes: number };
  blobProblems?: BlobProblem[];
};

/**
 * Writes the export into `dir` (which the caller has checked): JSONL and/or Markdown inside one
 * snapshot transaction (which also lists the exported blobs), then, after that transaction has
 * committed, the blobs when a store is given, then manifest.json last.
 */
export async function runExport(
  dir: string,
  input: unknown,
  deps: { store?: BlobStore | null; withBlobs?: boolean; now?: () => Date; snapshot?: typeof withExportSnapshot } = {}
): Promise<ExportManifest> {
  const options = parseExportOptions(input);
  const withBlobs = Boolean(deps.withBlobs);
  if (withBlobs && !deps.store) throw new Error("--with-blobs needs a configured blob store (LIFE_ARCHIVE_BLOB_STORE).");
  await ensurePrivateDir(dir);
  const exportedAt = (deps.now ?? (() => new Date()))().toISOString();
  const snapshot = deps.snapshot ?? withExportSnapshot;
  let blobShas: string[] = [];
  const manifest = await snapshot(async (db) => {
    const result: ExportManifest = {
      formatVersion: EXPORT_FORMAT_VERSION,
      exportedAt,
      schemaMigration: await schemaMigrationOf(db),
      options: { ...options, withBlobs },
      tables: {}
    };
    if (options.format !== "markdown") result.tables = await writeJsonlExport(dir, options, db);
    if (options.format !== "jsonl") result.markdown = await writeMarkdownExport(dir, options, db);
    if (withBlobs) blobShas = await listExportBlobs(db, options);
    return result;
  });
  if (withBlobs && deps.store) {
    const blobs = await copyExportBlobs(dir, blobShas, deps.store);
    manifest.blobs = { count: blobs.count, copied: blobs.copied, bytes: blobs.bytes };
    manifest.blobProblems = blobs.problems;
  }
  await writePrivateFile(path.join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

export type VerifyResult = { ok: boolean; problems: string[]; tables: number; rows: number; blobs: number };

async function fileDigest(file: string): Promise<TableDigest> {
  const content = await readFile(file);
  let rows = 0;
  for (const byte of content) if (byte === 0x0a) rows += 1;
  return { rows, sha256: createHash("sha256").update(content).digest("hex") };
}

/**
 * Checks an export directory against its manifest: every JSONL file's row count and sha256, every
 * copied blob's sha256, and the blob problems recorded at export time. ok=false on any mismatch.
 */
export async function verifyExport(dir: string): Promise<VerifyResult> {
  const problems: string[] = [];
  let manifest: ExportManifest;
  try {
    manifest = JSON.parse(await readFile(path.join(dir, "manifest.json"), "utf8")) as ExportManifest;
  } catch (error) {
    return { ok: false, problems: [`manifest.json unreadable: ${error instanceof Error ? error.message : String(error)}`], tables: 0, rows: 0, blobs: 0 };
  }
  if (manifest.formatVersion !== EXPORT_FORMAT_VERSION) problems.push(`unsupported formatVersion ${String(manifest.formatVersion)}`);
  let rows = 0;
  const tables = Object.entries(manifest.tables ?? {});
  for (const [table, expected] of tables) {
    if (!/^life_[a-z_]+$/.test(table)) {
      problems.push(`invalid table name in manifest: ${table.slice(0, 80)}`);
      continue;
    }
    try {
      const actual = await fileDigest(path.join(dir, "jsonl", `${table}.jsonl`));
      if (actual.rows !== expected.rows) problems.push(`${table}: ${actual.rows} rows, manifest says ${expected.rows}`);
      if (actual.sha256 !== expected.sha256) problems.push(`${table}: sha256 mismatch`);
      rows += actual.rows;
    } catch {
      problems.push(`${table}: jsonl file missing`);
    }
  }
  let blobs = 0;
  if (manifest.blobs) {
    let names: string[] = [];
    try {
      names = await readdir(path.join(dir, "blobs"));
    } catch {
      problems.push("blobs directory missing");
    }
    for (const name of names) {
      if (!SHA256_PATTERN.test(name)) {
        problems.push(`unexpected file in blobs/: ${name.slice(0, 80)}`);
        continue;
      }
      const file = path.join(dir, "blobs", name);
      if (!(await stat(file)).isFile()) continue;
      const actual = createHash("sha256").update(await readFile(file)).digest("hex");
      if (actual !== name) problems.push(`blob ${name}: content does not match its sha256`);
      blobs += 1;
    }
    if (blobs !== manifest.blobs.copied) problems.push(`blobs: ${blobs} files, manifest says ${manifest.blobs.copied} copied`);
  }
  for (const problem of manifest.blobProblems ?? []) {
    problems.push(`blob ${problem.sha256}: ${problem.problem} at export time`);
  }
  return { ok: problems.length === 0, problems, tables: tables.length, rows, blobs };
}

// ---------------------------------------------------------------------------------------------
// NDJSON stream (HTTP)

export type NdjsonSink = {
  /** Writes one line; resolves when the line may be followed by more (backpressure). */
  write(line: string): Promise<void>;
  /** True once the client went away: the export stops at the next row. */
  aborted(): boolean;
};

/**
 * Streams the export as NDJSON: `{manifest}` first, then `{table,row}` per row, then
 * `{done:true,counts}`. Returns the counts and whether it ran to the end.
 */
export async function streamNdjsonExport(
  db: Queryable,
  options: ExportOptions,
  sink: NdjsonSink,
  now: () => Date = () => new Date()
): Promise<{ completed: boolean; counts: Record<string, number> }> {
  const tables = tablesFor(options);
  const counts: Record<string, number> = {};
  await sink.write(
    jsonLine({
      manifest: {
        formatVersion: EXPORT_FORMAT_VERSION,
        exportedAt: now().toISOString(),
        schemaMigration: await schemaMigrationOf(db),
        options,
        tables
      }
    })
  );
  for (const table of tables) {
    counts[table] = 0;
    for await (const row of exportRows(db, table, options)) {
      if (sink.aborted()) return { completed: false, counts };
      await sink.write(jsonLine({ table, row }));
      counts[table] += 1;
    }
    if (sink.aborted()) return { completed: false, counts };
  }
  await sink.write(jsonLine({ done: true, counts }));
  return { completed: true, counts };
}

// ---------------------------------------------------------------------------------------------
// HTTP query (GET /api/v1/admin/export)

const queryBoolean = z.preprocess(
  (value) => (typeof value === "string" ? value.trim().toLowerCase() : value),
  z.enum(["true", "false", "1", "0"]).transform((value) => value === "true" || value === "1")
);

/**
 * Query of the HTTP export. JSONL only; legal_sensitive is EXCLUDED unless include_legal=true.
 * Unknown keys are rejected (400).
 */
export const exportQuerySchema = z
  .object({
    format: z.literal("jsonl").default("jsonl"),
    include_legal: queryBoolean.optional(),
    exclude_sensitivity: z.string().max(200).optional(),
    include_embeddings: queryBoolean.optional(),
    include_telemetry: queryBoolean.optional()
  })
  .strict();

/** HTTP query to export options (the HTTP default leaves legal_sensitive out). */
export function parseExportQuery(input: unknown): ExportOptions {
  const parsed = exportQuerySchema.parse(input ?? {});
  const excluded = new Set(parseSensitivityCsv(parsed.exclude_sensitivity));
  if (!parsed.include_legal) excluded.add("legal_sensitive");
  return parseExportOptions({
    format: "jsonl",
    excludeSensitivity: [...excluded],
    includeEmbeddings: parsed.include_embeddings ?? false,
    includeTelemetry: parsed.include_telemetry ?? false
  });
}
