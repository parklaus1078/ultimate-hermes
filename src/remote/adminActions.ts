// Write actions of the management dashboard (improvement 12, write part). Every function runs on
// the Queryable it is given - the withAudit transaction client of the admin route - and never
// opens a transaction of its own. The append-only rule holds throughout:
// - edit / confirm write a NEW version through captureInTransaction with `supersedes` (sources and
//   entity links are inherited by inheritFromPredecessor); the old row is never updated;
// - archive / restore change only archived_at, which the runtime role may update and which the
//   database audits itself (trigger of migration 0016, actor from life_archive.actor);
// - merges add edges, source copies, entity links, merge redirects and aliases, then archive;
// - core memory writes append rows (a revert appends a copy of an older row).
// Nothing here deletes archive rows; only derived embeddings are deleted.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { loadConfig, type AppConfig } from "../config/env.js";
import { configuredEmbeddingModel } from "../search/embedding-provider.js";
import { AUDIT_MAX_VERBATIM_CHARS, digestAny } from "./audit.js";
import { containsSecret } from "./redact.js";
import { authStamp, type ToolContext } from "./context.js";
import { CoreMemoryRepository, projectKey, type CoreMemoryEntry, type ProjectSnapshot } from "./coreMemory.js";
import { deleteLegalBlobEmbeddings } from "./blobQueries.js";
import type { Queryable } from "./db-types.js";
import { EdgeRepository, edgeFromRow, headsOnlyPredicate, type LifeEdge } from "./edges.js";
import { EntityRepository } from "./entities.js";
import { ArchiveConflictError, ArchiveNotFoundError, ArchiveValidationError } from "./errors.js";
import {
  INHERIT_PROJECT_LINK_CONDITION,
  inheritFromPredecessor,
  LifeArchiveRepository,
  type CaptureInput,
  type DuplicateGroup,
  type LifeArchiveEvent
} from "./lifeArchive.js";
import { coreSlotValues, edgeRelationValues, eventTypeValues, sensitivityValues, snapshotStatusSchemaValues } from "./schemas.js";

// ---------------------------------------------------------------------------------------------
// Input schemas (the admin routes parse request bodies with them)

const idSchema = z.string().trim().min(1).max(200);
const reasonSchema = z.string().trim().max(500).optional();

export const adminEditSchema = z
  .object({
    title: z.string().trim().min(1).max(500).optional(),
    summary: z.string().max(4_000).nullable().optional(),
    body: z.string().max(20_000).nullable().optional(),
    type: z.enum(eventTypeValues).optional(),
    sensitivity: z.enum(sensitivityValues).optional(),
    occurredAt: z.string().datetime({ offset: true }).optional(),
    project: z.string().trim().max(200).nullable().optional(),
    metadata: z.record(z.unknown()).optional()
  })
  .strict()
  .refine((value) => Object.values(value).some((item) => item !== undefined), { message: "Give at least one field to change." });
export type AdminEditInput = z.infer<typeof adminEditSchema>;

export const adminReasonSchema = z.object({ reason: reasonSchema }).strict();

export const adminEdgeSchema = z
  .object({
    fromId: idSchema,
    toId: idSchema,
    relation: z.enum(edgeRelationValues),
    metadata: z.record(z.unknown()).optional()
  })
  .strict();
export type AdminEdgeInput = z.infer<typeof adminEdgeSchema>;

export const adminMergeEventsSchema = z
  .object({
    winnerId: idSchema,
    loserIds: z.array(idSchema).min(1).max(10),
    reason: reasonSchema
  })
  .strict();

export const adminMergeEntitiesSchema = z
  .object({
    intoId: idSchema,
    fromIds: z.array(idSchema).min(1).max(10)
  })
  .strict();

export const adminCoreRevertSchema = z.union([
  z.object({ slot: z.enum(coreSlotValues), toId: idSchema }).strict(),
  z.object({ project: z.string().trim().min(1).max(200), toId: idSchema }).strict()
]);
export type AdminCoreRevertInput = z.infer<typeof adminCoreRevertSchema>;

export const adminBackfillSchema = z
  .object({
    limit: z.number().int().min(1).max(500).default(100),
    retryDead: z.boolean().default(false)
  })
  .strict();

export const adminAuditLogQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().trim().max(500).optional(),
    action: z.string().trim().min(1).max(200).optional(),
    target_id: z.string().trim().min(1).max(200).optional()
  })
  .strict();

// ---------------------------------------------------------------------------------------------
// Shared helpers

/** Who performs a dashboard action and the request it belongs to. */
export type ActionActor = { actor: string; ctx: ToolContext };

/** created_by_profile of rows written from the dashboard. */
export function dashboardProfile(actor: string): string {
  return `dashboard:${actor}`.slice(0, 200);
}

const WRITE_EVENT_COLUMNS =
  "e.id, e.type, e.sensitivity, e.title, e.summary, e.body, e.confidence, e.occurred_at, e.session_id, e.platform, e.source_kind, e.metadata, e.archived_at";

type EventForWrite = {
  id: string;
  type: string;
  sensitivity: string;
  title: string;
  summary: string | null;
  body: string | null;
  confidence: string;
  occurredAt: Date;
  sessionId: string | null;
  platform: string | null;
  sourceKind: string;
  metadata: Record<string, unknown>;
  archivedAt: Date | null;
  supersededBy: string | null;
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {};
}

function asDate(value: unknown): Date {
  return value instanceof Date ? value : new Date(String(value));
}

/** One event with the columns an edit copies plus its active successor (null for a head). */
async function loadEventForWrite(db: Queryable, id: string): Promise<EventForWrite | null> {
  const result = await db.query(
    `select ${WRITE_EVENT_COLUMNS},
            (select s.from_id from life_edges s
             where s.relation = 'supersedes' and s.to_id = e.id and s.archived_at is null limit 1) as superseded_by
     from life_events e where e.id = $1`,
    [id]
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (!row) return null;
  return {
    id: String(row.id),
    type: String(row.type),
    sensitivity: String(row.sensitivity),
    title: String(row.title),
    summary: row.summary == null ? null : String(row.summary),
    body: row.body == null ? null : String(row.body),
    confidence: String(row.confidence),
    occurredAt: asDate(row.occurred_at),
    sessionId: row.session_id == null ? null : String(row.session_id),
    platform: row.platform == null ? null : String(row.platform),
    sourceKind: String(row.source_kind),
    metadata: asRecord(row.metadata),
    archivedAt: row.archived_at == null ? null : asDate(row.archived_at),
    supersededBy: row.superseded_by == null ? null : String(row.superseded_by)
  };
}

/** The event must exist (404), be active (409) and be the head of its chain (409 naming the head). */
async function requireActiveHead(db: Queryable, id: string): Promise<EventForWrite> {
  const event = await loadEventForWrite(db, id);
  if (!event) throw new ArchiveNotFoundError(`No event with id ${id.slice(0, 200)}.`);
  if (event.archivedAt) throw new ArchiveConflictError(`Event ${event.id} is archived. Restore it first.`);
  if (event.supersededBy) {
    const head = (await new EdgeRepository().headsOf(db, [event.id])).get(event.id) ?? event.supersededBy;
    throw new ArchiveConflictError(`Event ${event.id} is not the current version. Edit the current head ${head} instead.`);
  }
  return event;
}

function metadataProject(metadata: Record<string, unknown>): string | null {
  const project = metadata.project;
  return typeof project === "string" && project.trim() ? project.trim() : null;
}

/**
 * The capture input of a new version: an EXPLICIT field list copied from the old row (type,
 * sensitivity, title, summary, body, confidence, occurred_at, session_id, platform, source_kind,
 * metadata) with the overrides applied. Never id, idempotency_key, content_hash, search_vector,
 * created_at, updated_at or archived_at: the new row gets its own.
 */
export function newVersionInput(
  old: EventForWrite,
  overrides: {
    type?: string;
    sensitivity?: string;
    title?: string;
    summary?: string | null;
    body?: string | null;
    confidence?: string;
    occurredAt?: string;
    project?: string | null;
    metadata?: Record<string, unknown>;
  },
  actor: string,
  marker: Record<string, unknown>
): CaptureInput {
  const metadata: Record<string, unknown> = { ...(overrides.metadata ? asRecord(overrides.metadata) : old.metadata) };
  delete metadata.auth;
  if (overrides.project !== undefined) {
    if (overrides.project === null || !overrides.project.trim()) delete metadata.project;
    else metadata.project = overrides.project.trim();
  } else if (overrides.metadata) {
    // A replaced metadata object keeps the old project unless the edit names another one.
    const oldProject = metadataProject(old.metadata);
    if (oldProject && metadata.project === undefined) metadata.project = oldProject;
  }
  Object.assign(metadata, marker);
  const summary = overrides.summary !== undefined ? overrides.summary : old.summary;
  const body = overrides.body !== undefined ? overrides.body : old.body;
  const input = {
    type: overrides.type ?? old.type,
    sensitivity: overrides.sensitivity ?? old.sensitivity,
    title: overrides.title ?? old.title,
    summary: summary ?? undefined,
    body: body ?? undefined,
    confidence: overrides.confidence ?? old.confidence,
    occurredAt: overrides.occurredAt ?? old.occurredAt.toISOString(),
    sessionId: old.sessionId ?? undefined,
    platform: old.platform ?? undefined,
    sourceKind: old.sourceKind,
    createdByProfile: dashboardProfile(actor),
    metadata,
    supersedes: old.id,
    onDuplicate: "allow"
  };
  return input as unknown as CaptureInput;
}

/** Field names of an edit whose value differs from the old row. */
function changedFields(old: EventForWrite, patch: AdminEditInput): string[] {
  const changed: string[] = [];
  if (patch.title !== undefined && patch.title !== old.title) changed.push("title");
  if (patch.summary !== undefined && (patch.summary || null) !== old.summary) changed.push("summary");
  if (patch.body !== undefined && (patch.body || null) !== old.body) changed.push("body");
  if (patch.type !== undefined && patch.type !== old.type) changed.push("type");
  if (patch.sensitivity !== undefined && patch.sensitivity !== old.sensitivity) changed.push("sensitivity");
  if (patch.occurredAt !== undefined && new Date(patch.occurredAt).getTime() !== old.occurredAt.getTime()) changed.push("occurredAt");
  if (patch.project !== undefined && (patch.project?.trim() || null) !== metadataProject(old.metadata)) changed.push("project");
  if (patch.metadata !== undefined) {
    const { auth: _oldAuth, ...oldRest } = old.metadata;
    const { auth: _newAuth, ...newRest } = asRecord(patch.metadata);
    if (JSON.stringify(sortKeys(oldRest)) !== JSON.stringify(sortKeys(newRest))) changed.push("metadata");
  }
  return changed;
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, sortKeys(v)]));
  }
  return value;
}

/**
 * Deletes the derived vectors of events that were archived: their own 'event' embeddings and
 * retry jobs, and the 'blob_text' embeddings of every blob they own that has no remaining
 * non-archived owner. Returns the number of deleted vectors.
 */
export async function deleteArchivedEmbeddings(db: Queryable, eventIds: readonly string[]): Promise<{ event: number; blobText: number }> {
  if (eventIds.length === 0) return { event: 0, blobText: 0 };
  const ids = [...new Set(eventIds)];
  const events = await db.query(
    `delete from life_embeddings where hermes_object_type = 'event' and hermes_object_id = any($1::text[])`,
    [ids]
  );
  await db.query(`delete from life_embedding_jobs where object_type = 'event' and object_id = any($1::text[])`, [ids]);
  const blobs = await db.query(
    `delete from life_embeddings
     where hermes_object_type = 'blob_text'
       and hermes_object_id in (
         select distinct s.sha256 from life_sources s
         where s.event_id = any($1::text[]) and s.sha256 is not null
           and not exists (
             select 1 from life_sources o join life_events oe on oe.id = o.event_id
             where o.sha256 = s.sha256 and oe.archived_at is null
           )
       )`,
    [ids]
  );
  return { event: events.rowCount ?? 0, blobText: blobs.rowCount ?? 0 };
}

/**
 * Hands the reason to the archive trigger, which copies life_archive.reason verbatim into the
 * append-only audit row. So the application applies the audit content rule here: a reason that
 * looks like a credential is refused, and one longer than AUDIT_MAX_VERBATIM_CHARS is replaced by
 * its digest, exactly as withAudit's auditDigest stores it in the request row.
 */
export function triggerReason(reason: string | null | undefined): string {
  const text = (reason ?? "").trim().slice(0, 500);
  if (!text) return "";
  if (containsSecret(text)) throw new ArchiveValidationError("The reason looks like it contains a credential. Describe it without the secret.");
  // Same rule as audit.ts walk(): UTF-16 length, and NUL (which Postgres text cannot hold) is digested.
  if (text.length <= AUDIT_MAX_VERBATIM_CHARS && !text.includes("\u0000")) return text;
  const digest = digestAny(text);
  return `[digest chars=${digest.chars} sha256=${digest.sha256}]`;
}

async function setReason(db: Queryable, reason: string | null | undefined): Promise<void> {
  await db.query("select set_config('life_archive.reason', $1, true)", [triggerReason(reason)]);
}

// ---------------------------------------------------------------------------------------------
// Edit / confirm

export type NewVersionResult = {
  unchanged: boolean;
  previousId: string;
  event: LifeArchiveEvent | null;
  changed: string[];
  deletedEmbeddings: number;
};

/**
 * Edit = a new version with a supersedes edge to the old one (the old row is never updated).
 * The target must be an active chain head. If the new version is legal_sensitive (and legal text
 * is not embedded) the old version's event vectors are deleted. Embedding the new version is
 * post-commit work for the caller.
 */
export async function editEvent(
  db: Queryable,
  id: string,
  patch: AdminEditInput,
  who: ActionActor,
  config: Pick<AppConfig, "embedLegalSensitive"> = loadConfig()
): Promise<NewVersionResult> {
  const old = await requireActiveHead(db, id);
  const changed = changedFields(old, patch);
  if (changed.length === 0) return { unchanged: true, previousId: old.id, event: null, changed, deletedEmbeddings: 0 };
  const input = newVersionInput(
    old,
    {
      type: patch.type,
      sensitivity: patch.sensitivity,
      title: patch.title,
      summary: patch.summary,
      body: patch.body,
      occurredAt: patch.occurredAt,
      project: patch.project,
      metadata: patch.metadata
    },
    who.actor,
    { editedFrom: old.id }
  );
  const captured = await new LifeArchiveRepository().captureInTransaction(db, input, who.ctx);
  let deletedEmbeddings = 0;
  if (captured.event.sensitivity === "legal_sensitive" && !config.embedLegalSensitive) {
    const deleted = await db.query(
      `delete from life_embeddings where hermes_object_type = 'event' and hermes_object_id = $1`,
      [old.id]
    );
    deletedEmbeddings = deleted.rowCount ?? 0;
  }
  return { unchanged: false, previousId: old.id, event: captured.event, changed, deletedEmbeddings };
}

/** Confirm = a new version with confidence 'human_confirmed'; a no-op when already confirmed. */
export async function confirmEvent(db: Queryable, id: string, who: ActionActor): Promise<NewVersionResult> {
  const old = await requireActiveHead(db, id);
  if (old.confidence === "human_confirmed") {
    return { unchanged: true, previousId: old.id, event: null, changed: [], deletedEmbeddings: 0 };
  }
  const input = newVersionInput(old, { confidence: "human_confirmed" }, who.actor, { editedFrom: old.id, confirmedFrom: old.id });
  const captured = await new LifeArchiveRepository().captureInTransaction(db, input, who.ctx);
  return { unchanged: false, previousId: old.id, event: captured.event, changed: ["confidence"], deletedEmbeddings: 0 };
}

// ---------------------------------------------------------------------------------------------
// Archive / restore

export type ArchiveResult = {
  id: string;
  unchanged: boolean;
  archivedAt: Date | null;
  deletedEmbeddings?: { event: number; blobText: number };
};

/**
 * Archives an event: archived_at = now() (the 0016 trigger writes 'event.archive' with the reason
 * set here), then deletes its derived vectors. 404 for an unknown id; `unchanged` when it is
 * already archived.
 */
export async function archiveEvent(db: Queryable, id: string, reason?: string | null): Promise<ArchiveResult> {
  await setReason(db, reason);
  const found = await db.query(`select id, archived_at from life_events where id = $1`, [id]);
  const row = found.rows[0] as Record<string, unknown> | undefined;
  if (!row) throw new ArchiveNotFoundError(`No event with id ${id.slice(0, 200)}.`);
  if (row.archived_at != null) return { id, unchanged: true, archivedAt: asDate(row.archived_at) };
  const updated = await db.query(
    `update life_events set archived_at = now() where id = $1 and archived_at is null returning archived_at`,
    [id]
  );
  if (!updated.rows[0]) return { id, unchanged: true, archivedAt: null };
  const deletedEmbeddings = await deleteArchivedEmbeddings(db, [id]);
  return { id, unchanged: false, archivedAt: asDate(updated.rows[0].archived_at), deletedEmbeddings };
}

/** Restores an archived event (archived_at = null). Its vectors come back through the sweeper. */
export async function restoreEvent(db: Queryable, id: string, reason?: string | null): Promise<ArchiveResult> {
  await setReason(db, reason);
  const found = await db.query(`select id, archived_at from life_events where id = $1`, [id]);
  const row = found.rows[0] as Record<string, unknown> | undefined;
  if (!row) throw new ArchiveNotFoundError(`No event with id ${id.slice(0, 200)}.`);
  if (row.archived_at == null) return { id, unchanged: true, archivedAt: null };
  await db.query(`update life_events set archived_at = null where id = $1 and archived_at is not null`, [id]);
  return { id, unchanged: false, archivedAt: null };
}

// ---------------------------------------------------------------------------------------------
// Edges

/**
 * Adds one edge from the dashboard (created_by = actor). Both events must exist and be active.
 * A supersedes edge must not connect two members of the same version chain (that would make a
 * cycle or a fork) and gives the new head the predecessor's sources and entity links. A second
 * active successor raises 23505 on life_edges_one_successor_idx (mapped to 409 by the route).
 */
export async function addEdge(
  db: Queryable,
  input: AdminEdgeInput,
  who: ActionActor,
  config: Pick<AppConfig, "embedLegalSensitive"> = loadConfig()
): Promise<{ edge: LifeEdge | null; unchanged: boolean }> {
  if (input.fromId === input.toId) throw new ArchiveValidationError("An edge needs two different events.");
  const found = await db.query(`select id, archived_at from life_events where id = any($1::text[])`, [[input.fromId, input.toId]]);
  const rows = new Map((found.rows as Array<Record<string, unknown>>).map((row) => [String(row.id), row]));
  for (const id of [input.fromId, input.toId]) {
    const row = rows.get(id);
    if (!row) throw new ArchiveNotFoundError(`No event with id ${id.slice(0, 200)}.`);
    if (row.archived_at != null) throw new ArchiveConflictError(`Event ${id} is archived. Restore it first.`);
  }
  const edges = new EdgeRepository();
  if (input.relation === "supersedes") {
    const chain = await edges.versionChain(db, input.toId);
    if (chain.some((entry) => entry.id === input.fromId)) {
      throw new ArchiveConflictError(`Events ${input.fromId} and ${input.toId} are already in the same version chain; a supersedes edge between them would make a cycle.`);
    }
    // Only an active head may take a predecessor: attaching under an already superseded version
    // would copy the predecessor's sources and entity links onto a non-head, so heads-only reads
    // would lose that evidence.
    const successor = await db.query(
      `select from_id from life_edges where to_id = $1 and relation = 'supersedes' and archived_at is null limit 1`,
      [input.fromId]
    );
    if (successor.rows[0]) {
      throw new ArchiveConflictError(`Event ${input.fromId} was already superseded by ${String(successor.rows[0].from_id)}; add the edge from the current head instead.`);
    }
    // One predecessor per version: a second outgoing supersedes edge would fork the chain.
    const predecessor = await db.query(
      `select to_id from life_edges where from_id = $1 and relation = 'supersedes' and archived_at is null limit 1`,
      [input.fromId]
    );
    if (predecessor.rows[0] && String(predecessor.rows[0].to_id) !== input.toId) {
      throw new ArchiveConflictError(`Event ${input.fromId} already supersedes ${String(predecessor.rows[0].to_id)}; an event replaces one version only.`);
    }
  }
  const inserted = await edges.insertEdges(
    db,
    input.fromId,
    [{ id: input.toId, relation: input.relation, metadata: input.metadata }],
    { createdByProfile: dashboardProfile(who.actor), createdBy: who.actor }
  );
  const edge = inserted[0] ?? null;
  if (edge && input.relation === "supersedes") {
    await inheritFromPredecessor(db, input.fromId, input.toId);
    // A legal_sensitive head now owns the predecessor's blobs: drop their blob_text vectors.
    await deleteLegalBlobEmbeddings(db, input.fromId, config.embedLegalSensitive);
  }
  return { edge, unchanged: edge === null };
}

/** Archives an edge (the 0016 trigger writes 'edge.archive'). 404 unknown; `unchanged` when already archived. */
export async function archiveEdge(db: Queryable, id: string, reason?: string | null): Promise<{ edge: LifeEdge; unchanged: boolean }> {
  await setReason(db, reason);
  const found = await db.query(
    `select id, from_id, to_id, relation, created_at, metadata, created_by_profile, created_by, archived_at from life_edges where id = $1`,
    [id]
  );
  const row = found.rows[0] as Record<string, unknown> | undefined;
  if (!row) throw new ArchiveNotFoundError(`No edge with id ${id.slice(0, 200)}.`);
  if (row.archived_at != null) return { edge: edgeFromRow(row), unchanged: true };
  const updated = await db.query(
    `update life_edges set archived_at = now() where id = $1 and archived_at is null
     returning id, from_id, to_id, relation, created_at, metadata, created_by_profile, created_by, archived_at`,
    [id]
  );
  return { edge: edgeFromRow((updated.rows[0] as Record<string, unknown> | undefined) ?? row), unchanged: !updated.rows[0] };
}

// ---------------------------------------------------------------------------------------------
// Merge duplicate events

export type MergeLoserResult = {
  loserId: string;
  duplicateEdgeId: string | null;
  copiedSources: number;
  copiedEntityLinks: number;
  recreatedEdges: number;
};

/**
 * Merges duplicate events into a winner. All ids must be distinct, existing, active chain heads.
 * Per loser: a `duplicate_of` edge loser -> winner; its sources (skipping ones the winner already
 * has by kind, source_uri and sha256) and entity links are copied to the winner; its other active
 * edges are re-created against the winner (no self loops, no supersedes, existing ones kept);
 * finally the loser is archived and its derived vectors are deleted.
 */
export async function mergeEvents(
  db: Queryable,
  input: { winnerId: string; loserIds: readonly string[]; reason?: string | null },
  who: ActionActor,
  config: Pick<AppConfig, "embedLegalSensitive"> = loadConfig()
): Promise<{ winnerId: string; losers: MergeLoserResult[] }> {
  const loserIds = [...new Set(input.loserIds)];
  if (loserIds.length !== input.loserIds.length) throw new ArchiveValidationError("loserIds must be distinct.");
  if (loserIds.includes(input.winnerId)) throw new ArchiveValidationError("The winner cannot also be a loser.");
  for (const id of [input.winnerId, ...loserIds]) await requireActiveHead(db, id);
  const edges = new EdgeRepository();
  const stamp = { createdByProfile: dashboardProfile(who.actor), createdBy: who.actor };
  const merged = new Set([input.winnerId, ...loserIds]);
  await setReason(db, input.reason || `merged into ${input.winnerId}`);
  const losers: MergeLoserResult[] = [];
  for (const loserId of loserIds) {
    const duplicate = await edges.insertEdges(db, loserId, [{ id: input.winnerId, relation: "duplicate_of" }], stamp);
    const sources = await db.query(
      `insert into life_sources (id, event_id, kind, source_uri, external_id, sha256, captured_at, metadata)
       select 'life_src_' || replace(gen_random_uuid()::text, '-', ''), $1, s.kind, s.source_uri, s.external_id, s.sha256, s.captured_at,
              s.metadata || jsonb_build_object('copiedFrom', s.id, 'mergedFrom', $2::text)
       from life_sources s
       where s.event_id = $2
         and not exists (
           select 1 from life_sources w
           where w.event_id = $1 and w.kind = s.kind and w.source_uri = s.source_uri
             and w.sha256 is not distinct from s.sha256
         )`,
      [input.winnerId, loserId]
    );
    // A legal_sensitive winner now owns the loser's blobs: drop their blob_text vectors.
    await deleteLegalBlobEmbeddings(db, input.winnerId, config.embedLegalSensitive);
    const links = await db.query(
      // Same rule as chain inheritance: a 'project' link only when the winner keeps that project.
      `insert into life_event_entities (event_id, entity_id, relation)
       select $1, ee.entity_id, ee.relation
       from life_event_entities ee
       join life_events n on n.id = $1
       join life_events o on o.id = ee.event_id
       where ee.event_id = $2
         and (${INHERIT_PROJECT_LINK_CONDITION})
       on conflict do nothing`,
      [input.winnerId, loserId]
    );
    const active = await edges.edgesFor(db, [loserId], "both");
    let recreated = 0;
    for (const edge of active) {
      if (edge.relation === "supersedes") continue;
      const outgoing = edge.fromId === loserId;
      const other = outgoing ? edge.toId : edge.fromId;
      if (merged.has(other)) continue; // would become a self loop on the winner
      const from = outgoing ? input.winnerId : other;
      const to = outgoing ? other : input.winnerId;
      const added = await edges.insertEdges(db, from, [{ id: to, relation: edge.relation, metadata: { ...edge.metadata, mergedFrom: edge.id } }], stamp);
      recreated += added.length;
    }
    await db.query(`update life_events set archived_at = now() where id = $1 and archived_at is null`, [loserId]);
    await deleteArchivedEmbeddings(db, [loserId]);
    losers.push({
      loserId,
      duplicateEdgeId: duplicate[0]?.id ?? null,
      copiedSources: sources.rowCount ?? 0,
      copiedEntityLinks: links.rowCount ?? 0,
      recreatedEdges: recreated
    });
  }
  return { winnerId: input.winnerId, losers };
}

export type NearDuplicatePair = { a: { id: string; title: string }; b: { id: string; title: string }; similarity: number };

/** Cap of the duplicate report (groups and pairs each). */
export const DUPLICATES_REPORT_CAP = 50;

/**
 * Embedding near-duplicate pairs of active heads: for the newest 200 embedded heads (first chunk)
 * the 5 nearest other event vectors, kept when cosine similarity >= threshold, deduplicated,
 * best first, at most 50.
 */
export async function nearDuplicatePairs(db: Queryable, model: string, threshold: number): Promise<NearDuplicatePair[]> {
  const result = await db.query(
    `with recent as (
       select emb.hermes_object_id as id, emb.embedding
       from life_embeddings emb
       join life_events e on e.id = emb.hermes_object_id
       where emb.hermes_object_type = 'event' and emb.embedding_model = $1 and emb.chunk_index = 0
         and e.archived_at is null and ${headsOnlyPredicate("e")}
       order by e.created_at desc
       limit 200
     )
     select r.id as a_id, ea.title as a_title, n.id as b_id, eb.title as b_title, n.similarity
     from recent r
     join life_events ea on ea.id = r.id
     cross join lateral (
       select o.hermes_object_id as id, (1 - (o.embedding <=> r.embedding))::double precision as similarity
       from life_embeddings o
       where o.hermes_object_type = 'event' and o.embedding_model = $1 and o.hermes_object_id <> r.id
       order by o.embedding <=> r.embedding
       limit 5
     ) n
     join life_events eb on eb.id = n.id
     where n.similarity >= $2 and eb.archived_at is null and ${headsOnlyPredicate("eb")}
     order by n.similarity desc`,
    [model, threshold]
  );
  const pairs = new Map<string, NearDuplicatePair>();
  for (const row of result.rows as Array<Record<string, unknown>>) {
    const a = { id: String(row.a_id), title: String(row.a_title) };
    const b = { id: String(row.b_id), title: String(row.b_title) };
    const key = [a.id, b.id].sort().join("\u0000");
    const similarity = Math.round(Number(row.similarity) * 10_000) / 10_000;
    const existing = pairs.get(key);
    if (!existing || existing.similarity < similarity) pairs.set(key, { a, b, similarity });
  }
  return [...pairs.values()].sort((x, y) => y.similarity - x.similarity).slice(0, DUPLICATES_REPORT_CAP);
}

/** GET /api/v1/admin/duplicates: content-hash groups plus embedding near-duplicate pairs. */
export async function duplicatesReport(
  db: Queryable,
  config: Pick<AppConfig, "embeddingProvider" | "embeddingModel" | "dedupSimilarityThreshold">
): Promise<{ groups: DuplicateGroup[]; nearDuplicates: NearDuplicatePair[]; threshold: number; semantic: boolean }> {
  const groups = await new LifeArchiveRepository().findDuplicateGroups({ limit: DUPLICATES_REPORT_CAP }, db);
  const semantic = config.embeddingProvider !== "disabled";
  const nearDuplicates = semantic
    ? await nearDuplicatePairs(db, configuredEmbeddingModel(config), config.dedupSimilarityThreshold)
    : [];
  return { groups, nearDuplicates, threshold: config.dedupSimilarityThreshold, semantic };
}

// ---------------------------------------------------------------------------------------------
// Merge duplicate entities

export type EntityMergeResult = { intoId: string; merged: Array<{ fromId: string; name: string; aliasAdded: boolean }> };

/**
 * Merges entities into one canonical entity (append-only life_entity_merges rows,
 * created_by = actor). `intoId` is resolved to its canonical id first. A from id that is unknown
 * (404), already merged (409), equal to the target or would create a cycle (409) is refused.
 * Each from name becomes an alias of the canonical entity.
 */
export async function mergeEntities(
  db: Queryable,
  input: { intoId: string; fromIds: readonly string[] },
  who: ActionActor
): Promise<EntityMergeResult> {
  const fromIds = [...new Set(input.fromIds)];
  if (fromIds.length !== input.fromIds.length) throw new ArchiveValidationError("fromIds must be distinct.");
  const repo = new EntityRepository();
  const intoRow = (await db.query(`select id, name from life_entities where id = $1`, [input.intoId])).rows[0];
  if (!intoRow) throw new ArchiveNotFoundError(`No entity with id ${input.intoId.slice(0, 200)}.`);
  const canonicalInto = (await repo.canonicalIds(db, [input.intoId])).get(input.intoId) ?? input.intoId;
  const canonicalRow = (await db.query(`select id, name from life_entities where id = $1`, [canonicalInto])).rows[0] as Record<string, unknown>;
  const canonicalName = String(canonicalRow?.name ?? intoRow.name);
  const merged: EntityMergeResult["merged"] = [];
  for (const fromId of fromIds) {
    const row = (await db.query(`select id, name from life_entities where id = $1`, [fromId])).rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new ArchiveNotFoundError(`No entity with id ${fromId.slice(0, 200)}.`);
    const already = await db.query(`select into_entity_id from life_entity_merges where from_entity_id = $1`, [fromId]);
    if (already.rows[0]) {
      throw new ArchiveConflictError(`Entity ${fromId} was already merged into ${String(already.rows[0].into_entity_id)}.`);
    }
    if (fromId === canonicalInto) throw new ArchiveConflictError(`Entity ${fromId} is the merge target itself.`);
    const family = await repo.expandMerged(db, [fromId]);
    if (family.includes(canonicalInto) || family.includes(input.intoId)) {
      throw new ArchiveConflictError(`Merging ${fromId} into ${canonicalInto} would create a cycle (${canonicalInto} is already merged into ${fromId}).`);
    }
    await db.query(
      `insert into life_entity_merges (from_entity_id, into_entity_id, created_by) values ($1, $2, $3)`,
      [fromId, canonicalInto, who.actor.slice(0, 200)]
    );
    const name = String(row.name);
    let aliasAdded = false;
    if (name.trim().toLowerCase() !== canonicalName.trim().toLowerCase()) {
      const alias = await db.query(
        `insert into life_entity_aliases (id, entity_id, alias) values ($1, $2, $3)
         on conflict (entity_id, alias_key) do nothing`,
        [`life_ent_alias_${randomUUID().replaceAll("-", "")}`, canonicalInto, name.slice(0, 200)]
      );
      aliasAdded = (alias.rowCount ?? 0) > 0;
    }
    merged.push({ fromId, name, aliasAdded });
  }
  return { intoId: canonicalInto, merged };
}

// ---------------------------------------------------------------------------------------------
// Core memory

/**
 * Appends a NEW row that copies history row `toId` (one-click revert; append-only). A slot row
 * must belong to that slot and a snapshot row to that project (404 otherwise).
 */
export async function revertCoreMemory(
  db: Queryable,
  input: AdminCoreRevertInput,
  who: ActionActor
): Promise<{ scope: "profile"; written: CoreMemoryEntry; revertedTo: string } | { scope: "project"; written: ProjectSnapshot; revertedTo: string }> {
  const repo = new CoreMemoryRepository();
  const auth = authStamp(who.ctx);
  const createdByProfile = dashboardProfile(who.actor);
  if ("slot" in input) {
    const row = (await db.query(`select id, slot, content from life_core_memory where id = $1 and slot = $2`, [input.toId, input.slot])).rows[0];
    if (!row) throw new ArchiveNotFoundError(`No ${input.slot} history row with id ${input.toId.slice(0, 200)}.`);
    const written = await repo.setSlot(db, input.slot, String(row.content ?? ""), { createdByProfile, auth });
    return { scope: "profile", written, revertedTo: input.toId };
  }
  const row = (
    await db.query(
      `select id, project_key, title, summary, status, metadata from life_project_snapshots where id = $1 and project_key = $2`,
      [input.toId, projectKey(input.project)]
    )
  ).rows[0] as Record<string, unknown> | undefined;
  if (!row) throw new ArchiveNotFoundError(`No snapshot of ${input.project.slice(0, 200)} with id ${input.toId.slice(0, 200)}.`);
  const metadata = asRecord(row.metadata);
  const status = String(row.status);
  const written = await repo.saveSnapshot(db, {
    project: typeof metadata.project === "string" && metadata.project.trim() ? metadata.project : input.project,
    summary: String(row.summary ?? ""),
    title: String(row.title),
    status: (snapshotStatusSchemaValues as readonly string[]).includes(status) ? (status as (typeof snapshotStatusSchemaValues)[number]) : undefined,
    createdByProfile,
    auth
  });
  return { scope: "project", written, revertedTo: input.toId };
}

// ---------------------------------------------------------------------------------------------
// Audit log listing

export type AuditLogRow = {
  id: string;
  actor: string;
  action: string;
  targetType: string | null;
  targetId: string | null;
  requestId: string | null;
  input: unknown;
  output: unknown;
  createdAt: Date;
};

const auditCursorSchema = z.object({ createdAt: z.string().min(1).max(100), id: z.string().min(1).max(200) });

/** life_audit_log newest first (keyset on created_at, id), optionally of one action / target. */
export async function listAuditLog(
  db: Queryable,
  input: z.infer<typeof adminAuditLogQuerySchema>
): Promise<{ entries: AuditLogRow[]; nextCursor: string | null }> {
  const params: unknown[] = [];
  const where: string[] = [];
  if (input.action) {
    params.push(input.action);
    where.push(`action = $${params.length}`);
  }
  if (input.target_id) {
    params.push(input.target_id);
    where.push(`target_id = $${params.length}`);
  }
  if (input.cursor) {
    let cursor: z.infer<typeof auditCursorSchema>;
    try {
      cursor = auditCursorSchema.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")));
    } catch {
      throw new ArchiveValidationError("Invalid cursor.");
    }
    params.push(cursor.createdAt, cursor.id);
    where.push(`(created_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`);
  }
  params.push(input.limit + 1);
  const result = await db.query(
    `select id, profile, action, target_type, target_id, request_id, input, output, created_at,
            to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_ts
     from life_audit_log
     ${where.length > 0 ? `where ${where.join(" and ")}` : ""}
     order by created_at desc, id desc
     limit $${params.length}`,
    params
  );
  const rows = result.rows as Array<Record<string, unknown>>;
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > input.limit && last
      ? Buffer.from(JSON.stringify({ createdAt: String(last.cursor_ts), id: String(last.id) }), "utf8").toString("base64url")
      : null;
  return {
    entries: page.map((row) => ({
      id: String(row.id),
      actor: String(row.profile),
      action: String(row.action),
      targetType: row.target_type == null ? null : String(row.target_type),
      targetId: row.target_id == null ? null : String(row.target_id),
      requestId: row.request_id == null ? null : String(row.request_id),
      input: row.input ?? {},
      output: row.output ?? {},
      createdAt: asDate(row.created_at)
    })),
    nextCursor
  };
}
