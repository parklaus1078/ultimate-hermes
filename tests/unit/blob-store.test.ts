import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import {
  BlobIntegrityError,
  blobKey,
  blobStoreBlocker,
  createBlobStore,
  getVerified,
  LocalDirBlobStore,
  S3BlobStore,
  sha256Hex,
  type BlobStore
} from "../../src/remote/blobStore.js";

const originalEnv = { ...process.env };
const SECRET = "s3-secret-access-key-do-not-leak";
const bytes = new TextEncoder().encode("hello blob");
const sha = sha256Hex(bytes);

function s3Store(responses: Array<number | ((request: Request) => Response)>) {
  const requests: Request[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    requests.push(request);
    const next = responses.shift() ?? 500;
    if (typeof next === "function") return next(request);
    return new Response(next === 200 && request.method === "GET" ? bytes : null, { status: next, headers: { "content-type": "text/plain" } });
  });
  const store = new S3BlobStore({
    endpoint: "https://project.supabase.co/storage/v1/s3/",
    region: "eu-central-1",
    bucket: "life-archive",
    accessKeyId: "AKIATESTKEY",
    secretAccessKey: SECRET,
    fetchImpl: fetchImpl as unknown as typeof fetch
  });
  return { store, requests, fetchImpl };
}

describe.sequential("blob store", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "life-blobs-"));
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("lays keys out as sha256/<first 2>/<sha256> and refuses anything but lower-case hex", () => {
    expect(blobKey(sha)).toBe(`sha256/${sha.slice(0, 2)}/${sha}`);
    expect(() => blobKey(sha.toUpperCase())).toThrow();
    expect(() => blobKey("../../etc/passwd")).toThrow();
    expect(() => blobKey(`${sha}0`)).toThrow();
  });

  it("round-trips bytes in a local directory and never overwrites an existing object", async () => {
    const store = new LocalDirBlobStore(dir);
    expect(await store.exists(blobKey(sha))).toBe(false);
    expect(await store.put(blobKey(sha), bytes, "text/plain", sha)).toBe("stored");
    expect(await store.put(blobKey(sha), new TextEncoder().encode("other"), "text/plain", sha)).toBe("exists");
    const read = await store.get(blobKey(sha));
    expect(new TextDecoder().decode(read!.bytes)).toBe("hello blob");
    expect(await store.exists(blobKey(sha))).toBe(true);
    expect(await store.get(blobKey("0".repeat(64)))).toBeNull();
    await expect(store.get("sha256/../../secret")).rejects.toThrow("Invalid blob key.");
  });

  it("local put publishes through a temp file and repairs a truncated object left by an interrupted write", async () => {
    const store = new LocalDirBlobStore(dir);
    const objectDir = path.join(dir, "sha256", sha.slice(0, 2));
    const objectFile = path.join(objectDir, sha);
    // Simulate a crash mid-write of an older, non-atomic version: a truncated object at the final path.
    await mkdir(objectDir, { recursive: true });
    await writeFile(objectFile, bytes.slice(0, 4));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Bytes that do not hash to the key never replace it.
    await expect(store.put(blobKey(sha), new TextEncoder().encode("other"), "text/plain", sha)).rejects.toBeInstanceOf(BlobIntegrityError);
    expect(await readFile(objectFile)).toEqual(Buffer.from(bytes.slice(0, 4)));
    // A re-upload of the real bytes repairs the object instead of reporting 'exists'.
    expect(await store.put(blobKey(sha), bytes, "text/plain", sha)).toBe("stored");
    expect(JSON.parse(String(error.mock.calls[0]![0]))).toMatchObject({ event: "blob_integrity_failed", sha256: sha });
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({ event: "blob_repaired", sha256: sha });
    expect((await getVerified(store, sha))!.bytes).toEqual(bytes);
    // A complete object is reported as 'exists'; no temp files are left behind.
    expect(await store.put(blobKey(sha), bytes, "text/plain", sha)).toBe("exists");
    expect(await readdir(objectDir)).toEqual([sha]);
  });

  // chmod does not restrict root, so the failure cannot be provoked there.
  it.skipIf(process.getuid?.() === 0)("local put leaves no object at the final path when the write fails", async () => {
    const store = new LocalDirBlobStore(dir);
    const objectDir = path.join(dir, "sha256", sha.slice(0, 2));
    await mkdir(objectDir, { recursive: true });
    await chmod(objectDir, 0o500);
    try {
      await expect(store.put(blobKey(sha), bytes, "text/plain", sha)).rejects.toThrow(/Local blob write failed/);
    } finally {
      await chmod(objectDir, 0o700);
    }
    expect(await store.exists(blobKey(sha))).toBe(false);
    expect(await readdir(objectDir)).toEqual([]);
    expect(await store.put(blobKey(sha), bytes, "text/plain", sha)).toBe("stored");
  });

  it("getVerified recomputes the hash and throws BlobIntegrityError on a mismatch", async () => {
    const store = new LocalDirBlobStore(dir);
    await store.put(blobKey(sha), bytes, "text/plain", sha);
    expect((await getVerified(store, sha))!.bytes).toEqual(bytes);
    // Tamper with the stored file.
    await writeFile(path.join(dir, "sha256", sha.slice(0, 2), sha), "tampered");
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(getVerified(store, sha)).rejects.toBeInstanceOf(BlobIntegrityError);
    expect(JSON.parse(String(error.mock.calls[0]![0]))).toMatchObject({ level: "error", event: "blob_integrity_failed", sha256: sha });
  });

  it("exposes no delete method on the interface or either implementation", () => {
    const local: BlobStore = new LocalDirBlobStore(dir);
    const { store } = s3Store([]);
    for (const candidate of [local, store]) {
      expect((candidate as unknown as Record<string, unknown>).delete).toBeUndefined();
      expect(Object.getOwnPropertyNames(Object.getPrototypeOf(candidate))).not.toEqual(expect.arrayContaining(["delete"]));
    }
  });

  it("S3: HEAD then a conditional, signed, path-style PUT with the real payload digest", async () => {
    const { store, requests } = s3Store([404, 200]);
    expect(await store.put(blobKey(sha), bytes, "text/plain", sha)).toBe("stored");
    expect(requests.map((request) => request.method)).toEqual(["HEAD", "PUT"]);
    for (const request of requests) {
      expect(request.url).toBe(`https://project.supabase.co/storage/v1/s3/life-archive/sha256/${sha.slice(0, 2)}/${sha}`);
      expect(request.headers.get("authorization")).toContain("/eu-central-1/s3/aws4_request");
      expect(request.headers.get("authorization")).not.toContain(SECRET);
    }
    const put = requests[1]!;
    expect(put.headers.get("if-none-match")).toBe("*");
    expect(put.headers.get("x-amz-content-sha256")).toBe(sha);
    expect(put.headers.get("authorization")).toContain("if-none-match");
    expect(put.headers.get("content-type")).toBe("text/plain");
  });

  it("S3: an existing object (HEAD 200 or PUT 412) is 'exists'", async () => {
    const head = s3Store([200]);
    expect(await head.store.put(blobKey(sha), bytes, "text/plain", sha)).toBe("exists");
    expect(head.requests.map((request) => request.method)).toEqual(["HEAD"]);
    const race = s3Store([404, 412]);
    expect(await race.store.put(blobKey(sha), bytes, "text/plain", sha)).toBe("exists");
  });

  it("S3: retries once without If-None-Match when the backend rejects the precondition (logged once)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { store, requests } = s3Store([404, 501, 200]);
    expect(await store.put(blobKey(sha), bytes, "text/plain", sha)).toBe("stored");
    expect(requests.map((request) => request.method)).toEqual(["HEAD", "PUT", "PUT"]);
    expect(requests[2]!.headers.get("if-none-match")).toBeNull();
    expect(requests[2]!.headers.get("x-amz-content-sha256")).toBe(sha);
    expect(warn.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it("S3: only PUT, GET and HEAD are ever issued; errors carry the status, never secrets or bodies", async () => {
    const { store, requests } = s3Store([
      404,
      () => new Response(`<Error>secret ${SECRET} body</Error>`, { status: 403 }),
      200,
      404,
      () => new Response("internal details", { status: 500 }),
      () => new Response("x", { status: 503 })
    ]);
    const failure = await store.put(blobKey(sha), bytes, "text/plain", sha).catch((error: Error) => error);
    expect(String((failure as Error).message)).toBe("Blob store PUT failed: 403.");
    expect(String((failure as Error).message)).not.toContain(SECRET);
    expect((await store.get(blobKey(sha)))!.bytes).toEqual(bytes);
    expect(await store.get(blobKey(sha))).toBeNull();
    await expect(store.get(blobKey(sha))).rejects.toThrow("Blob store GET failed: 500.");
    await expect(store.exists(blobKey(sha))).rejects.toThrow("Blob store HEAD failed: 503.");
    expect(new Set(requests.map((request) => request.method))).toEqual(new Set(["HEAD", "PUT", "GET"]));
  });

  it("createBlobStore follows LIFE_ARCHIVE_BLOB_STORE; missing S3 settings (region included) never stop the boot", () => {
    delete process.env.LIFE_ARCHIVE_BLOB_STORE;
    expect(createBlobStore(loadConfig())).toBeNull();
    expect(blobStoreBlocker(loadConfig())).toMatch(/not configured/);
    process.env.LIFE_ARCHIVE_BLOB_STORE = "local";
    process.env.LIFE_ARCHIVE_BLOB_LOCAL_DIR = dir;
    expect(createBlobStore(loadConfig())).toBeInstanceOf(LocalDirBlobStore);
    process.env.LIFE_ARCHIVE_BLOB_STORE = "s3";
    delete process.env.LIFE_ARCHIVE_S3_REGION;
    expect(createBlobStore(loadConfig())).toBeNull();
    expect(blobStoreBlocker(loadConfig())).toMatch(/LIFE_ARCHIVE_S3_REGION/);
    process.env.LIFE_ARCHIVE_S3_REGION = "eu-central-1";
    // Region set, the rest missing: the service boots, uploads say "not configured".
    expect(createBlobStore(loadConfig())).toBeNull();
    expect(blobStoreBlocker(loadConfig())).toMatch(/LIFE_ARCHIVE_S3_ENDPOINT, LIFE_ARCHIVE_S3_BUCKET/);
    process.env.LIFE_ARCHIVE_S3_BUCKET = "Bad_Bucket";
    expect(() => loadConfig()).toThrow(/LIFE_ARCHIVE_S3_BUCKET/);
    process.env.LIFE_ARCHIVE_S3_ENDPOINT = "https://project.supabase.co/storage/v1/s3";
    process.env.LIFE_ARCHIVE_S3_BUCKET = "life-archive";
    expect(createBlobStore(loadConfig())).toBeNull();
    expect(blobStoreBlocker(loadConfig())).toMatch(/ACCESS_KEY_ID/);
    process.env.LIFE_ARCHIVE_S3_ACCESS_KEY_ID = "AKIATEST";
    process.env.LIFE_ARCHIVE_S3_SECRET_ACCESS_KEY = SECRET;
    expect(createBlobStore(loadConfig())).toBeInstanceOf(S3BlobStore);
    process.env.NODE_ENV = "production";
    process.env.LIFE_ARCHIVE_AUTH0_ISSUER = "https://tenant.example.com/";
    process.env.LIFE_ARCHIVE_AUTH0_AUDIENCE = "https://life-archive.example.com/mcp";
    process.env.LIFE_ARCHIVE_S3_ENDPOINT = "http://insecure.example.com";
    expect(() => loadConfig()).toThrow(/LIFE_ARCHIVE_S3_ENDPOINT must use HTTPS/);
    process.env.LIFE_ARCHIVE_S3_ENDPOINT = "https://project.supabase.co/storage/v1/s3";
    process.env.HERMES_OCR_URL = "http://ocr.example.com/v1/chat/completions";
    expect(() => loadConfig()).toThrow(/HERMES_OCR_URL must use HTTPS/);
  });

  it("validates the upload and extraction limits", () => {
    process.env.HERMES_UPLOAD_MAX_BYTES = "100";
    expect(() => loadConfig()).toThrow(/HERMES_UPLOAD_MAX_BYTES/);
    process.env.HERMES_UPLOAD_MAX_BYTES = String(60 * 1024 * 1024);
    expect(() => loadConfig()).toThrow(/HERMES_UPLOAD_MAX_BYTES/);
    delete process.env.HERMES_UPLOAD_MAX_BYTES;
    const config = loadConfig();
    expect(config.uploadMaxBytes).toBe(20_971_520);
    expect(config.uploadAllowedMime).toContain("application/pdf");
    expect(config).toMatchObject({ extractMaxPages: 50, extractMaxChars: 1_000_000, extractTimeoutMs: 60_000, extractWorkerMemoryMb: 256 });
    expect(config).toMatchObject({ ocrProvider: "disabled", ocrModel: "gpt-4o-mini", ocrTimeoutMs: 30_000 });
    expect(config.keychain.googleDriveToken.account).toBe("drive-import");
    process.env.HERMES_OCR_PROVIDER = "tesseract";
    expect(() => loadConfig()).toThrow(/HERMES_OCR_PROVIDER/);
  });
});
