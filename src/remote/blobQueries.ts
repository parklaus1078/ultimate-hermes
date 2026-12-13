// SQL helpers shared by the blob pipeline (blobs.ts), blob-text embeddings (embeddingPipeline.ts)
// and reads (lifeArchive.ts). Kept separate so those modules do not import each other.
import type { Queryable } from "./db-types.js";
import { sensitivityValues, type Sensitivity } from "./schemas.js";

/**
 * SQL rank of an event sensitivity (public 0 .. legal_sensitive 3, same order as
 * sensitivityRank); an unknown value counts as confidential.
 */
export function sensitivityRankSql(column: string): string {
  return `(case ${column} when 'public' then 0 when 'personal' then 1 when 'confidential' then 2 when 'legal_sensitive' then 3 else 2 end)`;
}

/** Latest life_blob_texts row id of `shaExpr` (the latest row per sha256 is authoritative). */
export function latestBlobTextIdSql(shaExpr: string): string {
  return `(select lt.id from life_blob_texts lt where lt.sha256 = ${shaExpr}
           order by lt.created_at desc, (lt.status <> 'pending') desc, lt.id desc limit 1)`;
}

/**
 * Sensitivity of a blob, derived at use time: the most restrictive sensitivity among ALL events
 * that own the sha256 through life_sources (archived and superseded ones included -
 * conservative). A blob without an owning event counts as personal.
 */
export async function blobSensitivity(db: Queryable, sha256: string): Promise<Sensitivity> {
  const result = await db.query(
    `select max(${sensitivityRankSql("e.sensitivity")}) as rank
     from life_sources s
     join life_events e on e.id = s.event_id
     where s.sha256 = $1`,
    [sha256]
  );
  const rank = result.rows[0]?.rank;
  if (rank === null || rank === undefined) return "personal";
  return sensitivityValues[Math.max(0, Math.min(3, Number(rank)))]!;
}

/** `not exists (an owning event is legal_sensitive)` for a blob sha256 expression. */
export function noLegalOwnerSql(shaExpr: string): string {
  return `not exists (
           select 1 from life_sources ls join life_events le on le.id = ls.event_id
           where ls.sha256 = ${shaExpr} and le.sensitivity = 'legal_sensitive'
         )`;
}

/**
 * `exists (a non-archived event owns the blob)` for a blob sha256 expression. Blobs whose owners
 * are all archived are not (re-)embedded: archiving an event deletes the blob_text vectors of
 * blobs it leaves without an active owner.
 */
export function activeOwnerSql(shaExpr: string): string {
  return `exists (
           select 1 from life_sources os join life_events oe on oe.id = os.event_id
           where os.sha256 = ${shaExpr} and oe.archived_at is null
         )`;
}

/**
 * Transaction-scoped advisory lock key of a blob's 'blob_text' embeddings. Every writer of
 * blob_text vectors (replaceObjectEmbeddings) and every path that gives a blob a legal_sensitive
 * owner (deleteLegalBlobEmbeddings) takes it, so the legal check and the vector write cannot
 * interleave with a concurrent legal link.
 */
export function blobTextLockKeySql(shaExpr: string): string {
  return `hashtextextended('life_blob_text:' || ${shaExpr}, 0)`;
}

/**
 * When `eventId` is legal_sensitive (and legal text is not embedded) deletes the 'blob_text'
 * embeddings of every blob the event owns through life_sources, under the per-blob lock (taken
 * in sha256 order). Call it on the caller's transaction after any write that gives the event a
 * blob source: an upload, link_source with a sha256, or chain inheritance on supersede.
 * Returns the number of deleted vectors.
 */
export async function deleteLegalBlobEmbeddings(db: Queryable, eventId: string, embedLegalSensitive: boolean): Promise<number> {
  if (embedLegalSensitive) return 0;
  const owned = `select distinct s.sha256
                 from life_sources s join life_events e on e.id = s.event_id
                 where s.event_id = $1 and s.sha256 is not null and e.sensitivity = 'legal_sensitive'`;
  const locked = await db.query(
    `select pg_advisory_xact_lock(${blobTextLockKeySql("q.sha256")}) from (${owned} order by 1) q`,
    [eventId]
  );
  if (locked.rows.length === 0) return 0;
  const deleted = await db.query(
    `delete from life_embeddings where hermes_object_type = 'blob_text' and hermes_object_id in (${owned})`,
    [eventId]
  );
  return deleted.rowCount ?? 0;
}

export type BlobTextForEmbedding ={ sha256: string; textId: string; text: string; mime: string; filename: string | null };

/**
 * Blob texts whose latest row is 'ok', that have a non-archived owning event, and that have no embedding for `model` and no dead /
 * not-yet-due embedding job, oldest first. Unless includeLegal, blobs owned by any
 * legal_sensitive event are excluded.
 */
export async function listBlobTextsNeedingEmbedding(
  db: Queryable,
  model: string,
  limit: number,
  includeLegal: boolean
): Promise<BlobTextForEmbedding[]> {
  const result = await db.query(
    `select t.sha256, t.id, t.text, b.mime_type, b.original_filename
     from life_blob_texts t
     join life_blobs b on b.sha256 = t.sha256
     where t.status = 'ok'
       and t.id = ${latestBlobTextIdSql("t.sha256")}
       and ($2::boolean or ${noLegalOwnerSql("t.sha256")})
       and ${activeOwnerSql("t.sha256")}
       and not exists (
         select 1 from life_embeddings emb
         where emb.hermes_object_type = 'blob_text' and emb.hermes_object_id = t.sha256 and emb.embedding_model = $1
       )
       and not exists (
         select 1 from life_embedding_jobs j
         where j.object_type = 'blob_text' and j.object_id = t.sha256 and j.embedding_model = $1
           and (j.status = 'dead' or j.next_attempt_at > now())
       )
     order by t.created_at asc
     limit $3`,
    [model, includeLegal, limit]
  );
  return result.rows.map((row: Record<string, unknown>) => ({
    sha256: String(row.sha256),
    textId: String(row.id),
    text: String(row.text ?? ""),
    mime: String(row.mime_type),
    filename: row.original_filename == null ? null : String(row.original_filename)
  }));
}
