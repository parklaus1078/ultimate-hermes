// Content-addressed blob store for Life Archive files (improvement 9). Bytes are immutable: a key
// is derived from the sha256 of the bytes, a write never replaces an existing object, and the
// interface has NO delete method. Two backends: a local directory and an S3-compatible API
// (Supabase Storage's S3 endpoint) signed with aws4fetch using dedicated S3 keys.
import { createHash, randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { AwsClient } from "aws4fetch";
import { loadConfig, type AppConfig } from "../config/env.js";

export const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export interface BlobStore {
  /** Stores the bytes under `key` unless an object already exists there ('exists'). */
  put(key: string, bytes: Uint8Array, mime: string, sha256: string): Promise<"stored" | "exists">;
  get(key: string): Promise<{ bytes: Uint8Array; mime: string | null } | null>;
  exists(key: string): Promise<boolean>;
  readonly kind: "local" | "s3";
}

/** The stored bytes do not hash to the sha256 they are addressed by. */
export class BlobIntegrityError extends Error {
  constructor(readonly sha256: string) {
    super(`Blob integrity check failed for ${sha256}.`);
    this.name = "BlobIntegrityError";
  }
}

/** An object-store request failed; the message carries the operation and HTTP status only. */
export class BlobStoreError extends Error {
  constructor(message: string, readonly status: number | null = null) {
    super(message);
    this.name = "BlobStoreError";
  }
}

function errnoCode(error: unknown): string {
  return (error as NodeJS.ErrnoException | null)?.code ?? "error";
}

export function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Object key of a blob: `sha256/<first 2 hex>/<sha256>`. Throws for anything but 64 lower-case hex. */
export function blobKey(sha256: string): string {
  if (!isSha256(sha256)) throw new Error("blobKey needs a lower-case hex sha256.");
  return `sha256/${sha256.slice(0, 2)}/${sha256}`;
}

/** Parses a key produced by blobKey back to its sha256 (null for anything else). */
function shaFromKey(key: string): string | null {
  const match = /^sha256\/([0-9a-f]{2})\/([0-9a-f]{64})$/.exec(key);
  if (!match || match[2]!.slice(0, 2) !== match[1]) return null;
  return match[2]!;
}

function validatedKey(key: string): string {
  const sha = shaFromKey(key);
  if (!sha) throw new Error("Invalid blob key.");
  return blobKey(sha);
}

/**
 * Local directory store. The path is built only from a validated hex sha256. A put writes a
 * unique temp file in the same directory, fsyncs it and publishes it with link(), which never
 * overwrites: a crash mid-write leaves only a temp file, never a truncated object. 'exists' is
 * reported only for an existing object that hashes to its sha256; a corrupt one (a partial write
 * from an older version, outside tampering) is atomically replaced by the new bytes, which must
 * themselves hash to the key. The mime type is not stored on disk (life_blobs.mime_type is
 * authoritative).
 */
export class LocalDirBlobStore implements BlobStore {
  readonly kind = "local" as const;
  private readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  private filePath(key: string): string {
    const sha = shaFromKey(validatedKey(key))!;
    return path.join(this.root, "sha256", sha.slice(0, 2), sha);
  }

  async put(key: string, bytes: Uint8Array, _mime: string, _sha256: string): Promise<"stored" | "exists"> {
    const file = this.filePath(key);
    const sha = path.basename(file);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    if ((await this.existingObject(file, sha)) === "complete") return "exists";
    // Nothing (or a corrupt object) is at the path: only bytes that really hash to the key may go there.
    if (sha256Hex(bytes) !== sha) throw new BlobIntegrityError(sha);
    const tmp = `${file}.tmp-${randomUUID()}`;
    try {
      const handle = await open(tmp, "wx", 0o600);
      try {
        await handle.writeFile(bytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        // link() publishes the complete temp file and never overwrites an existing object.
        await link(tmp, file);
        return "stored";
      } catch (error) {
        if (errnoCode(error) !== "EEXIST") throw error;
      }
      if ((await this.existingObject(file, sha)) === "complete") return "exists";
      // The object at the path is corrupt (e.g. a partial write by an older version): replace it
      // atomically with the verified bytes.
      await rename(tmp, file);
      console.warn(JSON.stringify({ level: "warn", event: "blob_repaired", sha256: sha }));
      return "stored";
    } catch (error) {
      if (error instanceof BlobIntegrityError || error instanceof BlobStoreError) throw error;
      throw new BlobStoreError(`Local blob write failed (${errnoCode(error)}).`);
    } finally {
      await unlink(tmp).catch(() => {});
    }
  }

  /** 'missing', 'complete' (hashes to its sha256) or 'corrupt' for the object at `file`. */
  private async existingObject(file: string, sha: string): Promise<"missing" | "complete" | "corrupt"> {
    let existing: Uint8Array;
    try {
      existing = new Uint8Array(await readFile(file));
    } catch (error) {
      if (errnoCode(error) === "ENOENT") return "missing";
      throw new BlobStoreError(`Local blob read failed (${errnoCode(error)}).`);
    }
    if (sha256Hex(existing) === sha) return "complete";
    console.error(JSON.stringify({ level: "error", event: "blob_integrity_failed", sha256: sha }));
    return "corrupt";
  }

  async get(key: string): Promise<{ bytes: Uint8Array; mime: string | null } | null> {
    const file = this.filePath(key);
    try {
      return { bytes: new Uint8Array(await readFile(file)), mime: null };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new BlobStoreError(`Local blob read failed (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
    }
  }

  async exists(key: string): Promise<boolean> {
    const file = this.filePath(key);
    try {
      return (await stat(file)).isFile();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw new BlobStoreError(`Local blob stat failed (${(error as NodeJS.ErrnoException).code ?? "error"}).`);
    }
  }
}

export type S3BlobStoreOptions = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  fetchImpl?: typeof fetch;
};

/**
 * S3-compatible store (path-style URLs `${endpoint}/${bucket}/${key}`). Only PUT, GET and HEAD
 * are ever issued. put = HEAD first ('exists' when found), then a conditional PUT with
 * `If-None-Match: *` and the real payload digest in x-amz-content-sha256 (412 -> 'exists'). A
 * backend that rejects the precondition header (400 / 501) gets one retry without it (logged once
 * per process). Errors carry the operation and status, never credentials or response bodies.
 */
export class S3BlobStore implements BlobStore {
  readonly kind = "s3" as const;
  private readonly client: AwsClient;
  private readonly endpoint: string;
  private readonly bucket: string;
  private readonly fetchImpl: typeof fetch;
  private static preconditionUnsupportedLogged = false;

  constructor(options: S3BlobStoreOptions) {
    // service and region are explicit: aws4fetch cannot infer them from a custom endpoint.
    this.client = new AwsClient({
      accessKeyId: options.accessKeyId,
      secretAccessKey: options.secretAccessKey,
      service: "s3",
      region: options.region
    });
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.bucket = options.bucket;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private url(key: string): string {
    return `${this.endpoint}/${encodeURIComponent(this.bucket)}/${validatedKey(key)}`;
  }

  private async send(method: "PUT" | "GET" | "HEAD", key: string, init: { headers?: Record<string, string>; body?: Uint8Array } = {}): Promise<Response> {
    const signed = await this.client.sign(this.url(key), {
      method,
      headers: init.headers,
      body: init.body as unknown as RequestInit["body"]
    });
    try {
      return await this.fetchImpl(signed);
    } catch {
      throw new BlobStoreError(`Blob store ${method} failed: network error.`);
    }
  }

  async exists(key: string): Promise<boolean> {
    const response = await this.send("HEAD", key);
    if (response.ok) return true;
    if (response.status === 404) return false;
    throw new BlobStoreError(`Blob store HEAD failed: ${response.status}.`, response.status);
  }

  async put(key: string, bytes: Uint8Array, mime: string, sha256: string): Promise<"stored" | "exists"> {
    if (!isSha256(sha256)) throw new Error("S3BlobStore.put needs a lower-case hex sha256.");
    if (await this.exists(key)) return "exists";
    const headers: Record<string, string> = {
      "content-type": mime,
      "x-amz-content-sha256": sha256,
      "if-none-match": "*"
    };
    let response = await this.send("PUT", key, { headers, body: bytes });
    if (response.status === 400 || response.status === 501) {
      if (!S3BlobStore.preconditionUnsupportedLogged) {
        S3BlobStore.preconditionUnsupportedLogged = true;
        console.warn(JSON.stringify({ event: "blob_store_precondition_unsupported", status: response.status }));
      }
      const { "if-none-match": _omit, ...withoutPrecondition } = headers;
      response = await this.send("PUT", key, { headers: withoutPrecondition, body: bytes });
    }
    if (response.status === 412) return "exists";
    if (!response.ok) throw new BlobStoreError(`Blob store PUT failed: ${response.status}.`, response.status);
    return "stored";
  }

  async get(key: string): Promise<{ bytes: Uint8Array; mime: string | null } | null> {
    const response = await this.send("GET", key);
    if (response.status === 404) return null;
    if (!response.ok) throw new BlobStoreError(`Blob store GET failed: ${response.status}.`, response.status);
    return { bytes: new Uint8Array(await response.arrayBuffer()), mime: response.headers.get("content-type") };
  }
}

/**
 * Reads a blob and recomputes its sha256. A mismatch is logged as an error and thrown as
 * BlobIntegrityError; a missing object returns null.
 */
export async function getVerified(store: BlobStore, sha256: string): Promise<{ bytes: Uint8Array; mime: string | null } | null> {
  const object = await store.get(blobKey(sha256));
  if (!object) return null;
  if (sha256Hex(object.bytes) !== sha256) {
    console.error(JSON.stringify({ level: "error", event: "blob_integrity_failed", sha256 }));
    throw new BlobIntegrityError(sha256);
  }
  return object;
}

/** The configured blob store, or null when LIFE_ARCHIVE_BLOB_STORE is disabled (or S3 keys are missing). */
export function createBlobStore(config: AppConfig = loadConfig(), fetchImpl?: typeof fetch): BlobStore | null {
  if (config.blobStore === "local") return new LocalDirBlobStore(config.blobLocalDir);
  if (config.blobStore === "s3") {
    if (!config.s3Endpoint || !config.s3Region || !config.s3Bucket || !config.s3AccessKeyId || !config.s3SecretAccessKey) {
      return null;
    }
    return new S3BlobStore({
      endpoint: config.s3Endpoint,
      region: config.s3Region,
      bucket: config.s3Bucket,
      accessKeyId: config.s3AccessKeyId,
      secretAccessKey: config.s3SecretAccessKey,
      fetchImpl
    });
  }
  return null;
}

/** Why no blob store is available, or null when one is. */
export function blobStoreBlocker(config: AppConfig = loadConfig()): string | null {
  if (config.blobStore === "disabled") return "Blob storage is not configured (LIFE_ARCHIVE_BLOB_STORE=disabled).";
  if (config.blobStore === "s3") {
    const missing = [
      ["LIFE_ARCHIVE_S3_ENDPOINT", config.s3Endpoint],
      ["LIFE_ARCHIVE_S3_REGION", config.s3Region],
      ["LIFE_ARCHIVE_S3_BUCKET", config.s3Bucket],
      ["LIFE_ARCHIVE_S3_ACCESS_KEY_ID", config.s3AccessKeyId],
      ["LIFE_ARCHIVE_S3_SECRET_ACCESS_KEY", config.s3SecretAccessKey]
    ].filter(([, value]) => !value).map(([name]) => name);
    if (missing.length > 0) return `Blob storage is not configured (${missing.join(", ")} missing).`;
  }
  return null;
}
