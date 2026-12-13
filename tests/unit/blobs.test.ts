import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn()
}));

vi.mock("../../src/db/client.js", () => ({
  query: mocks.query,
  withTransaction: async (fn: (client: { query: typeof mocks.transactionQuery }) => Promise<unknown>) =>
    fn({ query: mocks.transactionQuery })
}));

import { blobSensitivity, listBlobTextsNeedingEmbedding } from "../../src/remote/blobQueries.js";
import {
  ingestBlob,
  pendingCandidatesSql,
  persistBlobRows,
  prepareBlob,
  processPendingExtractions,
  type PreparedBlob
} from "../../src/remote/blobs.js";
import { blobKey, sha256Hex, type BlobStore } from "../../src/remote/blobStore.js";
import type { ToolContext } from "../../src/remote/context.js";
import type { Queryable } from "../../src/remote/db-types.js";
import { ArchiveNotFoundError, ArchiveValidationError } from "../../src/remote/errors.js";
import { inheritFromPredecessor, LifeArchiveRepository, resetRecallCaches, type CaptureResult } from "../../src/remote/lifeArchive.js";
import { makePdf } from "./helpers/pdf.js";

const originalEnv = { ...process.env };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const ctx: ToolContext = { principal: { subject: "auth0|owner", clientId: "c", requestId: "r", scopes: ["memory:read", "memory:write"] } };

class MemoryBlobStore implements BlobStore {
  readonly kind = "local" as const;
  readonly objects = new Map<string, Uint8Array>();
  puts: string[] = [];
  async put(key: string, bytes: Uint8Array): Promise<"stored" | "exists"> {
    this.puts.push(key);
    if (this.objects.has(key)) return "exists";
    this.objects.set(key, bytes);
    return "stored";
  }
  async get(key: string) {
    const bytes = this.objects.get(key);
    return bytes ? { bytes, mime: null } : null;
  }
  async exists(key: string) {
    return this.objects.has(key);
  }
}

function prepared(bytes: Uint8Array, mime = "text/plain"): PreparedBlob {
  const sha256 = sha256Hex(bytes);
  return { sha256, byteSize: bytes.byteLength, mime, filename: "a.txt", storageKey: blobKey(sha256), stored: "stored" };
}

function capturedEvent(id: string) {
  const at = new Date("2026-12-01T00:00:00Z");
  return {
    event: {
      id, occurredAt: at, type: "document", sensitivity: "personal", title: "t", summary: null, body: null,
      confidence: "imported", createdByProfile: "x", sessionId: null, platform: "cli", sourceKind: "file",
      metadata: {}, createdAt: at, updatedAt: at, archivedAt: null
    },
    edges: [],
    entities: [],
    deduplicated: false,
    possibleDuplicates: []
  } as unknown as CaptureResult;
}

/** A Queryable that answers by SQL fragment and records every statement. */
function fakeDb(handlers: Array<[string, (params: unknown[]) => { rows: any[]; rowCount?: number }]>) {
  const calls: Array<[string, unknown[]]> = [];
  const db: Queryable = {
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push([sql, params]);
      for (const [fragment, handler] of handlers) {
        if (sql.includes(fragment)) {
          const result = handler(params);
          return { rows: result.rows, rowCount: result.rowCount ?? result.rows.length };
        }
      }
      return { rows: [], rowCount: 0 };
    })
  };
  return { db, calls };
}

describe.sequential("blob pipeline", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_EMBED_LEGAL_SENSITIVE;
    delete process.env.HERMES_UPLOAD_MAX_BYTES;
    delete process.env.HERMES_OCR_PROVIDER;
    process.env.LIFE_ARCHIVE_BLOB_STORE = "disabled";
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("prepareBlob", () => {
    it("hashes, stores under the content key and reports the prepared blob", async () => {
      const store = new MemoryBlobStore();
      const bytes = new TextEncoder().encode("hello");
      const result = await prepareBlob({ bytes, mime: "Text/Plain; charset=utf-8", filename: "../../notes/a.txt" }, { store });
      expect(result).toEqual({
        sha256: sha256Hex(bytes),
        byteSize: 5,
        mime: "text/plain",
        filename: "a.txt",
        storageKey: blobKey(sha256Hex(bytes)),
        stored: "stored"
      });
      expect((await prepareBlob({ bytes, mime: "text/plain" }, { store })).stored).toBe("exists");
    });

    it("rejects a declared type that does not match the sniffed binary type", async () => {
      const store = new MemoryBlobStore();
      await expect(prepareBlob({ bytes: new TextEncoder().encode("not a png"), mime: "image/png" }, { store })).rejects.toThrow(/does not match/);
      await expect(prepareBlob({ bytes: makePdf("x"), mime: "text/plain" }, { store })).rejects.toThrow(/does not match/);
      await expect(prepareBlob({ bytes: PNG, mime: "image/jpeg" }, { store })).rejects.toBeInstanceOf(ArchiveValidationError);
      expect(store.puts).toEqual([]);
    });

    it("rejects a sha256 mismatch, empty files, oversized files and types outside the allow-list", async () => {
      const store = new MemoryBlobStore();
      const bytes = new TextEncoder().encode("hello");
      await expect(prepareBlob({ bytes, mime: "text/plain", expectedSha256: "0".repeat(64) }, { store })).rejects.toThrow(/sha256/);
      await expect(prepareBlob({ bytes: new Uint8Array(), mime: "text/plain" }, { store })).rejects.toThrow(/empty/);
      process.env.HERMES_UPLOAD_MAX_BYTES = "1024";
      await expect(prepareBlob({ bytes: new Uint8Array(2_000), mime: "text/plain" }, { store })).rejects.toMatchObject({ status: 413 });
      await expect(prepareBlob({ bytes, mime: "application/zip" }, { store })).rejects.toMatchObject({ status: 415 });
      expect(store.puts).toEqual([]);
    });

    it("refuses with a clear 'not configured' error without a blob store", async () => {
      await expect(prepareBlob({ bytes: new TextEncoder().encode("x"), mime: "text/plain" })).rejects.toMatchObject({
        status: 503,
        message: expect.stringMatching(/Blob storage is not configured/)
      });
    });
  });

  describe("persistBlobRows", () => {
    it("runs every statement on the passed client and creates the event through captureInTransaction with onDuplicate 'allow'", async () => {
      const capture = vi.spyOn(LifeArchiveRepository.prototype, "captureInTransaction").mockResolvedValue(capturedEvent("life_evt_new"));
      const { db, calls } = fakeDb([["max(", () => ({ rows: [{ rank: 1 }] })]]);
      const blob = prepared(new TextEncoder().encode("doc"));
      const result = await persistBlobRows(db, blob, { newEvent: { title: "Lease contract", project: "Home" } }, ctx);
      expect(capture).toHaveBeenCalledTimes(1);
      expect(capture.mock.calls[0]![0]).toBe(db);
      expect(capture.mock.calls[0]![1]).toMatchObject({ type: "document", title: "Lease contract", project: "Home", sensitivity: "personal", onDuplicate: "allow", sourceKind: "file" });
      expect(capture.mock.calls[0]![2]).toBe(ctx);
      const sql = calls.map(([text]) => text);
      expect(sql[0]).toContain("insert into life_blobs");
      expect(sql[0]).toContain("on conflict (sha256) do nothing");
      expect(calls[0]![1]).toEqual([blob.sha256, blob.storageKey, 3, "text/plain", "a.txt", "auth0|owner"]);
      const source = calls.find(([text]) => text.includes("insert into life_sources"))!;
      expect(source[1]).toEqual([expect.stringMatching(/^life_src_/), "life_evt_new", "file", `blob:sha256/${blob.sha256}`, null, blob.sha256, JSON.stringify({ filename: "a.txt", mime: "text/plain", size: 3 })]);
      expect(sql.some((text) => text.includes("insert into life_blob_texts") && text.includes("'pending', 'pending'"))).toBe(true);
      expect(sql.some((text) => text.includes("delete from life_embeddings"))).toBe(false);
      expect(mocks.query).not.toHaveBeenCalled();
      expect(mocks.transactionQuery).not.toHaveBeenCalled();
      expect(result).toMatchObject({ event: { id: "life_evt_new", created: true }, extraction: { status: "pending" }, source: { kind: "file", sha256: blob.sha256 } });
    });

    it("attaches to an existing event, keeps an existing text row and drops blob_text vectors when a legal event now owns the blob", async () => {
      const { db, calls } = fakeDb([
        ["from life_events where id = $1", () => ({ rows: [{ id: "life_evt_legal", archived_at: null }] })],
        ["select status from life_blob_texts", () => ({ rows: [{ status: "ok" }] })],
        ["pg_advisory_xact_lock", () => ({ rows: [{ pg_advisory_xact_lock: "" }] })]
      ]);
      const blob = prepared(new TextEncoder().encode("contract"));
      const result = await persistBlobRows(db, blob, { eventId: "life_evt_legal", kind: "scan" }, ctx);
      expect(result.extraction.status).toBe("ok");
      const sql = calls.map(([text]) => text);
      expect(sql.some((text) => text.includes("insert into life_blob_texts"))).toBe(false);
      const deleted = calls.find(([text]) => text.includes("delete from life_embeddings"))!;
      // Every blob the (legal) event owns, after the per-blob advisory locks.
      expect(deleted[0]).toContain("hermes_object_type = 'blob_text' and hermes_object_id in (");
      expect(deleted[0]).toContain("e.sensitivity = 'legal_sensitive'");
      expect(deleted[1]).toEqual(["life_evt_legal"]);
      expect(sql.findIndex((text) => text.includes("pg_advisory_xact_lock"))).toBeLessThan(sql.indexOf(deleted[0]));
    });

    it("refuses an unknown or archived event and requires exactly one target", async () => {
      const blob = prepared(new TextEncoder().encode("x"));
      const archived = fakeDb([["from life_events where id = $1", () => ({ rows: [{ id: "e", archived_at: new Date() }] })]]);
      await expect(persistBlobRows(archived.db, blob, { eventId: "e" }, ctx)).rejects.toBeInstanceOf(ArchiveNotFoundError);
      const missing = fakeDb([]);
      await expect(persistBlobRows(missing.db, blob, { eventId: "nope" }, ctx)).rejects.toBeInstanceOf(ArchiveNotFoundError);
      await expect(persistBlobRows(missing.db, blob, {}, ctx)).rejects.toThrow(/exactly one/);
      await expect(persistBlobRows(missing.db, blob, { eventId: "e", newEvent: { title: "t" } }, ctx)).rejects.toThrow(/exactly one/);
    });

    it("ingestBlob = prepare, one transaction, no inline extraction by default", async () => {
      vi.spyOn(LifeArchiveRepository.prototype, "captureInTransaction").mockResolvedValue(capturedEvent("life_evt_1"));
      mocks.transactionQuery.mockResolvedValue({ rows: [], rowCount: 0 });
      const store = new MemoryBlobStore();
      const result = await ingestBlob({ bytes: new TextEncoder().encode("note"), mime: "text/plain", newEvent: { title: "Note" } }, ctx, { store });
      expect(result.event.id).toBe("life_evt_1");
      expect(mocks.transactionQuery.mock.calls.some(([sql]) => String(sql).includes("insert into life_blobs"))).toBe(true);
      expect(mocks.query).not.toHaveBeenCalled();
    });
  });

  describe("blob sensitivity and candidates", () => {
    it("takes the most restrictive sensitivity over ALL owning events (archived and superseded included)", async () => {
      const { db, calls } = fakeDb([["max(", () => ({ rows: [{ rank: 3 }] })]]);
      expect(await blobSensitivity(db, "a".repeat(64))).toBe("legal_sensitive");
      const sql = calls[0]![0];
      expect(sql).toContain("max((case e.sensitivity when 'public' then 0 when 'personal' then 1 when 'confidential' then 2 when 'legal_sensitive' then 3 else 2 end))");
      expect(sql).toContain("join life_events e on e.id = s.event_id");
      expect(sql).toContain("where s.sha256 = $1");
      expect(sql).not.toContain("archived_at");
      expect(sql).not.toContain("supersedes");
      const none = fakeDb([["max(", () => ({ rows: [{ rank: null }] })]]);
      expect(await blobSensitivity(none.db, "a".repeat(64))).toBe("personal");
    });

    it("never retries legal_sensitive skips; retry adds failed and ocr_disabled", () => {
      const normal = pendingCandidatesSql(false, false);
      expect(normal).toContain("t.status = 'pending'");
      expect(normal).not.toContain("failed");
      const retry = pendingCandidatesSql(true, true);
      expect(retry).toContain("t.status in ('pending', 'failed')");
      expect(retry).toContain("t.skip_reason = 'ocr_disabled'");
      expect(retry).not.toContain("legal_sensitive");
      expect(retry).toContain("and t.sha256 = $2");
    });

    it("the blob-text embedding sweep excludes blobs owned by a legal_sensitive event unless legal text is embedded", async () => {
      const { db, calls } = fakeDb([]);
      await listBlobTextsNeedingEmbedding(db, "m", 5, false);
      const [sql, params] = calls[0]!;
      expect(sql).toContain("($2::boolean or not exists (");
      expect(sql).toContain("le.sensitivity = 'legal_sensitive'");
      expect(sql).toContain("t.status = 'ok'");
      expect(sql).toContain("emb.hermes_object_type = 'blob_text'");
      expect(sql).toContain("j.object_type = 'blob_text'");
      expect(params).toEqual(["m", false, 5]);
    });
  });

  describe("processPendingExtractions", () => {
    function extractionDb(mime: string, sha256: string, rank: number, options: { failInsert?: string } = {}) {
      let inserts = 0;
      return fakeDb([
        ["from life_blob_texts t\n          join life_blobs b", () => ({ rows: [{ sha256, created_at: new Date(), mime_type: mime, original_filename: "f" }] })],
        ["max(", () => ({ rows: [{ rank }] })],
        [
          "insert into life_blob_texts",
          () => {
            inserts += 1;
            if (options.failInsert && inserts === 1) throw Object.assign(new Error("string is too long for tsvector"), { code: options.failInsert });
            return { rows: [], rowCount: 1 };
          }
        ]
      ]);
    }

    it("a legal_sensitive image is never sent to OCR and never embedded", async () => {
      process.env.HERMES_OCR_PROVIDER = "http";
      process.env.HERMES_OCR_API_KEY = "sk-ocr";
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      const store = new MemoryBlobStore();
      const sha = sha256Hex(PNG);
      await store.put(blobKey(sha), PNG);
      const { db, calls } = extractionDb("image/png", sha, 3);
      const embed = vi.fn();
      const result = await processPendingExtractions({ db, store, embed });
      expect(result.results).toEqual([expect.objectContaining({ sha256: sha, status: "skipped", skipReason: "legal_sensitive" })]);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(embed).not.toHaveBeenCalled();
      const insert = calls.find(([sql]) => sql.includes("insert into life_blob_texts"))!;
      expect(insert[1].slice(3, 5)).toEqual(["skipped", "legal_sensitive"]);
    });

    it("a personal image with OCR disabled is skipped as ocr_disabled", async () => {
      const store = new MemoryBlobStore();
      const sha = sha256Hex(PNG);
      await store.put(blobKey(sha), PNG);
      const { db } = extractionDb("image/png", sha, 1);
      const result = await processPendingExtractions({ db, store, embed: vi.fn() });
      expect(result.results[0]).toMatchObject({ status: "skipped", skipReason: "ocr_disabled" });
    });

    it("extracts a text blob, stores an ok row and embeds it; a legal text blob is extracted but not embedded", async () => {
      const bytes = new TextEncoder().encode("meeting notes about the roadmap");
      const sha = sha256Hex(bytes);
      const store = new MemoryBlobStore();
      await store.put(blobKey(sha), bytes);
      const embed = vi.fn().mockResolvedValue("stored");
      const personal = extractionDb("text/plain", sha, 1);
      const result = await processPendingExtractions({ db: personal.db, store, embed, workerFactory: null });
      expect(result.results[0]).toMatchObject({ status: "ok", extractor: "utf8", charCount: bytes.length, embedding: "stored" });
      expect(embed).toHaveBeenCalledWith(sha, "meeting notes about the roadmap", { mime: "text/plain", filename: "f", db: personal.db });
      const insert = personal.calls.find(([sql]) => sql.includes("insert into life_blob_texts"))!;
      expect(insert[1].slice(1)).toEqual([sha, "utf8", "ok", null, "meeting notes about the roadmap", null, bytes.length]);

      embed.mockClear();
      const legal = extractionDb("text/plain", sha, 3);
      const legalResult = await processPendingExtractions({ db: legal.db, store, embed, workerFactory: null });
      expect(legalResult.results[0]).toMatchObject({ status: "ok" });
      expect(legalResult.results[0]).not.toHaveProperty("embedding");
      expect(embed).not.toHaveBeenCalled();
    });

    it("writes a 'failed' row (text too large to index) on SQLSTATE 54000", async () => {
      const bytes = new TextEncoder().encode("big text");
      const sha = sha256Hex(bytes);
      const store = new MemoryBlobStore();
      await store.put(blobKey(sha), bytes);
      const embed = vi.fn();
      const { db, calls } = extractionDb("text/plain", sha, 1, { failInsert: "54000" });
      const result = await processPendingExtractions({ db, store, embed, workerFactory: null });
      expect(result.results[0]).toMatchObject({ status: "failed", error: "text too large to index" });
      const inserts = calls.filter(([sql]) => sql.includes("insert into life_blob_texts"));
      expect(inserts).toHaveLength(2);
      expect(inserts[1]![1].slice(3)).toEqual(["failed", null, null, "text too large to index", 0]);
      expect(embed).not.toHaveBeenCalled();
    });

    it("records a failed row when the stored bytes fail the integrity check", async () => {
      const bytes = new TextEncoder().encode("original");
      const sha = sha256Hex(bytes);
      const store = new MemoryBlobStore();
      await store.put(blobKey(sha), new TextEncoder().encode("tampered"));
      vi.spyOn(console, "error").mockImplementation(() => {});
      const { db } = extractionDb("text/plain", sha, 1);
      const result = await processPendingExtractions({ db, store, embed: vi.fn(), workerFactory: null });
      expect(result.results[0]).toMatchObject({ status: "failed", error: "Blob integrity check failed." });
    });

    it("does nothing without a blob store", async () => {
      const { db, calls } = fakeDb([]);
      expect(await processPendingExtractions({ db, store: null })).toEqual({ processed: 0, results: [], skipped: "blob_store_not_configured" });
      expect(calls).toEqual([]);
    });
  });

  describe("recall over extracted text", () => {
    it("adds a source_text list: latest ok text row per sha256, FTS OR-query or escaped substring, event filters incl. heads-only", async () => {
      resetRecallCaches();
      mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
      mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
        if (String(sql).includes("join life_blob_texts t")) return { rows: [{ id: "e_doc", score: 0.4 }], rowCount: 1 };
        if (String(sql).includes("= any($1::text[])")) {
          const at = new Date("2026-12-01T00:00:00Z");
          return {
            rows: (params[0] as string[]).map((id) => ({ id, occurred_at: at, type: "document", sensitivity: "personal", title: "Doc", summary: null, body_excerpt: null, body_chars: 0, confidence: "imported", created_by_profile: "x", session_id: null, platform: "cli", source_kind: "file", metadata: {}, created_at: at, updated_at: at, archived_at: null })),
            rowCount: 1
          };
        }
        return { rows: [], rowCount: 0 };
      });
      const results = await new LifeArchiveRepository().recall("50% Rabatt", { sessionId: "eval:x", project: "Home" });
      const call = mocks.transactionQuery.mock.calls.find(([sql]) => String(sql).includes("join life_blob_texts t"))!;
      const sql = String(call[0]);
      expect(sql).toContain("join life_sources s on s.event_id = e.id and s.sha256 is not null");
      expect(sql).toContain("join life_blob_texts t on t.sha256 = s.sha256 and t.status = 'ok'");
      expect(sql).toContain("and t.id = (select lt.id from life_blob_texts lt where lt.sha256 = s.sha256");
      expect(sql).toContain("t.search_vector @@ q.tsq");
      expect(sql).toContain("t.text ilike any($2::text[])");
      expect(sql).toContain("not exists (select 1 from life_edges s where s.relation = 'supersedes' and s.to_id = e.id");
      expect(sql).toContain("e.archived_at is null");
      expect(call[1]).toEqual(["50% Rabatt", ["%50\\% Rabatt%"], "%Home%", 50]);
      expect(results.map((item) => [item.event.id, item.matchKind, item.matchedBy])).toEqual([["e_doc", "keyword", ["source_text"]]]);
    });

    it("chain inheritance copies the sha256 of every source to the new head", async () => {
      const { db, calls } = fakeDb([]);
      await inheritFromPredecessor(db, "new", "old");
      const copy = calls.find(([sql]) => sql.includes("insert into life_sources"))!;
      expect(copy[0]).toContain("select 'life_src_' || replace(gen_random_uuid()::text, '-', ''), $1, kind, source_uri, external_id, sha256, captured_at");
      expect(copy[1]).toEqual(["new", "old"]);
    });
  });
});
