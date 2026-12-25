// Audit log (life_audit_log, migration 0015). Every audited action writes one append-only row:
// who (profile = actor), what (action), on what (target_type / target_id), which request, and a
// digest of the input and output. CONTENT RULE: audit rows never store archive text. auditDigest
// replaces every string longer than 64 characters, and every field named title / summary / body /
// content / text whatever its length, by { chars, sha256 }. Ids, enums, counts, field-name lists
// and options are stored verbatim; raw bytes never (only their length).
import { createHash, randomUUID } from "node:crypto";
import type express from "express";
import { withTransaction } from "../db/client.js";
import type { AuthenticatedClient } from "./auth0.js";
import { requestIdFromHeader } from "./context.js";
import type { Queryable } from "./db-types.js";

/** Strings longer than this are digested. */
export const AUDIT_MAX_VERBATIM_CHARS = 64;
/** Field names whose values are always digested, whatever their length. */
export const AUDIT_CONTENT_FIELDS: ReadonlySet<string> = new Set(["title", "summary", "body", "content", "text"]);
const AUDIT_MAX_DEPTH = 8;
const AUDIT_MAX_KEYS = 200;
const AUDIT_MAX_ITEMS = 500;

export type AuditDigest = { chars: number; sha256: string };

function digestString(value: string): AuditDigest {
  return { chars: [...value].length, sha256: createHash("sha256").update(value, "utf8").digest("hex") };
}

/** { chars, sha256 } of any value (strings as-is, everything else as JSON). Never keeps the value. */
export function digestAny(value: unknown): AuditDigest {
  if (typeof value === "string") return digestString(value);
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return digestString(text);
}

function isBytes(value: unknown): value is ArrayBufferView | ArrayBuffer {
  return value instanceof ArrayBuffer || ArrayBuffer.isView(value);
}

function walk(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (typeof value === "string") {
    // jsonb cannot hold NUL; such a string is digested like a long one.
    return value.length > AUDIT_MAX_VERBATIM_CHARS || value.includes("\u0000") ? digestString(value) : value;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (isBytes(value)) return { bytes: value.byteLength };
  if (depth >= AUDIT_MAX_DEPTH) return digestAny(value);
  if (Array.isArray(value)) {
    const items = value.slice(0, AUDIT_MAX_ITEMS).map((item) => walk(item, depth + 1));
    if (value.length > AUDIT_MAX_ITEMS) items.push({ omittedItems: value.length - AUDIT_MAX_ITEMS });
    return items;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    const entries = Object.entries(value as Record<string, unknown>);
    for (const [key, item] of entries.slice(0, AUDIT_MAX_KEYS)) {
      if (item === undefined) continue;
      const safeKey = key.length > AUDIT_MAX_VERBATIM_CHARS ? `key_${digestString(key).sha256.slice(0, 16)}` : key;
      if (AUDIT_CONTENT_FIELDS.has(key.toLowerCase()) && item !== null) {
        out[safeKey] = isBytes(item) ? { bytes: item.byteLength } : digestAny(item);
      } else {
        out[safeKey] = walk(item, depth + 1);
      }
    }
    if (entries.length > AUDIT_MAX_KEYS) out.omittedKeys = entries.length - AUDIT_MAX_KEYS;
    return out;
  }
  // functions, symbols
  return null;
}

/**
 * The audit-safe form of `value`: long strings and content fields become { chars, sha256 },
 * bytes become { bytes: n }, everything else is kept (dates as ISO strings).
 */
export function auditDigest(value: unknown): unknown {
  return walk(value, 0);
}

export type AuditRecord = {
  /** Optional pre-generated id (withAudit hands it to the handler before the row exists). */
  id?: string;
  actor: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  requestId?: string | null;
  input?: unknown;
  output?: unknown;
};

function bounded(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value);
  return text ? text.slice(0, max) : null;
}

function asObject(value: unknown): unknown {
  const digested = auditDigest(value ?? {});
  return digested !== null && typeof digested === "object" && !Array.isArray(digested) ? digested : { value: digested };
}

export function newAuditId(): string {
  return `life_audit_${randomUUID().replaceAll("-", "")}`;
}

/** Inserts one audit row on `db` (the caller's transaction, or the pool). Returns its id. */
export async function recordAudit(db: Queryable, record: AuditRecord): Promise<string> {
  const id = record.id && /^life_audit_[0-9a-f]{32}$/.test(record.id) ? record.id : newAuditId();
  const actor = bounded(record.actor, 200);
  const action = bounded(record.action, 200);
  if (!actor) throw new Error("recordAudit needs an actor.");
  if (!action) throw new Error("recordAudit needs an action.");
  await db.query(
    `insert into life_audit_log (id, profile, action, target_type, target_id, request_id, input, output)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb)`,
    [
      id,
      actor,
      action,
      bounded(record.targetType, 100),
      bounded(record.targetId, 200),
      bounded(record.requestId, 200),
      JSON.stringify(asObject(record.input)),
      JSON.stringify(asObject(record.output))
    ]
  );
  return id;
}

/** Actor of an authenticated HTTP request: the Auth0 subject, else the key id. */
export function auditActor(res: express.Response): string {
  const client = res.locals.hermesClient as AuthenticatedClient | undefined;
  return client?.subject || client?.keyId || "unknown";
}

/** X-Hermes-Request-Id that auditAuthenticatedRequest set on the response, if any. */
export function auditRequestId(res: express.Response): string | null {
  return requestIdFromHeader(res.getHeader("X-Hermes-Request-Id"));
}

export type AuditHandle = {
  /** Id of the audit row this request writes (known before the row is inserted). */
  readonly id: string;
  readonly actor: string;
  readonly requestId: string | null;
  /** What the audit row records; the last call wins. */
  set(targetType: string | null, targetId: string | null, input?: unknown, output?: unknown): void;
};

/**
 * Runs an audited write in ONE transaction: sets the transaction-local settings
 * life_archive.actor / life_archive.request_id (read by the DB-side archive trigger), runs `fn`
 * on the transaction client, then writes the audit row on the same client before the commit. A
 * failed audit insert rolls the write back; a failed write leaves no audit row.
 */
export async function withAudit<T>(
  req: express.Request,
  res: express.Response,
  action: string,
  fn: (db: Queryable, audit: AuditHandle) => Promise<T>
): Promise<T> {
  const actor = auditActor(res);
  const requestId = auditRequestId(res);
  const state: { targetType: string | null; targetId: string | null; input: unknown; output: unknown } = {
    targetType: null,
    targetId: null,
    input: { route: `${req.method} ${req.path}`.slice(0, 300) },
    output: {}
  };
  const auditId = newAuditId();
  const handle: AuditHandle = {
    id: auditId,
    actor,
    requestId,
    set(targetType, targetId, input, output) {
      state.targetType = targetType;
      state.targetId = targetId;
      if (input !== undefined) state.input = input;
      if (output !== undefined) state.output = output;
    }
  };
  return withTransaction(async (client) => {
    const db: Queryable = client;
    await db.query("select set_config('life_archive.actor', $1, true), set_config('life_archive.request_id', $2, true)", [
      actor,
      requestId ?? ""
    ]);
    const result = await fn(db, handle);
    await recordAudit(db, {
      id: auditId,
      actor,
      action,
      targetType: state.targetType,
      targetId: state.targetId,
      requestId,
      input: state.input,
      output: state.output
    });
    return result;
  });
}
