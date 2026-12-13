import { readFile, readdir } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/env.js";
import { requiredSchemaMigration } from "../../src/db/client.js";

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
});

describe.sequential("runtime database hardening", () => {
  it("requires Auth0 issuer and audience in production", () => {
    process.env.NODE_ENV = "production";
    delete process.env.LIFE_ARCHIVE_AUTH0_ISSUER;
    delete process.env.AUTH0_ISSUER;
    delete process.env.LIFE_ARCHIVE_AUTH0_AUDIENCE;
    expect(() => loadConfig()).toThrow(/LIFE_ARCHIVE_AUTH0_ISSUER/);

    process.env.LIFE_ARCHIVE_AUTH0_ISSUER = "https://tenant.us.auth0.com";
    expect(() => loadConfig()).toThrow(/LIFE_ARCHIVE_AUTH0_AUDIENCE/);

    process.env.LIFE_ARCHIVE_AUTH0_AUDIENCE = "https://life-archive.example.com/mcp";
    expect(loadConfig()).toMatchObject({
      auth0Issuer: "https://tenant.us.auth0.com/",
      auth0Audience: "https://life-archive.example.com/mcp",
      auth0MaxAccessTokenLifetimeSeconds: 3_600,
      auth0SessionStartedAtClaim: null,
      auth0MaxSessionAgeSeconds: 15_552_000
    });

    process.env.LIFE_ARCHIVE_AUTH0_MAX_ACCESS_TOKEN_LIFETIME_SECONDS = "3601";
    expect(() => loadConfig()).toThrow(/must be between 300 and 3600/);
    process.env.LIFE_ARCHIVE_AUTH0_MAX_ACCESS_TOKEN_LIFETIME_SECONDS = "3600";
    process.env.LIFE_ARCHIVE_AUTH0_MAX_SESSION_AGE_SECONDS = "15552001";
    expect(() => loadConfig()).toThrow(/must be between 86400 and 15552000/);
  });

  it("ships Auth0-only production variables in the public Blueprint", async () => {
    const blueprint = await readFile(new URL("../../render.yaml", import.meta.url), "utf8");
    expect(blueprint).toMatch(/LIFE_ARCHIVE_AUTH0_ISSUER\n\s+sync: false/);
    expect(blueprint).toMatch(/LIFE_ARCHIVE_AUTH0_AUDIENCE\n\s+sync: false/);
    expect(blueprint).toMatch(/LIFE_ARCHIVE_AUTH0_MAX_ACCESS_TOKEN_LIFETIME_SECONDS\n\s+value: ["']3600["']/);
    expect(blueprint).not.toMatch(/LIFE_ARCHIVE_AUTH0_SESSION_STARTED_AT_CLAIM/);
    expect(blueprint).not.toMatch(/LIFE_ARCHIVE_AUTH0_MAX_SESSION_AGE_SECONDS/);
    expect(blueprint).not.toMatch(/HERMES_API_TOKEN|HERMES_ACCEPT_LEGACY_API_TOKEN/);

    const action = await readFile(
      new URL("../../auth0/actions/enforce-life-archive-180-day-session.js", import.meta.url),
      "utf8"
    );
    expect(action).toContain("180 * 24 * 60 * 60 * 1000");
    expect(action).toContain("api.refreshToken.setExpiresAt");
    expect(action).toContain("api.access.deny");
    expect(action).toContain("/session_started_at");
    expect(action).not.toContain("setMetadata");
  });

  it("enables bounded authentication failure blocking and pins the Render proxy hop", async () => {
    delete process.env.HERMES_AUTH_RATE_LIMIT_ENABLED;
    delete process.env.HERMES_AUTH_RATE_LIMIT_MAX_FAILURES;
    delete process.env.HERMES_AUTH_RATE_LIMIT_WINDOW_MS;
    delete process.env.HERMES_AUTH_RATE_LIMIT_BLOCK_MS;
    delete process.env.HERMES_AUTH_RATE_LIMIT_MAX_ENTRIES;
    delete process.env.HERMES_TRUST_PROXY_HOPS;
    expect(loadConfig()).toMatchObject({
      trustProxyHops: 0,
      authRateLimitEnabled: true,
      authRateLimitMaxFailures: 10,
      authRateLimitWindowMs: 300_000,
      authRateLimitBlockMs: 900_000,
      authRateLimitMaxEntries: 5_000
    });

    const blueprint = await readFile(new URL("../../render.yaml", import.meta.url), "utf8");
    expect(blueprint).toMatch(/HERMES_TRUST_PROXY_HOPS\n\s+value: ["']1["']/);
    expect(blueprint).toMatch(/HERMES_AUTH_RATE_LIMIT_ENABLED\n\s+value: ["']true["']/);

    process.env.HERMES_AUTH_RATE_LIMIT_MAX_FAILURES = "1";
    expect(() => loadConfig()).toThrow(/HERMES_AUTH_RATE_LIMIT_MAX_FAILURES must be between 2 and 1000/);
  });

  it("prefers the isolated runtime DSN during a reversible credential rollout", () => {
    process.env.HERMES_DATABASE_URL = "postgres://migration-owner.example/postgres";
    process.env.HERMES_RUNTIME_DATABASE_URL = "postgres://hermes-runtime.example/postgres";
    expect(loadConfig().databaseUrl).toBe("postgres://hermes-runtime.example/postgres");
  });

  it("ships the Supabase CA for verify-full runtime connections", async () => {
    const certificate = await readFile(
      new URL("../../certs/prod-ca-2021.crt", import.meta.url),
      "utf8"
    );
    const dockerfile = await readFile(new URL("../../Dockerfile", import.meta.url), "utf8");
    expect(certificate).toContain("-----BEGIN CERTIFICATE-----");
    expect(dockerfile).toContain("certs/prod-ca-2021.crt");
    expect(dockerfile).toContain("scripts/install_mcp_client.mjs");
    expect(dockerfile).toContain("scripts/install_mcp_client.py");
    // The dashboard shell is served from src/dashboard/static (tsc does not copy it into dist).
    expect(dockerfile).toContain("COPY --chown=node:node --from=build /app/src/dashboard/static ./src/dashboard/static");
  });

  it("sends the Streamable HTTP Accept header from both installers", async () => {
    const nodeInstaller = await readFile(new URL("../../scripts/install_mcp_client.mjs", import.meta.url), "utf8");
    const pythonInstaller = await readFile(new URL("../../scripts/install_mcp_client.py", import.meta.url), "utf8");
    expect(nodeInstaller).toContain('Accept: "application/json, text/event-stream"');
    expect(pythonInstaller).toContain('accept="application/json, text/event-stream"');
  });

  it("starts the web process with a read-only schema check instead of migrations", async () => {
    const serverSource = await readFile(new URL("../../src/server/index.ts", import.meta.url), "utf8");
    expect(serverSource).toContain("await assertSchemaReady()");
    expect(serverSource).not.toMatch(/\bawait\s+migrate\s*\(/);
  });

  it("grants only the operations used by the remote MCP service", async () => {
    const runtimeMigration = await readFile(
      new URL("../../src/db/migrations/0005_runtime_role_hardening.sql", import.meta.url),
      "utf8"
    );
    const clientMigration = await readFile(
      new URL("../../src/db/migrations/0006_mcp_client_auth.sql", import.meta.url),
      "utf8"
    );

    expect(runtimeMigration).toContain("nobypassrls");
    expect(runtimeMigration).toContain("grant insert on table");
    expect(runtimeMigration).toContain("public.life_events");
    expect(runtimeMigration).toContain("public.life_recall_hits");
    expect(runtimeMigration).toContain("grant update, delete on table public.life_embeddings");
    expect(clientMigration).toContain("enable row level security");
    expect(clientMigration).toContain("grant update (status, revoked_at, last_seen_at, updated_at)");
    expect(clientMigration).toContain("revoke all privileges on table");
    expect(`${runtimeMigration}\n${clientMigration}`).not.toMatch(/grant\s+all/i);
    expect(`${runtimeMigration}\n${clientMigration}`).not.toMatch(/grant\s+(create|truncate)/i);
  });

  it("requires the newest migration file at server start", async () => {
    const files = (await readdir(new URL("../../src/db/migrations/", import.meta.url)))
      .filter((file) => file.endsWith(".sql"))
      .sort();
    expect(files.length).toBeGreaterThan(0);
    expect(requiredSchemaMigration).toBe(files.at(-1));
  });

  it("lets the runtime change only archived_at, behind the audit trigger (0016)", async () => {
    const sql = await readFile(new URL("../../src/db/migrations/0016_dashboard_write.sql", import.meta.url), "utf8");
    const updateGrants = [...sql.matchAll(/grant\s+update\s*(\([^)]*\))?\s+on\s+table\s+public\.([a-z_]+)/gi)].map((match) => ({
      columns: match[1] ?? "",
      table: match[2]
    }));
    expect(updateGrants.map((grant) => grant.table).sort()).toEqual(["life_edges", "life_events"]);
    for (const grant of updateGrants) expect(grant.columns.replace(/\s+/g, "")).toBe("(archived_at)");
    expect(sql).not.toMatch(/grant\s+delete/i);
    expect(sql).toMatch(/after\s+update\s+of\s+archived_at\s+on\s+public\.life_events/i);
    expect(sql).toMatch(/after\s+update\s+of\s+archived_at\s+on\s+public\.life_edges/i);
    expect(sql).toContain("security invoker");
    expect(sql).toContain("current_setting('life_archive.actor', true)");
    expect(sql).toMatch(/revoke\s+execute\s+on\s+function\s+public\.life_archive_audit_archived_at\(\)\s+from\s+public/i);
  });

  it("never probes an archived_at update in the smoke files before 0016", async () => {
    const dir = new URL("../../tests/sql/", import.meta.url);
    const files = (await readdir(dir)).filter((file) => file.endsWith(".smoke.sql") && file >= "0008" && file < "0016").sort();
    expect(files.length).toBe(8);
    for (const file of files) {
      const sql = await readFile(new URL(file, dir), "utf8");
      expect(sql, file).not.toMatch(/set\s+archived_at/i);
    }
  });

  it("keeps new migrations least-privilege and row-level-secured", async () => {
    const dir = new URL("../../src/db/migrations/", import.meta.url);
    const files = (await readdir(dir)).filter((file) => file.endsWith(".sql") && file >= "0008").sort();
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const sql = await readFile(new URL(file, dir), "utf8");
      expect(sql, file).not.toMatch(/grant\s+all/i);
      expect(sql, file).not.toMatch(/grant\s+(create|truncate)/i);
      // Every new table must be public-qualified (an unqualified one would slip past this check).
      const created = [...sql.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?((?:public\.)?[a-z0-9_]+)/gi)].map((match) => match[1]!);
      for (const name of created) {
        expect(name, `${file}: create table ${name} must be public-qualified`).toMatch(/^public\./i);
        const table = name.replace(/^public\./i, "");
        expect(sql, `${file}: ${table}`).toMatch(
          new RegExp(`alter\\s+table\\s+(?:if\\s+exists\\s+)?(?:only\\s+)?public\\.${table}\\s+enable\\s+row\\s+level\\s+security`, "i")
        );
      }
    }
  });
});
