// `life upload`, `life extract`, `life drive-auth`, `life drive-import` (improvement 9). Files are
// ingested into the content-addressed blob store with an owning event; Google Drive is an import
// source only (the server never talks to Google). drive-auth is local-only: a one-shot loopback
// listener on 127.0.0.1, the token goes to the secret store and is never printed.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import type { Command } from "commander";
import { z } from "zod";
import { DriveFileTooLargeError, GoogleApiClient, assertDriveFileId, isGoogleNativeMime } from "../../adapters/google/client.js";
import { GOOGLE_DRIVE_IMPORT_SCOPES, GoogleOAuthClient, type GoogleOAuthOptions, type StoredGoogleToken } from "../../adapters/google/oauth.js";
import { loadConfig } from "../../config/env.js";
import { ingestBlob, processPendingExtractions, type IngestBlobInput } from "../../remote/blobs.js";
import type { BlobStore } from "../../remote/blobStore.js";
import { localContext } from "../../remote/context.js";
import { sniffMime } from "../../remote/extract.js";
import { encodeUploadMeta, sensitivityValues, UPLOAD_META_MAX_BYTES, type UploadMeta } from "../../remote/schemas.js";
import { createSecretStore, type SecretStore } from "../../secrets/index.js";
import { printJson } from "../output.js";

const EXTENSION_MIME: Record<string, string> = {
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json"
};

/** Mime type of a file: --mime, else the extension, else the magic bytes. */
export function guessMime(filePath: string, bytes: Uint8Array, explicit?: string): string {
  if (explicit?.trim()) return explicit.trim().toLowerCase();
  const byExtension = EXTENSION_MIME[path.extname(filePath).toLowerCase()];
  if (byExtension) return byExtension;
  const sniffed = sniffMime(bytes);
  if (sniffed) return sniffed;
  throw new Error("Cannot tell the file type; pass --mime.");
}

const targetSchema = z
  .object({
    event: z.string().trim().min(1).max(200).optional(),
    title: z.string().trim().min(1).max(500).optional(),
    project: z.string().trim().max(500).optional(),
    summary: z.string().max(4_000).optional(),
    sensitivity: z.preprocess((value) => (typeof value === "string" ? value.trim().toLowerCase() : value), z.enum(sensitivityValues).optional()),
    kind: z.string().trim().min(1).max(100).optional()
  })
  .refine((value) => Boolean(value.event) !== Boolean(value.title), { message: "Give exactly one of --event or --title." });

export type UploadOptions = {
  event?: string;
  title?: string;
  project?: string;
  summary?: string;
  sensitivity?: string;
  mime?: string;
  kind?: string;
  viaApi?: string;
  tokenEnv?: string;
};

/** Base URL of --via-api: https, or http only for localhost. */
export function apiBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("--via-api must be a URL.");
  }
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error("--via-api must use https (http only for localhost).");
  if (url.search || url.hash) throw new Error("--via-api must not include a query string or fragment.");
  return url.toString().replace(/\/+$/, "");
}

/**
 * `life upload <path>`: direct mode = ingestBlob with inline extraction (needs the database and
 * blob-store env); --via-api posts the bytes to /api/v1/uploads with the metadata header.
 */
export async function uploadFile(
  filePath: string,
  options: UploadOptions,
  deps: { fetchImpl?: typeof fetch; store?: BlobStore | null; env?: NodeJS.ProcessEnv } = {}
): Promise<Record<string, unknown>> {
  const target = targetSchema.parse(options);
  const config = loadConfig();
  const info = await stat(filePath);
  if (!info.isFile()) throw new Error("Not a file.");
  if (info.size > config.uploadMaxBytes) throw new Error(`The file exceeds the upload limit of ${config.uploadMaxBytes} bytes (HERMES_UPLOAD_MAX_BYTES).`);
  const bytes = new Uint8Array(await readFile(filePath));
  const mime = guessMime(filePath, bytes, options.mime);
  const filename = path.basename(filePath);

  if (options.viaApi) {
    const env = deps.env ?? process.env;
    const tokenEnv = options.tokenEnv?.trim();
    if (!tokenEnv || !/^[A-Z_][A-Z0-9_]*$/.test(tokenEnv)) throw new Error("--via-api needs --token-env <VAR> naming an environment variable that holds the access token.");
    const token = env[tokenEnv];
    if (!token) throw new Error(`Environment variable ${tokenEnv} is empty.`);
    const meta: UploadMeta = {
      mime,
      filename,
      ...(target.event ? { event_id: target.event } : {}),
      ...(target.title ? { title: target.title } : {}),
      ...(target.summary ? { summary: target.summary } : {}),
      ...(target.project ? { project: target.project } : {}),
      ...(target.sensitivity ? { sensitivity: target.sensitivity } : {}),
      ...(target.kind ? { kind: target.kind } : {})
    };
    // The metadata travels in one header capped at UPLOAD_META_MAX_BYTES (about 3 kB of JSON; a
    // Korean character is 3 bytes): fail here with a clear message instead of a generic 400.
    const encodedMeta = encodeUploadMeta(meta);
    if (encodedMeta.length > UPLOAD_META_MAX_BYTES) {
      throw new Error(
        `The upload metadata (title, summary, filename) is too long for --via-api (${encodedMeta.length} > ${UPLOAD_META_MAX_BYTES} encoded bytes). Shorten --summary, or upload directly without --via-api.`
      );
    }
    const fetchImpl = deps.fetchImpl ?? ((input, init) => fetch(input, init));
    const response = await fetchImpl(`${apiBaseUrl(options.viaApi)}/api/v1/uploads`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/octet-stream",
        "x-life-archive-upload-meta": encodedMeta
      },
      body: bytes as unknown as RequestInit["body"]
    });
    let payload: unknown = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    if (!response.ok) {
      const message = payload && typeof payload === "object" && typeof (payload as { error?: unknown }).error === "string"
        ? (payload as { error: string }).error.slice(0, 300)
        : "";
      throw new Error(`Upload failed: ${response.status}${message ? ` ${message}` : ""}`);
    }
    return payload as Record<string, unknown>;
  }

  const input: IngestBlobInput = {
    bytes,
    mime,
    filename,
    eventId: target.event,
    newEvent: target.title
      ? { title: target.title, summary: target.summary, project: target.project, sensitivity: target.sensitivity }
      : undefined,
    kind: target.kind,
    createdByProfile: "life-archive-cli"
  };
  return { ok: true, ...(await ingestBlob(input, localContext(), { extractInline: true, store: deps.store })) };
}

const extractOptionsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(10),
  retryFailed: z.boolean().optional()
});

/** `life extract`: process pending extractions (with --retry-failed also failed / ocr_disabled ones). */
export async function runExtract(options: { limit?: unknown; retryFailed?: boolean }, deps: { store?: BlobStore | null } = {}) {
  const parsed = extractOptionsSchema.parse(options);
  return processPendingExtractions({ limit: parsed.limit, retry: parsed.retryFailed === true, store: deps.store });
}

export type DriveAuthOptions = {
  port?: number;
  open?: boolean;
  timeoutMs?: number;
  secretStore?: SecretStore;
  oauthOptions?: GoogleOAuthOptions;
  /** Receives the consent URL (default: printed to stderr). */
  onUrl?: (url: string) => void;
  /** Opens the consent URL in a browser (default: `open` / `xdg-open`). */
  openUrl?: (url: string) => void;
};

/** Default drive-auth timeout: 5 minutes. */
export const DRIVE_AUTH_TIMEOUT_MS = 5 * 60 * 1000;

function openInBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? null : "xdg-open";
  if (!command) return;
  const child = spawn(command, [url], { stdio: "ignore", detached: true });
  child.on("error", () => {});
  child.unref();
}

function sendText(res: http.ServerResponse, status: number, text: string): void {
  res.writeHead(status, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
  res.end(text);
}

/**
 * `life drive-auth`: one-shot loopback OAuth for the drive.readonly import scope. Starts a
 * listener on 127.0.0.1 (random port unless --port), prints / opens the consent URL with a random
 * state, verifies the state on the callback, exchanges the code and stores the token (+ obtained_at)
 * through the secret store under keychain.googleDriveToken. Rejects a wrong state, an OAuth error
 * or a timeout; the listener is always closed. Returns only non-secret facts.
 */
export async function runDriveAuth(options: DriveAuthOptions = {}): Promise<{ stored: true; scopes: string[]; tokenEntry: { service: string; account: string } }> {
  const config = loadConfig();
  const secretStore = options.secretStore ?? createSecretStore();
  const oauth = new GoogleOAuthClient(secretStore, options.oauthOptions);
  const state = randomBytes(24).toString("hex");
  const server = http.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  try {
    const url = await oauth.authUrl(redirectUri, state, GOOGLE_DRIVE_IMPORT_SCOPES);
    (options.onUrl ?? ((value) => console.error(`Open this URL to grant read-only Drive access:\n${value}`)))(url);
    if (options.open !== false) (options.openUrl ?? openInBrowser)(url);
    const code = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("drive-auth timed out waiting for the OAuth callback.")), options.timeoutMs ?? DRIVE_AUTH_TIMEOUT_MS);
      timer.unref();
      server.on("request", (req, res) => {
        const requestUrl = new URL(req.url ?? "/", redirectUri);
        if (req.method !== "GET" || requestUrl.pathname !== "/callback") {
          sendText(res, 404, "Not found.");
          return;
        }
        clearTimeout(timer);
        if (requestUrl.searchParams.get("state") !== state) {
          sendText(res, 400, "State mismatch. Start `life drive-auth` again.");
          reject(new Error("drive-auth rejected the callback: state mismatch."));
          return;
        }
        const error = requestUrl.searchParams.get("error");
        const received = requestUrl.searchParams.get("code");
        if (error || !received) {
          sendText(res, 400, "Authorization was not granted.");
          reject(new Error(`drive-auth: authorization was not granted (${(error ?? "no code").slice(0, 100)}).`));
          return;
        }
        sendText(res, 200, "Google Drive import access stored. You can close this tab.");
        resolve(received);
      });
    });
    await oauth.exchangeCode(code, redirectUri, { tokenEntry: config.keychain.googleDriveToken });
    return { stored: true, scopes: [...GOOGLE_DRIVE_IMPORT_SCOPES], tokenEntry: config.keychain.googleDriveToken };
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** Manual alternative of drive-auth: exchange a code obtained elsewhere. */
export async function driveAuthWithCode(code: string, redirectUri: string, deps: { secretStore?: SecretStore; oauthOptions?: GoogleOAuthOptions } = {}): Promise<{ stored: true; obtainedAt: number | undefined }> {
  const config = loadConfig();
  const stored: StoredGoogleToken = await new GoogleOAuthClient(deps.secretStore ?? createSecretStore(), deps.oauthOptions).exchangeCode(code, redirectUri, {
    tokenEntry: config.keychain.googleDriveToken
  });
  return { stored: true, obtainedAt: stored.obtained_at };
}

export type DriveImportOptions = {
  event?: string;
  title?: string;
  project?: string;
  summary?: string;
  sensitivity?: string;
};

/**
 * `life drive-import <fileId>`: metadata first (rejects a declared size over the upload limit),
 * then a streamed download that aborts past the limit (Google-native documents are exported as
 * PDF), then ingestBlob with kind 'google_drive', the webViewLink as source URI, the file id as
 * external id and metadata.drive = {modifiedTime, md5Checksum, name}.
 */
export async function driveImport(
  fileId: string,
  options: DriveImportOptions,
  deps: { secretStore?: SecretStore; oauthOptions?: GoogleOAuthOptions; store?: BlobStore | null; ingest?: typeof ingestBlob } = {}
): Promise<Record<string, unknown>> {
  assertDriveFileId(fileId);
  const target = targetSchema.parse(options);
  const config = loadConfig();
  const client = new GoogleApiClient(deps.secretStore ?? createSecretStore(), { ...deps.oauthOptions, tokenEntry: config.keychain.googleDriveToken });
  const file = await client.getDriveFile(fileId);
  const declaredSize = file.size === undefined ? null : Number(file.size);
  if (declaredSize !== null && Number.isFinite(declaredSize) && declaredSize > config.uploadMaxBytes) {
    throw new Error(`The Drive file is ${declaredSize} bytes; the upload limit is ${config.uploadMaxBytes} bytes (HERMES_UPLOAD_MAX_BYTES).`);
  }
  let downloaded: { bytes: Uint8Array; mime: string };
  try {
    downloaded = await client.downloadDriveFile(fileId, file.mimeType, config.uploadMaxBytes);
  } catch (error) {
    if (error instanceof DriveFileTooLargeError) throw new Error(`${error.message} (HERMES_UPLOAD_MAX_BYTES)`);
    throw error;
  }
  const native = isGoogleNativeMime(file.mimeType);
  const name = (file.name || fileId).slice(0, 280);
  const ingest = deps.ingest ?? ingestBlob;
  const result = await ingest(
    {
      bytes: downloaded.bytes,
      mime: downloaded.mime,
      filename: native && !name.toLowerCase().endsWith(".pdf") ? `${name}.pdf` : name,
      eventId: target.event,
      newEvent: target.title
        ? { title: target.title, summary: target.summary, project: target.project, sensitivity: target.sensitivity }
        : undefined,
      kind: "google_drive",
      sourceUri: file.webViewLink || `https://drive.google.com/file/d/${encodeURIComponent(fileId)}/view`,
      externalId: fileId,
      metadata: {
        drive: {
          modifiedTime: file.modifiedTime ?? null,
          md5Checksum: file.md5Checksum ?? null,
          name: file.name ?? null,
          ...(native ? { exportedFrom: file.mimeType } : {})
        }
      },
      createdByProfile: "life-archive-drive-import"
    },
    localContext(),
    { extractInline: true, store: deps.store }
  );
  return { ok: true, ...result };
}

export function registerLifeFiles(life: Command): void {
  life
    .command("upload <path>")
    .description("Store a file (PDF, image, text) in the blob store and attach it to an event (--event) or a new document event (--title); text is extracted right away.")
    .option("--event <id>", "attach to this existing event")
    .option("--title <title>", "create a new document event with this title")
    .option("--summary <text>", "summary of the new event")
    .option("--project <name>", "project of the new event")
    .option("--sensitivity <level>", sensitivityValues.join(" | "))
    .option("--mime <type>", "mime type (default: from the extension or the file content)")
    .option("--kind <kind>", "source kind, default file")
    .option("--via-api <baseUrl>", "upload through POST <baseUrl>/api/v1/uploads instead of writing to the database directly")
    .option("--token-env <VAR>", "with --via-api: environment variable holding the access token (memory:write)")
    .action(async (filePath: string, options: UploadOptions) => {
      printJson(await uploadFile(filePath, options));
    });

  life
    .command("extract")
    .description("Run pending text extractions; with --retry-failed also failed ones and images skipped while OCR was disabled (never legal_sensitive skips).")
    .option("--retry-failed", "also retry failed extractions and ocr_disabled skips")
    .option("--limit <n>", "maximum blobs, 1-100", "10")
    .action(async (options: { retryFailed?: boolean; limit?: string }) => {
      printJson(await runExtract(options));
    });

  life
    .command("drive-auth")
    .description("Grant read-only Google Drive access for drive-import (local loopback OAuth; the token is stored in the secret store).")
    .option("--port <n>", "loopback port (default: random)", "0")
    .option("--no-open", "print the consent URL without opening a browser")
    .option("--code <code>", "manual flow: exchange this authorization code")
    .option("--redirect-uri <uri>", "manual flow: the redirect URI the code was issued for")
    .action(async (options: { port?: string; open?: boolean; code?: string; redirectUri?: string }) => {
      if (options.code || options.redirectUri) {
        if (!options.code || !options.redirectUri) throw new Error("--code and --redirect-uri go together.");
        printJson(await driveAuthWithCode(options.code, options.redirectUri));
        return;
      }
      const port = z.coerce.number().int().min(0).max(65_535).parse(options.port ?? "0");
      printJson(await runDriveAuth({ port, open: options.open !== false }));
    });

  life
    .command("drive-import <fileId>")
    .description("Import one Google Drive file (Google Docs are exported as PDF) into the blob store, attached to --event or a new --title event.")
    .option("--event <id>", "attach to this existing event")
    .option("--title <title>", "create a new document event with this title")
    .option("--summary <text>", "summary of the new event")
    .option("--project <name>", "project of the new event")
    .option("--sensitivity <level>", sensitivityValues.join(" | "))
    .action(async (fileId: string, options: DriveImportOptions) => {
      printJson(await driveImport(fileId, options));
    });
}
