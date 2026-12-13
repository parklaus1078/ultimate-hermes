import { loadConfig } from "../config/env.js";
import { saveCheckpoint as saveCheckpointRecord } from "./checkpoints.js";
import { authStamp, isAdmin, type ToolContext } from "./context.js";
import { query, withTransaction } from "../db/client.js";
import { buildContextPack } from "./contextPack.js";
import { redactSecrets } from "./redact.js";
import { assertCoreMemoryWriteAllowed, CoreMemoryRepository, loadCoreMemoryState } from "./coreMemory.js";
import type { Queryable } from "./db-types.js";
import { addSemanticQuery, embedEvent, precomputeEventEmbedding, type EmbedEventStatus } from "./embeddingPipeline.js";
import { EntityRepository, resolveEntityFilter, type EntityFilter } from "./entities.js";
import { ArchiveValidationError } from "./errors.js";
import { captureEdgeInputs, captureTextFields, DETAIL_HINT, LifeArchiveRepository, type PossibleDuplicate, type RecallOptions } from "./lifeArchive.js";
import {
  coreMemorySchema,
  normalizeArgs,
  ENTITY_CONTEXT_DEFAULT_LIMIT,
  parseCaptureArgs,
  parseEntityContextArgs,
  parseGetEventArgs,
  parseSaveCheckpointArgs,
  parseUpdateCoreMemoryArgs,
  readAliases
} from "./schemas.js";

export type { SemanticRecallStatus } from "./embeddingPipeline.js";

export type ToolResult = Record<string, unknown> | string;

function asObject(args: unknown): Record<string, unknown> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return {};
  return args as Record<string, unknown>;
}

/** Read-tool arguments with aliases (include_history, session_id) folded into canonical keys. */
function readArgs(args: unknown): Record<string, unknown> {
  return normalizeArgs(asObject(args), readAliases);
}

/** Boolean argument: MCP sends booleans, REST query strings send "true"/"false"/"1"/"0". */
function boolArg(args: Record<string, unknown>, name: string): boolean {
  const value = args[name];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") return ["true", "1", "yes"].includes(value.trim().toLowerCase());
  return false;
}

function stringArg(args: Record<string, unknown>, name: string, fallback?: string): string {
  const value = args[name];
  if (typeof value === "string" && value.trim().length > 0) return value.trim();
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing required string argument: ${name}`);
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function intArg(args: Record<string, unknown>, name: string, fallback: number, max = 100): number {
  const raw = args[name];
  const parsed = typeof raw === "number" ? raw : typeof raw === "string" ? Number.parseInt(raw, 10) : fallback;
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(Math.floor(parsed), max);
}

function recallOptions(args: Record<string, unknown>, fallbackLimit: number, maxLimit: number, tool: string): RecallOptions {
  return {
    tool,
    limit: intArg(args, "limit", fallbackLimit, maxLimit),
    eventType: optionalString(args, "type"),
    sensitivity: optionalString(args, "sensitivity"),
    project: optionalString(args, "project"),
    sessionId: optionalString(args, "sessionId"),
    includeHistory: boolArg(args, "include_history")
  };
}

const pool: Queryable = { query: (text, params) => query(text, params) };

/** Validated `entity` filter argument (1..200 characters after trim), or undefined. */
function entityArg(args: Record<string, unknown>): string | undefined {
  const value = args.entity;
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !value.trim() || value.trim().length > 200) {
    throw new ArchiveValidationError("entity must be a name or alias of 1-200 characters.");
  }
  return value.trim();
}

/**
 * Resolves the `entity` filter of recall_events / timeline / context_pack into
 * RecallOptions.entityIds (canonical + merged ids). Returns undefined without a filter.
 */
export async function applyEntityFilter(
  args: Record<string, unknown>,
  options: RecallOptions
): Promise<{ filter: EntityFilter; options: RecallOptions } | undefined> {
  const name = entityArg(args);
  if (!name) return undefined;
  const filter = await resolveEntityFilter(pool, name);
  return { filter, options: { ...options, entityIds: filter.entityIds, entityName: name } };
}

/** Response fields describing the entity filter (only when one was given). */
function entityFilterFields(entity: { filter: EntityFilter } | undefined): Record<string, unknown> {
  if (!entity) return {};
  return { entityResolved: entity.filter.resolved, entityMatches: entity.filter.entities };
}

function requireWritesEnabled(): void {
  if (!loadConfig().allowRemoteWrites) {
    throw new Error("Remote writes are disabled. Set HERMES_ALLOW_REMOTE_WRITES=true to enable append-only capture tools.");
  }
}

export async function recentEvents(argsInput: unknown = {}, _ctx?: ToolContext): Promise<ToolResult> {
  const args = readArgs(argsInput);
  return {
    sourceTable: "life_events",
    events: await new LifeArchiveRepository().recent(intArg(args, "limit", 25, 100), { includeHistory: boolArg(args, "include_history") }),
    detail: DETAIL_HINT
  };
}

export async function recallEvents(argsInput: unknown, _ctx?: ToolContext): Promise<ToolResult> {
  const args = readArgs(argsInput);
  const queryText = stringArg(args, "query");
  const base = recallOptions(args, 10, 50, "recall_events");
  const entity = await applyEntityFilter(args, base);
  if (entity && !entity.filter.resolved) {
    // Unknown entity: no results (nothing is recalled or logged).
    return { sourceTable: "life_events", query: queryText, semanticRecall: "skipped", ...entityFilterFields(entity), results: [], detail: DETAIL_HINT };
  }
  const semantic = await addSemanticQuery(queryText, entity?.options ?? base);
  return {
    sourceTable: "life_events",
    query: queryText,
    semanticRecall: semantic.status,
    ...entityFilterFields(entity),
    results: await new LifeArchiveRepository().recall(queryText, semantic.options),
    detail: DETAIL_HINT
  };
}

export async function timeline(argsInput: unknown, _ctx?: ToolContext): Promise<ToolResult> {
  const args = readArgs(argsInput);
  const topic = stringArg(args, "topic");
  const base = recallOptions(args, 100, 250, "timeline");
  const entity = await applyEntityFilter(args, base);
  if (entity && !entity.filter.resolved) {
    return { sourceTable: "life_events", topic, semanticRecall: "skipped", ...entityFilterFields(entity), events: [], detail: DETAIL_HINT };
  }
  const semantic = await addSemanticQuery(topic, entity?.options ?? base);
  return {
    sourceTable: "life_events",
    topic,
    semanticRecall: semantic.status,
    ...entityFilterFields(entity),
    events: await new LifeArchiveRepository().timeline(topic, semantic.options),
    detail: DETAIL_HINT
  };
}

/** Most embedding near-duplicates a capture reports. */
export const NEAR_DUPLICATE_LIMIT = 3;

export async function captureEvent(argsInput: unknown, ctx?: ToolContext): Promise<ToolResult> {
  requireWritesEnabled();
  // Credentials never reach the archive (or the embedding provider): title, summary and body pass
  // through the same redaction as hook checkpoints before hashing and insert.
  const parsed = parseCaptureArgs(argsInput);
  let redacted = false;
  const scrub = <T extends string | undefined>(value: T): T => {
    if (!value) return value;
    const result = redactSecrets(value);
    redacted ||= result.redacted;
    return result.text as T;
  };
  const input = { ...parsed, title: scrub(parsed.title), summary: scrub(parsed.summary), body: scrub(parsed.body) };
  const repo = new LifeArchiveRepository();
  // Chunk vectors are computed BEFORE (and outside) the capture transaction: they feed the
  // near-duplicate check and are stored afterwards without a second provider call.
  // A supersede keeps the predecessor's stricter sensitivity: precompute with the effective one so
  // a legal_sensitive successor's text is never sent to the provider. When the lookup fails nothing
  // is precomputed; embedEvent then works from the stored event.
  const supersedesTarget = captureEdgeInputs(input).supersedes;
  const effectiveSensitivity = supersedesTarget
    ? await repo.stricterSensitivity(input.sensitivity, supersedesTarget).catch(() => null)
    : input.sensitivity;
  const precomputed = effectiveSensitivity
    ? await precomputeEventEmbedding({ ...captureTextFields(input), sensitivity: effectiveSensitivity })
    : null;
  const result = await repo.capture(input, ctx);
  const { event, edges, entities, deduplicated, sensitivityUpgradedFrom, sensitivityInheritedFrom } = result;
  const possibleDuplicates: PossibleDuplicate[] = [...result.possibleDuplicates];
  let embedding: EmbedEventStatus | "unchanged" = "unchanged";
  if (!deduplicated) {
    const vector = precomputed?.vectors?.[0];
    if (vector) {
      const exclude = new Set([event.id, ...edges.filter((edge) => edge.relation === "supersedes").map((edge) => edge.toId)]);
      try {
        const near = await repo.nearestEvents(vector, precomputed!.model, {
          limit: NEAR_DUPLICATE_LIMIT,
          minSimilarity: loadConfig().dedupSimilarityThreshold,
          excludeIds: [...exclude]
        });
        for (const item of near) {
          if (exclude.has(item.id) || possibleDuplicates.some((known) => known.id === item.id)) continue;
          possibleDuplicates.push({ id: item.id, title: item.title, similarity: item.similarity, reason: "embedding" });
        }
      } catch (error) {
        console.warn(JSON.stringify({ event: "near_duplicate_check_failed", error: error instanceof Error ? error.name : "unknown" }));
      }
    }
    // Embedding runs after and outside the capture transaction.
    embedding = await embedEvent(repo, event, precomputed ?? undefined, { interactive: true });
  }

  return {
    sourceTable: "life_events",
    event,
    edges,
    entities,
    embedding,
    deduplicated,
    possibleDuplicates,
    ...(sensitivityUpgradedFrom ? { sensitivityUpgradedFrom } : {}),
    ...(sensitivityInheritedFrom ? { sensitivityInheritedFrom } : {}),
    ...(redacted ? { redacted: true } : {}),
    ...(deduplicated === "idempotency_key"
      ? { originalId: result.originalId, supersededBy: result.supersededBy ?? null, archived: result.archived ?? false }
      : {})
  };
}

export async function saveCheckpoint(argsInput: unknown, ctx?: ToolContext): Promise<ToolResult> {
  requireWritesEnabled();
  const input = parseSaveCheckpointArgs(argsInput);
  const result = await saveCheckpointRecord(input, ctx, { trigger: "mcp" });
  // Embedding runs after and outside the checkpoint transaction.
  const embedding: EmbedEventStatus = await embedEvent(new LifeArchiveRepository(), result.event, undefined, { interactive: true });
  return {
    sourceTable: "life_events",
    event: result.event,
    edges: result.edges,
    entities: result.entities,
    supersededCheckpointId: result.supersededCheckpointId,
    previousCheckpointId: result.previousCheckpointId,
    embedding
  };
}

/** link_source sha256: optional, trimmed and lower-cased, must be 64 hex characters. */
export function sha256Arg(value: unknown): string | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value.trim().toLowerCase())) {
    throw new ArchiveValidationError("sha256 must be 64 hexadecimal characters.");
  }
  return value.trim().toLowerCase();
}

export async function linkSource(argsInput: unknown, ctx?: ToolContext): Promise<ToolResult> {
  requireWritesEnabled();
  const args = asObject(argsInput);
  const metadata = typeof args.metadata === "object" && args.metadata !== null && !Array.isArray(args.metadata)
    ? args.metadata as Record<string, unknown>
    : undefined;
  const source = await new LifeArchiveRepository().linkSource({
    eventId: stringArg(args, "event_id"),
    kind: stringArg(args, "kind"),
    sourceUri: stringArg(args, "source_uri"),
    externalId: optionalString(args, "external_id"),
    sha256: sha256Arg(args.sha256),
    metadata
  }, { admin: isAdmin(ctx) });
  return { sourceTable: "life_sources", source };
}

export async function projectStatus(argsInput: unknown, _ctx?: ToolContext): Promise<ToolResult> {
  const args = readArgs(argsInput);
  const project = stringArg(args, "project");
  const status = await new LifeArchiveRepository().projectStatus(project, intArg(args, "limit", 20, 100), {
    sessionId: optionalString(args, "sessionId"),
    tool: "project_status",
    includeHistory: boolArg(args, "include_history")
  });
  return {
    sourceTable: "life_events",
    ...status,
    // The project's latest core-memory snapshot (any status), or null.
    snapshot: await new CoreMemoryRepository().getSnapshot(project),
    detail: DETAIL_HINT
  };
}

/**
 * get_event: one event by id with its body, sources, edges or version history (include).
 * Works for superseded versions; archived events are metadata-only unless the caller is admin.
 */
export async function getEvent(argsInput: unknown, ctx?: ToolContext): Promise<ToolResult> {
  const args = parseGetEventArgs(argsInput);
  return new LifeArchiveRepository().getEvent(args.id, args.include ?? undefined, ctx, undefined, { maxChars: args.maxChars });
}

/** core_memory: the always-loaded profile, active project snapshots and their markdown rendering. */
export async function coreMemory(argsInput: unknown = {}, _ctx?: ToolContext): Promise<ToolResult> {
  const args = coreMemorySchema.parse(asObject(argsInput));
  return loadCoreMemoryState(new CoreMemoryRepository(), args.project || undefined);
}

/**
 * update_core_memory: appends a profile slot row (scope profile) or a project snapshot (scope
 * project), subject to LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES. Returns the new core memory state.
 */
export async function updateCoreMemory(argsInput: unknown, ctx?: ToolContext): Promise<ToolResult> {
  requireWritesEnabled();
  const input = parseUpdateCoreMemoryArgs(argsInput);
  assertCoreMemoryWriteAllowed(input.scope, loadConfig().coreMemoryMcpWrites);
  const repo = new CoreMemoryRepository();
  const auth = authStamp(ctx);
  if (input.scope === "profile") {
    const entry = await withTransaction((db) =>
      repo.setSlot(db, input.slot!, input.content, { createdByProfile: input.createdByProfile, auth })
    );
    return { scope: "profile", written: entry, ...(await stateAfterWrite(repo)) };
  }
  const snapshot = await withTransaction((db) =>
    repo.saveSnapshot(db, {
      project: input.project!,
      summary: input.content,
      title: input.title,
      status: input.status,
      createdByProfile: input.createdByProfile,
      auth
    })
  );
  return { scope: "project", written: snapshot, ...(await stateAfterWrite(repo, input.project)) };
}

/**
 * The state shown after a committed core-memory write. A failed reload must not turn the
 * committed write into an error (the client would retry and append a duplicate row).
 */
async function stateAfterWrite(repo: CoreMemoryRepository, project?: string): Promise<Record<string, unknown>> {
  try {
    return { ...(await loadCoreMemoryState(repo, project)) };
  } catch (error) {
    console.warn(JSON.stringify({ event: "core_memory_reload_failed", error: error instanceof Error ? error.name : "unknown" }));
    return { stateUnavailable: true };
  }
}

/**
 * entity_context: everything connected to one entity. The name (or alias) is resolved to the
 * canonical entity (merge redirects followed); its events (heads only unless include_history)
 * and related entities include everything linked to the entities merged into it. Unknown name:
 * entity null plus close-name candidates.
 */
export async function entityContext(argsInput: unknown, _ctx?: ToolContext): Promise<ToolResult> {
  const args = parseEntityContextArgs(argsInput);
  const repo = new EntityRepository();
  const resolution = await repo.resolve(pool, { name: args.name, type: args.type ?? null });
  if (!resolution.entity) {
    return {
      sourceTable: "life_entities",
      name: args.name,
      entity: null,
      candidates: await repo.candidates(pool, args.name, { type: args.type ?? null, limit: 5 }),
      events: [],
      relatedEntities: [],
      detail: "No entity with this name or alias. candidates lists close names; call entity_context again with one of them."
    };
  }
  const entity = await repo.getEntity(pool, resolution.entity.id);
  const ids = await repo.expandMerged(pool, [resolution.entity.id]);
  const includeHistory = args.include_history === true;
  return {
    sourceTable: "life_entities",
    name: args.name,
    matchedBy: resolution.matchedBy,
    entity,
    candidates: resolution.ambiguousWith,
    events: await repo.eventsForEntity(pool, ids, { limit: args.limit ?? ENTITY_CONTEXT_DEFAULT_LIMIT, includeHistory }),
    relatedEntities: await repo.relatedEntities(pool, ids, { limit: 10 }),
    detail: DETAIL_HINT
  };
}

export async function memoryStatus(_args?: unknown, _ctx?: ToolContext): Promise<ToolResult> {
  return new LifeArchiveRepository().memoryStatus();
}

/** context_pack: the token-budgeted, layered Markdown pack (src/remote/contextPack.ts). */
export async function contextPack(argsInput: unknown, ctx?: ToolContext): Promise<ToolResult> {
  return buildContextPack(argsInput, ctx);
}

export type RemoteToolHandler = (args: unknown, ctx?: ToolContext) => Promise<ToolResult>;

export const remoteTools = {
  recent_events: recentEvents,
  recall_events: recallEvents,
  timeline,
  context_pack: contextPack,
  project_status: projectStatus,
  get_event: getEvent,
  entity_context: entityContext,
  memory_status: memoryStatus,
  core_memory: coreMemory,
  capture_event: captureEvent,
  link_source: linkSource,
  save_checkpoint: saveCheckpoint,
  update_core_memory: updateCoreMemory
} satisfies Record<string, RemoteToolHandler>;

export type RemoteToolName = keyof typeof remoteTools;

export async function callRemoteTool(name: string, args: unknown, ctx?: ToolContext): Promise<ToolResult> {
  const tool: RemoteToolHandler | undefined = Object.hasOwn(remoteTools, name) ? remoteTools[name as RemoteToolName] : undefined;
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  return tool(args, ctx);
}
