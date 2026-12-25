// Embedding pipeline for Life Archive events (improvement 1): provider selection, query
// embedding cache, capture-time embedding with a retry queue, and the maintenance sweep that
// backfills events without embeddings.
import { loadConfig, type AppConfig } from "../config/env.js";
import { createSecretStore } from "../secrets/index.js";
import {
  createEmbeddingProvider,
  HttpEmbeddingProvider,
  LocalDeterministicEmbeddingProvider,
  WorkerEmbeddingProvider,
  type EmbeddingProvider
} from "../search/embedding-provider.js";
import { query } from "../db/client.js";
import { blobSensitivity, listBlobTextsNeedingEmbedding } from "./blobQueries.js";
import type { Queryable } from "./db-types.js";
import { embeddingBridge, EmbeddingWorkerUnavailableError } from "./embeddingBridge.js";
import { chunkEventText, chunkPlainText, embeddingContentHash, type EmbeddableEvent } from "./embeddingChunks.js";
import { LifeArchiveRepository, type LifeArchiveEvent, type RecallOptions } from "./lifeArchive.js";
import { registerSweepStep, safeErrorText } from "./sweeper.js";

export { canonicalEmbeddingText, chunkEventText, chunkPlainText, embeddingContentHash } from "./embeddingChunks.js";

/** life_embeddings.embedding is vector(1536). */
export const LIFE_EMBEDDING_DIMENSIONS = 1536;

export type EmbedEventStatus = "disabled" | "skipped-legal-sensitive" | "stored" | "queued";

/** Longest an in-request (interactive) embeddings call may wait for the provider. */
export const INTERACTIVE_EMBEDDING_TIMEOUT_MS = 5_000;

export type LifeEmbeddingProviderOptions = {
  /**
   * Request path (recall query embedding, capture-time embedding): no retries and a timeout of
   * at most INTERACTIVE_EMBEDDING_TIMEOUT_MS, so a hung or failing provider costs one bounded
   * attempt. Captures that fail are retried by the sweeper instead. Default false (sweep and
   * backfill: HERMES_EMBEDDING_TIMEOUT_MS with the provider's retry policy).
   */
  interactive?: boolean;
};

const memoProviders = new Map<string, EmbeddingProvider | null>();

function providerKey(config: AppConfig, interactive: boolean): string {
  return [interactive ? "interactive" : "batch", config.embeddingProvider, config.embeddingUrl, config.embeddingModel, config.embeddingDimensions, config.embeddingTimeoutMs, config.embeddingSendDimensions].join("|");
}

/**
 * The provider used for life_* embeddings, or null when HERMES_EMBEDDING_PROVIDER resolves to
 * 'disabled'. Memoised per configuration; resetLifeEmbeddingProvider() clears it (tests).
 */
export function getLifeEmbeddingProvider(
  config: AppConfig = loadConfig(),
  options: LifeEmbeddingProviderOptions = {}
): EmbeddingProvider | null {
  const interactive = options.interactive === true;
  const key = providerKey(config, interactive);
  if (memoProviders.has(key)) return memoProviders.get(key)!;
  let provider: EmbeddingProvider | null = null;
  if (config.embeddingProvider === "local") {
    provider = new LocalDeterministicEmbeddingProvider(LIFE_EMBEDDING_DIMENSIONS);
  } else if (config.embeddingProvider === "worker") {
    provider = new WorkerEmbeddingProvider(
      config.embeddingModel, config.embeddingDimensions,
      interactive ? Math.min(config.embeddingTimeoutMs, INTERACTIVE_EMBEDDING_TIMEOUT_MS) : config.embeddingTimeoutMs
    );
  } else if (config.embeddingProvider === "http") {
    if (config.embeddingDimensions !== LIFE_EMBEDDING_DIMENSIONS) {
      throw new Error(
        `HERMES_EMBEDDING_DIMENSIONS must be ${LIFE_EMBEDDING_DIMENSIONS} for the Life Archive (life_embeddings is vector(${LIFE_EMBEDDING_DIMENSIONS})); got ${config.embeddingDimensions}.`
      );
    }
    provider = createEmbeddingProvider(
      createSecretStore(),
      interactive ? { retryDelaysMs: [], timeoutMs: Math.min(config.embeddingTimeoutMs, INTERACTIVE_EMBEDDING_TIMEOUT_MS) } : {}
    );
  }
  // Configuration rarely changes outside tests; keep the memo small anyway.
  if (memoProviders.size >= 8) memoProviders.clear();
  memoProviders.set(key, provider);
  return provider;
}

export function resetLifeEmbeddingProvider(): void {
  memoProviders.clear();
  queryCache.clear();
}

/** Error text that is safe to log and store: provider messages never contain request or response bodies. */
export { safeErrorText };

// Query embedding LRU: 100 entries, 10 minutes.
const QUERY_CACHE_MAX = 100;
const QUERY_CACHE_TTL_MS = 10 * 60 * 1000;
const queryCache = new Map<string, { embedding: number[]; expiresAt: number }>();

/**
 * Embeds a recall query on the request path (interactive provider: one bounded attempt).
 * Returns null when embeddings are disabled; throws when the provider fails.
 */
export async function embedQuery(rawText: string): Promise<{ embedding: number[]; model: string } | null> {
  const provider = getLifeEmbeddingProvider(loadConfig(), { interactive: true });
  if (!provider) return null;
  // The text recall searches (cleanText(query, 1000)): bounded, and the same string as the cache key.
  const text = rawText.trim().slice(0, 1_000);
  const key = `${provider.model}\u0000${text}`;
  const now = Date.now();
  const cached = queryCache.get(key);
  if (cached && cached.expiresAt > now) {
    queryCache.delete(key);
    queryCache.set(key, cached);
    return { embedding: cached.embedding, model: provider.model };
  }
  if (cached) queryCache.delete(key);
  // Qwen3's retrieval instruction belongs only on queries. Document chunks remain unchanged.
  const input = provider instanceof WorkerEmbeddingProvider
    ? `Instruct: Retrieve personal archive entries relevant to this search query.\nQuery:${text}`
    : text;
  const embedding = await provider.embed(input);
  queryCache.set(key, { embedding, expiresAt: now + QUERY_CACHE_TTL_MS });
  while (queryCache.size > QUERY_CACHE_MAX) {
    const oldest = queryCache.keys().next().value;
    if (oldest === undefined) break;
    queryCache.delete(oldest);
  }
  return { embedding, model: provider.model };
}

export type SemanticRecallStatus = "disabled" | "enabled" | "unavailable";

/** Adds the query embedding to recall options; 'unavailable' (logged) when the provider failed. */
export async function addSemanticQuery(
  queryText: string,
  options: RecallOptions
): Promise<{ options: RecallOptions; status: SemanticRecallStatus }> {
  try {
    const embedded = await embedQuery(queryText);
    if (!embedded) return { options, status: "disabled" };
    return { options: { ...options, embedding: embedded.embedding, embeddingModel: embedded.model }, status: "enabled" };
  } catch (error) {
    console.warn(JSON.stringify({ event: "query_embedding_failed", error: safeErrorText(error) }));
    return { options, status: "unavailable" };
  }
}

/** Repository surface used by the pipeline (LifeArchiveRepository; a fake in tests). */
export type EmbeddingRepository = Pick<
  LifeArchiveRepository,
  "replaceEventEmbeddings" | "recordEmbeddingFailure" | "resetEmbeddingJobs" | "listEventsNeedingEmbedding" | "countEventsNeedingEmbedding"
>;

/**
 * Chunk vectors computed before a capture (for the near-duplicate check), handed to embedEvent
 * afterwards so the provider is called once. `failed` = the provider call failed (safe error
 * text); embedEvent then queues the event for the sweeper without a second attempt.
 */
export type PrecomputedEmbedding = {
  contentHash: string;
  chunks: string[];
  model: string;
  vectors?: number[][];
  failed?: string;
  deferred?: boolean;
};

/**
 * Embeds the text of an event that is about to be captured (interactive provider). Returns null
 * when embeddings are disabled or the event is legal_sensitive and HERMES_EMBED_LEGAL_SENSITIVE
 * is off; a provider failure is returned as `failed` (logged), never thrown.
 */
export async function precomputeEventEmbedding(
  event: EmbeddableEvent & { sensitivity: string }
): Promise<PrecomputedEmbedding | null> {
  const config = loadConfig();
  if (event.sensitivity === "legal_sensitive" && !config.embedLegalSensitive) return null;
  let provider: EmbeddingProvider | null;
  try {
    provider = getLifeEmbeddingProvider(config, { interactive: true });
  } catch (error) {
    return { ...chunkEventText(event), model: config.embeddingModel, failed: safeErrorText(error) };
  }
  if (!provider) return null;
  const { contentHash, chunks } = chunkEventText(event);
  try {
    return { contentHash, chunks, model: provider.model, vectors: await provider.embedMany(chunks) };
  } catch (error) {
    if (error instanceof EmbeddingWorkerUnavailableError) {
      return { contentHash, chunks, model: provider.model, deferred: true };
    }
    const failed = safeErrorText(error);
    console.warn(JSON.stringify({ event: "embedding_precompute_failed", model: provider.model, error: failed }));
    return { contentHash, chunks, model: provider.model, failed };
  }
}

/**
 * Embeds one event (all chunks) and stores it. A provider or storage failure never fails the
 * caller: it is recorded in life_embedding_jobs (retried by the sweeper) and reported as 'queued'.
 * Pass `{ interactive: true }` from a request handler (capture_event) so a failing provider costs
 * one bounded attempt; the sweep and backfill use the default retrying provider.
 */
/** Carries the safe error text of a failed precompute into embedEvent's failure path. */
class PrecomputedEmbeddingFailure extends Error {
  constructor(readonly safeText: string) {
    super(safeText);
    this.name = "PrecomputedEmbeddingFailure";
  }
}

export async function embedEvent(
  repo: EmbeddingRepository,
  event: LifeArchiveEvent,
  precomputed?: Omit<PrecomputedEmbedding, "model"> & { model?: string },
  options: LifeEmbeddingProviderOptions = {}
): Promise<EmbedEventStatus> {
  const config = loadConfig();
  if (event.sensitivity === "legal_sensitive" && !config.embedLegalSensitive) return "skipped-legal-sensitive";
  let model = config.embeddingModel;
  try {
    const provider = getLifeEmbeddingProvider(config, options);
    if (!provider) return "disabled";
    model = provider.model;
    // Vectors computed before the capture are reused only for this model and this exact text.
    const reusable =
      precomputed &&
      (precomputed.model === undefined || precomputed.model === model) &&
      (!(precomputed.vectors || precomputed.failed) || precomputed.contentHash === embeddingContentHash(event))
        ? precomputed
        : undefined;
    if (reusable?.deferred) return "queued";
    if (reusable?.failed) throw new PrecomputedEmbeddingFailure(reusable.failed);
    const { contentHash, chunks } = reusable ?? chunkEventText(event);
    const vectors = reusable?.vectors ?? (await provider.embedMany(chunks));
    await repo.replaceEventEmbeddings(event, model, contentHash, vectors);
    return "stored";
  } catch (error) {
    // Missing vectors are the sweep's work list. A sleeping Mac is not a per-event failure.
    if (error instanceof EmbeddingWorkerUnavailableError) return "queued";
    const errorText = error instanceof PrecomputedEmbeddingFailure ? error.safeText : safeErrorText(error);
    console.warn(JSON.stringify({ event: "embedding_failed", objectId: event.id, model, error: errorText }));
    try {
      await repo.recordEmbeddingFailure("event", event.id, model, errorText);
    } catch (recordError) {
      // The sweep still finds the event (it has no embedding row), so nothing is lost.
      console.warn(JSON.stringify({ event: "embedding_job_record_failed", objectId: event.id, error: safeErrorText(recordError) }));
    }
    return "queued";
  }
}

export type EmbeddingSweepResult = {
  attempted: number;
  stored: number;
  failed: number;
  /** Eligible events still without an embedding after this sweep; null when the sweep was skipped. */
  remaining: number | null;
  /** Set when another sweep is running or the provider is unavailable. */
  skipped?: string;
  /** Dead jobs deleted by retryDead. */
  resetDead?: number;
};

/** Why the sweep / backfill must not run, or null when it may. */
export async function embeddingSweepBlocker(config: AppConfig = loadConfig()): Promise<string | null> {
  if (!config.embeddingProviderExplicit) return "implicit_provider";
  const provider = getLifeEmbeddingProvider(config);
  if (!provider) return "disabled";
  if (provider instanceof WorkerEmbeddingProvider && !embeddingBridge.connected()) return "worker_offline";
  if (provider instanceof HttpEmbeddingProvider && !(await provider.hasApiKey())) return "missing_api_key";
  return null;
}

/**
 * Embeds up to `limit` events that have no embedding for the active model. Runs only for an
 * explicitly enabled, available provider; otherwise logs one
 * `embedding_sweep_skipped` line and returns without touching the database.
 */
let eventSweepInFlight = false;

export async function runEmbeddingSweep(
  options: { limit: number; retryDead?: boolean },
  repo: EmbeddingRepository = new LifeArchiveRepository()
): Promise<EmbeddingSweepResult> {
  // Single-flight per process: the maintenance sweeper, the dashboard backfill button and the CLI
  // would otherwise embed the same rows in parallel and pay the provider twice.
  if (eventSweepInFlight) {
    console.log(JSON.stringify({ event: "embedding_sweep_skipped", reason: "already_running" }));
    return { attempted: 0, stored: 0, failed: 0, remaining: null, skipped: "already_running" };
  }
  eventSweepInFlight = true;
  try {
    return await runEmbeddingSweepUnguarded(options, repo);
  } finally {
    eventSweepInFlight = false;
  }
}

async function runEmbeddingSweepUnguarded(options: { limit: number; retryDead?: boolean }, repo: EmbeddingRepository): Promise<EmbeddingSweepResult> {
  const config = loadConfig();
  const blocker = await embeddingSweepBlocker(config);
  if (blocker) {
    console.log(JSON.stringify({ event: "embedding_sweep_skipped", reason: blocker }));
    return { attempted: 0, stored: 0, failed: 0, remaining: null, skipped: blocker };
  }
  const provider = getLifeEmbeddingProvider(config)!;
  const result: EmbeddingSweepResult = { attempted: 0, stored: 0, failed: 0, remaining: 0 };
  if (options.retryDead) result.resetDead = await repo.resetEmbeddingJobs({ status: "dead" });
  const events = await repo.listEventsNeedingEmbedding(provider.model, Math.max(0, Math.floor(options.limit)), config.embedLegalSensitive);
  // Overlap network round trips for the Mac worker, reserving slots for interactive requests.
  const worker = provider instanceof WorkerEmbeddingProvider;
  const concurrency = worker ? Math.min(4, Math.max(1, config.databaseMaxConnections - 1)) : 1;
  const queue = events.values();
  async function consume() {
    for (const event of queue) {
      if (worker && !embeddingBridge.connected()) break;
      result.attempted += 1;
      const status = await embedEvent(repo, event);
      if (status === "stored") result.stored += 1;
      else if (status === "queued") result.failed += 1;
    }
  }
  await Promise.all(Array.from({ length: concurrency }, consume));
  result.remaining = await repo.countEventsNeedingEmbedding(provider.model, config.embedLegalSensitive);
  return result;
}

/**
 * Registers the 'embeddings' maintenance step when the provider is explicit and not disabled.
 * Otherwise logs one `embedding_sweeper_not_started` line. Returns whether the step was registered.
 */
export function registerEmbeddingSweepStep(config: AppConfig = loadConfig()): boolean {
  const reason = !config.embeddingProviderExplicit ? "implicit_provider" : config.embeddingProvider === "disabled" ? "disabled" : null;
  if (reason) {
    console.log(JSON.stringify({ event: "embedding_sweeper_not_started", reason }));
    return false;
  }
  registerSweepStep("embeddings", async () => {
    const events = await runEmbeddingSweep({ limit: config.embeddingSweepBatch });
    // Blob texts after events, with the same batch size and the same skip rules.
    const blobTexts = await runBlobTextEmbeddingSweep({ limit: config.embeddingSweepBatch });
    return { events, blobTexts };
  });
  return true;
}

const pool: Queryable = { query: (text, params) => query(text, params) };

/** Repository surface used for blob-text embeddings (LifeArchiveRepository; a fake in tests). */
export type BlobEmbeddingRepository = Pick<LifeArchiveRepository, "replaceObjectEmbeddings" | "recordEmbeddingFailure">;

/** Header of every blob-text chunk: file name (or sha256) and mime type. */
export function blobTextHeader(sha256: string, mime: string | null, filename: string | null): string {
  return [`File: ${(filename ?? "").slice(0, 300) || `sha256:${sha256}`}`, `Type: ${mime ?? "application/octet-stream"}`].join("\n");
}

/**
 * Embeds an extracted blob text (object type 'blob_text', object id = sha256) with the blob's
 * DERIVED sensitivity (blobSensitivity: most restrictive owning event). Skipped when the blob is
 * legal_sensitive and HERMES_EMBED_LEGAL_SENSITIVE is off. Failures go to life_embedding_jobs
 * ('blob_text') and are reported as 'queued', never thrown.
 */
export async function embedBlobText(
  sha256: string,
  text: string,
  options: { mime?: string | null; filename?: string | null; repo?: BlobEmbeddingRepository; db?: Queryable } = {}
): Promise<EmbedEventStatus> {
  const config = loadConfig();
  const repo = options.repo ?? new LifeArchiveRepository();
  let model = config.embeddingModel;
  try {
    const provider = getLifeEmbeddingProvider(config);
    if (!provider) return "disabled";
    model = provider.model;
    const sensitivity = await blobSensitivity(options.db ?? pool, sha256);
    if (sensitivity === "legal_sensitive" && !config.embedLegalSensitive) return "skipped-legal-sensitive";
    if (!text.trim()) return "disabled";
    const { contentHash, chunks } = chunkPlainText(text, blobTextHeader(sha256, options.mime ?? null, options.filename ?? null));
    const vectors = await provider.embedMany(chunks);
    const written = await repo.replaceObjectEmbeddings("blob_text", sha256, sensitivity, model, contentHash, vectors);
    // false: a legal owner was linked while the text was being embedded.
    return written === false ? "skipped-legal-sensitive" : "stored";
  } catch (error) {
    if (error instanceof EmbeddingWorkerUnavailableError) return "queued";
    const errorText = safeErrorText(error);
    console.warn(JSON.stringify({ event: "embedding_failed", objectType: "blob_text", objectId: sha256, model, error: errorText }));
    try {
      await repo.recordEmbeddingFailure("blob_text", sha256, model, errorText);
    } catch (recordError) {
      console.warn(JSON.stringify({ event: "embedding_job_record_failed", objectId: sha256, error: safeErrorText(recordError) }));
    }
    return "queued";
  }
}

export type BlobTextEmbeddingSweepResult = { attempted: number; stored: number; failed: number; skipped?: string };

/**
 * Embeds up to `limit` blob texts (latest extraction 'ok') that have no embedding for the active
 * model. Same gate as runEmbeddingSweep (explicit provider); legal-owned blobs are excluded by
 * the candidate query unless HERMES_EMBED_LEGAL_SENSITIVE.
 */
export async function runBlobTextEmbeddingSweep(
  options: { limit: number },
  deps: { db?: Queryable; repo?: BlobEmbeddingRepository } = {}
): Promise<BlobTextEmbeddingSweepResult> {
  const config = loadConfig();
  const blocker = await embeddingSweepBlocker(config);
  if (blocker) return { attempted: 0, stored: 0, failed: 0, skipped: blocker };
  const provider = getLifeEmbeddingProvider(config)!;
  const db = deps.db ?? pool;
  const result: BlobTextEmbeddingSweepResult = { attempted: 0, stored: 0, failed: 0 };
  const candidates = await listBlobTextsNeedingEmbedding(db, provider.model, Math.max(0, Math.floor(options.limit)), config.embedLegalSensitive);
  for (const candidate of candidates) {
    if (provider instanceof WorkerEmbeddingProvider && !embeddingBridge.connected()) break;
    result.attempted += 1;
    const status = await embedBlobText(candidate.sha256, candidate.text, { mime: candidate.mime, filename: candidate.filename, repo: deps.repo, db });
    if (status === "stored") result.stored += 1;
    else if (status === "queued") result.failed += 1;
  }
  return result;
}
