import express from "express";
import { attachUploadSlot, holdUploadSlot } from "./uploadSlot.js";
import { z, ZodError } from "zod";
import { loadConfig, type AppConfig } from "../config/env.js";
import { ApprovalRepository } from "../db/approvals.js";
import { EventRepository } from "../db/events.js";
import { query } from "../db/client.js";
import { McpClientRepository } from "../db/mcp-clients.js";
import { handleMcpHttpRequest } from "../mcp/server.js";
import {
  requireAllowedRemoteOrigin,
  createAuthAttemptGuard,
  createRemoteAuth,
  requireLifeArchiveAdmin,
  requireMcpToolScope,
  requireRemoteWrites,
  requireScopes
} from "../remote/auth.js";
import {
  LIFE_ARCHIVE_SCOPES,
  LIFE_ARCHIVE_WRITE_SCOPE,
  type AccessTokenVerifier,
  type AuthenticatedClient
} from "../remote/auth0.js";
import { isAdmin, principalFromClient, requestIdFromHeader, type ToolContext } from "../remote/context.js";
import { BlobIntegrityError, blobStoreBlocker, createBlobStore, getVerified, isSha256 } from "../remote/blobStore.js";
import { blobAccess, BlobStoreNotConfiguredError, ingestBlob, kickPendingExtractions } from "../remote/blobs.js";
import { parseUploadMeta } from "../remote/schemas.js";
import { isArchiveError } from "../remote/errors.js";
import { auditActor, auditRequestId, recordAudit } from "../remote/audit.js";
import { parseExportQuery, streamNdjsonExport, withExportSnapshot } from "../remote/exporter.js";
import { auditAuthenticatedRequest } from "../remote/request-audit.js";
import { AuthFailureRateLimiter } from "../remote/auth-rate-limit.js";
import { registerDashboard } from "../dashboard/serve.js";
import { registerAdminRoutes } from "./adminRoutes.js";
import { captureEvent, contextPack, coreMemory, getEvent, recallEvents, recentEvents, timeline, updateCoreMemory } from "../remote/tools.js";

const version = "0.5.0";

type CreateAppOptions = {
  verifyAccessToken?: AccessTokenVerifier;
  /** How long the NDJSON export waits for a client that stopped reading (default 60 s). */
  exportStallTimeoutMs?: number;
};

const EXPORT_STALL_TIMEOUT_MS = 60_000;

function isPublicMcpDiscovery(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) return false;
  const request = body as { jsonrpc?: unknown; method?: unknown };
  return request.jsonrpc === "2.0" &&
    (request.method === "initialize" ||
      request.method === "notifications/initialized" ||
      request.method === "tools/list");
}

/** ToolContext for a REST route: the authenticated client plus the request id set by the audit guard. */
export function toolContextFor(res: express.Response): ToolContext {
  return {
    principal: principalFromClient(
      res.locals.hermesClient as AuthenticatedClient | undefined,
      requestIdFromHeader(res.getHeader("X-Hermes-Request-Id"))
    )
  };
}

/** body-parser errors carry a string `type` and a numeric status. */
function bodyParserError(error: unknown): { type: string; status: number } | null {
  if (!error || typeof error !== "object") return null;
  const record = error as { type?: unknown; status?: unknown; statusCode?: unknown };
  const status = typeof record.status === "number" ? record.status : typeof record.statusCode === "number" ? record.statusCode : null;
  if (typeof record.type !== "string" || status === null) return null;
  return { type: record.type, status };
}

/** Content-Disposition for a blob download: an ASCII fallback name plus the RFC 5987 UTF-8 name. */
export function attachmentDisposition(filename: string | null, sha256: string): string {
  const name = filename || sha256;
  const ascii = name.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 150) || sha256;
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name.slice(0, 300))}`;
}

export function buildProtectedResourceMetadata(
  config: Pick<AppConfig, "auth0Audience" | "auth0Issuer" | "publicBaseUrl">
) {
  if (!config.auth0Audience || !config.auth0Issuer) return null;
  return {
    resource: config.auth0Audience,
    authorization_servers: [config.auth0Issuer],
    scopes_supported: [...LIFE_ARCHIVE_SCOPES],
    resource_name: "Life Archive MCP"
  };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function buildInstallCommand(input: {
  baseUrl: string;
  enrollmentToken: string;
  deviceName: string;
  agentType: "codex" | "claude" | "hermes";
}): string {
  const common = `--server ${shellQuote(input.baseUrl)} --enrollment ${shellQuote(input.enrollmentToken)} --agent ${shellQuote(input.agentType)} --name ${shellQuote(input.deviceName)}`;
  if (input.agentType === "hermes") {
    return `curl -fsSL ${shellQuote(`${input.baseUrl}/api/v1/installers/mcp-client.py`)} | "$HOME/.hermes/hermes-agent/venv/bin/python" - ${common}`;
  }
  return `curl -fsSL ${shellQuote(`${input.baseUrl}/api/v1/installers/mcp-client.mjs`)} | node --input-type=module - -- ${common}`;
}

export function createApp(options: CreateAppOptions = {}) {
  const config = loadConfig();
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", config.trustProxyHops > 0 ? config.trustProxyHops : false);
  app.use(express.json({ limit: "2mb" }));

  const authRateLimiter = new AuthFailureRateLimiter({
    enabled: config.authRateLimitEnabled,
    maxFailures: config.authRateLimitMaxFailures,
    windowMs: config.authRateLimitWindowMs,
    blockMs: config.authRateLimitBlockMs,
    maxEntries: config.authRateLimitMaxEntries
  });
  const authAttemptGuard = createAuthAttemptGuard(authRateLimiter);
  const remoteAuth = createRemoteAuth(authRateLimiter, {
    config,
    verifyAccessToken: options.verifyAccessToken
  });
  const remoteGuards = [
    requireAllowedRemoteOrigin,
    authAttemptGuard,
    remoteAuth,
    auditAuthenticatedRequest
  ] as const;
  const adminGuards = [...remoteGuards, requireLifeArchiveAdmin] as const;
  const writeScopeGuard = requireScopes([LIFE_ARCHIVE_WRITE_SCOPE]);

  const sendProtectedResourceMetadata: express.RequestHandler = (_req, res) => {
    const metadata = buildProtectedResourceMetadata(config);
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cache-Control", "public, max-age=300");
    if (!metadata) {
      res.status(503).json({ ok: false, error: "Auth0 OAuth is not configured." });
      return;
    }
    res.json(metadata);
  };

  app.get("/.well-known/oauth-protected-resource", sendProtectedResourceMetadata);
  app.get("/.well-known/oauth-protected-resource/mcp", sendProtectedResourceMetadata);

  app.get("/", (_req, res) => {
    res.json({
      service: "life-archive",
      version,
      mcp: "/mcp",
      oauthProtectedResource: "/.well-known/oauth-protected-resource",
      health: "/api/v1/health",
      readiness: "/api/v1/ready",
      dashboard: "/dashboard"
    });
  });

  app.options("/mcp", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, MCP-Protocol-Version");
    res.setHeader("Access-Control-Allow-Methods", "POST, GET, DELETE, OPTIONS");
    res.status(204).send();
  });

  app.post("/mcp", requireAllowedRemoteOrigin, async (req, res, next) => {
    if (!isPublicMcpDiscovery(req.body)) {
      next();
      return;
    }
    try {
      await handleMcpHttpRequest(req, res);
    } catch (error) {
      next(error);
    }
  });

  app.post("/mcp", authAttemptGuard, remoteAuth, auditAuthenticatedRequest, requireMcpToolScope, async (req, res, next) => {
    try {
      await handleMcpHttpRequest(req, res);
    } catch (error) {
      next(error);
    }
  });

  app.get("/mcp", ...remoteGuards, (_req, res) => {
    res.setHeader("Allow", "POST");
    res.status(405).json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "Standalone SSE streams are not supported. Use POST Streamable HTTP." }
    });
  });

  app.delete("/mcp", ...remoteGuards, (_req, res) => {
    res.setHeader("Allow", "POST");
    res.status(405).json({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32000, message: "This server is stateless and has no session to delete." }
    });
  });

  app.get("/api/v1/health", (_req, res) => {
    res.json({ ok: true, service: "life-archive", version, uptimeSeconds: Math.floor(process.uptime()) });
  });

  app.get("/api/v1/ready", async (_req, res, next) => {
    try {
      const result = await query(
        `select to_regclass('public.life_events') is not null
                and to_regclass('public.mcp_clients') is not null as schema_ready`
      );
      if (!result.rows[0]?.schema_ready) {
        res.status(503).json({ ok: false, service: "life-archive", database: "schema-missing" });
        return;
      }
      res.json({ ok: true, service: "life-archive", database: "ready" });
    } catch (error) {
      next(error);
    }
  });

  app.all(
    [
      "/api/v1/installers/mcp-client.mjs",
      "/api/v1/installers/mcp-client.py",
      "/api/v1/admin/enrollments",
      "/api/v1/enrollments/exchange",
      "/api/v1/admin/clients",
      "/api/v1/admin/clients/:clientId/revoke"
    ],
    (_req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.status(410).json({
        ok: false,
        error: "MCP client keys and installers are retired. Connect through Auth0 OAuth instead."
      });
    }
  );

  app.get("/api/v1/admin/request-logs", ...adminGuards, async (req, res, next) => {
    try {
      const parsed = z.coerce.number().int().min(1).max(500).default(100).parse(req.query.limit);
      res.json({ ok: true, logs: await new McpClientRepository().listRequestLogs(parsed) });
    } catch (error) {
      next(error);
    }
  });

  // Management dashboard: the static shell (no data, no auth). Its admin API is registered
  // below, after the upload middleware it shares with POST /api/v1/uploads.
  registerDashboard(app, config);

  // Full archive export as NDJSON (memory:admin). One export per process at a time. The start
  // audit row is written (and committed) before the first byte; no audit row, no export.
  let exportInFlight = false;
  const exportStallTimeoutMs = options.exportStallTimeoutMs ?? EXPORT_STALL_TIMEOUT_MS;
  app.get("/api/v1/admin/export", ...adminGuards, async (req, res, next) => {
    let options: ReturnType<typeof parseExportQuery>;
    try {
      options = parseExportQuery(req.query);
    } catch (error) {
      next(error);
      return;
    }
    if (exportInFlight) {
      res.setHeader("Retry-After", "60");
      res.status(429).json({ ok: false, error: "An export is already running. Try again later." });
      return;
    }
    exportInFlight = true;
    const pool = { query: (text: string, params?: unknown[]) => query(text, params) };
    const actor = auditActor(res);
    const requestId = auditRequestId(res);
    let closed = false;
    let stalled = false;
    res.once("close", () => {
      closed = true;
    });
    try {
      await recordAudit(pool, {
        actor,
        action: "archive.export.start",
        targetType: "archive",
        requestId,
        input: options
      });
    } catch (error) {
      exportInFlight = false;
      next(error);
      return;
    }
    let outcome: { completed: boolean; counts: Record<string, number> } = { completed: false, counts: {} };
    let failure: unknown = null;
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      res.status(200);
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="life-archive-export-${stamp}.ndjson"`);
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("X-Content-Type-Options", "nosniff");
      const aborted = () => closed || res.destroyed;
      const sink = {
        aborted,
        write: async (line: string) => {
          if (aborted()) return;
          if (!res.write(`${line}\n`)) {
            // The socket may have closed between aborted() and write(): 'close' has then already
            // fired and would never resolve the wait below.
            if (aborted()) return;
            // A client that stops reading must not hold the snapshot, the pool connection and the
            // export lock forever: give up after the stall timeout and drop the connection.
            await new Promise<void>((resolve) => {
              const timer = setTimeout(() => {
                stalled = true;
                done();
                res.destroy();
              }, exportStallTimeoutMs);
              timer.unref?.();
              function done() {
                clearTimeout(timer);
                res.off("drain", done);
                res.off("close", done);
                resolve();
              }
              res.on("drain", done);
              res.on("close", done);
            });
          }
        }
      };
      outcome = await withExportSnapshot((db) => streamNdjsonExport(db, options, sink));
    } catch (error) {
      failure = error;
    } finally {
      exportInFlight = false;
    }
    const action = outcome.completed ? "archive.export.finish" : "archive.export.aborted";
    await recordAudit(pool, {
      actor,
      action,
      targetType: "archive",
      requestId,
      input: options,
      output: { counts: outcome.counts, ...(failure ? { reason: "error" } : outcome.completed ? {} : { reason: stalled ? "client_stalled" : "client_disconnected" }) }
    }).catch((error: unknown) => {
      console.error(JSON.stringify({ level: "error", event: "export_audit_failed", requestId, action, error: error instanceof Error ? error.name : "error" }));
    });
    if (failure) {
      console.error(
        JSON.stringify({ level: "error", event: "export_failed", requestId, error: failure instanceof Error ? failure.message.slice(0, 300) : "error" })
      );
      if (!res.headersSent && !res.destroyed) {
        res.removeHeader("Content-Disposition");
        next(failure);
        return;
      }
      if (!res.writableEnded && !res.destroyed) {
        res.write(`${JSON.stringify({ error: "Export failed." })}\n`);
        res.destroy();
      }
      return;
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  });

  app.get("/api/v1/events/recent", ...remoteGuards, async (req, res, next) => {
    try {
      res.json(await recentEvents(req.query, toolContextFor(res)));
    } catch (error) {
      next(error);
    }
  });

  // After /api/v1/events/recent so "recent" is never read as an id.
  app.get("/api/v1/events/:id", ...remoteGuards, async (req, res, next) => {
    try {
      res.json(
        await getEvent(
          { id: req.params.id, include: req.query.include, maxChars: req.query.maxChars, max_chars: req.query.max_chars },
          toolContextFor(res)
        )
      );
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/recall", ...remoteGuards, async (req, res, next) => {
    try {
      res.json(await recallEvents(req.body, toolContextFor(res)));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/timeline", ...remoteGuards, async (req, res, next) => {
    try {
      res.json(await timeline(req.query, toolContextFor(res)));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/events", ...remoteGuards, writeScopeGuard, requireRemoteWrites, async (req, res, next) => {
    try {
      res.json(await captureEvent(req.body, toolContextFor(res)));
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/v1/core-memory", ...remoteGuards, async (req, res, next) => {
    try {
      res.json(await coreMemory(req.query, toolContextFor(res)));
    } catch (error) {
      next(error);
    }
  });

  // Same handler and LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES policy as the update_core_memory MCP tool.
  app.put("/api/v1/core-memory", ...remoteGuards, writeScopeGuard, requireRemoteWrites, async (req, res, next) => {
    try {
      res.json(await updateCoreMemory(req.body, toolContextFor(res)));
    } catch (error) {
      next(error);
    }
  });

  // File upload (improvement 9): raw bytes, metadata only in the X-Life-Archive-Upload-Meta header
  // (base64url JSON), one upload at a time per process. Extraction runs after the response.
  let uploadInFlight = false;
  const requireBlobStore: express.RequestHandler = (_req, _res, next) => {
    const blocker = blobStoreBlocker(loadConfig());
    if (blocker) {
      next(new BlobStoreNotConfiguredError(blocker));
      return;
    }
    next();
  };
  const requireOctetStream: express.RequestHandler = (req, res, next) => {
    if (!req.is("application/octet-stream")) {
      res.status(415).json({ ok: false, error: "Upload the file as Content-Type: application/octet-stream." });
      return;
    }
    next();
  };
  const uploadSingleFlight: express.RequestHandler = (_req, res, next) => {
    if (uploadInFlight) {
      res.setHeader("Retry-After", "5");
      res.status(429).json({ ok: false, error: "Another upload is in progress. Retry later." });
      return;
    }
    uploadInFlight = true;
    let released = false;
    attachUploadSlot(res, () => {
      if (released) return;
      released = true;
      uploadInFlight = false;
    });
    next();
  };
  const uploadMeta: express.RequestHandler = (req, res, next) => {
    try {
      res.locals.uploadMeta = parseUploadMeta(req.get("X-Life-Archive-Upload-Meta"));
      next();
    } catch (error) {
      next(error);
    }
  };

  // Admin API of the dashboard: reads behind adminGuards; every write additionally needs
  // memory:write and HERMES_ALLOW_REMOTE_WRITES and is audited in its own transaction.
  registerAdminRoutes(app, {
    adminGuards,
    writeGuards: [writeScopeGuard, requireRemoteWrites],
    uploadPipeline: [
      requireBlobStore,
      requireOctetStream,
      uploadSingleFlight,
      uploadMeta,
      express.raw({ type: "application/octet-stream", limit: config.uploadMaxBytes })
    ]
  });

  app.post(
    "/api/v1/uploads",
    ...remoteGuards,
    writeScopeGuard,
    requireRemoteWrites,
    requireBlobStore,
    requireOctetStream,
    uploadSingleFlight,
    uploadMeta,
    express.raw({ type: "application/octet-stream", limit: config.uploadMaxBytes }),
    async (req, res, next) => {
      const releaseUpload = holdUploadSlot(res);
      try {
        const bytes = Buffer.isBuffer(req.body) ? req.body : null;
        if (!bytes || bytes.byteLength === 0) {
          res.status(400).json({ ok: false, error: "The request body is empty." });
          return;
        }
        const meta = res.locals.uploadMeta as ReturnType<typeof parseUploadMeta>;
        const result = await ingestBlob(
          {
            bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
            mime: meta.mime,
            filename: meta.filename,
            expectedSha256: meta.sha256,
            eventId: meta.event_id,
            newEvent: meta.title
              ? { title: meta.title, summary: meta.summary, project: meta.project, sensitivity: meta.sensitivity }
              : undefined,
            kind: meta.kind
          },
          toolContextFor(res)
        );
        res.status(201).json({ ok: true, ...result, downloadPath: `/api/v1/blobs/${result.blob.sha256}` });
        kickPendingExtractions();
      } catch (error) {
        next(error);
      } finally {
        releaseUpload();
      }
    }
  );

  // Blob download: only for a caller that may see an owning event (admin also for archived-only blobs).
  app.get("/api/v1/blobs/:sha256", ...remoteGuards, async (req, res, next) => {
    try {
      const sha256 = String(req.params.sha256 ?? "");
      if (!isSha256(sha256)) {
        res.status(400).json({ ok: false, error: "sha256 must be 64 lower-case hex characters." });
        return;
      }
      const access = await blobAccess({ query: (text, params) => query(text, params) }, sha256);
      if (!access || (!access.activeOwner && !isAdmin(toolContextFor(res)))) {
        res.status(404).json({ ok: false, error: "Blob not found." });
        return;
      }
      const store = createBlobStore(loadConfig());
      if (!store) throw new BlobStoreNotConfiguredError(blobStoreBlocker(loadConfig()) ?? undefined);
      let object: Awaited<ReturnType<typeof getVerified>>;
      try {
        object = await getVerified(store, sha256);
      } catch (error) {
        if (error instanceof BlobIntegrityError) {
          res.status(502).json({ ok: false, error: "Blob integrity check failed." });
          return;
        }
        throw error;
      }
      if (!object) {
        res.status(502).json({ ok: false, error: "Blob bytes are missing from the store." });
        return;
      }
      res.setHeader("Content-Type", access.mime);
      res.setHeader("Content-Length", String(object.bytes.byteLength));
      res.setHeader("Content-Disposition", attachmentDisposition(access.filename, sha256));
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "private, no-store");
      res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
      res.status(200).end(Buffer.from(object.bytes.buffer, object.bytes.byteOffset, object.bytes.byteLength));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/v1/context-pack", ...remoteGuards, async (req, res, next) => {
    try {
      res.type("text/markdown").send(await contextPack(req.body, toolContextFor(res)));
    } catch (error) {
      next(error);
    }
  });

  if (config.enableLegacyRoutes) {
    app.get("/health", (_req, res) => res.redirect(308, "/api/v1/health"));
    app.get("/events/recent", ...remoteGuards, async (req, res, next) => {
      try {
        const limit = Number.parseInt(String(req.query.limit ?? "25"), 10);
        res.json(await new EventRepository().listRecent(limit));
      } catch (error) {
        next(error);
      }
    });
    app.get("/approvals", ...remoteGuards, async (_req, res, next) => {
      try {
        res.json(await new ApprovalRepository().listPending());
      } catch (error) {
        next(error);
      }
    });
  }

  app.use((error: unknown, req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const parserError = bodyParserError(error);
    if (parserError?.type === "entity.too.large") {
      console.warn(JSON.stringify({ level: "warn", method: req.method, path: req.path, error: "payload_too_large" }));
      res.status(413).json({ ok: false, error: "Payload too large." });
      return;
    }
    if (parserError && (parserError.status === 400 || parserError.status === 415)) {
      console.warn(JSON.stringify({ level: "warn", method: req.method, path: req.path, error: parserError.type.slice(0, 100) }));
      res.status(parserError.status).json({
        ok: false,
        error: parserError.status === 415 ? "Unsupported request body encoding." : "Malformed request body."
      });
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    if (isArchiveError(error)) {
      console.warn(JSON.stringify({ level: "warn", method: req.method, path: req.path, status: error.status, error: error.name }));
      res.status(error.status).json({ ok: false, error: error.message });
      return;
    }
    console.error(JSON.stringify({ level: "error", method: req.method, path: req.path, error: message }));
    if (error instanceof ZodError) {
      res.status(400).json({ ok: false, error: "Invalid request.", issues: error.issues });
      return;
    }
    res.status(500).json({ ok: false, error: config.nodeEnv === "production" ? "Internal server error." : message });
  });

  return app;
}
