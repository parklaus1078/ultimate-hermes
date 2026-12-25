import { createHash, randomUUID } from "node:crypto";
import { loadConfig } from "../config/env.js";
import { query, withTransaction } from "../db/client.js";
import { configuredEmbeddingModel } from "../search/embedding-provider.js";
import { authStamp, isAdmin, type ToolContext } from "./context.js";
import type { Queryable } from "./db-types.js";
import {
  EdgeRepository,
  headsOnlyPredicate,
  legalSuccessorExclusionSql,
  supersededBySelect,
  type EdgeInput,
  type LifeEdge,
  type VersionChainEntry
} from "./edges.js";
import { ArchiveConflictError, ArchiveNotFoundError, ArchiveValidationError } from "./errors.js";
import {
  activeOwnerSql,
  blobSensitivity,
  blobTextLockKeySql,
  deleteLegalBlobEmbeddings,
  latestBlobTextIdSql,
  noLegalOwnerSql
} from "./blobQueries.js";
import { embeddingContentHash } from "./embeddingChunks.js";
import { embeddingBridge } from "./embeddingBridge.js";
import { EntityRepository, unlinkedProjectPredicate, type CaptureEntityLink, type EntityRef } from "./entities.js";
import { particleStems } from "./koreanParticles.js";
import { matchKindFor, reciprocalRankFusion, type RankedList } from "./recallFusion.js";
import { GET_EVENT_SOURCE_TEXT_DEFAULT_CHARS, sensitivityRank, type GetEventInclude, type OnDuplicate, type ParsedCapture, type Sensitivity } from "./schemas.js";

export type LifeArchiveEvent = {
  id: string;
  occurredAt: Date;
  type: string;
  sensitivity: string;
  title: string;
  summary: string | null;
  body: string | null;
  confidence: string;
  createdByProfile: string;
  sessionId: string | null;
  platform: string | null;
  sourceKind: string;
  metadata: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  /** Only with include_history: id of the event that superseded this one, or null for a head. */
  supersededBy?: string | null;
};

/**
 * What list reads (recent, recall, timeline, project_status) return: never the body, only a
 * summary (the stored summary, else the first 280 body characters), the body length, the
 * project and metadata capped at 2000 JSON characters. get_event returns the full record.
 */
export type LifeArchiveEventSummary = {
  id: string;
  occurredAt: Date;
  type: string;
  sensitivity: string;
  title: string;
  /** Stored summary, else a body excerpt (summaryIsExcerpt), else null. */
  summary: string | null;
  summaryIsExcerpt: boolean;
  /** Length of the full body in characters (0 when there is none). */
  bodyChars: number;
  confidence: string;
  createdByProfile: string;
  sessionId: string | null;
  platform: string | null;
  sourceKind: string;
  /** metadata.project, when it is a non-empty string. */
  project: string | null;
  metadata: Record<string, unknown>;
  /** Set when metadata was larger than the cap and only its key fields are returned. */
  metadataTruncated?: true;
  createdAt: Date;
  updatedAt: Date;
  archivedAt: Date | null;
  /** Only with include_history: id of the event that superseded this one, or null for a head. */
  supersededBy?: string | null;
};

/** The full record as get_event returns it: summary fields, full metadata, optional body. */
export type LifeArchiveEventDetail = Omit<LifeArchiveEventSummary, "metadataTruncated"> & { body?: string | null };

/** How a capture was deduplicated: false = a new row was written. */
export type CaptureDeduplication = false | "idempotency_key" | "content_hash";

/** A warning, never a block: an existing head that looks like the captured event. */
export type PossibleDuplicate = {
  id: string;
  title: string;
  /** Cosine similarity of the best chunk (reason 'embedding' only). */
  similarity?: number;
  reason: "embedding" | "content_hash";
};

export type CaptureResult = {
  event: LifeArchiveEvent;
  edges: LifeEdge[];
  entities: CaptureEntityLink[];
  /** false when a new row was written; otherwise `event` is the existing row. */
  deduplicated: CaptureDeduplication;
  /** Heads with the same content outside the dedupe window / project / day (reason content_hash). */
  possibleDuplicates: PossibleDuplicate[];
  /** idempotency_key hit: the row the key was first stored on (event is the head of its chain). */
  originalId?: string;
  /** idempotency_key hit: the current head when the original row was superseded, else null. */
  supersededBy?: string | null;
  /** idempotency_key hit: whether the returned row is archived. */
  archived?: boolean;
  /**
   * The same content existed with a weaker sensitivity: the new row supersedes that head (id
   * given here) instead of being deduplicated, so the weaker copy leaves default reads.
   */
  sensitivityUpgradedFrom?: string;
  /** supersedes: the predecessor (id given here) was stricter, so the new version kept its sensitivity. */
  sensitivityInheritedFrom?: string;
};

/** The canonical text fields a capture stores (same cleaning as captureInTransaction). */
export function captureTextFields(input: Pick<ParsedCapture, "type" | "title" | "summary" | "body">): {
  type: string;
  title: string;
  summary: string | null;
  body: string | null;
} {
  return {
    type: input.type,
    title: cleanText(input.title, 500),
    summary: cleanText(input.summary, 4_000) || null,
    body: cleanText(input.body, 20_000) || null
  };
}

/**
 * Node mirror of public.life_event_content_hash (migration 0013): md5 of the type, a newline and
 * the whitespace-collapsed, trimmed title/summary/body. The SQL function is authoritative (the
 * capture path calls it); this mirror exists for the parity test and diagnostics.
 */
export function eventContentHash(type: string | null, title: string | null, summary: string | null, body: string | null): string {
  const text = `${title ?? ""}\n${summary ?? ""}\n${body ?? ""}`.replace(/[ \t\n\r\f\v]+/g, " ").replace(/^ +| +$/g, "");
  return createHash("md5").update(`${type ?? ""}\n${text}`, "utf8").digest("hex");
}

/** Duplicate group of the dashboard report: >= 2 non-archived heads with the same content hash. */
export type DuplicateGroup = {
  contentHash: string;
  count: number;
  newestCreatedAt: Date;
  events: Array<{ id: string; title: string; type: string; sensitivity: string; project: string | null; createdAt: Date; occurredAt: Date }>;
};

export type LifeSourceRecord = {
  id: string;
  kind: string;
  sourceUri: string;
  externalId: string | null;
  sha256: string | null;
  capturedAt: Date;
  metadata: Record<string, unknown>;
  /** Present when the source points at a stored blob (life_blobs). */
  blob?: { mime: string; byteSize: number; filename: string | null; downloadPath: string };
};

/** get_event include 'source_text': the extracted text of one attached blob. */
export type SourceTextEntry = {
  sha256: string;
  mime: string;
  byteSize: number;
  filename: string | null;
  extraction: { status: string; extractor: string; charCount: number; skipReason: string | null };
  text: string | null;
  truncated: boolean;
  downloadPath: string;
};

/** Authenticated download route of a blob (GET /api/v1/blobs/:sha256). */
export function blobDownloadPath(sha256: string): string {
  return `/api/v1/blobs/${sha256}`;
}

/** One edge of get_event, seen from the requested event: the other end's id, title and type. */
export type EventEdgeView = {
  edgeId: string;
  relation: string;
  id: string;
  title: string | null;
  type: string | null;
  archived: boolean;
  createdAt: Date;
};

export type GetEventResult =
  | {
      sourceTable: "life_events";
      archived: false;
      event: LifeArchiveEventDetail;
      supersededBy: string | null;
      headId: string;
      sources?: LifeSourceRecord[];
      edges?: { out: EventEdgeView[]; in: EventEdgeView[] };
      history?: VersionChainEntry[];
      entities?: Array<EntityRef & { relation: string }>;
      sourceText?: SourceTextEntry[];
    }
  | {
      /** Archived event read by a non-admin principal: metadata only. */
      sourceTable: "life_events";
      archived: true;
      event: { id: string; type: string; title: string; occurredAt: Date; archivedAt: Date | null };
      headId: string;
      detail: string;
    }
  | {
      /** Archived event read by an admin principal: the full record. */
      sourceTable: "life_events";
      archived: true;
      event: LifeArchiveEventDetail;
      supersededBy: string | null;
      headId: string;
      sources?: LifeSourceRecord[];
      edges?: { out: EventEdgeView[]; in: EventEdgeView[] };
      history?: VersionChainEntry[];
      entities?: Array<EntityRef & { relation: string }>;
      sourceText?: SourceTextEntry[];
    };

/** get_event include values used when none are given. */
export const GET_EVENT_DEFAULT_INCLUDE: readonly GetEventInclude[] = ["body", "sources"];

/**
 * What captureInTransaction accepts: a parsed capture whose onDuplicate may be omitted (default
 * 'return_existing'). `onDuplicate: 'allow'` marks writes that must never be content-deduplicated
 * (checkpoints are per-session state nodes, blob events are content-addressed elsewhere).
 */
export type CaptureInput = Omit<ParsedCapture, "onDuplicate"> & { onDuplicate?: OnDuplicate };

/** The edge fields of a capture, as mapCaptureError reads them. */
export type ParsedCaptureEdges = Pick<ParsedCapture, "relates_to" | "supersedes">;

export type RecallResult = {
  event: LifeArchiveEventSummary;
  matchKind: "recent" | "keyword" | "fuzzy" | "semantic" | "keyword+semantic" | "fuzzy+semantic";
  /** Reciprocal rank fusion score (sum of 1/(60 + rank)); only the order is meaningful. 0 for 'recent'. */
  score: number;
  /** Candidate lists that matched: fts, trigram, substring, source_text, semantic. Empty for 'recent'. */
  matchedBy: string[];
  reason: string;
};

export type RecallOptions = {
  limit?: unknown;
  eventType?: string;
  sensitivity?: string;
  project?: string;
  sessionId?: string;
  embedding?: number[];
  embeddingModel?: string;
  /** MCP/REST tool that issued the recall; recorded in life_recall_hits.tool. */
  tool?: string;
  /** Also return superseded versions (default: chain heads only). */
  includeHistory?: boolean;
  /**
   * Entity filter: only events linked to one of these entity ids (canonical + merged, from
   * resolveEntityFilter). An empty array matches nothing.
   */
  entityIds?: string[];
  /** The entity filter as the caller gave it; recorded in life_recall_hits.filters. */
  entityName?: string;
  /** Dashboard-only filters (see EventFilterOptions); tools never set them. */
  confidence?: string;
  occurredFrom?: string;
  occurredTo?: string;
  archived?: ArchivedMode;
};

/**
 * Session id prefixes whose recalls are never written to life_recall_hits: evaluation runs
 * (`eval:<runId>`, `eval:real:<uuid>`) and dashboard browsing (`dashboard:...`).
 */
export const UNTRACKED_SESSION_PREFIXES = ["eval:", "dashboard:"] as const;

export function isUntrackedSession(sessionId: string | null | undefined): boolean {
  if (!sessionId) return false;
  return UNTRACKED_SESSION_PREFIXES.some((prefix) => sessionId.startsWith(prefix));
}

/** Failed embedding attempts after which a life_embedding_jobs row becomes 'dead'. */
export const EMBEDDING_JOB_MAX_ATTEMPTS = 8;

/** How the per-list rankings were combined into one ranking (life_recall_hits.fusion). */
const RECALL_FUSION = "rrf";

/** Characters of the body that list reads return as an excerpt. */
export const SUMMARY_BODY_EXCERPT_CHARS = 280;
/** Metadata larger than this (JSON characters) is reduced to its key fields in list reads. */
export const SUMMARY_METADATA_MAX_CHARS = 2_000;
/** The metadata keys kept when list-read metadata is capped. */
export const SUMMARY_METADATA_KEEP_KEYS = ["project", "source_system", "external_id", "auth"] as const;
/** Added to every list response: how to get the detail the summaries leave out. */
export const DETAIL_HINT = "Call get_event with an id for the full body and sources.";

/** Explicit event columns for full reads (never e.*). */
const EVENT_COLUMNS = [
  "id",
  "occurred_at",
  "type",
  "sensitivity",
  "title",
  "summary",
  "body",
  "confidence",
  "created_by_profile",
  "session_id",
  "platform",
  "source_kind",
  "metadata",
  "created_at",
  "updated_at",
  "archived_at"
] as const;

function eventColumns(alias = "e"): string {
  return EVENT_COLUMNS.map((column) => `${alias}.${column}`).join(", ");
}

/** Summary columns: every event column except body (and never search_vector), plus a body excerpt and the body length. */
export function summaryColumns(alias = "e"): string {
  return [
    ...EVENT_COLUMNS.filter((column) => column !== "body").map((column) => `${alias}.${column}`),
    `left(${alias}.body, ${SUMMARY_BODY_EXCERPT_CHARS}) as body_excerpt`,
    `char_length(coalesce(${alias}.body, '')) as body_chars`
  ].join(", ");
}

/** Summary columns plus, with include_history, the active successor id (superseded_by). */
export function summarySelect(alias = "e", includeHistory = false): string {
  return includeHistory ? `${summaryColumns(alias)}, ${supersededBySelect(alias)}` : summaryColumns(alias);
}

/** Recall tuning. pg_trgm thresholds are set per transaction (set_config(..., true)). */
export const RECALL_TRGM_SIMILARITY_THRESHOLD = "0.12";
export const RECALL_TRGM_WORD_SIMILARITY_THRESHOLD = "0.5";

export function recallPoolSize(limit: number): number {
  return Math.min(Math.max(limit * 4, 50), 400);
}

/** hnsw.ef_search for a pool (pgvector maximum is 1000). An HNSW scan returns at most ef_search rows. */
export function recallEfSearch(pool: number): number {
  return Math.min(Math.max(pool * 4, 100), 1000);
}

/** Escapes % _ and \ for a LIKE pattern used with `escape '\'`. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (match) => `\\${match}`);
}

/** Which archived events a list read returns (dashboard only; every tool uses 'exclude'). */
export type ArchivedMode = "exclude" | "include" | "only";

export type EventFilterOptions = {
  eventType?: string;
  sensitivity?: string;
  project?: string;
  includeHistory?: boolean;
  /** Only events linked to one of these entity ids (an empty array matches nothing). */
  entityIds?: readonly string[];
  /** Only events with this confidence (dashboard filter). */
  confidence?: string;
  /** occurred_at >= this ISO timestamp (dashboard filter). */
  occurredFrom?: string;
  /** occurred_at <= this ISO timestamp (dashboard filter). */
  occurredTo?: string;
  /** Default 'exclude' (archived_at is null). */
  archived?: ArchivedMode;
};

/**
 * Shared WHERE fragments for every event list (recent, recall lists, semantic list, timeline,
 * project status). Appends the bound values to `params` and returns the conditions: always
 * archived_at is null and, unless includeHistory, chain heads only (no active successor).
 */
export function buildEventFilters(options: EventFilterOptions, params: unknown[], alias = "e"): string[] {
  const filters: string[] = [];
  const archived = options.archived ?? "exclude";
  if (archived === "exclude") filters.push(`${alias}.archived_at is null`);
  else if (archived === "only") filters.push(`${alias}.archived_at is not null`);
  else filters.push("true");
  if (!options.includeHistory) filters.push(headsOnlyPredicate(alias));
  if (options.eventType) {
    params.push(options.eventType);
    filters.push(`${alias}.type = $${params.length}`);
  }
  if (options.sensitivity) {
    params.push(options.sensitivity);
    filters.push(`${alias}.sensitivity = $${params.length}`);
  }
  if (options.project) {
    params.push(`%${options.project}%`);
    const p = `$${params.length}`;
    filters.push(`(${alias}.metadata->>'project' ilike ${p} or ${alias}.title ilike ${p} or coalesce(${alias}.summary, '') ilike ${p})`);
  }
  if (options.confidence) {
    params.push(options.confidence);
    filters.push(`${alias}.confidence = $${params.length}`);
  }
  if (options.occurredFrom) {
    params.push(options.occurredFrom);
    filters.push(`${alias}.occurred_at >= $${params.length}::timestamptz`);
  }
  if (options.occurredTo) {
    params.push(options.occurredTo);
    filters.push(`${alias}.occurred_at <= $${params.length}::timestamptz`);
  }
  if (options.entityIds) {
    params.push([...options.entityIds]);
    filters.push(`exists (select 1 from life_event_entities ee where ee.event_id = ${alias}.id and ee.entity_id = any($${params.length}::text[]))`);
  }
  return filters;
}

let vectorVersionCache: Promise<string | null> | undefined;

/** Cached pgvector version (one query per process). */
async function pgvectorVersion(): Promise<string | null> {
  if (!vectorVersionCache) {
    vectorVersionCache = query("select extversion from pg_extension where extname = 'vector'")
      .then((result) => (result.rows[0]?.extversion ? String(result.rows[0].extversion) : null))
      .catch(() => {
        vectorVersionCache = undefined;
        return null;
      });
  }
  return vectorVersionCache;
}

/** Test helper: forget the cached pgvector version. */
export function resetRecallCaches(): void {
  vectorVersionCache = undefined;
}

export function supportsIterativeScan(version: string | null): boolean {
  if (!version) return false;
  const [major = 0, minor = 0] = version.split(".").map((part) => Number.parseInt(part, 10) || 0);
  return major > 0 || minor >= 8;
}

function eventFromRow(row: Record<string, unknown>): LifeArchiveEvent {
  return {
    id: String(row.id),
    occurredAt: row.occurred_at as Date,
    type: String(row.type),
    sensitivity: String(row.sensitivity),
    title: String(row.title),
    summary: row.summary == null ? null : String(row.summary),
    body: row.body == null ? null : String(row.body),
    confidence: String(row.confidence),
    createdByProfile: String(row.created_by_profile),
    sessionId: row.session_id == null ? null : String(row.session_id),
    platform: row.platform == null ? null : String(row.platform),
    sourceKind: String(row.source_kind),
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    createdAt: row.created_at as Date,
    updatedAt: row.updated_at as Date,
    archivedAt: row.archived_at == null ? null : (row.archived_at as Date),
    ...("superseded_by" in row ? { supersededBy: row.superseded_by == null ? null : String(row.superseded_by) } : {})
  };
}

function metadataProject(metadata: Record<string, unknown>): string | null {
  const project = metadata.project;
  return typeof project === "string" && project.trim() ? project.trim() : null;
}

/** The body excerpt a list read shows when there is no stored summary. */
export function bodyExcerpt(excerpt: string | null | undefined, bodyChars: number): string | null {
  const text = (excerpt ?? "").trim();
  if (!text) return null;
  return bodyChars > SUMMARY_BODY_EXCERPT_CHARS ? `${text}...` : text;
}

/** Metadata for list reads: unchanged up to the cap, else only the key fields plus metadataTruncated. */
export function capSummaryMetadata(metadata: Record<string, unknown>): { metadata: Record<string, unknown>; metadataTruncated?: true } {
  let size: number;
  try {
    size = JSON.stringify(metadata).length;
  } catch {
    size = Number.POSITIVE_INFINITY;
  }
  if (size <= SUMMARY_METADATA_MAX_CHARS) return { metadata };
  const kept: Record<string, unknown> = {};
  for (const key of SUMMARY_METADATA_KEEP_KEYS) {
    if (metadata[key] !== undefined) kept[key] = metadata[key];
  }
  return { metadata: kept, metadataTruncated: true };
}

/** Maps a summary row (summaryColumns) to a LifeArchiveEventSummary. */
export function summaryFromRow(row: Record<string, unknown>): LifeArchiveEventSummary {
  const metadata = (row.metadata ?? {}) as Record<string, unknown>;
  const bodyChars = Number(row.body_chars ?? 0) || 0;
  const stored = row.summary == null ? "" : String(row.summary);
  const excerpt = stored.trim() ? null : bodyExcerpt(row.body_excerpt == null ? null : String(row.body_excerpt), bodyChars);
  const capped = capSummaryMetadata(metadata);
  return {
    id: String(row.id),
    occurredAt: row.occurred_at as Date,
    type: String(row.type),
    sensitivity: String(row.sensitivity),
    title: String(row.title),
    summary: stored.trim() ? stored : excerpt,
    summaryIsExcerpt: excerpt !== null,
    bodyChars,
    confidence: String(row.confidence),
    createdByProfile: String(row.created_by_profile),
    sessionId: row.session_id == null ? null : String(row.session_id),
    platform: row.platform == null ? null : String(row.platform),
    sourceKind: String(row.source_kind),
    project: metadataProject(metadata),
    metadata: capped.metadata,
    ...(capped.metadataTruncated ? { metadataTruncated: true as const } : {}),
    createdAt: row.created_at as Date,
    updatedAt: row.updated_at as Date,
    archivedAt: row.archived_at == null ? null : (row.archived_at as Date),
    ...("superseded_by" in row ? { supersededBy: row.superseded_by == null ? null : String(row.superseded_by) } : {})
  };
}

/** A full event as get_event returns it: summary fields, FULL metadata and (optionally) the body. */
export function detailFromEvent(event: LifeArchiveEvent, includeBody: boolean): LifeArchiveEventDetail {
  // Code points, like char_length() / left() in the list SQL.
  const codePoints = event.body ? Array.from(event.body) : [];
  const bodyChars = codePoints.length;
  const excerpt = event.summary?.trim() ? null : bodyExcerpt(codePoints.slice(0, SUMMARY_BODY_EXCERPT_CHARS).join(""), bodyChars);
  const { body, ...rest } = event;
  return {
    ...rest,
    summary: event.summary?.trim() ? event.summary : excerpt,
    summaryIsExcerpt: excerpt !== null,
    bodyChars,
    project: metadataProject(event.metadata),
    ...(includeBody ? { body } : {})
  };
}

function cleanLimit(value: unknown, fallback = 10, max = 100): number {
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number.parseInt(value, 10) : fallback;
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), max);
}

function cleanText(value: unknown, limit: number): string {
  if (typeof value !== "string") return "";
  const normalized = value.trim();
  return normalized.length > limit ? `${normalized.slice(0, limit)}\n[truncated]` : normalized;
}

function vectorLiteral(vector: number[]): string {
  return `[${vector.map((value) => (Number.isFinite(value) ? value.toFixed(8) : "0")).join(",")}]`;
}

const PG_UNIQUE_VIOLATION = "23505";
const PG_FOREIGN_KEY_VIOLATION = "23503";
const PG_CHECK_VIOLATION = "23514";

function pgErrorFields(error: unknown): { code?: string; constraint?: string } {
  if (!error || typeof error !== "object") return {};
  const record = error as { code?: unknown; constraint?: unknown };
  return {
    code: typeof record.code === "string" ? record.code : undefined,
    constraint: typeof record.constraint === "string" ? record.constraint : undefined
  };
}

/** True for the 23505 raised when a second active `supersedes` edge targets the same event. */
export function isOneSuccessorConflict(error: unknown): boolean {
  const { code, constraint } = pgErrorFields(error);
  return code === PG_UNIQUE_VIOLATION && constraint === "life_edges_one_successor_idx";
}

/** The edges a capture creates: relates_to items plus one `supersedes` edge. */
export function captureEdgeInputs(input: Pick<ParsedCapture, "relates_to" | "supersedes">): { edges: EdgeInput[]; supersedes: string | null } {
  const supersedesTargets = new Set<string>();
  if (input.supersedes) supersedesTargets.add(input.supersedes);
  const edges: EdgeInput[] = [];
  for (const item of input.relates_to ?? []) {
    if (item.relation === "supersedes") {
      supersedesTargets.add(item.id);
      continue;
    }
    edges.push({ id: item.id, relation: item.relation, metadata: item.metadata });
  }
  if (supersedesTargets.size > 1) {
    throw new ArchiveValidationError("An event can supersede only one event. Pass one id in supersedes.");
  }
  const supersedes = supersedesTargets.size === 1 ? [...supersedesTargets][0]! : null;
  if (supersedes) edges.push({ id: supersedes, relation: "supersedes" });
  return { edges, supersedes };
}

/**
 * Maps a pg error from a capture (raised inside captureInTransaction) to an archive error. Call
 * it AFTER the transaction was rolled back: the conflict description reads through `db`
 * (default: the pool). Returns the original error when nothing applies.
 */
export async function mapCaptureError(
  error: unknown,
  input: ParsedCaptureEdges,
  db: Queryable = { query }
): Promise<unknown> {
  const { code, constraint } = pgErrorFields(error);
  if (isOneSuccessorConflict(error)) {
    const toId = input.supersedes ?? input.relates_to?.find((item) => item.relation === "supersedes")?.id;
    if (!toId) return new ArchiveConflictError("The event was already superseded.");
    try {
      const { successorId, headId } = await new EdgeRepository().describeSupersedeConflict(db, toId);
      return new ArchiveConflictError(
        `Event ${toId} was already superseded by ${successorId ?? "another event"}. Supersede the current head ${headId} instead.`
      );
    } catch {
      return new ArchiveConflictError(`Event ${toId} was already superseded. Supersede the current head of its chain instead.`);
    }
  }
  if (code === PG_FOREIGN_KEY_VIOLATION) {
    return new ArchiveNotFoundError("Unknown event id in relates_to/supersedes");
  }
  if (code === PG_CHECK_VIOLATION) {
    return new ArchiveValidationError(`Capture violates an archive rule${constraint ? ` (${constraint})` : ""}.`);
  }
  return error;
}

/**
 * A 'project' link is inherited only when the new head keeps the project (same metadata.project
 * under lower(btrim())) or names none. A head that moves to another project must not stay linked
 * to the old one: captureInTransaction links its own project, and the sweeper backfill links
 * plugin-written heads (it skips events that already have a project link). Mirrored in db.py.
 */
export const INHERIT_PROJECT_LINK_CONDITION = `ee.relation <> 'project'
         or coalesce(btrim(n.metadata->>'project'), '') = ''
         or lower(btrim(n.metadata->>'project')) = lower(btrim(coalesce(o.metadata->>'project', '')))`;

/**
 * Chain inheritance: the new head gets copies of the predecessor's life_sources rows (new ids,
 * metadata.copiedFrom = original source id) and of its life_event_entities links (a 'project' link
 * only while the head keeps that project, see INHERIT_PROJECT_LINK_CONDITION), so heads-only
 * reads never lose evidence or entities. Nothing is copied from an archived predecessor, so a
 * supersede can never re-expose archived sources or blobs. Runs on the caller's transaction.
 * Returns the counts of copied source rows and entity links ({sources, entityLinks}).
 */
export async function inheritFromPredecessor(db: Queryable, newId: string, oldId: string): Promise<{ sources: number; entityLinks: number }> {
  const sources = await db.query(
    `insert into life_sources (id, event_id, kind, source_uri, external_id, sha256, captured_at, metadata)
     select 'life_src_' || replace(gen_random_uuid()::text, '-', ''), $1, kind, source_uri, external_id, sha256, captured_at,
            metadata || jsonb_build_object('copiedFrom', id)
     from life_sources
     where event_id = $2
       and exists (select 1 from life_events o where o.id = $2 and o.archived_at is null)`,
    [newId, oldId]
  );
  const links = await db.query(
    `insert into life_event_entities (event_id, entity_id, relation)
     select $1, ee.entity_id, ee.relation
     from life_event_entities ee
     join life_events n on n.id = $1
     join life_events o on o.id = ee.event_id
     where ee.event_id = $2
       and o.archived_at is null
       and (${INHERIT_PROJECT_LINK_CONDITION})
     on conflict do nothing`,
    [newId, oldId]
  );
  return { sources: sources.rowCount ?? 0, entityLinks: links.rowCount ?? 0 };
}

/** id -> raw body excerpt of summary rows. */
function excerptMap(rows: Array<Record<string, unknown>>): Map<string, string> {
  return new Map(rows.map((row) => [String(row.id), row.body_excerpt == null ? "" : String(row.body_excerpt)]));
}

/** project_status blocker words (English and Korean). */
export function isPossibleBlocker(text: string): boolean {
  return /\b(blocked|blocker|waiting|stalled)\b|막힘|블로커|대기/i.test(text);
}

/**
 * Count of the latest ok extracted texts that the blob_text sweep would still embed for model
 * `modelParam`: active owner, no legal owner unless `includeLegalParam`, no vector yet.
 */
function blobTextsWithoutEmbeddingsSql(modelParam: string, includeLegalParam: string): string {
  return `select count(*)::bigint from life_blob_texts t
           where t.status = 'ok' and t.id = ${latestBlobTextIdSql("t.sha256")}
             and (${includeLegalParam}::boolean or ${noLegalOwnerSql("t.sha256")})
             and ${activeOwnerSql("t.sha256")}
             and not exists (
               select 1 from life_embeddings emb
               where emb.hermes_object_type = 'blob_text' and emb.hermes_object_id = t.sha256 and emb.embedding_model = ${modelParam}
             )`;
}

export class LifeArchiveRepository {
  /** Newest events; `filters` narrows them like recall (type, sensitivity, project, entities). */
  async recent(
    limitInput: unknown = 25,
    options: { includeHistory?: boolean; filters?: Pick<EventFilterOptions, "eventType" | "sensitivity" | "project" | "entityIds"> } = {}
  ): Promise<LifeArchiveEventSummary[]> {
    return (await this.recentRows(limitInput, options)).map(summaryFromRow);
  }

  private async recentRows(
    limitInput: unknown,
    options: { includeHistory?: boolean; filters?: Pick<EventFilterOptions, "eventType" | "sensitivity" | "project" | "entityIds"> }
  ): Promise<Array<Record<string, unknown>>> {
    const limit = cleanLimit(limitInput, 25, 100);
    const params: unknown[] = [];
    const filters = buildEventFilters({ ...(options.filters ?? {}), includeHistory: options.includeHistory }, params);
    params.push(limit);
    const result = await query(
      `select ${summarySelect("e", options.includeHistory)} from life_events e where ${filters.join(" and ")} order by e.occurred_at desc limit $${params.length}`,
      params
    );
    return result.rows;
  }

  /** Fused recall; results carry summaries (no body). */
  async recall(queryText: string, options: RecallOptions = {}): Promise<RecallResult[]> {
    return this.recallWithMax(queryText, options, 50);
  }

  private async recallWithMax(queryText: string, options: RecallOptions, maxLimit: number): Promise<RecallResult[]> {
    return (await this.recallDetailed(queryText, options, maxLimit)).results;
  }

  /**
   * Recall = independently ranked candidate lists fused by reciprocal rank fusion (k=60):
   * fts (OR tsquery), trigram (% / <% on bare columns so the GIN indexes apply), substring
   * (escaped ilike on title/summary/body) and, with a query embedding, semantic (best chunk per
   * event, cosine floor). Ids are selected first and hydrated once with explicit columns.
   * `maxLimit` lets timeline (250) and project_status (100) ask for more than 50 results.
   * Also returns the raw body excerpts (id -> first 280 characters) for blocker detection.
   */
  private async recallDetailed(
    queryText: string,
    options: RecallOptions,
    maxLimit: number
  ): Promise<{ results: RecallResult[]; excerpts: Map<string, string> }> {
    const normalizedQuery = cleanText(queryText, 1_000);
    const limit = cleanLimit(options.limit, 10, maxLimit);
    if (!normalizedQuery && !options.project && !options.entityIds) {
      const rows = await this.recentRows(limit, { includeHistory: options.includeHistory });
      return {
        excerpts: excerptMap(rows),
        results: rows.map((row) => ({
          event: summaryFromRow(row),
          matchKind: "recent" as const,
          score: 0,
          matchedBy: [],
          reason: "Returned as a recent durable event."
        }))
      };
    }

    const pool = recallPoolSize(limit);
    const ef = recallEfSearch(pool);
    const embedding = options.embedding && options.embeddingModel ? options.embedding : undefined;
    const iterative = embedding ? supportsIterativeScan(await pgvectorVersion()) : false;
    const minSimilarity = loadConfig().semanticMinSimilarity;

    const fused = await withTransaction(async (db) => {
      await db.query(
        `select set_config('pg_trgm.similarity_threshold', '${RECALL_TRGM_SIMILARITY_THRESHOLD}', true),
                set_config('pg_trgm.word_similarity_threshold', '${RECALL_TRGM_WORD_SIMILARITY_THRESHOLD}', true),
                set_config('hnsw.ef_search', $1, true)${iterative ? ",\n                set_config('hnsw.iterative_scan', 'relaxed_order', true)" : ""}`,
        [String(ef)]
      );

      const lists: RankedList[] = [];
      const ids = (rows: Array<Record<string, unknown>>) => rows.map((row) => String(row.id));

      if (normalizedQuery) {
        const likePatterns = [
          ...(normalizedQuery.length >= 2 ? [normalizedQuery] : []),
          ...particleStems(normalizedQuery)
        ].map((term) => `%${escapeLikePattern(term)}%`);
        // L1: full-text search with an OR query (plainto_tsquery requires every term).
        {
          const params: unknown[] = [normalizedQuery];
          const filters = buildEventFilters(options, params);
          params.push(pool);
          const result = await db.query(
            `with q as (
               select case when numnode(plainto_tsquery('simple', $1)) = 0 then null
                           else to_tsquery('simple', replace(plainto_tsquery('simple', $1)::text, ' & ', ' | '))
                      end as tsq
             )
             select e.id, ts_rank_cd(e.search_vector, q.tsq)::double precision as score
             from life_events e, q
             where e.search_vector @@ q.tsq and ${filters.join(" and ")}
             order by score desc, e.occurred_at desc
             limit $${params.length}`,
            params
          );
          lists.push({ name: "fts", ids: ids(result.rows) });
        }

        // L2: trigram (index-friendly operators on bare columns; thresholds set above).
        {
          const params: unknown[] = [normalizedQuery];
          const filters = buildEventFilters(options, params);
          params.push(pool);
          const result = await db.query(
            `select e.id,
                    greatest(
                      similarity(e.title, $1),
                      similarity(coalesce(e.summary, ''), $1),
                      word_similarity($1, e.title),
                      word_similarity($1, coalesce(e.summary, ''))
                    )::double precision as score
             from life_events e
             where (e.title % $1 or e.summary % $1 or $1 <% e.title or $1 <% e.summary)
               and ${filters.join(" and ")}
             order by score desc, e.occurred_at desc
             limit $${params.length}`,
            params
          );
          lists.push({ name: "trigram", ids: ids(result.rows) });
        }

        // L3: escaped substring match (body uses the trigram GIN index from 0009). Korean query
        // terms with a trailing particle add their stem as another pattern ('마이그레이션은' also
        // matches a body that only says '마이그레이션을'). Backslash is the default LIKE escape.
        if (likePatterns.length > 0) {
          const params: unknown[] = [likePatterns];
          const filters = buildEventFilters(options, params);
          params.push(pool);
          const result = await db.query(
            `select e.id,
                    (case when e.title ilike any($1::text[]) then 3
                          when e.summary ilike any($1::text[]) then 2
                          else 1 end)::double precision as score
             from life_events e
             where (e.title ilike any($1::text[]) or e.summary ilike any($1::text[]) or e.body ilike any($1::text[]))
               and ${filters.join(" and ")}
             order by score desc, e.occurred_at desc
             limit $${params.length}`,
            params
          );
          lists.push({ name: "substring", ids: ids(result.rows) });
        }

        // L5: extracted text of attached blobs (life_blob_texts, latest row per sha256, status ok)
        // matched by the FTS OR-query or the escaped substring (backslash is the default LIKE
        // escape character, as in escapeLikePattern); the owning event is the hit.
        // Superseding heads inherit the life_sources rows (P03), so heads-only still matches.
        {
          const params: unknown[] = [normalizedQuery, likePatterns.length > 0 ? likePatterns : null];
          const filters = buildEventFilters(options, params);
          params.push(pool);
          const result = await db.query(
            `with q as (
               select case when numnode(plainto_tsquery('simple', $1)) = 0 then null
                           else to_tsquery('simple', replace(plainto_tsquery('simple', $1)::text, ' & ', ' | '))
                      end as tsq
             )
             select e.id, max(coalesce(ts_rank_cd(t.search_vector, q.tsq), 0))::double precision as score
             from life_events e
             join life_sources s on s.event_id = e.id and s.sha256 is not null
             join life_blob_texts t on t.sha256 = s.sha256 and t.status = 'ok'
               and t.id = ${latestBlobTextIdSql("s.sha256")}
             cross join q
             where (t.search_vector @@ q.tsq or ($2::text[] is not null and t.text ilike any($2::text[])))
               and ${filters.join(" and ")}
             group by e.id, e.occurred_at
             order by score desc, e.occurred_at desc
             limit $${params.length}`,
            params
          );
          lists.push({ name: "source_text", ids: ids(result.rows) });
        }
      } else {
        // Project-only (or entity-only) recall: the most recent matching events.
        const params: unknown[] = [];
        const filters = buildEventFilters(options, params);
        params.push(pool);
        const result = await db.query(
          `select e.id from life_events e
           where ${filters.join(" and ")}
           order by e.occurred_at desc
           limit $${params.length}`,
          params
        );
        lists.push({ name: "project", ids: ids(result.rows) });
      }

      // L4: semantic. The inner KNN is limited to least(pool * 4, ef_search) because an HNSW
      // scan returns at most ef_search rows; chunks are grouped to the best one per event.
      if (embedding) {
        const params: unknown[] = [vectorLiteral(embedding), options.embeddingModel, Math.min(pool * 4, ef), minSimilarity];
        const filters = buildEventFilters(options, params);
        params.push(pool);
        const result = await db.query(
          `with chunks as (
             select emb.hermes_object_type as object_type, emb.hermes_object_id as object_id,
                    emb.embedding <=> $1::vector as distance
             from life_embeddings emb
             where emb.hermes_object_type in ('event', 'blob_text') and emb.embedding_model = $2
             order by emb.embedding <=> $1::vector
             limit $3
           ), knn as (
             select object_id as id, distance from chunks where object_type = 'event'
             union all
             -- Blob text chunks count for every event that owns the blob (life_sources.sha256).
             select s.event_id as id, chunks.distance
             from chunks join life_sources s on s.sha256 = chunks.object_id
             where chunks.object_type = 'blob_text'
           ), best as (
             select id, min(distance) as distance from knn group by id
           )
           select e.id, (1 - best.distance)::double precision as score
           from best
           join life_events e on e.id = best.id
           where 1 - best.distance >= $4 and ${filters.join(" and ")}
           order by best.distance asc, e.occurred_at desc
           limit $${params.length}`,
          params
        );
        lists.push({ name: "semantic", ids: ids(result.rows) });
      }

      const ranked = reciprocalRankFusion(lists).slice(0, limit);
      if (ranked.length === 0) return { results: [] as RecallResult[], excerpts: new Map<string, string>() };
      const hydrated = await db.query(
        `select ${summarySelect("e", options.includeHistory)} from life_events e where e.id = any($1::text[])`,
        [ranked.map((item) => item.id)]
      );
      const events = new Map(hydrated.rows.map((row: Record<string, unknown>) => [String(row.id), summaryFromRow(row)]));
      const results = ranked.flatMap((item): RecallResult[] => {
        const event = events.get(item.id);
        if (!event) return [];
        const projectOnly = item.matchedBy.length === 1 && item.matchedBy[0] === "project";
        return [
          {
            event,
            matchKind: projectOnly ? "recent" : matchKindFor(item.matchedBy),
            score: projectOnly ? 0 : item.score,
            matchedBy: projectOnly ? [] : item.matchedBy,
            reason: projectOnly
              ? options.entityIds?.length && !options.project
                ? "Returned as a recent event linked to the entity."
                : "Returned as a recent event of the project."
              : `Reciprocal rank fusion of ${item.matchedBy.map((name) => `${name} #${item.ranks[name]}`).join(", ")}.`
          }
        ];
      });
      return { results, excerpts: excerptMap(hydrated.rows) };
    });

    if (normalizedQuery) {
      await this.recordRecallHits(normalizedQuery, fused.results, options.sessionId ?? "", options.tool ?? "", {
        type: options.eventType ?? null,
        sensitivity: options.sensitivity ?? null,
        project: options.project ?? null,
        entity: options.entityName ?? null
      });
    }
    return fused;
  }

  async timeline(topic: string, options: RecallOptions = {}): Promise<LifeArchiveEventSummary[]> {
    const results = await this.recallWithMax(topic, { ...options, limit: cleanLimit(options.limit, 100, 250) }, 250);
    return results.map((item) => item.event).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
  }

  /**
   * The ONLY place that inserts life_events rows. Runs on the caller's transaction client:
   * 1. idempotencyKey already stored -> the head of that row's chain is returned, nothing written.
   * 2. Windowed content dedupe (skipped with supersedes, onDuplicate 'allow' or a 0 h window):
   *    under a transaction advisory lock on the content hash, the newest non-archived head with the
   *    same content_hash, created inside the window, in the same project (and on the same UTC day
   *    when occurredAt was given) is returned when its sensitivity is at least as strict; a
   *    stricter request inserts a new row that supersedes it instead (sensitivityUpgradedFrom).
   *    Matches outside that scope never collapse; the newest is reported in possibleDuplicates.
   * 3. Insert the event (metadata.auth stamped from ctx.principal, never from the arguments; the
   *    idempotency key with `on conflict do nothing`, a lost race returns the winner as in 1),
   *    then its edges (created_by = principal subject), then for `supersedes` the chain
   *    inheritance (sources and entity links), then the `entities` items and the project entity.
   * No begin / commit and no error mapping here (see capture and mapCaptureError).
   */
  async captureInTransaction(db: Queryable, input: CaptureInput, ctx?: ToolContext): Promise<CaptureResult> {
    const id = `life_evt_${randomUUID().replaceAll("-", "")}`;
    const captured = captureEdgeInputs(input);
    const edgeInputs = captured.edges;
    let supersedes = captured.supersedes;
    const metadata: Record<string, unknown> = { ...(input.metadata ?? {}) };
    delete metadata.auth;
    if (input.project?.trim()) metadata.project = input.project.trim();
    const stamp = authStamp(ctx);
    if (stamp) metadata.auth = stamp;
    const text = captureTextFields(input);
    if (!text.title) throw new ArchiveValidationError("title is required");
    const createdByProfile = cleanText(input.createdByProfile, 200) || "remote_agent";
    const idempotencyKey = input.idempotencyKey?.trim() || null;

    // 1. Idempotency key.
    if (idempotencyKey) {
      const hit = await this.idempotencyHit(db, idempotencyKey, isAdmin(ctx));
      if (hit) return hit;
    }

    // An archived event cannot be superseded: inheritance would re-expose its sources and blobs.
    // A new version never weakens the classification: the stricter of the requested and the
    // predecessor's sensitivity wins (as in the content dedupe), reported as sensitivityInheritedFrom.
    let sensitivity = input.sensitivity as Sensitivity;
    let sensitivityInheritedFrom: string | null = null;
    if (supersedes) {
      const target = await db.query(`select archived_at, sensitivity from life_events where id = $1`, [supersedes]);
      if (target.rows[0] && target.rows[0].archived_at != null) {
        throw new ArchiveConflictError(`Event ${supersedes} is archived. Restore it first.`);
      }
      const prior = target.rows[0]?.sensitivity as Sensitivity | undefined;
      if (prior && (sensitivityRank[prior] ?? 0) > (sensitivityRank[sensitivity] ?? 0)) {
        sensitivity = prior;
        sensitivityInheritedFrom = supersedes;
      }
    }

    // 2./3. Windowed content hash.
    const possibleDuplicates: PossibleDuplicate[] = [];
    let sensitivityUpgradedFrom: string | null = null;
    if (!supersedes && input.onDuplicate !== "allow") {
      const windowHours = loadConfig().dedupWindowHours;
      const match = await this.contentHashMatch(db, {
        ...text,
        project: metadataProject(metadata),
        occurredAt: input.occurredAt ?? null,
        windowHours
      });
      if (match?.inScope) {
        const requested = sensitivityRank[input.sensitivity as Sensitivity] ?? 0;
        const existing = sensitivityRank[match.event.sensitivity as Sensitivity] ?? 0;
        if (existing >= requested) {
          return { event: match.event, edges: [], entities: [], deduplicated: "content_hash", possibleDuplicates: [] };
        }
        // Stricter classification requested: the new row replaces the weaker-classified copy.
        supersedes = match.event.id;
        sensitivityUpgradedFrom = match.event.id;
        edgeInputs.push({ id: match.event.id, relation: "supersedes" });
      } else if (match) {
        possibleDuplicates.push({ id: match.event.id, title: match.event.title, reason: "content_hash" });
      }
    }

    const result = await db.query(
      `insert into life_events (
        id, occurred_at, type, sensitivity, title, summary, body, confidence,
        created_by_profile, session_id, platform, source_kind, metadata, idempotency_key
      ) values ($1, coalesce($2::timestamptz, now()), $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
      on conflict (idempotency_key) where idempotency_key is not null do nothing
      returning ${EVENT_COLUMNS.join(", ")}`,
      [
        id,
        input.occurredAt ?? null,
        text.type,
        sensitivity,
        text.title,
        text.summary,
        text.body,
        input.confidence,
        createdByProfile,
        cleanText(input.sessionId, 500) || null,
        cleanText(input.platform, 100) || "remote_mcp",
        cleanText(input.sourceKind, 100) || "manual_note",
        JSON.stringify(metadata),
        idempotencyKey
      ]
    );
    if (!result.rows[0]) {
      // A concurrent capture with the same idempotency key committed first.
      const hit = idempotencyKey ? await this.idempotencyHit(db, idempotencyKey, isAdmin(ctx)) : null;
      if (!hit) throw new ArchiveConflictError("The capture conflicted with a concurrent write; retry it.");
      return hit;
    }
    const event = eventFromRow(result.rows[0]);
    if (sensitivityUpgradedFrom && event.sensitivity === "legal_sensitive" && !loadConfig().embedLegalSensitive) {
      // The superseded copy carries the same (now legal_sensitive) text: drop its vectors.
      await db.query(
        `delete from life_embeddings where hermes_object_type = 'event' and hermes_object_id = $1`,
        [sensitivityUpgradedFrom]
      );
    }
    const edges = await new EdgeRepository().insertEdges(db, id, edgeInputs, {
      createdByProfile,
      createdBy: ctx?.principal?.subject ?? null
    });
    if (supersedes) {
      await inheritFromPredecessor(db, id, supersedes);
      // A legal_sensitive head now owns the predecessor's blobs: drop their blob_text vectors.
      if (event.sensitivity === "legal_sensitive") await deleteLegalBlobEmbeddings(db, id, loadConfig().embedLegalSensitive);
    }
    const entities = await new EntityRepository().linkCaptureEntities(db, id, input.entities ?? [], metadataProject(metadata), {
      auth: stamp,
      createdByProfile
    });
    return {
      event,
      edges,
      entities,
      deduplicated: false,
      possibleDuplicates,
      ...(sensitivityUpgradedFrom ? { sensitivityUpgradedFrom } : {}),
      ...(sensitivityInheritedFrom ? { sensitivityInheritedFrom } : {})
    };
  }

  /**
   * The row stored with `key`, resolved to the head of its chain, as a deduplicated capture result.
   * An archived head is returned to a non-admin with its content removed (summary, body and
   * metadata emptied), as get_event shows archived events only as metadata.
   */
  private async idempotencyHit(db: Queryable, key: string, admin: boolean): Promise<CaptureResult | null> {
    const found = await db.query(`select ${eventColumns("e")} from life_events e where e.idempotency_key = $1`, [key]);
    if (!found.rows[0]) return null;
    const original = eventFromRow(found.rows[0]);
    const headId = (await new EdgeRepository().headsOf(db, [original.id])).get(original.id) ?? original.id;
    let head = original;
    if (headId !== original.id) {
      const headRow = await db.query(`select ${eventColumns("e")} from life_events e where e.id = $1`, [headId]);
      if (headRow.rows[0]) head = eventFromRow(headRow.rows[0]);
    }
    const hidden = head.archivedAt !== null && !admin;
    return {
      event: hidden ? { ...head, summary: null, body: null, metadata: {} } : head,
      edges: [],
      entities: [],
      deduplicated: "idempotency_key",
      possibleDuplicates: [],
      originalId: original.id,
      supersededBy: head.id !== original.id ? head.id : null,
      archived: head.archivedAt !== null
    };
  }

  /**
   * Newest non-archived head with the content hash of `fields`. `inScope` = created inside the
   * window, same project (lower(btrim(metadata.project)), '' when none) and, with an explicit
   * occurredAt, the same UTC day: such a match is deduplicated. A 0 h window never matches in
   * scope (and takes no lock); out-of-scope matches are only reported.
   */
  private async contentHashMatch(
    db: Queryable,
    fields: { type: string; title: string; summary: string | null; body: string | null; project: string | null; occurredAt: string | null; windowHours: number }
  ): Promise<{ event: LifeArchiveEvent; inScope: boolean } | null> {
    const params: unknown[] = [fields.type, fields.title, fields.summary, fields.body];
    if (fields.windowHours > 0) {
      await db.query(`select pg_advisory_xact_lock(hashtext(public.life_event_content_hash($1, $2, $3, $4)))`, [...params]);
    }
    let scope = "false";
    if (fields.windowHours > 0) {
      // Both sides folded by Postgres lower(): JS toLowerCase can disagree for some non-ASCII names.
      params.push(fields.windowHours, fields.project ?? "");
      const conditions = [
        `e.created_at > now() - make_interval(hours => $5::integer)`,
        `coalesce(lower(btrim(e.metadata->>'project')), '') = lower(btrim($6::text))`
      ];
      if (fields.occurredAt) {
        params.push(fields.occurredAt);
        conditions.push(`(e.occurred_at at time zone 'UTC')::date = ($7::timestamptz at time zone 'UTC')::date`);
      }
      scope = conditions.join(" and ");
    }
    const result = await db.query(
      `select ${eventColumns("e")}, (${scope}) as in_scope
       from life_events e
       where e.content_hash = public.life_event_content_hash($1, $2, $3, $4)
         and e.archived_at is null
         and ${headsOnlyPredicate("e")}
       order by in_scope desc, e.created_at desc, e.id desc
       limit 1`,
      params
    );
    const row = result.rows[0];
    if (!row) return null;
    return { event: eventFromRow(row), inScope: row.in_scope === true };
  }

  /**
   * Embedding near-duplicates (warn-only): the best chunk per event of the `limit` nearest
   * non-archived heads with cosine similarity >= minSimilarity. Plain SQL; no recall hits.
   */
  async nearestEvents(
    vector: number[],
    model: string,
    options: { limit?: number; minSimilarity: number; excludeIds?: readonly string[] }
  ): Promise<Array<{ id: string; title: string; similarity: number }>> {
    const limit = cleanLimit(options.limit, 3, 20);
    const params: unknown[] = [vectorLiteral(vector), model, Math.max(limit * 10, 40), options.minSimilarity, [...(options.excludeIds ?? [])], limit];
    const result = await query(
      `with knn as (
         select emb.hermes_object_id as id, emb.embedding <=> $1::vector as distance
         from life_embeddings emb
         where emb.hermes_object_type = 'event' and emb.embedding_model = $2
         order by emb.embedding <=> $1::vector
         limit $3
       ), best as (
         select id, min(distance) as distance from knn group by id
       )
       select e.id, e.title, (1 - best.distance)::double precision as similarity
       from best
       join life_events e on e.id = best.id
       where 1 - best.distance >= $4
         and not (e.id = any($5::text[]))
         and e.archived_at is null
         and ${headsOnlyPredicate("e")}
       order by best.distance asc, e.created_at desc
       limit $6`,
      params
    );
    return result.rows.map((row: Record<string, unknown>) => ({
      id: String(row.id),
      title: String(row.title),
      similarity: Math.round(Number(row.similarity) * 10_000) / 10_000
    }));
  }

  /**
   * Duplicate groups (dashboard, P12): >= 2 non-archived heads sharing a content hash, newest
   * group first. Each group lists its events newest first (at most 20 per group).
   */
  async findDuplicateGroups(options: { limit?: unknown } = {}, db: Queryable = { query }): Promise<DuplicateGroup[]> {
    const limit = cleanLimit(options.limit, 20, 200);
    const result = await db.query(
      `with heads as (
         select e.id, e.title, e.type, e.sensitivity, e.metadata, e.created_at, e.occurred_at, e.content_hash
         from life_events e
         where e.archived_at is null and e.content_hash is not null and ${headsOnlyPredicate("e")}
       ), groups as (
         select content_hash, count(*)::integer as count, max(created_at) as newest
         from heads
         group by content_hash
         having count(*) >= 2
         order by max(created_at) desc, content_hash
         limit $1
       )
       select g.content_hash, g.count, g.newest, h.id, h.title, h.type, h.sensitivity, h.metadata, h.created_at, h.occurred_at
       from groups g
       join lateral (
         select * from heads h where h.content_hash = g.content_hash
         order by h.created_at desc, h.id desc
         limit 20
       ) h on true
       order by g.newest desc, g.content_hash, h.created_at desc, h.id desc`,
      [limit]
    );
    const groups = new Map<string, DuplicateGroup>();
    for (const row of result.rows as Array<Record<string, unknown>>) {
      const hash = String(row.content_hash);
      let group = groups.get(hash);
      if (!group) {
        group = { contentHash: hash, count: Number(row.count), newestCreatedAt: row.newest as Date, events: [] };
        groups.set(hash, group);
      }
      group.events.push({
        id: String(row.id),
        title: String(row.title),
        type: String(row.type),
        sensitivity: String(row.sensitivity),
        project: metadataProject((row.metadata ?? {}) as Record<string, unknown>),
        createdAt: row.created_at as Date,
        occurredAt: row.occurred_at as Date
      });
    }
    return [...groups.values()];
  }

  /** captureInTransaction in its own transaction; pg errors are mapped after the rollback. */
  async capture(input: CaptureInput, ctx?: ToolContext): Promise<CaptureResult> {
    try {
      return await withTransaction((db) => this.captureInTransaction(db, input, ctx));
    } catch (error) {
      throw await mapCaptureError(error, input);
    }
  }

  /**
   * Newest head checkpoint of a project (exact case-insensitive match on metadata.project),
   * optionally of one session. Returns FULL metadata and body (metadata.checkpoint is needed by
   * save_checkpoint and the context pack). Runs on `db` so it can join a caller's transaction.
   */
  async latestCheckpoint(db: Queryable, project: string, options: { sessionId?: string } = {}): Promise<LifeArchiveEvent | null> {
    const params: unknown[] = [project.trim()];
    const filters = [...buildEventFilters({}, params), "e.type = 'checkpoint'", "lower(btrim(e.metadata->>'project')) = lower($1)"];
    if (options.sessionId?.trim()) {
      params.push(options.sessionId.trim());
      filters.push(`e.session_id = $${params.length}`);
    }
    const result = await db.query(
      `select ${eventColumns("e")} from life_events e
       where ${filters.join(" and ")}
       order by e.occurred_at desc, e.created_at desc, e.id desc
       limit 1`,
      params
    );
    return result.rows[0] ? eventFromRow(result.rows[0]) : null;
  }

  /**
   * Newest head events of the given types whose metadata.project or title equals `project`
   * (case-insensitive, exact). FULL metadata and body.
   */
  async latestByType(db: Queryable, project: string, types: readonly string[], limit = 1): Promise<LifeArchiveEvent[]> {
    if (types.length === 0) return [];
    const params: unknown[] = [project.trim(), [...types], cleanLimit(limit, 1, 100)];
    const filters = [
      ...buildEventFilters({}, params),
      "e.type = any($2::text[])",
      "(lower(btrim(e.metadata->>'project')) = lower($1) or lower(btrim(e.title)) = lower($1))"
    ];
    const result = await db.query(
      `select ${eventColumns("e")} from life_events e
       where ${filters.join(" and ")}
       order by e.occurred_at desc, e.created_at desc, e.id desc
       limit $3`,
      params
    );
    return result.rows.map(eventFromRow);
  }

  /**
   * One event by id, also when it was superseded (explicit fetch). Returns summary fields with
   * FULL metadata, and per `include`: body, sources, edges ({out, in} with the other end's id,
   * title and type) and the version history. An ARCHIVED event is returned as metadata only
   * (id, type, title, occurredAt, archivedAt, headId) unless the principal is an admin.
   * Unknown id -> ArchiveNotFoundError.
   */
  async getEvent(
    id: string,
    include: readonly GetEventInclude[] = GET_EVENT_DEFAULT_INCLUDE,
    ctx?: ToolContext,
    db: Queryable = { query },
    options: { maxChars?: number } = {}
  ): Promise<GetEventResult> {
    const wanted = new Set(include);
    const result = await db.query(
      `select ${eventColumns("e")}, ${supersededBySelect("e")} from life_events e where e.id = $1`,
      [id]
    );
    const row = result.rows[0];
    if (!row) throw new ArchiveNotFoundError(`No event with id ${id.slice(0, 200)}.`);
    const event = eventFromRow(row);
    const edgeRepo = new EdgeRepository();
    const headId = (await edgeRepo.headsOf(db, [event.id])).get(event.id) ?? event.id;
    const admin = isAdmin(ctx);

    if (event.archivedAt && !admin) {
      return {
        sourceTable: "life_events",
        archived: true,
        event: { id: event.id, type: event.type, title: event.title, occurredAt: event.occurredAt, archivedAt: event.archivedAt },
        headId,
        detail: "This event was archived (removed); only its metadata is shown."
      };
    }

    const out: Record<string, unknown> = {
      sourceTable: "life_events",
      archived: Boolean(event.archivedAt),
      event: detailFromEvent(event, wanted.has("body")),
      supersededBy: event.supersededBy ?? null,
      headId
    };
    if (wanted.has("sources")) {
      const sources = await db.query(
        `select s.id, s.kind, s.source_uri, s.external_id, s.sha256, s.captured_at, s.metadata,
                b.mime_type as blob_mime, b.byte_size as blob_size, b.original_filename as blob_filename
         from life_sources s
         left join life_blobs b on b.sha256 = s.sha256
         where s.event_id = $1
         order by s.captured_at asc, s.id asc`,
        [event.id]
      );
      out.sources = sources.rows.map((source: Record<string, unknown>): LifeSourceRecord => {
        const sha256 = source.sha256 == null ? null : String(source.sha256);
        return {
          id: String(source.id),
          kind: String(source.kind),
          sourceUri: String(source.source_uri),
          externalId: source.external_id == null ? null : String(source.external_id),
          sha256,
          capturedAt: source.captured_at as Date,
          metadata: (source.metadata ?? {}) as Record<string, unknown>,
          ...(sha256 && source.blob_mime != null
            ? {
                blob: {
                  mime: String(source.blob_mime),
                  byteSize: Number(source.blob_size),
                  filename: source.blob_filename == null ? null : String(source.blob_filename),
                  downloadPath: blobDownloadPath(sha256)
                }
              }
            : {})
        };
      });
    }
    if (wanted.has("source_text")) {
      out.sourceText = await this.sourceTexts(db, event.id, options.maxChars ?? GET_EVENT_SOURCE_TEXT_DEFAULT_CHARS);
    }
    if (wanted.has("edges")) {
      const edges = await edgeRepo.edgesFor(db, [event.id], "both");
      const otherIds = [...new Set(edges.map((edge) => (edge.fromId === event.id ? edge.toId : edge.fromId)))];
      const others = new Map<string, Record<string, unknown>>();
      if (otherIds.length > 0) {
        const rows = await db.query(`select id, title, type, archived_at from life_events where id = any($1::text[])`, [otherIds]);
        for (const other of rows.rows as Array<Record<string, unknown>>) others.set(String(other.id), other);
      }
      const view = (edge: LifeEdge, otherId: string): EventEdgeView => {
        const other = others.get(otherId);
        const otherArchived = other?.archived_at != null;
        // A read-scoped principal does not see the title of an archived (removed) event.
        const hidden = !other || (otherArchived && !admin);
        return {
          edgeId: edge.id,
          relation: edge.relation,
          id: otherId,
          title: hidden ? null : String(other.title),
          type: hidden ? null : String(other.type),
          archived: otherArchived,
          createdAt: edge.createdAt
        };
      };
      // A read-scoped principal gets no edges to archived (removed) events at all: not even
      // their id or type.
      const visible = (otherId: string) => admin || others.get(otherId)?.archived_at == null;
      out.edges = {
        out: edges.filter((edge) => edge.fromId === event.id && visible(edge.toId)).map((edge) => view(edge, edge.toId)),
        in: edges
          .filter((edge) => edge.toId === event.id && edge.fromId !== event.id && visible(edge.fromId))
          .map((edge) => view(edge, edge.fromId))
      };
    }
    if (wanted.has("entities")) {
      out.entities = await new EntityRepository().entitiesForEvent(db, event.id);
    }
    if (wanted.has("history")) {
      out.history = (await edgeRepo.versionChain(db, event.id)).filter((entry) => admin || !entry.archivedAt || entry.id === event.id);
    }
    return out as GetEventResult;
  }

  /**
   * The latest extraction of every blob attached to an event (one entry per sha256), with the
   * text cut to maxChars characters (left() in SQL, so long texts are never loaded whole).
   */
  private async sourceTexts(db: Queryable, eventId: string, maxChars: number): Promise<SourceTextEntry[]> {
    const result = await db.query(
      `select distinct on (b.sha256)
              b.sha256, b.mime_type, b.byte_size, b.original_filename,
              t.status, t.extractor, t.char_count, t.skip_reason,
              left(t.text, $2) as text, coalesce(char_length(t.text), 0) as text_chars
       from life_sources s
       join life_blobs b on b.sha256 = s.sha256
       left join life_blob_texts t on t.id = ${latestBlobTextIdSql("b.sha256")}
       where s.event_id = $1
       order by b.sha256, s.captured_at asc`,
      [eventId, maxChars]
    );
    return result.rows.map((row: Record<string, unknown>): SourceTextEntry => {
      const sha256 = String(row.sha256);
      const text = row.text == null ? null : String(row.text);
      return {
        sha256,
        mime: String(row.mime_type),
        byteSize: Number(row.byte_size),
        filename: row.original_filename == null ? null : String(row.original_filename),
        extraction: {
          status: row.status == null ? "pending" : String(row.status),
          extractor: row.extractor == null ? "pending" : String(row.extractor),
          charCount: Number(row.char_count ?? 0),
          skipReason: row.skip_reason == null ? null : String(row.skip_reason)
        },
        text,
        truncated: Number(row.text_chars ?? 0) > maxChars,
        downloadPath: blobDownloadPath(sha256)
      };
    });
  }

  /** The stricter of `requested` and the sensitivity of event `id` (requested when unknown). */
  async stricterSensitivity(requested: Sensitivity, id: string): Promise<Sensitivity> {
    const found = await query(`select sensitivity from life_events where id = $1`, [id]);
    const prior = found.rows[0]?.sensitivity as Sensitivity | undefined;
    return prior && (sensitivityRank[prior] ?? 0) > (sensitivityRank[requested] ?? 0) ? prior : requested;
  }

  async linkSource(
    input: { eventId: string; kind: string; sourceUri: string; externalId?: string; sha256?: string; metadata?: Record<string, unknown> },
    options: { admin?: boolean } = {}
  ) {
    const id = `life_src_${randomUUID().replaceAll("-", "")}`;
    const insert = (db: Queryable) =>
      db.query(
        `insert into life_sources (id, event_id, kind, source_uri, external_id, sha256, metadata)
         values ($1, $2, $3, $4, $5, $6, $7)
         returning id, event_id, kind, source_uri, external_id, sha256, captured_at, metadata`,
        [id, input.eventId, input.kind, input.sourceUri, input.externalId || null, input.sha256 || null, JSON.stringify(input.metadata ?? {})]
      );
    if (!input.sha256) return (await insert({ query })).rows[0]!;
    // A sha256 link to a legal_sensitive event makes the blob legal: drop its blob_text vectors.
    const sha256 = input.sha256;
    return withTransaction(async (db) => {
      // A sha256 link grants blob access (GET /api/v1/blobs and get_event source_text follow active
      // owners), so it follows the upload rules: the target must be an active chain head, and a
      // non-admin may not revive a stored blob whose only owners are archived.
      const target = await db.query(
        `select e.archived_at,
                (select s.from_id from life_edges s
                  where s.to_id = e.id and s.relation = 'supersedes' and s.archived_at is null limit 1) as successor
           from life_events e where e.id = $1`,
        [input.eventId]
      );
      const row = target.rows[0] as Record<string, unknown> | undefined;
      if (!row || row.archived_at != null) throw new ArchiveNotFoundError(`No active event with id ${input.eventId.slice(0, 200)}.`);
      if (row.successor != null) {
        throw new ArchiveConflictError(`Event ${input.eventId} was superseded; link the file to the current version instead.`);
      }
      if (!options.admin) {
        const orphaned = await db.query(
          `select 1 from life_blobs b
            where b.sha256 = $1
              and not exists (
                select 1 from life_sources s join life_events e on e.id = s.event_id
                 where s.sha256 = b.sha256 and e.archived_at is null)`,
          [sha256]
        );
        if (orphaned.rows[0]) throw new ArchiveNotFoundError("No active blob with that sha256 can be linked.");
      }
      const result = await insert(db);
      await deleteLegalBlobEmbeddings(db, input.eventId, loadConfig().embedLegalSensitive);
      return result.rows[0]!;
    });
  }

  async projectStatus(project: string, limitInput: unknown = 20, options: { sessionId?: string; tool?: string; includeHistory?: boolean } = {}) {
    const limit = cleanLimit(limitInput, 20, 100);
    // Exact project first: metadata.project under lower(btrim()) (life_events_project_key_idx) or a
    // link to the project entity (merged duplicates followed), so an event whose text never names
    // the project is still found and 'hermes' never matches 'ultimate-hermes'. The fuzzy recall
    // is only the fallback for a name nothing is filed under.
    const exact = await this.projectEventsExact(project, limit, options.includeHistory);
    const { results: recalled, excerpts } =
      exact.length > 0
        ? { results: exact.map((row) => ({ event: summaryFromRow(row) })), excerpts: excerptMap(exact) }
        : await this.recallDetailed(
            project,
            { project, limit, sessionId: options.sessionId, tool: options.tool ?? "project_status", includeHistory: options.includeHistory },
            100
          );
    const countsByType: Record<string, number> = {};
    const possibleBlockers: LifeArchiveEventSummary[] = [];
    for (const item of recalled) {
      countsByType[item.event.type] = (countsByType[item.event.type] ?? 0) + 1;
      // Blocker detection over title, summary and the body excerpt (list reads never load the body).
      const text = [item.event.title, item.event.summary ?? "", excerpts.get(item.event.id) ?? ""].join("\n");
      if (isPossibleBlocker(text)) possibleBlockers.push(item.event);
    }
    return {
      project,
      eventCount: recalled.length,
      countsByType,
      recentEvents: recalled.map((item) => item.event),
      possibleBlockers: possibleBlockers.slice(0, 5)
    };
  }

  /** project_status candidates by exact project key or project-entity link, newest first. */
  private async projectEventsExact(project: string, limit: number, includeHistory?: boolean): Promise<Array<Record<string, unknown>>> {
    // Trimmed like capture stores metadata.project, then folded by Postgres on both sides (as
    // contentHashMatch does): JS toLowerCase can disagree with lower() for some non-ASCII names.
    const name = project.trim();
    if (!name) return [];
    const params: unknown[] = [name];
    const filters = buildEventFilters({ includeHistory }, params);
    params.push(limit);
    const result = await query(
      `with project_entities as (
         select en.id from life_entities en where en.type = 'project' and en.name_key = lower(btrim($1::text))
         union
         select m.from_entity_id from life_entity_merges m
         join life_entities t on t.id = m.into_entity_id
         where t.type = 'project' and t.name_key = lower(btrim($1::text))
       )
       select ${summarySelect("e", includeHistory)} from life_events e
       where (lower(btrim(e.metadata->>'project')) = lower(btrim($1::text))
              or exists (
                select 1 from life_event_entities ee
                where ee.event_id = e.id and ee.entity_id in (select id from project_entities)
              ))
         and ${filters.join(" and ")}
       order by e.occurred_at desc, e.id desc
       limit $${params.length}`,
      params
    );
    return result.rows ?? [];
  }

  /** Extracted file texts a backfill would still embed (memoryStatus blobTextsWithoutEmbeddings). */
  async countBlobTextsNeedingEmbedding(model: string, includeLegal = false): Promise<number> {
    const result = await query(`select (${blobTextsWithoutEmbeddingsSql("$1", "$2")}) as n`, [model, includeLegal]);
    return Number(result.rows[0]?.n ?? 0);
  }

  async memoryStatus() {
    const config = loadConfig();
    const embeddingModel = configuredEmbeddingModel(config);
    const result = await query(
      `select
         (select count(*)::bigint from life_events where archived_at is null) as active_events,
         (select count(*)::bigint from life_events e where e.archived_at is null and ${headsOnlyPredicate("e")}) as head_events,
         (select count(*)::bigint from life_edges where archived_at is null) as edges,
         (select count(*)::bigint from life_sources) as sources,
         (select count(*)::bigint from life_external_refs) as external_refs,
         (select count(*)::bigint from life_embeddings) as embeddings,
         (select count(*)::bigint from life_entities en
           where not exists (select 1 from life_entity_merges m where m.from_entity_id = en.id)) as entities,
         (select count(*)::bigint from life_events e where ${unlinkedProjectPredicate("e")}) as unlinked_project_events,
         (select count(*)::bigint from (
           select e.content_hash from life_events e
           where e.archived_at is null and e.content_hash is not null and ${headsOnlyPredicate("e")}
           group by e.content_hash having count(*) >= 2
         ) dup) as duplicate_groups,
         (select extversion from pg_extension where extname = 'vector') as vector_version,
         (select count(*)::bigint from life_blobs) as blobs,
         (select count(*)::bigint from life_blob_texts t
           where t.status = 'ok' and t.id = ${latestBlobTextIdSql("t.sha256")}) as blob_texts,
         (select count(*)::bigint from life_blobs b
           where not exists (select 1 from life_blob_texts t where t.sha256 = b.sha256)
              or (select t.status from life_blob_texts t where t.id = ${latestBlobTextIdSql("b.sha256")}) = 'pending') as pending_extractions,
         (${blobTextsWithoutEmbeddingsSql("$1", "$2")}) as blob_texts_without_embeddings`,
      [embeddingModel, config.embedLegalSensitive]
    );
    const row = result.rows[0]!;
    const health = await this.embeddingHealth(embeddingModel, config.embedLegalSensitive);
    return {
      sourceTable: "life_events",
      activeEvents: Number(row.active_events),
      headEvents: Number(row.head_events),
      edges: Number(row.edges),
      sources: Number(row.sources),
      externalRefs: Number(row.external_refs),
      embeddings: Number(row.embeddings),
      entities: Number(row.entities ?? 0),
      unlinkedProjectEvents: Number(row.unlinked_project_events ?? 0),
      duplicateGroups: Number(row.duplicate_groups ?? 0),
      // Files (improvement 9): stored blobs, extracted texts, the extraction backlog and the
      // extracted texts still waiting for an embedding (`life embed-backfill` embeds them too).
      blobs: Number(row.blobs ?? 0),
      blobTexts: Number(row.blob_texts ?? 0),
      pendingExtractions: Number(row.pending_extractions ?? 0),
      blobTextsWithoutEmbeddings: Number(row.blob_texts_without_embeddings ?? 0),
      pgvector: row.vector_version ? String(row.vector_version) : null,
      embeddingProvider: config.embeddingProvider,
      embeddingProviderExplicit: config.embeddingProviderExplicit,
      ...(config.embeddingProvider === "worker" && { embeddingWorkerConnected: embeddingBridge.connected() }),
      embeddingModel,
      ...health
    };
  }

  /**
   * Embedding coverage for one model. eventsWithoutEmbeddings counts active events that are
   * eligible (legal_sensitive only when includeLegal) and have no row for the model.
   */
  async embeddingHealth(model: string, includeLegal = false) {
    const result = await query(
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
    );
    const row = result.rows[0] ?? {};
    return {
      embeddedEvents: Number(row.embedded_events ?? 0),
      eventsWithoutEmbeddings: Number(row.events_without_embeddings ?? 0),
      chunks: Number(row.chunks ?? 0),
      jobsFailed: Number(row.jobs_failed ?? 0),
      jobsDead: Number(row.jobs_dead ?? 0)
    };
  }

  /**
   * Stores all chunk vectors of one event atomically: upsert per chunk (5-column key), delete
   * rows of an older content hash or a higher chunk index, and clear the retry job.
   */
  async replaceEventEmbeddings(event: Pick<LifeArchiveEvent, "id" | "sensitivity">, model: string, contentHash: string, vectors: number[][]): Promise<void> {
    await this.replaceObjectEmbeddings("event", event.id, event.sensitivity, model, contentHash, vectors);
  }

  /**
   * Generalised replaceEventEmbeddings for any embedded object ('event', 'blob_text' with the
   * blob sha256 as object id): all chunk vectors in one transaction, stale chunks deleted, the
   * object's retry job cleared. For 'blob_text' the sensitivity is re-derived under the per-blob
   * lock and nothing is written (returns false) when the blob has a legal_sensitive owner and
   * legal text is not embedded.
   */
  async replaceObjectEmbeddings(
    objectType: "event" | "blob_text",
    objectId: string,
    sensitivity: string,
    model: string,
    contentHash: string,
    vectors: number[][]
  ): Promise<boolean> {
    if (vectors.length === 0) throw new Error("replaceObjectEmbeddings needs at least one vector");
    // A literal from a closed set (never caller input); keeps the event statements unchanged.
    if (objectType !== "event" && objectType !== "blob_text") throw new Error("Unsupported embedding object type.");
    return withTransaction(async (db) => {
      let stored = sensitivity;
      if (objectType === "blob_text") {
        // Re-derive the blob's sensitivity under the per-blob lock: a legal owner linked after the
        // caller's check (deleteLegalBlobEmbeddings takes the same lock) must not get vectors.
        await db.query(`select pg_advisory_xact_lock(${blobTextLockKeySql("$1")})`, [objectId]);
        stored = await blobSensitivity(db, objectId);
        if (stored === "legal_sensitive" && !loadConfig().embedLegalSensitive) return false;
      }
      for (const [index, vector] of vectors.entries()) {
        await db.query(
          `insert into life_embeddings (
             id, hermes_object_type, hermes_object_id, embedding_model,
             embedding, content_hash, sensitivity, chunk_index, chunk_count
           ) values ($1, '${objectType}', $2, $3, $4::vector, $5, $6, $7, $8)
           on conflict (hermes_object_type, hermes_object_id, embedding_model, content_hash, chunk_index)
           do update set embedding = excluded.embedding, sensitivity = excluded.sensitivity,
                         chunk_count = excluded.chunk_count, created_at = now()`,
          [`life_emb_${randomUUID().replaceAll("-", "")}`, objectId, model, vectorLiteral(vector), contentHash, stored, index, vectors.length]
        );
      }
      await db.query(
        `delete from life_embeddings
         where hermes_object_type = '${objectType}' and hermes_object_id = $1 and embedding_model = $2
           and (content_hash <> $3 or chunk_index >= $4)`,
        [objectId, model, contentHash, vectors.length]
      );
      await db.query(
        `delete from life_embedding_jobs where object_type = '${objectType}' and object_id = $1 and embedding_model = $2`,
        [objectId, model]
      );
      return true;
    });
  }

  /**
   * Records a failed embedding attempt: attempts + 1, 'dead' from 8 attempts, next attempt after
   * least(2^attempts, 720) minutes. `error` must already be safe to store (no event text).
   */
  async recordEmbeddingFailure(objectType: string, objectId: string, model: string, error: string): Promise<void> {
    await query(
      `insert into life_embedding_jobs (
         object_type, object_id, embedding_model, status, attempts, last_error, next_attempt_at, created_at, updated_at
       ) values ($1, $2, $3, 'failed', 1, $4, now() + interval '2 minutes', now(), now())
       on conflict (object_type, object_id, embedding_model) do update set
         attempts = life_embedding_jobs.attempts + 1,
         status = case when life_embedding_jobs.attempts + 1 >= ${EMBEDDING_JOB_MAX_ATTEMPTS} then 'dead' else 'failed' end,
         last_error = excluded.last_error,
         next_attempt_at = now() + make_interval(mins => least(power(2, life_embedding_jobs.attempts + 1), 720)::integer),
         updated_at = now()`,
      [objectType, objectId, model, error.slice(0, 500)]
    );
  }

  /** Deletes jobs with the given status (optionally only older ones) so their events become candidates again. */
  async resetEmbeddingJobs(options: { status: "dead" | "failed"; olderThan?: Date }): Promise<number> {
    const params: unknown[] = [options.status];
    let sql = "delete from life_embedding_jobs where status = $1";
    if (options.olderThan) {
      params.push(options.olderThan);
      sql += " and updated_at < $2";
    }
    const result = await query(sql, params);
    return result.rowCount ?? 0;
  }

  /**
   * Eligibility for the embedding sweep. Unless legal_sensitive is embedded ($2), an event whose
   * active successor is legal_sensitive is skipped too: a sensitivity upgrade deletes the old
   * copy's vectors, and re-embedding it would put the same text back into the vector index.
   */
  private needsEmbeddingWhere(): string {
    return `e.archived_at is null
         and ($2::boolean or e.sensitivity <> 'legal_sensitive')
         and ${legalSuccessorExclusionSql("e", "$2")}
         and not exists (
           select 1 from life_embeddings emb
           where emb.hermes_object_type = 'event' and emb.hermes_object_id = e.id and emb.embedding_model = $1
         )
         and not exists (
           select 1 from life_embedding_jobs j
           where j.object_type = 'event' and j.object_id = e.id and j.embedding_model = $1
             and (j.status = 'dead' or j.next_attempt_at > now())
         )`;
  }

  /** Active events with no embedding for the model and no dead / not-yet-due job, newest first. */
  async listEventsNeedingEmbedding(model: string, limit: number, includeLegal: boolean): Promise<LifeArchiveEvent[]> {
    const result = await query(
      `select ${eventColumns("e")} from life_events e
       where ${this.needsEmbeddingWhere()}
       order by e.occurred_at desc
       limit $3`,
      [model, includeLegal, limit]
    );
    return result.rows.map(eventFromRow);
  }

  async countEventsNeedingEmbedding(model: string, includeLegal: boolean): Promise<number> {
    const result = await query(
      `select count(*)::bigint as count from life_events e where ${this.needsEmbeddingWhere()}`,
      [model, includeLegal]
    );
    return Number(result.rows[0]?.count ?? 0);
  }

  /**
   * Instrumentation for recall evaluation. Never fails the read: an insert error is logged as
   * one JSON warn line (error class name only, never the query text) and swallowed.
   */
  private async recordRecallHits(
    queryText: string,
    results: RecallResult[],
    sessionId: string,
    tool: string,
    filters: { type: string | null; sensitivity: string | null; project: string | null; entity: string | null }
  ): Promise<void> {
    if (isUntrackedSession(sessionId)) return;
    const filtersJson = JSON.stringify(filters);
    const rowsToWrite: Array<[string | null, string, number, number | null]> = results.length > 0
      ? results.map((item, index) => [item.event.id, item.matchKind, item.score, index + 1])
      : [[null, "none", 0, null]];
    const values: unknown[] = [];
    const rows = rowsToWrite.map(([eventId, matchKind, score, rank], index) => {
      const offset = index * 10;
      values.push(
        `life_hit_${randomUUID().replaceAll("-", "")}`,
        queryText,
        eventId,
        matchKind,
        score,
        sessionId || null,
        rank,
        tool || null,
        RECALL_FUSION,
        filtersJson
      );
      return `(${Array.from({ length: 10 }, (_, column) => `$${offset + column + 1}`).join(", ")})`;
    });
    try {
      await query(
        `insert into life_recall_hits (id, query, event_id, match_kind, score, session_id, rank, tool, fusion, filters)
         values ${rows.join(", ")}`,
        values
      );
    } catch (error) {
      console.warn(JSON.stringify({ event: "recall_hit_insert_failed", error: error instanceof Error ? error.name : "unknown" }));
    }
  }
}
