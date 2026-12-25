import type { Command } from "commander";
import { z } from "zod";
import { loadConfig } from "../../config/env.js";
import { configuredEmbeddingModel } from "../../search/embedding-provider.js";
import {
  embeddingSweepBlocker,
  runBlobTextEmbeddingSweep,
  runEmbeddingSweep,
  type BlobTextEmbeddingSweepResult,
  type EmbeddingRepository
} from "../../remote/embeddingPipeline.js";
import { LifeArchiveRepository } from "../../remote/lifeArchive.js";
import { printJson } from "../output.js";

const backfillOptionsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100_000).default(2_000),
  batch: z.coerce.number().int().min(1).max(200).default(25),
  dryRun: z.boolean().optional(),
  retryDead: z.boolean().optional()
});

const BLOCKER_MESSAGES: Record<string, string> = {
  worker_offline: "The embedding worker connects to the running server. Use the server sweep or dashboard for worker backfills.",
  implicit_provider:
    "Refusing to backfill: HERMES_EMBEDDING_PROVIDER is not set explicitly. An API key alone (OPENAI_API_KEY, HERMES_EMBEDDING_API_KEY) never starts embedding work; set HERMES_EMBEDDING_PROVIDER=http (or local) in ~/.hermes/.env.",
  disabled: "Refusing to backfill: HERMES_EMBEDDING_PROVIDER=disabled.",
  missing_api_key:
    "Refusing to backfill: HERMES_EMBEDDING_PROVIDER=http but no embedding API key is configured (HERMES_EMBEDDING_API_KEY or the hermes-embedding secret)."
};

export type BackfillSummary = {
  provider: string;
  model: string;
  dryRun: boolean;
  batches: number;
  attempted: number;
  stored: number;
  failed: number;
  remaining: number | null;
  resetDead?: number;
  deadJobs?: number;
  /** Extracted file text (life_blob_texts) embedded after the events, as the sweeper does. */
  blobTexts?: { attempted: number; stored: number; failed: number; remaining?: number };
  /** Dry run only: why a real run would refuse (e.g. missing_api_key). */
  blocker?: string;
};

/**
 * Embeds events without embeddings in batches until `limit` events were attempted or nothing is
 * left. Throws with a clear message when the provider is not explicit, disabled or has no key.
 */
export async function embedBackfill(
  input: { limit?: unknown; batch?: unknown; dryRun?: boolean; retryDead?: boolean },
  repo: EmbeddingRepository & Pick<LifeArchiveRepository, "embeddingHealth" | "countBlobTextsNeedingEmbedding"> = new LifeArchiveRepository(),
  blobSweep: (options: { limit: number }) => Promise<BlobTextEmbeddingSweepResult> = runBlobTextEmbeddingSweep
): Promise<BackfillSummary> {
  const options = backfillOptionsSchema.parse(input);
  const config = loadConfig();
  const blocker = await embeddingSweepBlocker(config);
  // A dry run only counts rows: a missing key is reported, not fatal, so the backlog can be
  // checked before the key is configured.
  const dryRunBlocker = options.dryRun && (blocker === "missing_api_key" || blocker === "worker_offline") ? blocker : null;
  if (blocker && !dryRunBlocker) throw new Error(BLOCKER_MESSAGES[blocker] ?? `Refusing to backfill: ${blocker}`);
  const model = configuredEmbeddingModel(config);
  const summary: BackfillSummary = {
    provider: config.embeddingProvider,
    model,
    dryRun: Boolean(options.dryRun),
    batches: 0,
    attempted: 0,
    stored: 0,
    failed: 0,
    remaining: null
  };
  if (options.dryRun) {
    if (dryRunBlocker) summary.blocker = dryRunBlocker;
    summary.remaining = await repo.countEventsNeedingEmbedding(model, config.embedLegalSensitive);
    if (options.retryDead) summary.deadJobs = (await repo.embeddingHealth(model, config.embedLegalSensitive)).jobsDead;
    // A real run embeds the extracted file text afterwards: report that backlog too.
    summary.blobTexts = {
      attempted: 0,
      stored: 0,
      failed: 0,
      remaining: await repo.countBlobTextsNeedingEmbedding(model, config.embedLegalSensitive)
    };
    return summary;
  }
  let retryDead = Boolean(options.retryDead);
  while (summary.attempted < options.limit) {
    const result = await runEmbeddingSweep({ limit: Math.min(options.batch, options.limit - summary.attempted), retryDead }, repo);
    if (retryDead) summary.resetDead = result.resetDead ?? 0;
    retryDead = false;
    if (result.skipped) throw new Error(BLOCKER_MESSAGES[result.skipped] ?? `Refusing to backfill: ${result.skipped}`);
    summary.batches += 1;
    summary.attempted += result.attempted;
    summary.stored += result.stored;
    summary.failed += result.failed;
    summary.remaining = result.remaining;
    console.error(`embedded ${summary.stored}/${summary.attempted} (failed ${summary.failed}, remaining ${result.remaining ?? "?"})`);
    if (result.attempted === 0 || result.remaining === 0) break;
  }
  // Then the extracted file text, with the same budget and skip rules as the sweeper.
  const blobTexts = { attempted: 0, stored: 0, failed: 0 };
  while (blobTexts.attempted < options.limit) {
    const result = await blobSweep({ limit: Math.min(options.batch, options.limit - blobTexts.attempted) });
    if (result.skipped) break;
    blobTexts.attempted += result.attempted;
    blobTexts.stored += result.stored;
    blobTexts.failed += result.failed;
    if (result.attempted === 0 || result.stored === 0) break;
  }
  summary.blobTexts = blobTexts;
  return summary;
}

export function registerLifeEmbeddings(life: Command): void {
  life
    .command("embed-backfill")
    .description("Embed Life Archive events, then extracted file text, that have no embedding yet (needs an explicit HERMES_EMBEDDING_PROVIDER).")
    .option("--limit <n>", "maximum events to attempt", "2000")
    .option("--batch <n>", "events per batch", "25")
    .option("--dry-run", "only count the events and extracted file texts that need an embedding")
    .option("--retry-dead", "delete dead embedding jobs first so those events are retried")
    .action(async (options: { limit: string; batch: string; dryRun?: boolean; retryDead?: boolean }) => {
      printJson(await embedBackfill(options));
    });

  life
    .command("embed-status")
    .description("Show embedding provider, model and coverage for the Life Archive.")
    .action(async () => {
      const config = loadConfig();
      const model = configuredEmbeddingModel(config);
      printJson({
        embeddingProvider: config.embeddingProvider,
        embeddingProviderExplicit: config.embeddingProviderExplicit,
        embeddingModel: model,
        embedLegalSensitive: config.embedLegalSensitive,
        ...(await new LifeArchiveRepository().embeddingHealth(model, config.embedLegalSensitive))
      });
    });
}
