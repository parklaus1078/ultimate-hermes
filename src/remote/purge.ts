// Physical purge of an event (owner-only, local): the one escape hatch from the append-only rule,
// for a secret or legal material that must not stay in the archive at all. It runs with the OWNER
// database credential (the runtime role has no delete grant on archive tables and is refused
// here), in ONE transaction with life_archive.actor = 'owner:purge':
//   0. without --whole-chain, refuse a version in the middle of a chain (active predecessor and
//      active successor): deleting its edges would leave two current heads. Purging a head makes
//      its predecessor the current version again;
//   1. collect the event ids (the event, or its whole version chain with --whole-chain, following
//      supersedes edges whether archived or not) and the sha256s of their sources;
//   2. find the blobs that no other event owns;
//   3. delete life_edges (from / to), life_event_entities, life_embeddings (the events' vectors and
//      the orphaned blobs' blob_text vectors), life_embedding_jobs, life_external_refs,
//      life_sources, then life_blob_texts and life_blobs of the orphaned blobs, then the events
//      (life_recall_hits cascade; life_eval_queries.expected_event_id is set null);
//   4. write one life_audit_log row 'event.purge' (ids and sha256s only, never content).
// After the commit the orphaned storage objects are removed with deleteBlobObject, a purge-only
// function that is deliberately NOT part of the BlobStore interface (the archive never deletes
// bytes otherwise). A failed object delete is reported, never retried silently.
import { unlink } from "node:fs/promises";
import path from "node:path";
import { AwsClient } from "aws4fetch";
import pg from "pg";
import { loadConfig, type AppConfig } from "../config/env.js";
import { recordAudit } from "./audit.js";
import type { Queryable } from "./db-types.js";
import { VERSION_CHAIN_MAX_DEPTH } from "./edges.js";
import { ArchiveConflictError, ArchiveNotFoundError } from "./errors.js";

export const PURGE_ACTOR = "owner:purge";
export const DEFAULT_OWNER_DSN_ENV = "HERMES_MIGRATION_DATABASE_URL";

const BLOB_KEY_PATTERN = /^sha256\/([0-9a-f]{2})\/([0-9a-f]{64})$/;

export type PurgeInput = { eventId: string; wholeChain?: boolean };

export type PurgeResult = {
  eventIds: string[];
  sha256s: string[];
  orphanedBlobs: Array<{ sha256: string; storageKey: string }>;
  deleted: Record<string, number>;
};

/** All ids of the version chain of `eventId` (supersedes edges in both directions, archived ones included). */
async function chainIds(db: Queryable, eventId: string): Promise<string[]> {
  const result = await db.query(
    `with recursive walk(id, depth) as (
       select $1::text, 0
       union
       select case when s.from_id = w.id then s.to_id else s.from_id end, w.depth + 1
       from walk w
       join life_edges s on s.relation = 'supersedes' and (s.from_id = w.id or s.to_id = w.id)
       where w.depth < $2
     )
     select distinct id from walk`,
    [eventId, VERSION_CHAIN_MAX_DEPTH]
  );
  const ids = new Set<string>([eventId]);
  for (const row of result.rows as Array<Record<string, unknown>>) ids.add(String(row.id));
  return [...ids].sort();
}

/**
 * Refuses a single-event purge of a version in the middle of a chain (it has both an active
 * predecessor and an active successor): deleting its edges would split the chain and make the
 * stale predecessor a second current head. Purging a head is allowed (its predecessor becomes the
 * current version again), as is purging the oldest version.
 */
async function refuseMiddleOfChain(db: Queryable, eventId: string): Promise<void> {
  const result = await db.query(
    `select
       exists (select 1 from life_edges where relation = 'supersedes' and archived_at is null and from_id = $1) as has_predecessor,
       exists (select 1 from life_edges where relation = 'supersedes' and archived_at is null and to_id = $1) as has_successor`,
    [eventId]
  );
  const row = result.rows[0] as Record<string, unknown> | undefined;
  if (row?.has_predecessor === true && row?.has_successor === true) {
    throw new ArchiveConflictError(
      `Event ${eventId.slice(0, 200)} is in the middle of a version chain; purging it alone would split the chain. Use --whole-chain.`
    );
  }
}

/**
 * The purge statements, in order, on the caller's (owner) transaction. No begin / commit here.
 * Throws ArchiveNotFoundError for an unknown event id.
 */
export async function purgeInTransaction(db: Queryable, input: PurgeInput): Promise<PurgeResult> {
  await db.query("select set_config('life_archive.actor', $1, true), set_config('life_archive.reason', 'purge', true)", [PURGE_ACTOR]);
  const exists = await db.query(`select id from life_events where id = $1`, [input.eventId]);
  if (!exists.rows[0]) throw new ArchiveNotFoundError(`No event with id ${input.eventId.slice(0, 200)}.`);
  if (!input.wholeChain) await refuseMiddleOfChain(db, input.eventId);
  const eventIds = input.wholeChain ? await chainIds(db, input.eventId) : [input.eventId];

  const shaRows = await db.query(
    `select distinct sha256 from life_sources where event_id = any($1::text[]) and sha256 is not null order by sha256`,
    [eventIds]
  );
  const sha256s = (shaRows.rows as Array<Record<string, unknown>>).map((row) => String(row.sha256));
  const orphanRows = await db.query(
    `select b.sha256, b.storage_key from life_blobs b
     where b.sha256 = any($2::text[])
       and not exists (select 1 from life_sources s where s.sha256 = b.sha256 and not (s.event_id = any($1::text[])))
     order by b.sha256`,
    [eventIds, sha256s]
  );
  const orphanedBlobs = (orphanRows.rows as Array<Record<string, unknown>>).map((row) => ({
    sha256: String(row.sha256),
    storageKey: String(row.storage_key)
  }));
  const orphanShas = orphanedBlobs.map((blob) => blob.sha256);

  const deleted: Record<string, number> = {};
  const run = async (name: string, sql: string, params: unknown[]) => {
    const result = await db.query(sql, params);
    deleted[name] = (deleted[name] ?? 0) + (result.rowCount ?? 0);
  };
  await run("life_edges", `delete from life_edges where from_id = any($1::text[]) or to_id = any($1::text[])`, [eventIds]);
  await run("life_event_entities", `delete from life_event_entities where event_id = any($1::text[])`, [eventIds]);
  await run(
    "life_embeddings",
    `delete from life_embeddings
     where (hermes_object_type = 'event' and hermes_object_id = any($1::text[]))
        or (hermes_object_type = 'blob_text' and hermes_object_id = any($2::text[]))`,
    [eventIds, orphanShas]
  );
  await run(
    "life_embedding_jobs",
    `delete from life_embedding_jobs
     where (object_type = 'event' and object_id = any($1::text[]))
        or (object_type = 'blob_text' and object_id = any($2::text[]))`,
    [eventIds, orphanShas]
  );
  await run("life_external_refs", `delete from life_external_refs where hermes_object_id = any($1::text[])`, [eventIds]);
  await run("life_sources", `delete from life_sources where event_id = any($1::text[])`, [eventIds]);
  await run("life_blob_texts", `delete from life_blob_texts where sha256 = any($1::text[])`, [orphanShas]);
  await run("life_blobs", `delete from life_blobs where sha256 = any($1::text[])`, [orphanShas]);
  await run("life_events", `delete from life_events where id = any($1::text[])`, [eventIds]);

  await recordAudit(db, {
    actor: PURGE_ACTOR,
    action: "event.purge",
    targetType: "event",
    targetId: input.eventId,
    input: { eventId: input.eventId, wholeChain: Boolean(input.wholeChain) },
    output: { eventIds, sha256s, orphanedSha256s: orphanShas, deleted }
  });
  return { eventIds, sha256s, orphanedBlobs, deleted };
}

/**
 * Removes one stored object (purge only). Local store: unlink (a missing file is fine). S3: a
 * signed DELETE (200 / 204 / 404 are fine). The key must be a blobKey (sha256/<2 hex>/<sha256>).
 */
export async function deleteBlobObject(
  config: Pick<AppConfig, "blobStore" | "blobLocalDir" | "s3Endpoint" | "s3Region" | "s3Bucket" | "s3AccessKeyId" | "s3SecretAccessKey">,
  key: string,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init)
): Promise<"deleted" | "missing"> {
  const match = BLOB_KEY_PATTERN.exec(key);
  if (!match || match[2]!.slice(0, 2) !== match[1]) throw new Error("Invalid blob key.");
  if (config.blobStore === "local") {
    const file = path.join(path.resolve(config.blobLocalDir), "sha256", match[1]!, match[2]!);
    try {
      await unlink(file);
      return "deleted";
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw new Error(`Local blob delete failed (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
    }
  }
  if (config.blobStore === "s3") {
    if (!config.s3Endpoint || !config.s3Region || !config.s3Bucket || !config.s3AccessKeyId || !config.s3SecretAccessKey) {
      throw new Error("Blob storage is not configured (S3 settings missing).");
    }
    const client = new AwsClient({
      accessKeyId: config.s3AccessKeyId,
      secretAccessKey: config.s3SecretAccessKey,
      service: "s3",
      region: config.s3Region
    });
    const url = `${config.s3Endpoint.replace(/\/+$/, "")}/${encodeURIComponent(config.s3Bucket)}/${key}`;
    const signed = await client.sign(url, { method: "DELETE" });
    let response: Response;
    try {
      response = await fetchImpl(signed);
    } catch {
      throw new Error("Blob store DELETE failed: network error.");
    }
    if (response.status === 404) return "missing";
    if (!response.ok) throw new Error(`Blob store DELETE failed: ${response.status}.`);
    return "deleted";
  }
  throw new Error("Blob storage is not configured (LIFE_ARCHIVE_BLOB_STORE=disabled).");
}

/** A connected client: queries plus end(). */
export type PurgeConnection = Queryable & { end: () => Promise<void> };

export type RunPurgeOptions = {
  eventId: string;
  confirm: string;
  wholeChain?: boolean;
  /** Name of the env var holding the OWNER DSN (default HERMES_MIGRATION_DATABASE_URL). */
  ownerDsnEnv?: string;
};

export type RunPurgeDeps = {
  env?: NodeJS.ProcessEnv;
  connect?: (dsn: string) => Promise<PurgeConnection>;
  config?: AppConfig;
  deleteObject?: (key: string) => Promise<"deleted" | "missing">;
};

export type RunPurgeResult = PurgeResult & {
  storage: Array<{ sha256: string; outcome: "deleted" | "missing" | "failed"; error?: string }>;
};

async function connectPg(dsn: string): Promise<PurgeConnection> {
  const client = new pg.Client({ connectionString: dsn, application_name: "life-archive-purge" });
  await client.connect();
  return {
    query: (text, params) => client.query(text, params as unknown[] | undefined),
    end: () => client.end()
  };
}

/**
 * The `life purge` command: refuses a mismatched --confirm, a missing owner DSN, the runtime DSN
 * and a connection whose current_user is hermes_runtime; then runs purgeInTransaction in one
 * transaction and, after the commit, deletes the orphaned storage objects.
 */
export async function runPurge(options: RunPurgeOptions, deps: RunPurgeDeps = {}): Promise<RunPurgeResult> {
  const eventId = options.eventId.trim();
  if (!eventId) throw new Error("An event id is required.");
  if (options.confirm !== eventId) throw new Error("Refusing to purge: --confirm must repeat the event id exactly.");
  const env = deps.env ?? process.env;
  const dsnEnv = options.ownerDsnEnv?.trim() || DEFAULT_OWNER_DSN_ENV;
  if (!/^[A-Z][A-Z0-9_]{0,100}$/.test(dsnEnv)) throw new Error("--owner-dsn-env must name an environment variable.");
  const dsn = env[dsnEnv]?.trim();
  if (!dsn) throw new Error(`Refusing to purge: ${dsnEnv} is not set (it must hold the OWNER / migration database URL).`);
  const runtimeDsn = env.HERMES_RUNTIME_DATABASE_URL?.trim();
  if (runtimeDsn && runtimeDsn === dsn) {
    throw new Error(`Refusing to purge: ${dsnEnv} is the runtime database URL. Use the owner / migration credential.`);
  }
  const connection = await (deps.connect ?? connectPg)(dsn);
  let result: PurgeResult;
  try {
    const who = await connection.query("select current_user as role");
    if (String(who.rows[0]?.role ?? "") === "hermes_runtime") {
      throw new Error("Refusing to purge: the connection is the hermes_runtime role. Use the owner / migration credential.");
    }
    await connection.query("begin");
    try {
      result = await purgeInTransaction(connection, { eventId, wholeChain: options.wholeChain });
      await connection.query("commit");
    } catch (error) {
      await connection.query("rollback").catch(() => {});
      throw error;
    }
  } finally {
    await connection.end().catch(() => {});
  }
  const config = deps.config ?? loadConfig();
  const deleteObject = deps.deleteObject ?? ((key: string) => deleteBlobObject(config, key));
  const storage: RunPurgeResult["storage"] = [];
  for (const blob of result.orphanedBlobs) {
    try {
      storage.push({ sha256: blob.sha256, outcome: await deleteObject(blob.storageKey) });
    } catch (error) {
      storage.push({ sha256: blob.sha256, outcome: "failed", error: error instanceof Error ? error.message.slice(0, 300) : "error" });
    }
  }
  return { ...result, storage };
}
