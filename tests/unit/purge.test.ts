// `life purge` (src/remote/purge.ts): guard rails (confirm, owner DSN, runtime role refused),
// statement order on one transaction, the audit row, and the purge-only object delete.
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteBlobObject, purgeInTransaction, runPurge, type PurgeConnection } from "../../src/remote/purge.js";
import type { BlobStore } from "../../src/remote/blobStore.js";

const SHA = "ab".repeat(32);
const KEY = `sha256/ab/${SHA}`;

function fakeConnection(options: { role?: string; failOn?: string; middleOfChain?: boolean } = {}) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const connection: PurgeConnection & { ended: boolean } = {
    ended: false,
    query: vi.fn(async (sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      if (options.failOn && sql.includes(options.failOn)) throw new Error("boom");
      if (sql.startsWith("select current_user")) return { rows: [{ role: options.role ?? "postgres" }], rowCount: 1 };
      if (sql.startsWith("select id from life_events")) return { rows: [{ id: params[0] }], rowCount: 1 };
      if (sql.includes("as has_predecessor")) {
        const middle = Boolean(options.middleOfChain);
        return { rows: [{ has_predecessor: middle, has_successor: middle }], rowCount: 1 };
      }
      if (sql.includes("with recursive walk")) return { rows: [{ id: "life_evt_v1" }, { id: "life_evt_v2" }], rowCount: 2 };
      if (sql.startsWith("select distinct sha256")) return { rows: [{ sha256: SHA }], rowCount: 1 };
      if (sql.startsWith("select b.sha256, b.storage_key")) return { rows: [{ sha256: SHA, storage_key: KEY }], rowCount: 1 };
      return { rows: [], rowCount: 1 };
    }),
    end: vi.fn(async () => {
      connection.ended = true;
    })
  };
  return { connection, calls };
}

const env = { HERMES_MIGRATION_DATABASE_URL: "postgres://owner:pw@db/archive", HERMES_RUNTIME_DATABASE_URL: "postgres://hermes_runtime:pw@db/archive" };
const config = { blobStore: "disabled" } as never;

describe("purge", () => {
  it("refuses a missing or mismatched --confirm", async () => {
    const connect = vi.fn();
    await expect(runPurge({ eventId: "life_evt_1", confirm: "" }, { env, connect })).rejects.toThrow(/--confirm/);
    await expect(runPurge({ eventId: "life_evt_1", confirm: "life_evt_2" }, { env, connect })).rejects.toThrow(/--confirm/);
    expect(connect).not.toHaveBeenCalled();
  });

  it("refuses a missing owner DSN and the runtime DSN", async () => {
    const connect = vi.fn();
    await expect(runPurge({ eventId: "e", confirm: "e" }, { env: {}, connect })).rejects.toThrow(/HERMES_MIGRATION_DATABASE_URL is not set/);
    await expect(
      runPurge({ eventId: "e", confirm: "e", ownerDsnEnv: "HERMES_RUNTIME_DATABASE_URL" }, { env, connect })
    ).rejects.toThrow(/runtime database URL/);
    await expect(runPurge({ eventId: "e", confirm: "e", ownerDsnEnv: "bad name;" }, { env, connect })).rejects.toThrow(/environment variable/);
    expect(connect).not.toHaveBeenCalled();
  });

  it("refuses a connection that is the hermes_runtime role before any write", async () => {
    const { connection, calls } = fakeConnection({ role: "hermes_runtime" });
    await expect(runPurge({ eventId: "e", confirm: "e" }, { env, connect: async () => connection, config })).rejects.toThrow(/hermes_runtime/);
    expect(calls.map((call) => call.sql)).toEqual(["select current_user as role"]);
    expect(connection.ended).toBe(true);
  });

  it("deletes in dependency order inside one transaction, audits, then removes orphaned objects", async () => {
    const { connection, calls } = fakeConnection();
    const deleteObject = vi.fn(async () => "deleted" as const);
    const result = await runPurge({ eventId: "life_evt_v2", confirm: "life_evt_v2", wholeChain: true }, { env, connect: async () => connection, config, deleteObject });
    const sql = calls.map((call) => call.sql.replace(/\s+/g, " ").trim());
    const order = [
      "select current_user",
      "begin",
      "select set_config('life_archive.actor', $1, true)",
      "select id from life_events",
      "with recursive walk",
      "select distinct sha256 from life_sources",
      "select b.sha256, b.storage_key from life_blobs",
      "delete from life_edges",
      "delete from life_event_entities",
      "delete from life_embeddings",
      "delete from life_embedding_jobs",
      "delete from life_external_refs",
      "delete from life_sources",
      "delete from life_blob_texts",
      "delete from life_blobs",
      "delete from life_events",
      "insert into life_audit_log",
      "commit"
    ];
    expect(sql.map((text) => order.find((prefix) => text.startsWith(prefix)) ?? text)).toEqual(order);
    expect(calls[2]!.params).toEqual(["owner:purge"]);
    const audit = calls.find((call) => call.sql.includes("insert into life_audit_log"))!;
    expect(audit.params[1]).toBe("owner:purge");
    expect(audit.params[2]).toBe("event.purge");
    expect(JSON.parse(String(audit.params[7]))).toMatchObject({ eventIds: ["life_evt_v1", "life_evt_v2"], sha256s: [SHA], orphanedSha256s: [SHA] });
    expect(deleteObject).toHaveBeenCalledWith(KEY);
    expect(result.storage).toEqual([{ sha256: SHA, outcome: "deleted" }]);
    expect(connection.ended).toBe(true);
  });

  it("rolls back and deletes no object when a statement fails", async () => {
    const { connection, calls } = fakeConnection({ failOn: "delete from life_sources" });
    const deleteObject = vi.fn();
    await expect(runPurge({ eventId: "e", confirm: "e" }, { env, connect: async () => connection, config, deleteObject })).rejects.toThrow("boom");
    expect(calls.at(-1)!.sql).toBe("rollback");
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it("refuses a single-event purge of a version in the middle of a chain and writes nothing", async () => {
    const { connection, calls } = fakeConnection({ middleOfChain: true });
    const deleteObject = vi.fn();
    await expect(runPurge({ eventId: "life_evt_v2", confirm: "life_evt_v2" }, { env, connect: async () => connection, config, deleteObject })).rejects.toThrow(/--whole-chain/);
    expect(calls.some((call) => /^\s*delete/i.test(call.sql))).toBe(false);
    expect(calls.at(-1)!.sql).toBe("rollback");
    expect(deleteObject).not.toHaveBeenCalled();
  });

  it("purges only the event itself without --whole-chain", async () => {
    const { connection, calls } = fakeConnection();
    const result = await purgeInTransaction(connection, { eventId: "life_evt_x" });
    expect(result.eventIds).toEqual(["life_evt_x"]);
    expect(calls.some((call) => call.sql.includes("with recursive"))).toBe(false);
  });

  it("reports a failed object delete without failing the committed purge", async () => {
    const { connection } = fakeConnection();
    const result = await runPurge(
      { eventId: "e", confirm: "e" },
      { env, connect: async () => connection, config, deleteObject: async () => Promise.reject(new Error("Blob store DELETE failed: 500.")) }
    );
    expect(result.storage).toEqual([{ sha256: SHA, outcome: "failed", error: "Blob store DELETE failed: 500." }]);
  });
});

describe.sequential("deleteBlobObject", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "purge-blob-"));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("unlinks a local object and treats a missing one as fine; refuses a non-blob key", async () => {
    const local = { blobStore: "local", blobLocalDir: dir } as never;
    await mkdir(path.join(dir, "sha256", "ab"), { recursive: true });
    await writeFile(path.join(dir, "sha256", "ab", SHA), "abc");
    expect(await deleteBlobObject(local, KEY)).toBe("deleted");
    await expect(stat(path.join(dir, "sha256", "ab", SHA))).rejects.toThrow();
    expect(await deleteBlobObject(local, KEY)).toBe("missing");
    await expect(deleteBlobObject(local, "../../etc/passwd")).rejects.toThrow(/Invalid blob key/);
    await expect(deleteBlobObject(local, `sha256/cd/${SHA}`)).rejects.toThrow(/Invalid blob key/);
  });

  it("sends a signed S3 DELETE for the object key", async () => {
    const s3 = {
      blobStore: "s3",
      s3Endpoint: "https://project.storage.supabase.co/storage/v1/s3",
      s3Region: "ap-northeast-2",
      s3Bucket: "life-archive",
      s3AccessKeyId: "AKIAEXAMPLE",
      s3SecretAccessKey: "secret"
    } as never;
    const fetchImpl = vi.fn(async (request: Request) => {
      expect(request.method).toBe("DELETE");
      expect(request.url).toBe(`https://project.storage.supabase.co/storage/v1/s3/life-archive/${KEY}`);
      expect(request.headers.get("authorization")).toMatch(/^AWS4-HMAC-SHA256 /);
      return new Response(null, { status: 204 });
    }) as unknown as typeof fetch;
    expect(await deleteBlobObject(s3, KEY, fetchImpl)).toBe("deleted");
    const missing = vi.fn(async () => new Response(null, { status: 404 })) as unknown as typeof fetch;
    expect(await deleteBlobObject(s3, KEY, missing)).toBe("missing");
    const failing = vi.fn(async () => new Response(null, { status: 403 })) as unknown as typeof fetch;
    await expect(deleteBlobObject(s3, KEY, failing)).rejects.toThrow("Blob store DELETE failed: 403.");
  });

  it("is not part of the BlobStore interface (blobStore.ts never deletes)", async () => {
    const source = await readFile(new URL("../../src/remote/blobStore.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/\bdelete\s*\(/);
    expect(source).not.toContain('"DELETE"');
    const methods: Array<keyof BlobStore> = ["put", "get", "exists", "kind"];
    expect(methods).toHaveLength(4);
  });
});
