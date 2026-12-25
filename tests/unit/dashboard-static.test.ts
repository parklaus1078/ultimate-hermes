// The dashboard shell: static files, security headers, config.json and allowedOrigins.
import http from "node:http";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/db/client.js", () => ({
  requiredSchemaMigration: "0015_audit_log.sql",
  query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  withTransaction: async (fn: (client: { query: () => Promise<unknown> }) => Promise<unknown>) =>
    fn({ query: async () => ({ rows: [], rowCount: 0 }) })
}));

import { createApp } from "../../src/server/app.js";
import { loadConfig } from "../../src/config/env.js";
import { dashboardCsp, dashboardDir } from "../../src/dashboard/serve.js";
import { AuthorizationError, type AccessTokenVerifier } from "../../src/remote/auth0.js";

const originalEnv = { ...process.env };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asAny = (value: unknown): any => value;

const rejectAll: AccessTokenVerifier = async () => {
  throw new AuthorizationError("Invalid test access token.");
};

function resetEnv() {
  process.env = { ...originalEnv };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("LIFE_ARCHIVE_AUTH0_") || key === "AUTH0_ISSUER" || key === "HERMES_ALLOWED_ORIGINS" || key === "HERMES_PUBLIC_BASE_URL" || key === "RENDER_EXTERNAL_HOSTNAME") {
      delete process.env[key];
    }
  }
  process.env.NODE_ENV = "test";
  process.env.HERMES_HOST = "127.0.0.1";
  process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
  delete process.env.OPENAI_API_KEY;
  delete process.env.HERMES_EMBEDDING_API_KEY;
}

async function listen() {
  const listener = createApp({ verifyAccessToken: rejectAll }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => listener.once("listening", resolve));
  const { port } = listener.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        listener.closeAllConnections?.();
        listener.close((error) => (error ? reject(error) : resolve()));
      })
  };
}

/** Raw GET that keeps the path exactly as written (fetch would normalise %2e%2e segments). */
function rawGet(baseUrl: string, path: string): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  const { hostname, port } = new URL(baseUrl);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, path, method: "GET" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function configureAuth0(extra: Record<string, string> = {}) {
  process.env.LIFE_ARCHIVE_AUTH0_ISSUER = "https://tenant.example.auth0.com/";
  process.env.LIFE_ARCHIVE_AUTH0_AUDIENCE = "https://life-archive.example.com/mcp";
  process.env.HERMES_PUBLIC_BASE_URL = "https://life-archive.example.com";
  Object.assign(process.env, extra);
}

function expectSecurityHeaders(response: Response) {
  const csp = response.headers.get("content-security-policy") ?? "";
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("style-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).toContain("form-action 'none'");
  expect(csp).toContain("base-uri 'none'");
  expect(csp).toContain("require-trusted-types-for 'script'");
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).not.toContain("unsafe-eval");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-frame-options")).toBe("DENY");
}

describe.sequential("dashboard static shell", () => {
  beforeEach(resetEnv);
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("serves index.html with the strict CSP and security headers", async () => {
    configureAuth0({ LIFE_ARCHIVE_AUTH0_DASHBOARD_CLIENT_ID: "spa-client" });
    process.env.HERMES_ALLOWED_HOSTS = "life-archive.example.com";
    const server = await listen();
    try {
      for (const path of ["/dashboard", "/dashboard/"]) {
        const response = await fetch(`${server.baseUrl}${path}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("text/html");
        expectSecurityHeaders(response);
        expect(response.headers.get("content-security-policy")).toContain("connect-src 'self' https://tenant.example.auth0.com");
        const html = await response.text();
        expect(html).toContain('<script type="module" src="/dashboard/assets/app.js"></script>');
      }
    } finally {
      await server.close();
    }
  });

  it("has no inline scripts, inline styles or event-handler attributes in index.html", async () => {
    const html = await readFile(`${dashboardDir()}/index.html`, "utf8");
    const scripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
    expect(scripts.length).toBeGreaterThan(0);
    for (const [, attrs, body] of scripts) {
      expect(attrs).toMatch(/\bsrc="\/dashboard\/assets\//);
      expect(body!.trim()).toBe("");
    }
    expect(html).not.toMatch(/<style\b/i);
    expect(html).not.toMatch(/\sstyle\s*=/i);
    expect(html).not.toMatch(/\son[a-z]+\s*=/i);
    expect(html).not.toMatch(/https?:\/\/(?!www\.w3\.org)/i);
  });

  it("serves assets with nosniff and the CSP, and never serves traversal or dotfiles", async () => {
    const server = await listen();
    try {
      const asset = await fetch(`${server.baseUrl}/dashboard/assets/app.js`);
      expect(asset.status).toBe(200);
      expect(asset.headers.get("content-type")).toMatch(/javascript/);
      expectSecurityHeaders(asset);

      const css = await fetch(`${server.baseUrl}/dashboard/assets/styles.css`);
      expect(css.status).toBe(200);
      expect(css.headers.get("content-type")).toContain("text/css");

      for (const path of [
        "/dashboard/assets/%2e%2e/%2e%2e/%2e%2e/%2e%2e/package.json",
        "/dashboard/assets/..%2f..%2f..%2f..%2fpackage.json",
        "/dashboard/assets/%2e%2e%2f%2e%2e%2f%2e%2e%2f%2e%2e%2fpackage.json",
        "/dashboard/assets/.env",
        "/dashboard/assets/missing.js",
        "/dashboard/package.json",
        "/dashboard/assets/"
      ]) {
        const response = await rawGet(server.baseUrl, path);
        expect([400, 403, 404]).toContain(response.status);
        expect(response.body).not.toContain("life-archive-mcp");
        expect(response.body).not.toContain("devDependencies");
        expect(response.headers["content-security-policy"]).toContain("require-trusted-types-for 'script'");
        expect(response.headers["x-content-type-options"]).toBe("nosniff");
      }
    } finally {
      await server.close();
    }
  });

  it("config.json answers 503 in production without a dashboard client id", async () => {
    configureAuth0();
    process.env.NODE_ENV = "production";
    process.env.HERMES_HOST = "127.0.0.1";
    const server = await listen();
    try {
      const response = await fetch(`${server.baseUrl}/dashboard/config.json`);
      expect(response.status).toBe(503);
      expectSecurityHeaders(response);
    } finally {
      await server.close();
    }
  });

  it("config.json returns the SPA login values with read + admin scopes only", async () => {
    configureAuth0({ LIFE_ARCHIVE_AUTH0_DASHBOARD_CLIENT_ID: "spa-client" });
    const server = await listen();
    try {
      const response = await fetch(`${server.baseUrl}/dashboard/config.json`);
      expect(response.status).toBe(200);
      expectSecurityHeaders(response);
      const body = await response.json().then(asAny);
      expect(body).toEqual({
        issuer: "https://tenant.example.auth0.com/",
        audience: "https://life-archive.example.com/mcp",
        clientId: "spa-client",
        scopes: "memory:read memory:admin",
        writeScopes: "memory:read memory:write memory:admin",
        redirectUri: "https://life-archive.example.com/dashboard"
      });
      expect(body.scopes).not.toContain("memory:write");
    } finally {
      await server.close();
    }
  });

  it("config.json reports devBypass outside production when Auth0 is unconfigured", async () => {
    const server = await listen();
    try {
      const response = await fetch(`${server.baseUrl}/dashboard/config.json`);
      expect(response.status).toBe(200);
      expect(await response.json().then(asAny)).toEqual({ devBypass: true });
    } finally {
      await server.close();
    }
  });

  it("config.json answers 503 instead of devBypass on a non-loopback host (the server would refuse every call)", async () => {
    process.env.HERMES_HOST = "0.0.0.0";
    const server = await listen();
    try {
      const response = await fetch(`${server.baseUrl}/dashboard/config.json`);
      expect(response.status).toBe(503);
    } finally {
      await server.close();
      process.env.HERMES_HOST = "127.0.0.1";
    }
  });

  it("lists the dashboard in the service descriptor", async () => {
    const server = await listen();
    try {
      const body = await (await fetch(`${server.baseUrl}/`)).json().then(asAny);
      expect(body.dashboard).toBe("/dashboard");
    } finally {
      await server.close();
    }
  });

  it("builds connect-src from the issuer origin only", () => {
    expect(dashboardCsp({ auth0Issuer: "https://tenant.example.auth0.com/" })).toContain("connect-src 'self' https://tenant.example.auth0.com;");
    expect(dashboardCsp({ auth0Issuer: null })).toContain("connect-src 'self';");
  });
});

describe.sequential("allowedOrigins", () => {
  beforeEach(resetEnv);
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("always includes the origin of the public base URL", () => {
    process.env.HERMES_PUBLIC_BASE_URL = "https://life-archive.example.com/";
    process.env.HERMES_ALLOWED_ORIGINS = "https://chatgpt.com";
    const origins = loadConfig().allowedOrigins;
    expect(origins).toContain("https://life-archive.example.com");
    expect(origins).toContain("https://chatgpt.com");
    expect(origins).not.toContain("https://life-archive.example.com/");
  });

  it("uses the Render hostname and the loopback default", () => {
    process.env.RENDER_EXTERNAL_HOSTNAME = "life-archive-mcp.onrender.com";
    expect(loadConfig().allowedOrigins).toEqual(["https://life-archive-mcp.onrender.com"]);
    delete process.env.RENDER_EXTERNAL_HOSTNAME;
    process.env.HERMES_PORT = "9999";
    expect(loadConfig().allowedOrigins).toEqual(["http://127.0.0.1:9999"]);
  });

  it("lets a same-origin browser POST through and still rejects foreign origins", async () => {
    process.env.HERMES_PUBLIC_BASE_URL = "https://life-archive.example.com";
    process.env.HERMES_ALLOWED_HOSTS = "life-archive.example.com";
    const server = await listen();
    try {
      const own = await fetch(`${server.baseUrl}/api/v1/admin/events/search`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://life-archive.example.com", authorization: "Bearer bad" },
        body: JSON.stringify({ q: "x" })
      });
      // Passes the Origin check and fails only at authentication.
      expect(own.status).toBe(401);
      const foreign = await fetch(`${server.baseUrl}/api/v1/admin/events/search`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://evil.example", authorization: "Bearer bad" },
        body: JSON.stringify({ q: "x" })
      });
      expect(foreign.status).toBe(403);
    } finally {
      await server.close();
    }
  });
});
