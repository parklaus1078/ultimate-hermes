// Blob ingestion, extraction, source_text recall, get_event source_text and chain inheritance
// against an in-memory PGlite database with all migrations applied, executed as hermes_runtime,
// with a local-directory blob store and the deterministic local embedding provider.
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

vi.mock("../../src/db/client.js", () => {
  const run = async (target: { query: PGlite["query"] }, text: string, params: unknown[] = []) => {
    const result = await target.query<Row>(text, params);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  return {
    query: (text: string, params?: unknown[]) => run(holder.db, text, params),
    withTransaction: (fn: (client: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) =>
      holder.db.transaction((tx) => fn({ query: (text: string, params?: unknown[]) => run(tx, text, params) }))
  };
});

import { blobAccess, blobSensitivity, ingestBlob, processPendingExtractions } from "../../src/remote/blobs.js";
import { localContext } from "../../src/remote/context.js";
import { resetLifeEmbeddingProvider, runBlobTextEmbeddingSweep } from "../../src/remote/embeddingPipeline.js";
import { LifeArchiveRepository, resetRecallCaches } from "../../src/remote/lifeArchive.js";
import { remoteTools } from "../../src/remote/tools.js";
import { makePdf } from "./helpers/pdf.js";

const originalEnv = { ...process.env };
const pool = { query: async (text: string, params?: unknown[]) => {
  const result = await holder.db.query<Row>(text, params);
  return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
} };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9, 9]);

describe.sequential("blob storage on PGlite as hermes_runtime", () => {
  let dir: string;
  let leaseEventId = "";
  let leaseSha = "";

  beforeAll(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "life-blobs-pglite-"));
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    process.env.LIFE_ARCHIVE_BLOB_STORE = "local";
    process.env.LIFE_ARCHIVE_BLOB_LOCAL_DIR = dir;
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_EMBED_LEGAL_SENSITIVE;
    delete process.env.HERMES_OCR_PROVIDER;
    resetLifeEmbeddingProvider();
    resetRecallCaches();
    vi.spyOn(console, "log").mockImplementation(() => {});
    const db = await PGlite.create({ extensions: { vector, pg_trgm } });
    holder.db = db;
    for (const role of ["anon", "authenticated", "service_role"]) await db.exec(`create role ${role} nologin`);
    await db.exec("create table schema_migrations (id text primary key, applied_at timestamptz not null default now())");
    const migrations = new URL("../../src/db/migrations/", import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(file, migrations), "utf8"));
    }
    await db.exec(`
      insert into life_events (id, type, title, sensitivity) values ('legal_case', 'legal', 'Court case', 'legal_sensitive');
      set role hermes_runtime;
    `);
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    resetLifeEmbeddingProvider();
    vi.restoreAllMocks();
    await holder.db.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("ingests a PDF as a new document event, extracts its text inline and embeds it as blob_text", async () => {
    const result = await ingestBlob(
      { bytes: makePdf("Kuendigungsfrist drei Monate"), mime: "application/pdf", filename: "lease.pdf", newEvent: { title: "Apartment lease", project: "Home" } },
      localContext(),
      { extractInline: true }
    );
    leaseEventId = result.event.id;
    leaseSha = result.blob.sha256;
    expect(result).toMatchObject({ event: { created: true }, extraction: { status: "ok" }, extracted: { extractor: "unpdf", embedding: "stored" } });
    const event = (await pool.query("select type, confidence, source_kind from life_events where id = $1", [leaseEventId])).rows[0];
    expect(event).toEqual({ type: "document", confidence: "imported", source_kind: "file" });
    const texts = (await pool.query("select status, extractor from life_blob_texts where sha256 = $1 order by created_at", [leaseSha])).rows;
    expect(texts.map((row) => row.status)).toEqual(["pending", "ok"]);
    const vectors = (await pool.query("select sensitivity, chunk_count from life_embeddings where hermes_object_type = 'blob_text' and hermes_object_id = $1", [leaseSha])).rows;
    expect(vectors).toEqual([{ sensitivity: "personal", chunk_count: 1 }]);
    // A second upload of the same bytes is content-addressed: no new blob row, no new pending row.
    const again = await ingestBlob({ bytes: makePdf("Kuendigungsfrist drei Monate"), mime: "application/pdf", eventId: leaseEventId }, localContext());
    expect(again).toMatchObject({ blob: { stored: "exists" }, extraction: { status: "ok" } });
    expect((await pool.query("select count(*)::int as n from life_blob_texts where sha256 = $1", [leaseSha])).rows[0]!.n).toBe(2);
    // memory_status shows the file backlog next to the event backlog.
    expect(await new LifeArchiveRepository().memoryStatus()).toMatchObject({ blobs: 1, blobTexts: 1, pendingExtractions: 0, blobTextsWithoutEmbeddings: 0 });
    // embed-backfill --dry-run reports the same backlog; for another model the text still needs a vector.
    expect(await new LifeArchiveRepository().countBlobTextsNeedingEmbedding("local-deterministic-v1")).toBe(0);
    expect(await new LifeArchiveRepository().countBlobTextsNeedingEmbedding("other-model")).toBe(1);
  });

  it("recall finds the event through the extracted text (source_text list, keyword match kind)", async () => {
    const result = (await remoteTools.recall_events({ query: "Kuendigungsfrist", sessionId: "eval:blob" })) as { results: Array<{ event: { id: string }; matchedBy: string[]; matchKind: string }> };
    const hit = result.results.find((item) => item.event.id === leaseEventId);
    expect(hit?.matchedBy).toContain("source_text");
    expect(hit?.matchKind).toMatch(/^keyword/);
  });

  it("get_event include source_text returns the text, the extraction status and the download path", async () => {
    const result = (await remoteTools.get_event({ id: leaseEventId, include: ["sources", "source_text"], maxChars: 500 }, localContext())) as Record<string, any>;
    expect(result.sourceText).toEqual([
      expect.objectContaining({
        sha256: leaseSha,
        mime: "application/pdf",
        filename: "lease.pdf",
        extraction: { status: "ok", extractor: "unpdf", charCount: expect.any(Number), skipReason: null },
        text: expect.stringContaining("Kuendigungsfrist"),
        truncated: false,
        downloadPath: `/api/v1/blobs/${leaseSha}`
      })
    ]);
    expect(result.sources[0].blob).toMatchObject({ mime: "application/pdf", downloadPath: `/api/v1/blobs/${leaseSha}` });
  });

  it("after a supersede the head inherits the source row and is the one that matches", async () => {
    const corrected = (await remoteTools.capture_event({ type: "document", title: "Apartment lease (signed)", project: "Home", supersedes: leaseEventId }, localContext())) as { event: { id: string } };
    const copied = (await pool.query("select sha256, metadata->>'copiedFrom' as copied from life_sources where event_id = $1", [corrected.event.id])).rows;
    expect(copied).toHaveLength(2);
    expect(copied.every((row) => row.sha256 === leaseSha && row.copied)).toBe(true);
    const result = (await remoteTools.recall_events({ query: "Kuendigungsfrist", sessionId: "eval:blob" })) as { results: Array<{ event: { id: string }; matchedBy: string[] }> };
    const ids = result.results.map((item) => item.event.id);
    expect(ids).toContain(corrected.event.id);
    expect(ids).not.toContain(leaseEventId);
    // A new file for the old version is refused with the current head named.
    await expect(
      ingestBlob({ bytes: new TextEncoder().encode("addendum"), mime: "text/plain", eventId: leaseEventId }, localContext())
    ).rejects.toThrow(new RegExp(`attach the file to the current version ${corrected.event.id}`));
  });

  it("linking a legal_sensitive event makes the blob legal: its blob_text vectors are deleted and not re-created", async () => {
    await ingestBlob({ bytes: makePdf("Kuendigungsfrist drei Monate"), mime: "application/pdf", eventId: "legal_case" }, localContext());
    expect(await blobSensitivity(pool, leaseSha)).toBe("legal_sensitive");
    expect((await pool.query("select count(*)::int as n from life_embeddings where hermes_object_type = 'blob_text' and hermes_object_id = $1", [leaseSha])).rows[0]!.n).toBe(0);
    expect(await runBlobTextEmbeddingSweep({ limit: 10 })).toMatchObject({ attempted: 0 });
  });

  async function blobTextVectors(sha: string): Promise<number> {
    return Number((await pool.query("select count(*)::int as n from life_embeddings where hermes_object_type = 'blob_text' and hermes_object_id = $1", [sha])).rows[0]!.n);
  }

  async function embeddedPdf(text: string, title: string): Promise<{ eventId: string; sha: string }> {
    const result = await ingestBlob({ bytes: makePdf(text), mime: "application/pdf", filename: `${title}.pdf`, newEvent: { title } }, localContext(), { extractInline: true });
    expect(result.extracted).toMatchObject({ embedding: "stored" });
    expect(await blobTextVectors(result.blob.sha256)).toBeGreaterThan(0);
    return { eventId: result.event.id, sha: result.blob.sha256 };
  }

  it("a legal_sensitive supersede of a blob-owning event deletes the inherited blob's blob_text vectors", async () => {
    const { eventId, sha } = await embeddedPdf("Mietvertrag Nebenkosten Abrechnung", "Utility contract");
    await remoteTools.capture_event({ type: "legal", title: "Utility dispute", sensitivity: "legal_sensitive", supersedes: eventId }, localContext());
    expect(await blobSensitivity(pool, sha)).toBe("legal_sensitive");
    expect(await blobTextVectors(sha)).toBe(0);
    expect(await runBlobTextEmbeddingSweep({ limit: 10 })).toMatchObject({ attempted: 0 });
  });

  it("link_source with the sha256 of an embedded blob to a legal_sensitive event deletes its blob_text vectors", async () => {
    const { sha } = await embeddedPdf("Arbeitsvertrag Probezeit sechs Monate", "Employment contract");
    await remoteTools.link_source({ event_id: "legal_case", kind: "file", source_uri: `blob:sha256/${sha}`, sha256: sha }, localContext());
    expect(await blobTextVectors(sha)).toBe(0);
  });

  it("replaceObjectEmbeddings re-checks the blob's owners and writes no blob_text vectors for a legal blob", async () => {
    const { sha } = await embeddedPdf("Versicherung Police Nummer", "Insurance policy");
    await pool.query("delete from life_embeddings where hermes_object_type = 'blob_text' and hermes_object_id = $1", [sha]);
    await pool.query("insert into life_sources (id, event_id, kind, source_uri, sha256) values ('life_src_race', 'legal_case', 'file', 'blob:race', $1)", [sha]);
    const written = await new LifeArchiveRepository().replaceObjectEmbeddings("blob_text", sha, "personal", "local", "hash", [[0.1, 0.2]]);
    expect(written).toBe(false);
    expect(await blobTextVectors(sha)).toBe(0);
  });

  it("images without OCR are skipped (ocr_disabled) and retried; legal skips are never retried", async () => {
    const personal = await ingestBlob({ bytes: PNG, mime: "image/png", newEvent: { title: "Whiteboard photo" } }, localContext(), { extractInline: true });
    expect(personal.extraction.status).toBe("skipped");
    const legalPng = new Uint8Array([...PNG, 1]);
    const legal = await ingestBlob({ bytes: legalPng, mime: "image/png", eventId: "legal_case" }, localContext(), { extractInline: true });
    expect(legal.extracted).toMatchObject({ status: "skipped", skipReason: "legal_sensitive" });
    const retry = await processPendingExtractions({ retry: true, limit: 10 });
    expect(retry.results.map((item) => item.sha256)).toEqual([personal.blob.sha256]);
    expect(retry.results[0]).toMatchObject({ status: "skipped", skipReason: "ocr_disabled" });
  });

  it("link_source cannot revive an archived-only blob for a non-admin, nor link to a superseded or archived event", async () => {
    const owner = await ingestBlob({ bytes: new TextEncoder().encode("archived only blob text"), mime: "text/plain", newEvent: { title: "Archived owner" } }, localContext());
    const sha = owner.blob.sha256;
    const target = (await remoteTools.capture_event({ type: "document", title: "Innocent target" }, localContext())) as { event: { id: string } };
    await holder.db.query("select set_config('life_archive.actor', 'test', false)");
    await holder.db.query("update life_events set archived_at = now() where id = $1", [owner.event.id]);
    expect((await blobAccess(pool, sha))?.activeOwner).toBe(false);
    const writer = { principal: { subject: "writer", clientId: "c", requestId: null, scopes: ["memory:read", "memory:write"] } };
    await expect(
      remoteTools.link_source({ event_id: target.event.id, kind: "file", source_uri: "x", sha256: sha }, writer)
    ).rejects.toThrow(/No active blob/);
    expect((await blobAccess(pool, sha))?.activeOwner).toBe(false);
    // An archived or superseded target is refused for everyone.
    await expect(
      remoteTools.link_source({ event_id: owner.event.id, kind: "file", source_uri: "x", sha256: "b".repeat(64) }, localContext())
    ).rejects.toThrow(/No active event/);
    const v2 = (await remoteTools.capture_event({ type: "document", title: "Innocent target v2", supersedes: target.event.id }, localContext())) as { event: { id: string } };
    await expect(
      remoteTools.link_source({ event_id: target.event.id, kind: "file", source_uri: "x", sha256: "b".repeat(64) }, localContext())
    ).rejects.toThrow(/superseded/);
    // An admin may relink it deliberately.
    await remoteTools.link_source({ event_id: v2.event.id, kind: "file", source_uri: "x", sha256: sha }, localContext());
    expect((await blobAccess(pool, sha))?.activeOwner).toBe(true);
    await holder.db.query("select set_config('life_archive.actor', '', false)");
  });
});
