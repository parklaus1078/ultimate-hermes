// Blob ingestion pipeline (improvement 9), in three phases:
// (1) prepareBlob: validate, hash and store the bytes (content-addressed; outside any transaction).
// (2) persistBlobRows: life_blobs + owning event (new or existing) + life_sources + a 'pending'
//     life_blob_texts row, all on the caller's transaction client.
// (3) processPendingExtractions: post-commit text extraction (worker thread / OCR) and embedding.
// Blob sensitivity is never stored or passed in: blobSensitivity derives it from the owning events.
import { randomUUID } from "node:crypto";
import { loadConfig, type AppConfig } from "../config/env.js";
import { query, withTransaction } from "../db/client.js";
import { blobSensitivity, deleteLegalBlobEmbeddings, latestBlobTextIdSql } from "./blobQueries.js";
import { blobKey, blobStoreBlocker, BlobIntegrityError, createBlobStore, getVerified, isSha256, sha256Hex, type BlobStore } from "./blobStore.js";
import type { ToolContext } from "./context.js";
import type { Queryable } from "./db-types.js";
import { embedBlobText, type EmbedEventStatus } from "./embeddingPipeline.js";
import { EdgeRepository } from "./edges.js";
import { ArchiveConflictError, ArchiveError, ArchiveNotFoundError, ArchiveValidationError } from "./errors.js";
import { extractTextInline, sniffMime, type ExtractionResult, type SkipReason } from "./extract.js";
import { extractInWorker, type WorkerFactory } from "./extractWorker.js";
import { LifeArchiveRepository, mapCaptureError, type CaptureInput } from "./lifeArchive.js";
import { parseCaptureArgs, type EventType, type Sensitivity } from "./schemas.js";
import { registerSweepStep } from "./sweeper.js";

export { blobSensitivity } from "./blobQueries.js";

/** Uploads / reads refused because LIFE_ARCHIVE_BLOB_STORE is disabled (or S3 keys are missing). */
export class BlobStoreNotConfiguredError extends ArchiveError {
  constructor(message = "Blob storage is not configured.") {
    super(message, 503);
  }
}

export type PrepareBlobInput = {
  bytes: Uint8Array;
  mime: string;
  filename?: string | null;
  expectedSha256?: string | null;
};

export type PreparedBlob = {
  sha256: string;
  byteSize: number;
  mime: string;
  filename: string | null;
  storageKey: string;
  stored: "stored" | "exists";
};

/** Lower-cases a mime type and drops parameters (`text/plain; charset=utf-8` -> `text/plain`). */
export function normalizeMime(mime: string): string {
  return mime.split(";")[0]!.trim().toLowerCase();
}

/** Keeps the last path segment of a file name, without control characters, at most 300 characters. */
export function cleanFilename(filename: string | null | undefined): string | null {
  if (!filename) return null;
  const base = filename.split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 300);
  return cleaned || null;
}

/**
 * Phase 1: size and allow-list checks, the sniffed type of a binary format must agree with the
 * declared type, sha256 (must equal expectedSha256 when given), then store.put. An object stored
 * here whose DB rows later fail to commit is a harmless orphan (content-addressed, immutable).
 */
export async function prepareBlob(
  input: PrepareBlobInput,
  deps: { store?: BlobStore | null; config?: AppConfig } = {}
): Promise<PreparedBlob> {
  const config = deps.config ?? loadConfig();
  const mime = normalizeMime(input.mime);
  const bytes = input.bytes;
  if (bytes.byteLength === 0) throw new ArchiveValidationError("The file is empty.");
  if (bytes.byteLength > config.uploadMaxBytes) {
    throw new ArchiveError(`The file exceeds the upload limit of ${config.uploadMaxBytes} bytes.`, 413);
  }
  if (!config.uploadAllowedMime.includes(mime)) {
    throw new ArchiveError(`Unsupported file type ${mime.slice(0, 100)}. Allowed: ${config.uploadAllowedMime.join(", ")}.`, 415);
  }
  const sniffed = sniffMime(bytes);
  const declaredBinary = mime === "application/pdf" || mime.startsWith("image/");
  if ((declaredBinary || sniffed) && sniffed !== mime) {
    throw new ArchiveValidationError(
      `The declared type ${mime.slice(0, 100)} does not match the file content (${sniffed ?? "unknown"}).`
    );
  }
  const sha256 = sha256Hex(bytes);
  if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== sha256) {
    throw new ArchiveValidationError("The sha256 of the file does not match the expected sha256.");
  }
  const store = deps.store === undefined ? createBlobStore(config) : deps.store;
  if (!store) throw new BlobStoreNotConfiguredError(blobStoreBlocker(config) ?? undefined);
  const storageKey = blobKey(sha256);
  const stored = await store.put(storageKey, bytes, mime, sha256);
  return { sha256, byteSize: bytes.byteLength, mime, filename: cleanFilename(input.filename), storageKey, stored };
}

export type NewBlobEvent = {
  title: string;
  summary?: string;
  project?: string;
  sensitivity?: Sensitivity;
  type?: EventType;
};

export type PersistBlobOptions = {
  eventId?: string;
  newEvent?: NewBlobEvent;
  kind?: string;
  sourceUri?: string;
  externalId?: string;
  metadata?: Record<string, unknown>;
  createdByProfile?: string;
};

export type PersistedBlob = {
  blob: { sha256: string; byteSize: number; mime: string; storageKey: string; stored: "stored" | "exists" };
  source: { id: string; eventId: string; kind: string; sourceUri: string; externalId: string | null; sha256: string };
  event: { id: string; created: boolean };
  extraction: { status: string };
};

/**
 * Phase 2, on the caller's transaction client: life_blobs (`on conflict do nothing`), the owning
 * event (a new one through captureInTransaction with onDuplicate 'allow', or an existing
 * non-archived one), the life_sources row, and a 'pending' life_blob_texts row when the blob has
 * no text row yet. When the blob is now owned by a legal_sensitive event (and legal text is not
 * embedded) its blob_text embeddings are deleted.
 */
export async function persistBlobRows(
  db: Queryable,
  prepared: PreparedBlob,
  options: PersistBlobOptions,
  ctx?: ToolContext
): Promise<PersistedBlob> {
  if (Boolean(options.eventId) === Boolean(options.newEvent)) {
    throw new ArchiveValidationError("Give exactly one of event_id or title.");
  }
  await db.query(
    `insert into life_blobs (sha256, storage_key, byte_size, mime_type, original_filename, created_by)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (sha256) do nothing`,
    [prepared.sha256, prepared.storageKey, prepared.byteSize, prepared.mime, prepared.filename, ctx?.principal?.subject ?? null]
  );

  let eventId: string;
  let created = false;
  if (options.newEvent) {
    const input: CaptureInput = {
      ...parseCaptureArgs({
        type: options.newEvent.type ?? "document",
        title: options.newEvent.title,
        summary: options.newEvent.summary,
        project: options.newEvent.project,
        sensitivity: options.newEvent.sensitivity ?? "personal",
        confidence: "imported",
        sourceKind: "file",
        platform: ctx?.principal?.subject === "local-cli" ? "cli" : "remote_upload",
        createdByProfile: options.createdByProfile ?? "life-archive-upload"
      }),
      onDuplicate: "allow"
    };
    const captured = await new LifeArchiveRepository().captureInTransaction(db, input, ctx);
    eventId = captured.event.id;
    created = true;
  } else {
    const existing = await db.query(`select id, archived_at from life_events where id = $1`, [options.eventId]);
    const row = existing.rows[0];
    if (!row || row.archived_at != null) throw new ArchiveNotFoundError(`No active event with id ${String(options.eventId).slice(0, 200)}.`);
    // A source on an older version is invisible to heads-only reads and never inherited later.
    const successor = await db.query(
      `select from_id from life_edges where relation = 'supersedes' and to_id = $1 and archived_at is null limit 1`,
      [String(row.id)]
    );
    if (successor.rows[0]?.from_id) {
      const heads = await new EdgeRepository().headsOf(db, [String(row.id)]);
      throw new ArchiveConflictError(
        `Event ${String(row.id)} was superseded; attach the file to the current version ${heads.get(String(row.id)) ?? String(successor.rows[0].from_id)}.`
      );
    }
    eventId = String(row.id);
  }
  // The stored row is authoritative (an earlier upload of the same bytes may have declared another
  // text mime): report and record that one.
  const stored = await db.query(`select mime_type from life_blobs where sha256 = $1`, [prepared.sha256]);
  const mime = stored.rows[0]?.mime_type ? String(stored.rows[0].mime_type) : prepared.mime;

  const sourceId = `life_src_${randomUUID().replaceAll("-", "")}`;
  const kind = (options.kind?.trim() || "file").slice(0, 100);
  const sourceUri = (options.sourceUri?.trim() || `blob:sha256/${prepared.sha256}`).slice(0, 4_000);
  const externalId = options.externalId?.trim() ? options.externalId.trim().slice(0, 1_000) : null;
  const metadata = {
    ...(options.metadata ?? {}),
    filename: prepared.filename,
    mime,
    ...(mime !== prepared.mime ? { declaredMime: prepared.mime } : {}),
    size: prepared.byteSize
  };
  await db.query(
    `insert into life_sources (id, event_id, kind, source_uri, external_id, sha256, metadata)
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [sourceId, eventId, kind, sourceUri, externalId, prepared.sha256, JSON.stringify(metadata)]
  );

  const latest = await db.query(
    `select status from life_blob_texts where id = ${latestBlobTextIdSql("$1")}`,
    [prepared.sha256]
  );
  let status = latest.rows[0]?.status ? String(latest.rows[0].status) : null;
  if (!status) {
    await db.query(
      `insert into life_blob_texts (id, sha256, extractor, status) values ($1, $2, 'pending', 'pending')`,
      [`life_btx_${randomUUID().replaceAll("-", "")}`, prepared.sha256]
    );
    status = "pending";
  }

  // A legal_sensitive event now owns a blob whose text may already be embedded.
  await deleteLegalBlobEmbeddings(db, eventId, loadConfig().embedLegalSensitive);

  return {
    blob: { sha256: prepared.sha256, byteSize: prepared.byteSize, mime, storageKey: prepared.storageKey, stored: prepared.stored },
    source: { id: sourceId, eventId, kind, sourceUri, externalId, sha256: prepared.sha256 },
    event: { id: eventId, created },
    extraction: { status }
  };
}

export type IngestBlobInput = PrepareBlobInput & PersistBlobOptions;

/**
 * prepareBlob -> one transaction of persistBlobRows (pg errors mapped with mapCaptureError after
 * the rollback) -> with extractInline, processPendingExtractions for this sha256.
 */
export async function ingestBlob(
  input: IngestBlobInput,
  ctx?: ToolContext,
  options: { extractInline?: boolean; store?: BlobStore | null } = {}
): Promise<PersistedBlob & { extracted?: ExtractionSummary }> {
  const prepared = await prepareBlob(input, { store: options.store });
  const persistOptions: PersistBlobOptions = {
    eventId: input.eventId,
    newEvent: input.newEvent,
    kind: input.kind,
    sourceUri: input.sourceUri,
    externalId: input.externalId,
    metadata: input.metadata,
    createdByProfile: input.createdByProfile
  };
  let persisted: PersistedBlob;
  try {
    persisted = await withTransaction((db) => persistBlobRows(db, prepared, persistOptions, ctx));
  } catch (error) {
    throw await mapCaptureError(error, {});
  }
  if (!options.extractInline) return persisted;
  const run = await processPendingExtractions({ sha256: prepared.sha256, store: options.store });
  const extracted = run.results.find((item) => item.sha256 === prepared.sha256);
  return {
    ...persisted,
    extraction: { status: extracted?.status ?? persisted.extraction.status },
    ...(extracted ? { extracted } : {})
  };
}

export type ExtractionSummary = {
  sha256: string;
  status: ExtractionResult["status"];
  extractor: string;
  skipReason?: SkipReason;
  error?: string;
  charCount: number;
  embedding?: EmbedEventStatus;
};

export type ProcessExtractionsResult = { processed: number; results: ExtractionSummary[]; skipped?: string };

type ProcessOptions = {
  limit?: number;
  sha256?: string;
  retry?: boolean;
  store?: BlobStore | null;
  workerFactory?: WorkerFactory | null;
  db?: Queryable;
  embed?: typeof embedBlobText;
};

const pool: Queryable = { query: (text, params) => query(text, params) };

/** SQLSTATE 54000 (program_limit_exceeded): e.g. a tsvector over 1 MiB. */
const PG_PROGRAM_LIMIT_EXCEEDED = "54000";

function pgCode(error: unknown): string | undefined {
  return error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : undefined;
}

/** Latest extraction statuses that are (re)processed. 'legal_sensitive' skips are NEVER retried. */
export function pendingCandidatesSql(retry: boolean, withSha: boolean): string {
  const statuses = retry
    ? `(t.status in ('pending', 'failed') or (t.status = 'skipped' and t.skip_reason = 'ocr_disabled'))`
    : `t.status = 'pending'`;
  return `select t.sha256, t.created_at, b.mime_type, b.original_filename
          from life_blob_texts t
          join life_blobs b on b.sha256 = t.sha256
          where t.id = ${latestBlobTextIdSql("t.sha256")}
            and ${statuses}
            ${withSha ? "and t.sha256 = $2" : ""}
          order by t.created_at asc
          limit $1`;
}

async function insertTextRow(db: Queryable, sha256: string, result: ExtractionResult): Promise<ExtractionResult> {
  const params = [
    `life_btx_${randomUUID().replaceAll("-", "")}`,
    sha256,
    result.extractor.slice(0, 100),
    result.status,
    result.skipReason ?? null,
    result.text ?? null,
    result.error ? result.error.slice(0, 500) : null,
    result.text ? result.text.length : 0
  ];
  const sql = `insert into life_blob_texts (id, sha256, extractor, status, skip_reason, text, error, char_count)
               values ($1, $2, $3, $4, $5, $6, $7, $8)`;
  try {
    await db.query(sql, params);
    return result;
  } catch (error) {
    if (pgCode(error) !== PG_PROGRAM_LIMIT_EXCEEDED) throw error;
    const failed: ExtractionResult = { extractor: result.extractor, status: "failed", error: "text too large to index" };
    await db.query(sql, [`life_btx_${randomUUID().replaceAll("-", "")}`, sha256, failed.extractor.slice(0, 100), "failed", null, null, failed.error, 0]);
    return failed;
  }
}

let running: Promise<unknown> = Promise.resolve();
let busy = false;

/** True while processPendingExtractions runs in this process. */
export function extractionBusy(): boolean {
  return busy;
}

/**
 * Phase 3 (post-commit, never inside a transaction): for up to `limit` blobs whose latest text
 * row is 'pending' (with retry also 'failed' and 'skipped' for ocr_disabled; never
 * legal_sensitive): derive the sensitivity, read the bytes with hash verification, extract (PDF
 * / text in a worker thread, images through OCR only when allowed), insert the result row, then
 * embed the text unless the blob is legal_sensitive. Single-flight per process: concurrent calls
 * run one after the other.
 */
export async function processPendingExtractions(options: ProcessOptions = {}): Promise<ProcessExtractionsResult> {
  const previous = running;
  const current = previous.catch(() => undefined).then(() => runExtractions(options));
  running = current.catch(() => undefined);
  return current;
}

async function runExtractions(options: ProcessOptions): Promise<ProcessExtractionsResult> {
  busy = true;
  try {
    const config = loadConfig();
    const db = options.db ?? pool;
    const store = options.store === undefined ? createBlobStore(config) : options.store;
    if (!store) return { processed: 0, results: [], skipped: "blob_store_not_configured" };
    if (options.sha256 !== undefined && !isSha256(options.sha256)) throw new ArchiveValidationError("sha256 must be 64 lower-case hex characters.");
    const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 2)));
    const params: unknown[] = [limit];
    if (options.sha256) params.push(options.sha256);
    const candidates = await db.query(pendingCandidatesSql(options.retry === true, Boolean(options.sha256)), params);
    const results: ExtractionSummary[] = [];
    for (const row of candidates.rows as Array<Record<string, unknown>>) {
      const sha256 = String(row.sha256);
      const mime = String(row.mime_type);
      const filename = row.original_filename == null ? null : String(row.original_filename);
      const sensitivity = await blobSensitivity(db, sha256);
      const legal = sensitivity === "legal_sensitive" && !config.embedLegalSensitive;
      const ocrEnabled = config.ocrProvider === "http";
      const allowOcr = ocrEnabled && !legal;
      let result: ExtractionResult;
      try {
        const object = await getVerified(store, sha256);
        if (!object) {
          result = { extractor: "none", status: "failed", error: "Blob bytes are missing from the store." };
        } else if (mime.startsWith("image/")) {
          result = await extractTextInline({ bytes: object.bytes, mime, allowOcr, ocrSkipReason: legal ? "legal_sensitive" : "ocr_disabled" });
        } else {
          result = await extractInWorker({ bytes: object.bytes, mime }, { factory: options.workerFactory });
        }
      } catch (error) {
        result = {
          extractor: "none",
          status: "failed",
          error: error instanceof BlobIntegrityError ? "Blob integrity check failed." : `Blob read failed (${error instanceof Error ? error.name : "error"}).`
        };
      }
      const written = await insertTextRow(db, sha256, result);
      const summary: ExtractionSummary = {
        sha256,
        status: written.status,
        extractor: written.extractor,
        charCount: written.text?.length ?? 0,
        ...(written.skipReason ? { skipReason: written.skipReason } : {}),
        ...(written.error ? { error: written.error } : {})
      };
      if (written.status === "ok" && written.text && !legal) {
        summary.embedding = await (options.embed ?? embedBlobText)(sha256, written.text, { mime, filename, db });
      }
      console.log(JSON.stringify({ event: "blob_extracted", sha256, status: summary.status, extractor: summary.extractor, chars: summary.charCount }));
      results.push(summary);
    }
    return { processed: results.length, results };
  } finally {
    busy = false;
  }
}

/** Kicks one extraction pass in the background (upload route); never throws. */
export function kickPendingExtractions(): void {
  setImmediate(() => {
    processPendingExtractions({ limit: 2 }).catch((error) => {
      console.warn(JSON.stringify({ event: "blob_extraction_failed", error: error instanceof Error ? error.name : "unknown" }));
    });
  });
}

export const BLOB_EXTRACTION_SWEEP_STEP = "blob-extraction";

/** Registers the 'blob-extraction' sweep step when a blob store is configured. Returns whether it was registered. */
export function registerBlobExtractionSweepStep(config: AppConfig = loadConfig()): boolean {
  if (!createBlobStore(config)) {
    console.log(JSON.stringify({ event: "blob_extraction_sweeper_not_started", reason: config.blobStore === "disabled" ? "disabled" : "not_configured" }));
    return false;
  }
  registerSweepStep(BLOB_EXTRACTION_SWEEP_STEP, () => processPendingExtractions({ limit: 2 }));
  return true;
}

export type BlobDownload = { sha256: string; mime: string; filename: string | null; bytes: Uint8Array };

/**
 * Metadata needed to serve GET /api/v1/blobs/:sha256: the blob row and whether a non-archived
 * event owns it. Null when the sha256 is unknown.
 */
export async function blobAccess(db: Queryable, sha256: string): Promise<{ mime: string; filename: string | null; byteSize: number; activeOwner: boolean } | null> {
  const result = await db.query(
    `select b.mime_type, b.original_filename, b.byte_size,
            exists (
              select 1 from life_sources s join life_events e on e.id = s.event_id
              where s.sha256 = b.sha256 and e.archived_at is null
            ) as active_owner
     from life_blobs b where b.sha256 = $1`,
    [sha256]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    mime: String(row.mime_type),
    filename: row.original_filename == null ? null : String(row.original_filename),
    byteSize: Number(row.byte_size),
    activeOwner: row.active_owner === true
  };
}
