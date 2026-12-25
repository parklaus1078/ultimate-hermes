// `life export` and `life export verify` (improvement 11): a full, restorable backup of the live
// archive as JSONL and/or Markdown, optionally with the blob bytes. The CLI default exports
// EVERYTHING, legal_sensitive included: it is the owner's own backup (the HTTP export leaves
// legal_sensitive out by default). Every export writes an 'archive.export' audit row.
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { z } from "zod";
import { loadConfig } from "../../config/env.js";
import { query } from "../../db/client.js";
import { recordAudit } from "../../remote/audit.js";
import { blobStoreBlocker, createBlobStore, type BlobStore } from "../../remote/blobStore.js";
import type { Queryable } from "../../remote/db-types.js";
import { exportFormatValues, parseSensitivityCsv, runExport, verifyExport, type ExportManifest } from "../../remote/exporter.js";
import { printJson } from "../output.js";

export type ExportCliOptions = {
  out?: string;
  format?: string;
  excludeSensitivity?: string;
  includeEmbeddings?: boolean;
  includeTelemetry?: boolean;
  withBlobs?: boolean;
  since?: string;
  force?: boolean;
};

const cliSchema = z.object({
  out: z.string({ required_error: "--out <dir> is required." }).trim().min(1, "--out <dir> is required."),
  format: z.preprocess((value) => (typeof value === "string" ? value.trim().toLowerCase() : value), z.enum(exportFormatValues)).default("both"),
  since: z.string().trim().datetime({ offset: true }).optional()
});

/** Refuses a non-empty directory (or a non-directory) unless --force. */
export async function checkExportDir(dir: string, force: boolean): Promise<void> {
  let info;
  try {
    info = await stat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!info.isDirectory()) throw new Error(`${dir} exists and is not a directory.`);
  if ((await readdir(dir)).length > 0 && !force) {
    throw new Error(`${dir} is not empty. Use an empty directory, or --force to write into it (files of an earlier export are not removed).`);
  }
}

/** Rows per table of a manifest. */
export function rowCounts(manifest: Pick<ExportManifest, "tables">): Record<string, number> {
  return Object.fromEntries(Object.entries(manifest.tables).map(([table, digest]) => [table, digest.rows]));
}

export async function exportArchive(
  options: ExportCliOptions,
  deps: { store?: BlobStore | null; db?: Queryable; run?: typeof runExport } = {}
): Promise<Record<string, unknown>> {
  const parsed = cliSchema.parse({ out: options.out, format: options.format, since: options.since });
  const excludeSensitivity = parseSensitivityCsv(options.excludeSensitivity);
  const dir = path.resolve(parsed.out);
  await checkExportDir(dir, Boolean(options.force));
  const withBlobs = Boolean(options.withBlobs);
  let store: BlobStore | null = null;
  if (withBlobs) {
    store = deps.store !== undefined ? deps.store : createBlobStore(loadConfig());
    if (!store) throw new Error(blobStoreBlocker(loadConfig()) ?? "Blob storage is not configured.");
  }
  const exportOptions = {
    format: parsed.format,
    excludeSensitivity,
    includeEmbeddings: Boolean(options.includeEmbeddings),
    includeTelemetry: Boolean(options.includeTelemetry),
    ...(parsed.since ? { since: parsed.since } : {})
  };
  const db: Queryable = deps.db ?? { query: (text, params) => query(text, params) };
  let manifest: ExportManifest;
  try {
    manifest = await (deps.run ?? runExport)(dir, exportOptions, { store, withBlobs });
  } catch (error) {
    // Files may already hold archive content: a failed run is audited too (best effort).
    await recordAudit(db, {
      actor: "local-cli",
      action: "archive.export",
      targetType: "archive",
      targetId: null,
      requestId: null,
      input: { ...exportOptions, withBlobs, force: Boolean(options.force) },
      output: { failed: true, error: error instanceof Error ? error.name : "unknown" }
    }).catch(() => undefined);
    throw error;
  }
  const counts = rowCounts(manifest);
  const auditId = await recordAudit(db, {
    actor: "local-cli",
    action: "archive.export",
    targetType: "archive",
    targetId: null,
    requestId: null,
    input: { ...exportOptions, withBlobs, force: Boolean(options.force) },
    output: {
      tables: counts,
      ...(manifest.markdown ? { markdown: manifest.markdown } : {}),
      ...(manifest.blobs ? { blobs: manifest.blobs, blobProblems: manifest.blobProblems?.length ?? 0 } : {})
    }
  });
  return {
    ok: (manifest.blobProblems?.length ?? 0) === 0,
    dir,
    exportedAt: manifest.exportedAt,
    schemaMigration: manifest.schemaMigration,
    tables: counts,
    ...(manifest.markdown ? { markdown: manifest.markdown } : {}),
    ...(manifest.blobs ? { blobs: manifest.blobs, blobProblems: manifest.blobProblems } : {}),
    auditId
  };
}

export function registerLifeExport(life: Command): void {
  const exportCommand = life
    .command("export")
    .description(
      "Full archive export (JSONL and/or Markdown, optionally with blob bytes) into an empty directory. Exports everything, legal_sensitive included, unless --exclude-sensitivity."
    )
    .option("--out <dir>", "target directory (created with mode 0700; must be empty unless --force)")
    .option("--format <format>", exportFormatValues.join(" | "), "both")
    .option("--exclude-sensitivity <csv>", "leave out events of these sensitivities and everything that references them, e.g. legal_sensitive")
    .option("--include-embeddings", "also export life_embeddings (vectors as text)")
    .option("--include-telemetry", "also export life_recall_hits and the life_eval_* tables")
    .option("--with-blobs", "copy the exported blobs' bytes into <dir>/blobs/<sha256> (verified)")
    .option("--since <datetime>", "only rows created at or after this ISO 8601 time (incremental; not restorable on its own)")
    .option("--force", "write into a non-empty directory")
    .action(async (options: ExportCliOptions) => {
      const result = await exportArchive(options);
      printJson(result);
      if (!result.ok) process.exitCode = 1;
    });

  exportCommand
    .command("verify <dir>")
    .description("Check an export against its manifest (row counts, sha256 of every JSONL file and blob, blob problems). Exits non-zero on any problem.")
    .action(async (dir: string) => {
      const result = await verifyExport(path.resolve(dir));
      printJson(result);
      if (!result.ok) process.exitCode = 1;
    });
}
