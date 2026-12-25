import os from "node:os";
import path from "node:path";
import dotenv from "dotenv";

/**
 * Set by the life-archive-cli wrapper (scripts/install_life_archive_cli.sh). Hooks and the Codex
 * notify script run the wrapper with an arbitrary project as cwd; that project's .env must not be
 * able to redirect HERMES_RUNTIME_DATABASE_URL / embedding settings (and so the transcript
 * checkpoints) elsewhere. With the flag set only $HERMES_HOME/.env is read.
 */
export const SKIP_CWD_DOTENV_ENV = "LIFE_ARCHIVE_SKIP_CWD_DOTENV";

/**
 * Loads ./.env (unless SKIP_CWD_DOTENV_ENV=1) and then $HERMES_HOME/.env into `env`. dotenv never
 * overrides a variable that is already set, so the process environment wins over both files.
 */
export function loadDotenvFiles(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): void {
  if (env[SKIP_CWD_DOTENV_ENV] !== "1") {
    dotenv.config({ path: path.join(cwd, ".env"), processEnv: env as dotenv.DotenvPopulateInput });
  }
  dotenv.config({
    path: path.join(env.HERMES_HOME ?? path.join(os.homedir(), ".hermes"), ".env"),
    processEnv: env as dotenv.DotenvPopulateInput
  });
}

loadDotenvFiles();

export const coreMemoryMcpWritesValues = ["all", "project", "none"] as const;
export type CoreMemoryMcpWrites = (typeof coreMemoryMcpWritesValues)[number];

function coreMemoryMcpWritesEnv(): CoreMemoryMcpWrites {
  const raw = process.env.LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES?.trim().toLowerCase();
  if (!raw) return "project";
  if (!(coreMemoryMcpWritesValues as readonly string[]).includes(raw)) {
    throw new Error(`LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES must be one of ${coreMemoryMcpWritesValues.join(", ")}.`);
  }
  return raw as CoreMemoryMcpWrites;
}

export const blobStoreValues = ["disabled", "local", "s3"] as const;
export type BlobStoreKind = (typeof blobStoreValues)[number];

export const ocrProviderValues = ["disabled", "http"] as const;
export type OcrProviderKind = (typeof ocrProviderValues)[number];

/** Upload mime types accepted by default (HERMES_UPLOAD_ALLOWED_MIME overrides the list). */
export const DEFAULT_UPLOAD_ALLOWED_MIME = [
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json"
] as const;

function enumEnv<T extends string>(name: string, values: readonly T[], fallback: T): T {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (!(values as readonly string[]).includes(raw)) {
    throw new Error(`${name} must be one of ${values.join(", ")}.`);
  }
  return raw as T;
}

function optionalTrimmedEnv(name: string): string | null {
  const raw = process.env[name]?.trim();
  return raw ? raw : null;
}

export type AppConfig = {
  nodeEnv: string;
  databaseUrl: string;
  databaseMaxConnections: number;
  databaseConnectionTimeoutMs: number;
  databaseIdleTimeoutMs: number;
  port: number;
  host: string;
  publicBaseUrl: string;
  auth0Issuer: string | null;
  auth0Audience: string | null;
  auth0AllowedSubjects: string[];
  auth0ClockToleranceSeconds: number;
  auth0MaxAccessTokenLifetimeSeconds: number;
  auth0SessionStartedAtClaim: string | null;
  auth0MaxSessionAgeSeconds: number;
  /** Auth0 Single Page Application client id of the dashboard (LIFE_ARCHIVE_AUTH0_DASHBOARD_CLIENT_ID). */
  auth0DashboardClientId: string | null;
  trustProxyHops: number;
  authRateLimitEnabled: boolean;
  authRateLimitMaxFailures: number;
  authRateLimitWindowMs: number;
  authRateLimitBlockMs: number;
  authRateLimitMaxEntries: number;
  allowedHosts: string[];
  allowedOrigins: string[];
  allowRemoteWrites: boolean;
  enableLegacyRoutes: boolean;
  dataDir: string;
  embeddingProvider: "disabled" | "local" | "http" | "worker";
  embeddingWorkerTokenSha256?: string;
  /** True only when HERMES_EMBEDDING_PROVIDER is set; an API key alone selects 'http' implicitly. */
  embeddingProviderExplicit: boolean;
  embeddingTimeoutMs: number;
  embeddingSendDimensions: boolean;
  semanticMinSimilarity: number;
  sweepIntervalSeconds: number;
  embeddingSweepBatch: number;
  embeddingDimensions: number;
  embeddingUrl: string;
  embeddingModel: string;
  embedLegalSensitive: boolean;
  /**
   * capture_event content dedupe window in hours (HERMES_DEDUP_WINDOW_HOURS, 0..8760, default 24).
   * 0 disables the hard content-hash dedupe; matches are then only reported as possibleDuplicates.
   */
  dedupWindowHours: number;
  /** Cosine similarity from which capture_event reports an embedding near-duplicate (HERMES_DEDUP_SIMILARITY, 0.5..1). */
  dedupSimilarityThreshold: number;
  /** Which core-memory writes MCP / REST clients may make (LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES). */
  coreMemoryMcpWrites: CoreMemoryMcpWrites;
  /** Where blob bytes are stored (LIFE_ARCHIVE_BLOB_STORE): disabled (default), local directory or S3-compatible API. */
  blobStore: BlobStoreKind;
  /** LIFE_ARCHIVE_BLOB_LOCAL_DIR, default <dataDir>/blobs. */
  blobLocalDir: string;
  /** S3-compatible endpoint (e.g. https://<project>.supabase.co/storage/v1/s3), no trailing slash. */
  s3Endpoint: string | null;
  s3Region: string | null;
  s3Bucket: string | null;
  s3AccessKeyId: string | null;
  s3SecretAccessKey: string | null;
  /** Largest accepted upload in bytes (HERMES_UPLOAD_MAX_BYTES, 1024..52428800, default 20 MiB). */
  uploadMaxBytes: number;
  /** Accepted upload mime types (HERMES_UPLOAD_ALLOWED_MIME, comma-separated, lower-case). */
  uploadAllowedMime: string[];
  /** PDF pages that are extracted (HERMES_EXTRACT_MAX_PAGES). */
  extractMaxPages: number;
  /** Characters kept of an extracted text (HERMES_EXTRACT_MAX_CHARS). */
  extractMaxChars: number;
  /** Hard timeout of one extraction worker (HERMES_EXTRACT_TIMEOUT_MS). */
  extractTimeoutMs: number;
  /** Old-generation heap limit of the extraction worker (HERMES_EXTRACT_WORKER_MEMORY_MB). */
  extractWorkerMemoryMb: number;
  /** Image OCR provider (HERMES_OCR_PROVIDER): disabled (default) or an OpenAI-compatible chat completion endpoint. */
  ocrProvider: OcrProviderKind;
  ocrUrl: string;
  ocrModel: string;
  ocrTimeoutMs: number;
  keychain: {
    linear: { service: string; account: string };
    notion: { service: string; account: string };
    googleClient: { service: string; clientIdAccount: string; clientSecretAccount: string };
    googleToken: { service: string; account: string };
    embedding: { service: string; account: string };
    /** Google Drive import token (drive.readonly), written by `life drive-auth`. */
    googleDriveToken: { service: string; account: string };
  };
};

function normalizedUrlEnv(name: string, value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid URL env var ${name}: ${trimmed}`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`Environment variable ${name} must not include a query string or fragment.`);
  }
  return parsed.toString();
}

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) throw new Error(`Invalid integer env var ${name}: ${raw}`);
  return parsed;
}

function rangedIntEnv(name: string, fallback: number, min: number, max: number): number {
  const value = intEnv(name, fallback);
  if (value < min || value > max) {
    throw new Error(`Environment variable ${name} must be between ${min} and ${max}.`);
  }
  return value;
}

function rangedFloatEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error(`Invalid number env var ${name}: ${raw}`);
  if (parsed < min || parsed > max) {
    throw new Error(`Environment variable ${name} must be between ${min} and ${max}.`);
  }
  return parsed;
}

function strEnv(name: string, fallback?: string): string {
  const raw = process.env[name] ?? fallback;
  if (raw === undefined || raw.length === 0) throw new Error(`Missing required env var ${name}`);
  return raw;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  if (["1", "true", "yes", "on"].includes(raw.trim().toLowerCase())) return true;
  if (["0", "false", "no", "off"].includes(raw.trim().toLowerCase())) return false;
  throw new Error(`Invalid boolean env var ${name}: ${raw}`);
}

function csvEnv(name: string): string[] {
  return (process.env[name] ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
}

function publicBaseUrl(host: string, port: number): string {
  const configured = process.env.HERMES_PUBLIC_BASE_URL?.trim();
  if (configured) return configured.replace(/\/$/, "");
  const renderHostname = process.env.RENDER_EXTERNAL_HOSTNAME?.trim();
  if (renderHostname) return `https://${renderHostname}`;
  return `http://${host}:${port}`;
}

/**
 * HERMES_ALLOWED_ORIGINS plus the origin of the public base URL: a browser sends Origin on every
 * same-origin POST, so the dashboard's own requests must pass requireAllowedRemoteOrigin.
 */
function defaultAllowedOrigins(baseUrl: string): string[] {
  const origins = new Set(csvEnv("HERMES_ALLOWED_ORIGINS"));
  try {
    const origin = new URL(baseUrl).origin;
    if (origin && origin !== "null") origins.add(origin);
  } catch {
    // A malformed HERMES_PUBLIC_BASE_URL adds nothing.
  }
  return [...origins];
}

function defaultAllowedHosts(baseUrl: string, host: string): string[] {
  const defaults = new Set(["127.0.0.1", "localhost", "::1"]);
  if (host !== "0.0.0.0" && host !== "::") defaults.add(host);
  try {
    defaults.add(new URL(baseUrl).hostname);
  } catch {
    // loadConfig will still surface malformed URLs where they are used.
  }
  for (const value of csvEnv("HERMES_ALLOWED_HOSTS")) defaults.add(value);
  return [...defaults];
}

export function loadConfig(): AppConfig {
  const nodeEnv = process.env.NODE_ENV?.trim() || "development";
  const port = intEnv("HERMES_PORT", intEnv("PORT", 8787));
  const host = strEnv("HERMES_HOST", nodeEnv === "production" ? "0.0.0.0" : "127.0.0.1");
  const baseUrl = publicBaseUrl(host, port);
  const issuer = normalizedUrlEnv(
    "LIFE_ARCHIVE_AUTH0_ISSUER",
    process.env.LIFE_ARCHIVE_AUTH0_ISSUER ?? process.env.AUTH0_ISSUER
  );
  const audience = normalizedUrlEnv(
    "LIFE_ARCHIVE_AUTH0_AUDIENCE",
    process.env.LIFE_ARCHIVE_AUTH0_AUDIENCE
  );
  const normalizedAudience = audience ? audience.replace(/\/$/, "") : null;
  const sessionStartedAtClaim = process.env.LIFE_ARCHIVE_AUTH0_SESSION_STARTED_AT_CLAIM?.trim() || null;
  if (nodeEnv === "production") {
    if (!issuer) throw new Error("Missing required env var LIFE_ARCHIVE_AUTH0_ISSUER");
    if (!audience) throw new Error("Missing required env var LIFE_ARCHIVE_AUTH0_AUDIENCE");
    if (!issuer.startsWith("https://")) {
      throw new Error("LIFE_ARCHIVE_AUTH0_ISSUER must use HTTPS in production.");
    }
    if (!audience.startsWith("https://")) {
      throw new Error("LIFE_ARCHIVE_AUTH0_AUDIENCE must use HTTPS in production.");
    }
  }
  const legacyDatabaseUrl = process.env.HERMES_DATABASE_URL?.trim() || undefined;
  const databaseUrl = strEnv(
    "HERMES_RUNTIME_DATABASE_URL",
    legacyDatabaseUrl ?? "postgres://hermes:hermes@localhost:55432/hermes"
  );
  const hasEmbeddingKey = Boolean(
    process.env.HERMES_EMBEDDING_API_KEY ||
      process.env.OPENAI_API_KEY ||
      process.env.HERMES_SECRET_HERMES_EMBEDDING_DEFAULT
  );
  const explicitProvider = process.env.HERMES_EMBEDDING_PROVIDER?.trim() || undefined;
  const embeddingProvider = (explicitProvider ?? (hasEmbeddingKey ? "http" : "disabled")) as AppConfig["embeddingProvider"];
  if (!["disabled", "local", "http", "worker"].includes(embeddingProvider)) {
    throw new Error(`Unsupported HERMES_EMBEDDING_PROVIDER=${embeddingProvider}`);
  }
  const embeddingDimensions = intEnv("HERMES_EMBEDDING_DIMENSIONS", 1536);
  const embeddingModel = strEnv("HERMES_EMBEDDING_MODEL", embeddingProvider === "worker" ? "qwen3-embedding:4b" : "text-embedding-3-small");
  const embeddingWorkerTokenSha256 = optionalTrimmedEnv("HERMES_EMBEDDING_WORKER_TOKEN_SHA256") ?? undefined;
  if (embeddingProvider === "worker") {
    if (!embeddingWorkerTokenSha256 || !/^[a-f0-9]{64}$/i.test(embeddingWorkerTokenSha256)) {
      throw new Error("HERMES_EMBEDDING_WORKER_TOKEN_SHA256 must be a SHA-256 hex digest.");
    }
    if (embeddingDimensions !== 1536 || embeddingModel !== "qwen3-embedding:4b") {
      throw new Error("Embedding worker requires qwen3-embedding:4b and 1536 dimensions.");
    }
  }
  const embeddingUrl = strEnv("HERMES_EMBEDDING_URL", "https://api.openai.com/v1/embeddings");
  if (nodeEnv === "production" && embeddingProvider === "http" && !embeddingUrl.trim().toLowerCase().startsWith("https://")) {
    throw new Error("HERMES_EMBEDDING_URL must use HTTPS in production.");
  }

  const dataDir = strEnv("HERMES_DATA_DIR", ".hermes");
  const blobStore = enumEnv("LIFE_ARCHIVE_BLOB_STORE", blobStoreValues, "disabled");
  const s3EndpointRaw = optionalTrimmedEnv("LIFE_ARCHIVE_S3_ENDPOINT");
  if (s3EndpointRaw) {
    try {
      new URL(s3EndpointRaw);
    } catch {
      throw new Error("Invalid URL env var LIFE_ARCHIVE_S3_ENDPOINT.");
    }
  }
  const s3Endpoint = s3EndpointRaw ? s3EndpointRaw.replace(/\/+$/, "") : null;
  const s3Region = optionalTrimmedEnv("LIFE_ARCHIVE_S3_REGION");
  const s3Bucket = optionalTrimmedEnv("LIFE_ARCHIVE_S3_BUCKET");
  // aws4fetch cannot infer the signing region from a custom endpoint, so the s3 store needs it.
  // A missing region, endpoint, bucket or key pair does not stop the boot: uploads then answer
  // 503 "Blob storage is not configured" (blobStoreBlocker), so a first deploy of the Blueprint
  // (LIFE_ARCHIVE_BLOB_STORE=s3) boots before the operator has set the S3_* variables.
  if (s3Bucket && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(s3Bucket)) {
    throw new Error("LIFE_ARCHIVE_S3_BUCKET must be a lower-case bucket name (3-63 characters, a-z 0-9 . -).");
  }
  const ocrUrl = strEnv("HERMES_OCR_URL", "https://api.openai.com/v1/chat/completions");
  if (nodeEnv === "production") {
    if (s3Endpoint && !s3Endpoint.toLowerCase().startsWith("https://")) {
      throw new Error("LIFE_ARCHIVE_S3_ENDPOINT must use HTTPS in production.");
    }
    if (!ocrUrl.trim().toLowerCase().startsWith("https://")) {
      throw new Error("HERMES_OCR_URL must use HTTPS in production.");
    }
  }
  const allowedMime = csvEnv("HERMES_UPLOAD_ALLOWED_MIME").map((value) => value.toLowerCase());

  return {
    nodeEnv,
    databaseUrl,
    databaseMaxConnections: intEnv("HERMES_DATABASE_MAX_CONNECTIONS", 5),
    databaseConnectionTimeoutMs: intEnv("HERMES_DATABASE_CONNECTION_TIMEOUT_MS", 10_000),
    databaseIdleTimeoutMs: intEnv("HERMES_DATABASE_IDLE_TIMEOUT_MS", 30_000),
    port,
    host,
    publicBaseUrl: baseUrl,
    auth0Issuer: issuer ? (issuer.endsWith("/") ? issuer : `${issuer}/`) : null,
    auth0Audience: normalizedAudience,
    auth0AllowedSubjects: csvEnv("LIFE_ARCHIVE_AUTH0_ALLOWED_SUBJECTS"),
    auth0ClockToleranceSeconds: rangedIntEnv("LIFE_ARCHIVE_AUTH0_CLOCK_TOLERANCE_SECONDS", 5, 0, 300),
    auth0MaxAccessTokenLifetimeSeconds: rangedIntEnv(
      "LIFE_ARCHIVE_AUTH0_MAX_ACCESS_TOKEN_LIFETIME_SECONDS",
      3_600,
      300,
      3_600
    ),
    auth0SessionStartedAtClaim: sessionStartedAtClaim,
    auth0DashboardClientId: optionalTrimmedEnv("LIFE_ARCHIVE_AUTH0_DASHBOARD_CLIENT_ID"),
    auth0MaxSessionAgeSeconds: rangedIntEnv(
      "LIFE_ARCHIVE_AUTH0_MAX_SESSION_AGE_SECONDS",
      15_552_000,
      86_400,
      15_552_000
    ),
    trustProxyHops: rangedIntEnv("HERMES_TRUST_PROXY_HOPS", 0, 0, 10),
    authRateLimitEnabled: boolEnv("HERMES_AUTH_RATE_LIMIT_ENABLED", true),
    authRateLimitMaxFailures: rangedIntEnv("HERMES_AUTH_RATE_LIMIT_MAX_FAILURES", 10, 2, 1_000),
    authRateLimitWindowMs: rangedIntEnv("HERMES_AUTH_RATE_LIMIT_WINDOW_MS", 300_000, 1_000, 86_400_000),
    authRateLimitBlockMs: rangedIntEnv("HERMES_AUTH_RATE_LIMIT_BLOCK_MS", 900_000, 1_000, 86_400_000),
    authRateLimitMaxEntries: rangedIntEnv("HERMES_AUTH_RATE_LIMIT_MAX_ENTRIES", 5_000, 100, 100_000),
    allowedHosts: defaultAllowedHosts(baseUrl, host),
    allowedOrigins: defaultAllowedOrigins(baseUrl),
    allowRemoteWrites: boolEnv("HERMES_ALLOW_REMOTE_WRITES", false),
    enableLegacyRoutes: boolEnv("HERMES_ENABLE_LEGACY_ROUTES", false),
    dataDir,
    embeddingProvider,
    embeddingWorkerTokenSha256,
    embeddingProviderExplicit: explicitProvider !== undefined,
    embeddingTimeoutMs: rangedIntEnv("HERMES_EMBEDDING_TIMEOUT_MS", 15_000, 1_000, 120_000),
    embeddingSendDimensions: boolEnv("HERMES_EMBEDDING_SEND_DIMENSIONS", true),
    semanticMinSimilarity: rangedFloatEnv("HERMES_SEMANTIC_MIN_SIMILARITY", 0.2, -1, 1),
    sweepIntervalSeconds: rangedIntEnv("HERMES_SWEEP_INTERVAL_SECONDS", 60, 0, 86_400),
    embeddingSweepBatch: rangedIntEnv("HERMES_EMBEDDING_SWEEP_BATCH", 25, 1, 200),
    embeddingDimensions,
    embeddingUrl,
    embeddingModel,
    embedLegalSensitive: boolEnv("HERMES_EMBED_LEGAL_SENSITIVE", false),
    dedupWindowHours: rangedIntEnv("HERMES_DEDUP_WINDOW_HOURS", 24, 0, 8_760),
    dedupSimilarityThreshold: rangedFloatEnv("HERMES_DEDUP_SIMILARITY", 0.92, 0.5, 1),
    coreMemoryMcpWrites: coreMemoryMcpWritesEnv(),
    blobStore,
    blobLocalDir: optionalTrimmedEnv("LIFE_ARCHIVE_BLOB_LOCAL_DIR") ?? path.join(dataDir, "blobs"),
    s3Endpoint,
    s3Region,
    s3Bucket,
    s3AccessKeyId: optionalTrimmedEnv("LIFE_ARCHIVE_S3_ACCESS_KEY_ID"),
    s3SecretAccessKey: optionalTrimmedEnv("LIFE_ARCHIVE_S3_SECRET_ACCESS_KEY"),
    uploadMaxBytes: rangedIntEnv("HERMES_UPLOAD_MAX_BYTES", 20_971_520, 1_024, 52_428_800),
    uploadAllowedMime: allowedMime.length > 0 ? [...new Set(allowedMime)] : [...DEFAULT_UPLOAD_ALLOWED_MIME],
    extractMaxPages: rangedIntEnv("HERMES_EXTRACT_MAX_PAGES", 50, 1, 2_000),
    extractMaxChars: rangedIntEnv("HERMES_EXTRACT_MAX_CHARS", 1_000_000, 1_000, 10_000_000),
    extractTimeoutMs: rangedIntEnv("HERMES_EXTRACT_TIMEOUT_MS", 60_000, 1_000, 600_000),
    extractWorkerMemoryMb: rangedIntEnv("HERMES_EXTRACT_WORKER_MEMORY_MB", 256, 32, 4_096),
    ocrProvider: enumEnv("HERMES_OCR_PROVIDER", ocrProviderValues, "disabled"),
    ocrUrl,
    ocrModel: strEnv("HERMES_OCR_MODEL", "gpt-4o-mini"),
    ocrTimeoutMs: rangedIntEnv("HERMES_OCR_TIMEOUT_MS", 30_000, 1_000, 300_000),
    keychain: {
      linear: {
        service: strEnv("HERMES_LINEAR_KEYCHAIN_SERVICE", "hermes-linear"),
        account: strEnv("HERMES_LINEAR_KEYCHAIN_ACCOUNT", "default")
      },
      notion: {
        service: strEnv("HERMES_NOTION_KEYCHAIN_SERVICE", "hermes-notion"),
        account: strEnv("HERMES_NOTION_KEYCHAIN_ACCOUNT", "default")
      },
      googleClient: {
        service: strEnv("HERMES_GOOGLE_CLIENT_KEYCHAIN_SERVICE", "hermes-google-client"),
        clientIdAccount: strEnv("HERMES_GOOGLE_CLIENT_ID_ACCOUNT", "client-id"),
        clientSecretAccount: strEnv("HERMES_GOOGLE_CLIENT_SECRET_ACCOUNT", "client-secret")
      },
      googleToken: {
        service: strEnv("HERMES_GOOGLE_TOKEN_KEYCHAIN_SERVICE", "hermes-google-token"),
        account: strEnv("HERMES_GOOGLE_TOKEN_ACCOUNT", "default")
      },
      embedding: {
        service: strEnv("HERMES_EMBEDDING_KEYCHAIN_SERVICE", "hermes-embedding"),
        account: strEnv("HERMES_EMBEDDING_KEYCHAIN_ACCOUNT", "default")
      },
      googleDriveToken: {
        service: strEnv("HERMES_GOOGLE_TOKEN_KEYCHAIN_SERVICE", "hermes-google-token"),
        account: strEnv("HERMES_GOOGLE_DRIVE_TOKEN_ACCOUNT", "drive-import")
      }
    }
  };
}

export function loadMigrationDatabaseUrl(): string {
  return strEnv("HERMES_MIGRATION_DATABASE_URL", loadConfig().databaseUrl);
}
