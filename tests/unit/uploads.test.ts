import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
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

import { createApp } from "../../src/server/app.js";
import {
  AuthorizationError,
  LIFE_ARCHIVE_ADMIN_SCOPE,
  LIFE_ARCHIVE_READ_SCOPE,
  LIFE_ARCHIVE_WRITE_SCOPE,
  type AccessTokenVerifier
} from "../../src/remote/auth0.js";
import { blobKey, LocalDirBlobStore, sha256Hex } from "../../src/remote/blobStore.js";
import { LifeArchiveRepository, type CaptureResult } from "../../src/remote/lifeArchive.js";
import { encodeUploadMeta } from "../../src/remote/schemas.js";

const originalEnv = { ...process.env };

function verifierWith(scopes: string[]): AccessTokenVerifier {
  return async (token) => {
    if (token !== "test-token") throw new AuthorizationError("Invalid test access token.");
    return {
      id: null,
      keyId: "auth0:test-owner",
      label: "test-owner",
      deviceName: "test-client",
      agentType: "other",
      canManageClients: false,
      authentication: "auth0-oauth",
      subject: "auth0|test-owner",
      scopes,
      permissions: scopes,
      authInfo: {
        token,
        clientId: "test-client",
        scopes,
        expiresAt: Math.floor(Date.now() / 1_000) + 3_600,
        resource: new URL("https://life-archive.example.com/mcp")
      }
    };
  };
}

const writer = verifierWith([LIFE_ARCHIVE_READ_SCOPE, LIFE_ARCHIVE_WRITE_SCOPE]);
const reader = verifierWith([LIFE_ARCHIVE_READ_SCOPE]);
const admin = verifierWith([LIFE_ARCHIVE_READ_SCOPE, LIFE_ARCHIVE_ADMIN_SCOPE]);

async function listen(verifyAccessToken: AccessTokenVerifier) {
  const listener = createApp({ verifyAccessToken }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const { port } = listener.address() as AddressInfo;
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())))
  };
}

function meta(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function upload(baseUrl: string, body: Uint8Array | string, headers: Record<string, string> = {}) {
  return fetch(`${baseUrl}/api/v1/uploads`, {
    method: "POST",
    headers: { authorization: "Bearer test-token", "content-type": "application/octet-stream", ...headers },
    body: typeof body === "string" ? body : Buffer.from(body)
  });
}

function capturedEvent(id: string): CaptureResult {
  const at = new Date("2026-12-01T00:00:00Z");
  return {
    event: {
      id, occurredAt: at, type: "document", sensitivity: "personal", title: "t", summary: null, body: null,
      confidence: "imported", createdByProfile: "x", sessionId: null, platform: "remote_upload", sourceKind: "file",
      metadata: {}, createdAt: at, updatedAt: at, archivedAt: null
    },
    edges: [],
    entities: [],
    deduplicated: false,
    possibleDuplicates: []
  } as unknown as CaptureResult;
}

describe.sequential("POST /api/v1/uploads and GET /api/v1/blobs/:sha256", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "life-uploads-"));
    process.env.NODE_ENV = "test";
    process.env.HERMES_HOST = "127.0.0.1";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_UPLOAD_MAX_BYTES;
    process.env.LIFE_ARCHIVE_BLOB_STORE = "local";
    process.env.LIFE_ARCHIVE_BLOB_LOCAL_DIR = dir;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
    mocks.transactionQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  it("401 without a token, 403 for a read-only token, 403 when remote writes are disabled", async () => {
    const app = await listen(reader);
    try {
      const anonymous = await fetch(`${app.baseUrl}/api/v1/uploads`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: "x" });
      expect(anonymous.status).toBe(401);
      expect((await upload(app.baseUrl, "x", { "x-life-archive-upload-meta": meta({ mime: "text/plain", title: "t" }) })).status).toBe(403);
    } finally {
      await app.close();
    }
    process.env.HERMES_ALLOW_REMOTE_WRITES = "false";
    const disabled = await listen(writer);
    try {
      const response = await upload(disabled.baseUrl, "x", { "x-life-archive-upload-meta": meta({ mime: "text/plain", title: "t" }) });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: expect.stringMatching(/Remote writes are disabled/) });
    } finally {
      await disabled.close();
    }
  });

  it("returns a clear 'not configured' error when LIFE_ARCHIVE_BLOB_STORE is unset", async () => {
    delete process.env.LIFE_ARCHIVE_BLOB_STORE;
    const app = await listen(writer);
    try {
      const response = await upload(app.baseUrl, "x", { "x-life-archive-upload-meta": meta({ mime: "text/plain", title: "t" }) });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ ok: false, error: expect.stringMatching(/Blob storage is not configured/) });
    } finally {
      await app.close();
    }
  });

  it("415 for a non-octet-stream body, 413 over HERMES_UPLOAD_MAX_BYTES, 400 for an empty body", async () => {
    process.env.HERMES_UPLOAD_MAX_BYTES = "1024";
    const app = await listen(writer);
    try {
      const header = { "x-life-archive-upload-meta": meta({ mime: "text/plain", title: "t" }) };
      const json = await fetch(`${app.baseUrl}/api/v1/uploads`, {
        method: "POST",
        headers: { authorization: "Bearer test-token", "content-type": "application/json", ...header },
        body: JSON.stringify({ file: "x" })
      });
      expect(json.status).toBe(415);
      const big = await upload(app.baseUrl, new Uint8Array(2_048).fill(65), header);
      expect(big.status).toBe(413);
      expect(await big.json()).toEqual({ ok: false, error: "Payload too large." });
      const empty = await upload(app.baseUrl, "", header);
      expect(empty.status).toBe(400);
    } finally {
      await app.close();
    }
  });

  it("400 for a missing or invalid metadata header and for both / neither of event_id and title", async () => {
    const app = await listen(writer);
    try {
      const cases: Array<Record<string, string>> = [
        {},
        { "x-life-archive-upload-meta": "not base64url!" },
        { "x-life-archive-upload-meta": Buffer.from("{not json").toString("base64url") },
        { "x-life-archive-upload-meta": meta({ mime: "text/plain" }) },
        { "x-life-archive-upload-meta": meta({ mime: "text/plain", title: "t", event_id: "life_evt_1" }) },
        { "x-life-archive-upload-meta": meta({ mime: "text/plain", title: "t", sha256: "ABC" }) },
        { "x-life-archive-upload-meta": meta({ mime: "text/plain", title: "t", unexpected: true }) },
        { "x-life-archive-upload-meta": "a".repeat(4_100) }
      ];
      for (const headers of cases) {
        const response = await upload(app.baseUrl, "hello", headers);
        expect(response.status, JSON.stringify(headers).slice(0, 80)).toBe(400);
      }
      expect(mocks.transactionQuery).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  it("201: stores the bytes content-addressed, writes the rows in one transaction and returns the download path", async () => {
    const capture = vi.spyOn(LifeArchiveRepository.prototype, "captureInTransaction").mockResolvedValue(capturedEvent("life_evt_up"));
    const app = await listen(writer);
    try {
      const bytes = new TextEncoder().encode("Lease agreement text");
      const sha = sha256Hex(bytes);
      const response = await upload(app.baseUrl, bytes, {
        "x-life-archive-upload-meta": encodeUploadMeta({ mime: "text/plain", filename: "lease.txt", title: "Lease", project: "Home", sensitivity: "confidential", sha256: sha })
      });
      expect(response.status).toBe(201);
      const body = (await response.json()) as Record<string, any>;
      expect(body).toMatchObject({
        ok: true,
        blob: { sha256: sha, byteSize: bytes.length, mime: "text/plain", stored: "stored" },
        event: { id: "life_evt_up", created: true },
        extraction: { status: "pending" },
        downloadPath: `/api/v1/blobs/${sha}`
      });
      expect(capture.mock.calls[0]![1]).toMatchObject({ title: "Lease", project: "Home", sensitivity: "confidential", onDuplicate: "allow" });
      expect(capture.mock.calls[0]![2]).toMatchObject({ principal: { subject: "auth0|test-owner", clientId: "test-client" } });
      const stored = await new LocalDirBlobStore(dir).get(blobKey(sha));
      expect(new TextDecoder().decode(stored!.bytes)).toBe("Lease agreement text");
    } finally {
      await app.close();
    }
  });

  it("429 with Retry-After for a second upload while one is in flight", async () => {
    const app = await listen(writer);
    try {
      const header = meta({ mime: "text/plain", title: "slow" });
      // First upload: headers and half of the body; the rest is sent after the second request.
      const first = http.request({
        host: "127.0.0.1",
        port: app.port,
        method: "POST",
        path: "/api/v1/uploads",
        headers: {
          authorization: "Bearer test-token",
          "content-type": "application/octet-stream",
          "content-length": "10",
          "x-life-archive-upload-meta": header
        }
      });
      const firstDone = new Promise<number>((resolve, reject) => {
        first.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        first.on("error", reject);
      });
      first.write("hello");
      await new Promise((resolve) => setTimeout(resolve, 100));
      const second = await upload(app.baseUrl, "other", { "x-life-archive-upload-meta": header });
      expect(second.status).toBe(429);
      expect(second.headers.get("retry-after")).toBe("5");
      vi.spyOn(LifeArchiveRepository.prototype, "captureInTransaction").mockResolvedValue(capturedEvent("life_evt_slow"));
      first.end("world");
      expect(await firstDone).toBe(201);
      // The slot is free again.
      const third = await upload(app.baseUrl, "third", { "x-life-archive-upload-meta": header });
      expect(third.status).toBe(201);
    } finally {
      await app.close();
    }
  });

  describe("GET /api/v1/blobs/:sha256", () => {
    const bytes = new TextEncoder().encode("%%stored file%%");
    const sha = sha256Hex(bytes);

    async function storeBlob(content: Uint8Array = bytes) {
      const file = path.join(dir, "sha256", sha.slice(0, 2), sha);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, content);
    }

    function blobRow(activeOwner: boolean) {
      mocks.query.mockImplementation(async (sql: string, params: unknown[] = []) =>
        String(sql).includes("from life_blobs b where b.sha256 = $1") && params[0] === sha
          ? { rows: [{ mime_type: "text/html", original_filename: "report \"final\".html", byte_size: bytes.length, active_owner: activeOwner }], rowCount: 1 }
          : { rows: [], rowCount: 0 }
      );
    }

    it("404 for an unknown sha256, 400 for a malformed one", async () => {
      const app = await listen(reader);
      try {
        expect((await fetch(`${app.baseUrl}/api/v1/blobs/${"0".repeat(64)}`, { headers: { authorization: "Bearer test-token" } })).status).toBe(404);
        expect((await fetch(`${app.baseUrl}/api/v1/blobs/not-a-sha`, { headers: { authorization: "Bearer test-token" } })).status).toBe(400);
        expect((await fetch(`${app.baseUrl}/api/v1/blobs/${"0".repeat(64)}`)).status).toBe(401);
      } finally {
        await app.close();
      }
    });

    it("serves the bytes with download-only headers to a read token when an active event owns the blob", async () => {
      await storeBlob();
      blobRow(true);
      const app = await listen(reader);
      try {
        const response = await fetch(`${app.baseUrl}/api/v1/blobs/${sha}`, { headers: { authorization: "Bearer test-token" } });
        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer()).toString()).toBe("%%stored file%%");
        expect(response.headers.get("content-type")).toContain("text/html");
        expect(response.headers.get("content-disposition")).toMatch(/^attachment; filename="report__final_.html"/);
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
      } finally {
        await app.close();
      }
    });

    it("hides a blob owned only by archived events from a read token but serves it to an admin", async () => {
      await storeBlob();
      blobRow(false);
      const readApp = await listen(reader);
      try {
        expect((await fetch(`${readApp.baseUrl}/api/v1/blobs/${sha}`, { headers: { authorization: "Bearer test-token" } })).status).toBe(404);
      } finally {
        await readApp.close();
      }
      const adminApp = await listen(admin);
      try {
        expect((await fetch(`${adminApp.baseUrl}/api/v1/blobs/${sha}`, { headers: { authorization: "Bearer test-token" } })).status).toBe(200);
      } finally {
        await adminApp.close();
      }
    });

    it("502 when the stored bytes fail the integrity check", async () => {
      await storeBlob(new TextEncoder().encode("tampered"));
      blobRow(true);
      vi.spyOn(console, "error").mockImplementation(() => {});
      const app = await listen(reader);
      try {
        const response = await fetch(`${app.baseUrl}/api/v1/blobs/${sha}`, { headers: { authorization: "Bearer test-token" } });
        expect(response.status).toBe(502);
        expect(await response.json()).toEqual({ ok: false, error: "Blob integrity check failed." });
      } finally {
        await app.close();
      }
    });
  });

  it("GET /api/v1/events/:id passes maxChars (and max_chars) through to source_text and rejects out-of-range values", async () => {
    const at = new Date("2026-12-01T00:00:00Z");
    const longText = "x".repeat(5_000);
    const textQueries: unknown[][] = [];
    mocks.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      if (sql.includes("from life_events e where e.id = $1")) {
        return {
          rows: [{
            id: params[0], occurred_at: at, type: "document", sensitivity: "personal", title: "Scan", summary: null, body: null,
            confidence: "imported", created_by_profile: "x", session_id: null, platform: "remote_upload", source_kind: "file",
            metadata: {}, created_at: at, updated_at: at, archived_at: null, superseded_by: null
          }],
          rowCount: 1
        };
      }
      if (sql.includes("left(t.text, $2)")) {
        textQueries.push(params);
        const limit = Number(params[1]);
        return {
          rows: [{
            sha256: "a".repeat(64), mime_type: "text/plain", byte_size: 5_000, original_filename: "scan.txt",
            status: "ok", extractor: "utf8", char_count: 5_000, skip_reason: null,
            text: longText.slice(0, limit), text_chars: longText.length
          }],
          rowCount: 1
        };
      }
      return { rows: [], rowCount: 0 };
    });
    const app = await listen(reader);
    const get = (qs: string) => fetch(`${app.baseUrl}/api/v1/events/life_evt_1?${qs}`, { headers: { authorization: "Bearer test-token" } });
    try {
      const response = await get("include=source_text&maxChars=600");
      expect(response.status).toBe(200);
      const body = (await response.json()) as { sourceText: Array<{ text: string; truncated: boolean }> };
      expect(body.sourceText[0]!.text).toHaveLength(600);
      expect(body.sourceText[0]!.truncated).toBe(true);
      expect(textQueries.at(-1)![1]).toBe(600);

      expect((await get("include=source_text&max_chars=700")).status).toBe(200);
      expect(textQueries.at(-1)![1]).toBe(700);

      expect((await get("include=source_text")).status).toBe(200);
      expect(textQueries.at(-1)![1]).toBe(8_000);

      for (const bad of ["maxChars=100", "maxChars=50001", "maxChars=abc"]) {
        const rejected = await get(`include=source_text&${bad}`);
        expect(rejected.status).toBe(400);
      }
      expect(textQueries).toHaveLength(3);
    } finally {
      await app.close();
    }
  });
});
