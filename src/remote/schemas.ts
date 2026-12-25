// Single source of the MCP input shapes and of the validation the shared tool handlers run
// (REST routes call the same handlers, so the handlers validate again).
import { z, ZodDefault, type ZodRawShape, type ZodTypeAny } from "zod";
import { ArchiveValidationError } from "./errors.js";

export const eventTypeValues = [
  "project",
  "ticket",
  "document",
  "decision",
  "incident",
  "legal",
  "career",
  "purchase",
  "research",
  "communication",
  "system",
  "source",
  "project_update",
  "event",
  "checkpoint"
] as const;
export type EventType = (typeof eventTypeValues)[number];

export const sensitivityValues = ["public", "personal", "confidential", "legal_sensitive"] as const;
export type Sensitivity = (typeof sensitivityValues)[number];

/** public 0 < personal 1 < confidential 2 < legal_sensitive 3 (most restrictive wins). */
export const sensitivityRank: Record<Sensitivity, number> = {
  public: 0,
  personal: 1,
  confidential: 2,
  legal_sensitive: 3
};

export const confidenceValues = ["human_confirmed", "imported", "agent_inferred"] as const;
export type Confidence = (typeof confidenceValues)[number];

/**
 * Edge relations. Direction: from = newer / subject event, to = target.
 * `supersedes`: from = new version, to = old version.
 */
export const edgeRelationValues = [
  "supersedes",
  "relates_to",
  "part_of",
  "follows",
  "blocks",
  "caused_by",
  "references",
  "touches",
  "duplicate_of",
  "derived_from"
] as const;
export type EdgeRelation = (typeof edgeRelationValues)[number];

export type AliasMap = Readonly<Record<string, string>>;

/**
 * The MCP SDK strips keys that the zod shape does not declare, so every twin spelling must be
 * declared. Adds each alias as an optional copy of the canonical schema (without its default)
 * described as "Alias of <canonical>". A canonical key that has a default loses it in the MCP
 * shape (it stays optional with its description): otherwise the SDK fills in the default before
 * the handler runs and normalizeArgs ("canonical wins") would ignore a value sent under the
 * alias. The handler's own schema (z.object(base shape)) still applies the default.
 */
export function withAliases<T extends ZodRawShape>(shape: T, aliases: AliasMap): T & Record<string, ZodTypeAny> {
  const extended: Record<string, ZodTypeAny> = { ...shape };
  for (const [canonical, alias] of Object.entries(aliases)) {
    const schema = shape[canonical];
    if (!schema) throw new Error(`withAliases: unknown canonical key ${canonical}`);
    const base = schema instanceof ZodDefault ? (schema.removeDefault() as ZodTypeAny) : schema;
    if (schema instanceof ZodDefault) {
      const canonicalSchema = base.optional();
      extended[canonical] = schema.description ? canonicalSchema.describe(schema.description) : canonicalSchema;
    }
    extended[alias] = base.optional().describe(`Alias of ${canonical}`);
  }
  return extended as T & Record<string, ZodTypeAny>;
}

/** Folds alias keys into their canonical key (the canonical key wins) and drops the aliases. */
export function normalizeArgs(args: unknown, aliases: AliasMap): Record<string, unknown> {
  const input = args && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
  const out: Record<string, unknown> = { ...input };
  for (const [canonical, alias] of Object.entries(aliases)) {
    if (!(alias in out)) continue;
    if (out[canonical] === undefined && out[alias] !== undefined) out[canonical] = out[alias];
    delete out[alias];
  }
  return out;
}

export const relatesToItemSchema = z.object({
  id: z.string().trim().min(1).max(200).describe("Target event id."),
  relation: z.enum(edgeRelationValues).default("relates_to").describe("Edge relation, default relates_to."),
  metadata: z.record(z.unknown()).optional()
});
export type RelatesToItem = z.infer<typeof relatesToItemSchema>;

/** Entity types (life_entities_type_check in migration 0012). */
export const entityTypeValues = ["person", "project", "organization", "tool", "concept"] as const;
export type LifeEntityType = (typeof entityTypeValues)[number];

/** Entity relation names: lower-case, machine-like (default 'related'; projects use 'project'). */
export const ENTITY_RELATION_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

/**
 * One `entities` item of capture_event. `type` is optional (an existing entity is resolved by
 * name or alias first; a new one defaults to 'concept'); it is trimmed and lower-cased before
 * validation, so "Person" is accepted.
 */
export const entityInputSchema = z.object({
  name: z.string().trim().min(1).max(200).describe("Entity name, e.g. a person, project, organization, tool or concept."),
  type: z.preprocess(
    (value) => (typeof value === "string" ? value.trim().toLowerCase() : value),
    z.enum(entityTypeValues).optional()
  ).describe("person | project | organization | tool | concept. Optional: an existing entity is matched by name or alias; new ones default to concept."),
  aliases: z.array(z.string().trim().min(1).max(200)).max(10).optional().describe("Other names of the entity (stored once, used for resolution)."),
  relation: z.string().regex(ENTITY_RELATION_PATTERN).optional().describe("How the event relates to the entity, default related.")
});
export type EntityInput = z.infer<typeof entityInputSchema>;

/** What capture_event does with identical content inside the dedupe window. */
export const onDuplicateValues = ["return_existing", "allow"] as const;
export type OnDuplicate = (typeof onDuplicateValues)[number];

const captureEventBaseShape = {
  type: z.enum(eventTypeValues).default("event"),
  sensitivity: z.enum(sensitivityValues).default("personal"),
  title: z.string().trim().min(1).max(500),
  summary: z.string().max(4_000).optional(),
  body: z.string().max(20_000).optional(),
  confidence: z.enum(confidenceValues).default("agent_inferred"),
  occurredAt: z.string().datetime({ offset: true }).optional(),
  createdByProfile: z.string().max(200).optional().describe("Display label of the writing agent (not authenticated)."),
  sessionId: z.string().max(500).optional(),
  platform: z.string().max(100).optional(),
  sourceKind: z.string().max(100).optional(),
  project: z.string().max(500).optional(),
  metadata: z.record(z.unknown()).optional(),
  relates_to: z
    .array(relatesToItemSchema)
    .max(20)
    .optional()
    .describe("Edges created with the event: [{id, relation}] where this new event is the source (from) and id the target."),
  supersedes: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe("Id of the event this one replaces (a corrected or updated version). The old event stays; recall then returns only the newest version."),
  entities: z
    .array(entityInputSchema)
    .max(20)
    .optional()
    .describe("Entities the event is about: [{name, type?, aliases?, relation?}]. Resolved on the server by name or alias (merged entities follow their redirect); unknown names create a new entity. project is linked automatically."),
  idempotencyKey: z
    .string()
    .min(8)
    .max(200)
    .regex(/^[\x21-\x7e]+$/, "idempotencyKey must be 8-200 printable ASCII characters without spaces")
    .optional()
    .describe("Retry key (8-200 printable ASCII characters, e.g. a UUID). A capture with a key that was already used returns the first event (or the current head of its chain) instead of writing a second one."),
  onDuplicate: z
    .enum(onDuplicateValues)
    .default("return_existing")
    .describe("return_existing (default): identical content captured again within the dedupe window in the same project returns the existing event. allow: always write a new event.")
};

export const captureAliases = {
  relates_to: "relatesTo",
  occurredAt: "occurred_at",
  createdByProfile: "created_by_profile",
  sessionId: "session_id",
  sourceKind: "source_kind",
  idempotencyKey: "idempotency_key",
  onDuplicate: "on_duplicate"
} as const;

/** MCP input shape of capture_event (canonical keys plus declared aliases). */
export const captureEventShape = withAliases(captureEventBaseShape, captureAliases);
export const captureEventSchema = z.object(captureEventBaseShape);
export type ParsedCapture = z.infer<typeof captureEventSchema>;

function lowerEnumValue(value: unknown): unknown {
  return typeof value === "string" ? value.trim().toLowerCase() : value;
}

/** Folds aliases and validates capture arguments strictly (unknown type -> ZodError). */
export function parseCaptureArgs(args: unknown): ParsedCapture {
  const normalized = normalizeArgs(args, captureAliases);
  for (const key of ["type", "sensitivity", "confidence", "onDuplicate"] as const) {
    if (normalized[key] !== undefined) normalized[key] = lowerEnumValue(normalized[key]);
  }
  return captureEventSchema.parse(normalized);
}

export const includeHistoryAliases = { include_history: "includeHistory" } as const;

/** `include_history` (+ alias) for every read tool. */
export const includeHistoryShape = withAliases(
  {
    include_history: z
      .boolean()
      .optional()
      .describe("Also return superseded (older) versions; each event then carries supersededBy. Default: chain heads only.")
  },
  includeHistoryAliases
);

export const sessionIdAliases = { sessionId: "session_id" } as const;

export const sessionIdShape = withAliases(
  { sessionId: z.string().max(500).optional().describe("Optional calling-agent session identifier.") },
  sessionIdAliases
);

/** `entity` filter of recall_events, timeline and context_pack. */
const entityFilterSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .optional()
  .describe("Optional entity name or alias: only events linked to that entity (merged duplicates included). An unknown name returns no results and entityResolved false.");

/** Recall filters shared by recall_events, timeline and context_pack. */
export const recallFiltersShape = {
  type: z.string().optional().describe("Optional event type filter."),
  sensitivity: z.string().optional().describe("Optional sensitivity filter."),
  project: z.string().optional().describe("Optional project/workstream filter."),
  entity: entityFilterSchema,
  ...sessionIdShape,
  ...includeHistoryShape
};

/** All aliases accepted by the read tools. */
export const readAliases = { ...includeHistoryAliases, ...sessionIdAliases } as const;

/** Checkpoint list items (decisions, rejected approaches, open questions, next steps). */
const checkpointItems = z.array(z.string().trim().min(1).max(1_000)).max(30).optional();

const saveCheckpointBaseShape = {
  project: z.string().trim().min(1).max(200).describe("Project / workstream name (matched case-insensitively)."),
  goal: z.string().trim().min(1).max(2_000).describe("What this session is trying to achieve."),
  state: z.string().trim().min(1).max(6_000).describe("Where the work stands now: done, in progress, broken."),
  decisions: checkpointItems.describe("Decisions made in this session."),
  rejected: checkpointItems.describe("Approaches tried and rejected, each with the reason."),
  openQuestions: checkpointItems.describe("Unresolved questions."),
  nextSteps: checkpointItems.describe("Concrete next steps, most important first."),
  touched: z
    .array(z.string().trim().min(1).max(200))
    .max(30)
    .optional()
    .describe("Ids of existing events (tickets, documents, decisions) this session touched; linked with `touches` edges."),
  sessionId: z
    .string()
    .max(500)
    .optional()
    .describe("Calling-agent session id. A second checkpoint of the same session and project supersedes the first."),
  sensitivity: z.enum(sensitivityValues).default("personal"),
  platform: z.string().max(100).optional(),
  createdByProfile: z.string().max(200).optional().describe("Display label of the writing agent (not authenticated).")
};

export const saveCheckpointAliases = {
  openQuestions: "open_questions",
  nextSteps: "next_steps",
  sessionId: "session_id",
  createdByProfile: "created_by_profile"
} as const;

/** MCP input shape of save_checkpoint (canonical keys plus declared aliases). */
export const saveCheckpointShape = withAliases(saveCheckpointBaseShape, saveCheckpointAliases);
export const saveCheckpointSchema = z.object(saveCheckpointBaseShape);
export type SaveCheckpointInput = z.infer<typeof saveCheckpointSchema>;

/** Folds aliases and validates save_checkpoint arguments (sensitivity is lower-cased first). */
export function parseSaveCheckpointArgs(args: unknown): SaveCheckpointInput {
  const normalized = normalizeArgs(args, saveCheckpointAliases);
  if (normalized.sensitivity !== undefined) normalized.sensitivity = lowerEnumValue(normalized.sensitivity);
  return saveCheckpointSchema.parse(normalized);
}

/** Core memory slots and project snapshot statuses (mirrored in src/remote/coreMemory.ts). */
export const coreSlotValues = ["identity", "preferences", "active_projects", "notes"] as const;
export const snapshotStatusSchemaValues = ["active", "paused", "done", "archived"] as const;

/** MCP input shape of core_memory. */
export const coreMemoryShape = {
  project: z
    .string()
    .trim()
    .max(200)
    .optional()
    .describe("Optional project name: also return that project's latest snapshot, whatever its status.")
};
export const coreMemorySchema = z.object(coreMemoryShape);
export type CoreMemoryArgs = z.infer<typeof coreMemorySchema>;

const updateCoreMemoryBaseShape = {
  scope: z.enum(["profile", "project"]).describe("profile = one slot of the always-loaded profile; project = a project snapshot."),
  slot: z.enum(coreSlotValues).optional().describe("Profile slot (scope profile only)."),
  content: z
    .string()
    .max(4_000)
    .describe("New slot text (replaces the slot; empty clears it) or, for scope project, the project's current state summary."),
  project: z.string().trim().min(1).max(200).optional().describe("Project name (scope project only)."),
  title: z.string().trim().max(300).optional().describe("Snapshot title (scope project only); defaults to the previous title."),
  status: z.enum(snapshotStatusSchemaValues).optional().describe("Snapshot status (scope project only); defaults to the previous status, then active."),
  createdByProfile: z.string().max(200).optional().describe("Display label of the writing agent (not authenticated).")
};

export const updateCoreMemoryAliases = { createdByProfile: "created_by_profile" } as const;

/** MCP input shape of update_core_memory (canonical keys plus declared aliases). */
export const updateCoreMemoryShape = withAliases(updateCoreMemoryBaseShape, updateCoreMemoryAliases);
export const updateCoreMemorySchema = z.object(updateCoreMemoryBaseShape).superRefine((value, context) => {
  if (value.scope === "profile" && !value.slot) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["slot"], message: "scope profile requires slot." });
  }
  if (value.scope === "profile") {
    // Arguments of the other scope are refused rather than silently dropped.
    for (const key of ["project", "title", "status"] as const) {
      if (value[key] !== undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, path: [key], message: `${key} is only valid with scope project.` });
      }
    }
  }
  if (value.scope === "project" && value.slot !== undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["slot"], message: "slot is only valid with scope profile." });
  }
  if (value.scope === "project") {
    if (!value.project) context.addIssue({ code: z.ZodIssueCode.custom, path: ["project"], message: "scope project requires project." });
    if (!value.content.trim()) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["content"], message: "scope project requires a non-empty content." });
    }
  }
});
export type UpdateCoreMemoryInput = z.infer<typeof updateCoreMemorySchema>;

/** Folds aliases and validates update_core_memory arguments (scope and status are lower-cased first). */
export function parseUpdateCoreMemoryArgs(args: unknown): UpdateCoreMemoryInput {
  const normalized = normalizeArgs(args, updateCoreMemoryAliases);
  for (const key of ["scope", "slot", "status"] as const) {
    if (normalized[key] !== undefined) normalized[key] = lowerEnumValue(normalized[key]);
  }
  return updateCoreMemorySchema.parse(normalized);
}

/** What get_event can add to the summary fields. */
export const getEventIncludeValues = ["body", "sources", "edges", "history", "entities", "source_text"] as const;
export type GetEventInclude = (typeof getEventIncludeValues)[number];

/** MCP input shape of get_event. */
export const getEventShape = {
  id: z.string().trim().min(1).max(200).describe("Event id (life_evt_...), as returned by recall_events, timeline or context_pack."),
  include: z
    .array(z.enum(getEventIncludeValues))
    .max(getEventIncludeValues.length)
    .optional()
    .describe("What to add: body, sources, edges (incoming and outgoing), history (the version chain), entities (linked entities), source_text (extracted text of attached files). Default: body and sources."),
  maxChars: z
    .number()
    .int()
    .min(500)
    .max(50_000)
    .optional()
    .describe("source_text: characters returned per attached file, default 8000.")
};
export const getEventSchema = z.object(getEventShape);
/** MCP shape of get_event with the declared `max_chars` twin (folded in parseGetEventArgs). */
export const getEventMcpShape = withAliases(getEventShape, { maxChars: "max_chars" });
export type GetEventArgs = z.infer<typeof getEventSchema>;

/**
 * Validates get_event arguments. REST passes include as a comma-separated query string
 * (`?include=body,edges`) or a repeated parameter; both become an array first.
 */
export function parseGetEventArgs(args: unknown): GetEventArgs {
  const input = args && typeof args === "object" && !Array.isArray(args) ? { ...(args as Record<string, unknown>) } : {};
  const include = input.include;
  if (typeof include === "string") {
    input.include = include.split(",").map((item) => item.trim().toLowerCase()).filter(Boolean);
  } else if (Array.isArray(include)) {
    input.include = include.flatMap((item) => (typeof item === "string" ? item.split(",") : [item])).map((item) =>
      typeof item === "string" ? item.trim().toLowerCase() : item
    ).filter((item) => item !== "");
  }
  if (Array.isArray(input.include)) input.include = [...new Set(input.include)];
  if (input.maxChars === undefined && input.max_chars !== undefined) input.maxChars = input.max_chars;
  delete input.max_chars;
  // REST query strings carry maxChars as a string.
  if (typeof input.maxChars === "string" && /^\d+$/.test(input.maxChars.trim())) input.maxChars = Number(input.maxChars.trim());
  return getEventSchema.parse(input);
}

/** context_pack token budget: default, bounds. */
export const CONTEXT_PACK_DEFAULT_TOKEN_BUDGET = 4_000;
export const CONTEXT_PACK_MIN_TOKEN_BUDGET = 500;
export const CONTEXT_PACK_MAX_TOKEN_BUDGET = 20_000;

const contextPackBaseShape = {
  query: z.string().trim().min(1).max(1_000).describe("Topic, question or project to build the context for."),
  limit: z.number().int().positive().max(20).optional().describe("Maximum relevant records recalled, default 12."),
  tokenBudget: z
    .number()
    .int()
    .min(CONTEXT_PACK_MIN_TOKEN_BUDGET)
    .max(CONTEXT_PACK_MAX_TOKEN_BUDGET)
    .optional()
    .describe(`Approximate size of the pack in tokens, ${CONTEXT_PACK_MIN_TOKEN_BUDGET}-${CONTEXT_PACK_MAX_TOKEN_BUDGET}, default ${CONTEXT_PACK_DEFAULT_TOKEN_BUDGET}.`),
  type: z.string().max(100).optional().describe("Optional event type filter for the relevant records."),
  sensitivity: z.string().max(100).optional().describe("Optional sensitivity filter for the relevant records."),
  project: z
    .string()
    .trim()
    .max(500)
    .optional()
    .describe("Project / workstream. When absent it is inferred when at least half of the top hits share one project."),
  entity: entityFilterSchema,
  sessionId: z.string().max(500).optional().describe("Optional calling-agent session identifier."),
  include_history: z
    .boolean()
    .optional()
    .describe("Also return superseded (older) versions; each event then carries supersededBy. Default: chain heads only.")
};

export const contextPackAliases = {
  tokenBudget: "token_budget",
  sessionId: "session_id",
  include_history: "includeHistory"
} as const;

/** MCP input shape of context_pack (canonical keys plus declared aliases). */
export const contextPackShape = withAliases(contextPackBaseShape, contextPackAliases);
export const contextPackSchema = z.object(contextPackBaseShape);
export type ContextPackArgs = z.infer<typeof contextPackSchema>;

/** A number sent as a string (REST query / form values) becomes a number before validation. */
function numericString(value: unknown): unknown {
  return typeof value === "string" && /^\s*-?\d+\s*$/.test(value) ? Number.parseInt(value, 10) : value;
}

/** A boolean sent as "true"/"false"/"1"/"0" becomes a boolean before validation. */
function booleanString(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const lowered = value.trim().toLowerCase();
  if (["true", "1", "yes"].includes(lowered)) return true;
  if (["false", "0", "no", ""].includes(lowered)) return false;
  return value;
}

/** Folds aliases and validates context_pack arguments. */
export function parseContextPackArgs(args: unknown): ContextPackArgs {
  const normalized = normalizeArgs(args, contextPackAliases);
  for (const key of ["limit", "tokenBudget"] as const) {
    if (normalized[key] !== undefined) normalized[key] = numericString(normalized[key]);
  }
  if (normalized.include_history !== undefined) normalized.include_history = booleanString(normalized.include_history);
  return contextPackSchema.parse(normalized);
}

/** entity_context: default and maximum number of events. */
export const ENTITY_CONTEXT_DEFAULT_LIMIT = 20;
export const ENTITY_CONTEXT_MAX_LIMIT = 50;

const entityContextBaseShape = {
  name: z.string().trim().min(1).max(200).describe("Entity name or alias (case-insensitive)."),
  type: z.preprocess(
    (value) => (typeof value === "string" ? value.trim().toLowerCase() : value),
    z.enum(entityTypeValues).optional()
  ).describe("Optional entity type: person | project | organization | tool | concept."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(ENTITY_CONTEXT_MAX_LIMIT)
    .optional()
    .describe(`Maximum linked events, default ${ENTITY_CONTEXT_DEFAULT_LIMIT}.`),
  include_history: z
    .boolean()
    .optional()
    .describe("Also return superseded (older) versions; each event then carries supersededBy. Default: chain heads only.")
};

export const entityContextAliases = { include_history: "includeHistory" } as const;

/** MCP input shape of entity_context (canonical keys plus declared aliases). */
export const entityContextShape = withAliases(entityContextBaseShape, entityContextAliases);
export const entityContextSchema = z.object(entityContextBaseShape);
export type EntityContextArgs = z.infer<typeof entityContextSchema>;

/** Folds aliases and validates entity_context arguments (REST strings for limit / include_history are coerced). */
export function parseEntityContextArgs(args: unknown): EntityContextArgs {
  const normalized = normalizeArgs(args, entityContextAliases);
  if (normalized.limit !== undefined) normalized.limit = numericString(normalized.limit);
  if (normalized.include_history !== undefined) normalized.include_history = booleanString(normalized.include_history);
  return entityContextSchema.parse(normalized);
}

/** source_text characters per attached file returned by get_event when maxChars is not given. */
export const GET_EVENT_SOURCE_TEXT_DEFAULT_CHARS = 8_000;

/**
 * Metadata of POST /api/v1/uploads, sent ONLY in the X-Life-Archive-Upload-Meta header as
 * base64url(JSON) (<= 4096 bytes), so nothing sensitive ends up in the URL. Exactly one of
 * event_id (attach to an existing event) or title (create a new document event).
 */
export const uploadMetaSchema = z
  .object({
    mime: z.string().trim().min(1).max(100),
    filename: z.string().max(300).optional(),
    event_id: z.string().trim().min(1).max(200).optional(),
    title: z.string().trim().min(1).max(500).optional(),
    summary: z.string().max(4_000).optional(),
    project: z.string().max(500).optional(),
    sensitivity: z.preprocess(lowerEnumValue, z.enum(sensitivityValues).optional()),
    kind: z.string().trim().min(1).max(100).optional(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/, "sha256 must be 64 lower-case hex characters").optional()
  })
  .strict()
  .refine((value) => Boolean(value.event_id) !== Boolean(value.title), {
    message: "Give exactly one of event_id or title."
  });
export type UploadMeta = z.infer<typeof uploadMetaSchema>;

/** Largest accepted X-Life-Archive-Upload-Meta header (characters of base64url). */
export const UPLOAD_META_MAX_BYTES = 4_096;

/** Decodes and validates the X-Life-Archive-Upload-Meta header (base64url JSON). Throws UploadMetaError (400). */
export function parseUploadMeta(header: unknown): UploadMeta {
  if (typeof header !== "string" || !header.trim()) throw new UploadMetaError("Missing X-Life-Archive-Upload-Meta header.");
  const raw = header.trim();
  if (raw.length > UPLOAD_META_MAX_BYTES) throw new UploadMetaError("X-Life-Archive-Upload-Meta is larger than 4096 bytes.");
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(raw)) throw new UploadMetaError("X-Life-Archive-Upload-Meta must be base64url-encoded JSON.");
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    throw new UploadMetaError("X-Life-Archive-Upload-Meta must be base64url-encoded JSON.");
  }
  const parsed = uploadMetaSchema.safeParse(decoded);
  if (!parsed.success) {
    throw new UploadMetaError(`Invalid X-Life-Archive-Upload-Meta: ${parsed.error.issues.map((issue) => issue.message).join("; ").slice(0, 300)}`);
  }
  return parsed.data;
}

/** The upload metadata header is missing or invalid (400). */
export class UploadMetaError extends ArchiveValidationError {}

/** Encodes upload metadata for the X-Life-Archive-Upload-Meta header (CLI --via-api). */
export function encodeUploadMeta(meta: UploadMeta): string {
  return Buffer.from(JSON.stringify(meta), "utf8").toString("base64url");
}
