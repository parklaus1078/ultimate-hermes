// Static shell of the management dashboard (improvement 12). The shell holds no data: every
// archive read goes through /api/v1/admin/* with a bearer token the browser obtained from Auth0
// (Authorization Code + PKCE). Served without authentication, with a strict CSP (no inline
// script or style, Trusted Types required), nosniff, no-referrer, no-store and DENY framing.
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import type { AppConfig } from "../config/env.js";
import { isLoopbackHost } from "../remote/auth.js";
import { LIFE_ARCHIVE_ADMIN_SCOPE, LIFE_ARCHIVE_READ_SCOPE, LIFE_ARCHIVE_WRITE_SCOPE } from "../remote/auth0.js";

/** Scopes the dashboard login asks for: read + admin, never write (writes use a step-up token). */
export const DASHBOARD_READ_SCOPES = `${LIFE_ARCHIVE_READ_SCOPE} ${LIFE_ARCHIVE_ADMIN_SCOPE}`;
/** Scopes of the step-up write token (requested only when a write action needs it). */
export const DASHBOARD_WRITE_SCOPES = `${LIFE_ARCHIVE_READ_SCOPE} ${LIFE_ARCHIVE_WRITE_SCOPE} ${LIFE_ARCHIVE_ADMIN_SCOPE}`;

/**
 * The static directory: the compiled copy next to this module when one exists
 * (dist/src/dashboard/static), else src/dashboard/static of the working directory (the Docker
 * image copies it there; `npm run dev` runs from the repository root).
 */
export function dashboardDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [path.join(here, "static"), path.join(process.cwd(), "src", "dashboard", "static")];
  return candidates.find((dir) => existsSync(path.join(dir, "index.html"))) ?? candidates[candidates.length - 1]!;
}

function issuerOrigin(issuer: string | null): string | null {
  if (!issuer) return null;
  try {
    return new URL(issuer).origin;
  } catch {
    return null;
  }
}

/** The Content-Security-Policy of every /dashboard response. */
export function dashboardCsp(config: Pick<AppConfig, "auth0Issuer">): string {
  const issuer = issuerOrigin(config.auth0Issuer);
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    `connect-src 'self'${issuer ? ` ${issuer}` : ""}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "require-trusted-types-for 'script'"
  ].join("; ");
}

export type DashboardClientConfig =
  | { devBypass: true }
  | { issuer: string; audience: string; clientId: string; scopes: string; writeScopes: string; redirectUri: string };

/**
 * What the browser needs to log in. Dev bypass (non-production, Auth0 unconfigured, loopback
 * host): the local development principal of createRemoteAuth answers without a token - under
 * exactly the same conditions, so the browser never enters dev mode where every call is 401.
 * null = not configured (503).
 */
export function dashboardClientConfig(
  config: Pick<AppConfig, "nodeEnv" | "host" | "auth0Issuer" | "auth0Audience" | "auth0DashboardClientId" | "publicBaseUrl">
): DashboardClientConfig | null {
  if (!config.auth0Issuer || !config.auth0Audience) {
    return config.nodeEnv !== "production" && isLoopbackHost(config.host) ? { devBypass: true } : null;
  }
  if (!config.auth0DashboardClientId) return null;
  return {
    issuer: config.auth0Issuer,
    audience: config.auth0Audience,
    clientId: config.auth0DashboardClientId,
    scopes: DASHBOARD_READ_SCOPES,
    writeScopes: DASHBOARD_WRITE_SCOPES,
    redirectUri: `${config.publicBaseUrl.replace(/\/+$/, "")}/dashboard`
  };
}

function setDashboardHeaders(res: express.Response, csp: string): void {
  res.setHeader("Content-Security-Policy", csp);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
}

/** Registers /dashboard, /dashboard/config.json and /dashboard/assets/*. */
export function registerDashboard(app: express.Express, config: AppConfig): void {
  const dir = dashboardDir();
  const csp = dashboardCsp(config);
  const router = express.Router({ caseSensitive: true, strict: false });

  router.use((_req, res, next) => {
    setDashboardHeaders(res, csp);
    next();
  });

  router.get("/config.json", (_req, res) => {
    const clientConfig = dashboardClientConfig(config);
    if (!clientConfig) {
      res.status(503).json({ ok: false, error: "The dashboard is not configured (LIFE_ARCHIVE_AUTH0_DASHBOARD_CLIENT_ID)." });
      return;
    }
    res.json(clientConfig);
  });

  router.use(
    "/assets",
    express.static(path.join(dir, "assets"), {
      index: false,
      dotfiles: "deny",
      fallthrough: false,
      redirect: false,
      etag: false,
      lastModified: false,
      setHeaders: (res) => setDashboardHeaders(res as unknown as express.Response, csp)
    })
  );

  router.get("/", (_req, res, next) => {
    res.sendFile(path.join(dir, "index.html"), { dotfiles: "deny", headers: { "Content-Type": "text/html; charset=utf-8" } }, (error) => {
      if (error) next(error);
    });
  });

  router.use((_req, res) => {
    res.status(404).type("text/plain").send("Not found.");
  });

  // serve-static / send errors (404 missing file, 403 dotfile or traversal, 400 malformed path)
  // are answered here as plain text, never through the JSON 500 handler.
  router.use((error: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 500;
    const safe = status === 400 || status === 403 || status === 404 ? status : 500;
    setDashboardHeaders(res, csp);
    res.status(safe).type("text/plain").send(safe === 404 ? "Not found." : safe === 400 ? "Bad request." : safe === 403 ? "Forbidden." : "Internal server error.");
  });

  app.use("/dashboard", router);
}
