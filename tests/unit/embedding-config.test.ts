import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config/env.js";

const originalEnv = { ...process.env };
const keys = [
  "HERMES_EMBEDDING_PROVIDER",
  "HERMES_EMBEDDING_API_KEY",
  "OPENAI_API_KEY",
  "HERMES_SECRET_HERMES_EMBEDDING_DEFAULT",
  "HERMES_EMBEDDING_TIMEOUT_MS",
  "HERMES_EMBEDDING_SEND_DIMENSIONS",
  "HERMES_SEMANTIC_MIN_SIMILARITY",
  "HERMES_SWEEP_INTERVAL_SECONDS",
  "HERMES_EMBEDDING_SWEEP_BATCH",
  "HERMES_EMBEDDING_URL",
  "NODE_ENV",
  "LIFE_ARCHIVE_AUTH0_ISSUER",
  "LIFE_ARCHIVE_AUTH0_AUDIENCE"
];

describe.sequential("embedding configuration", () => {
  beforeEach(() => {
    for (const key of keys) delete process.env[key];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it("selects http implicitly from an API key but marks it as not explicit", () => {
    process.env.OPENAI_API_KEY = "sk-test-not-used";
    expect(loadConfig()).toMatchObject({ embeddingProvider: "http", embeddingProviderExplicit: false });
    process.env.HERMES_EMBEDDING_PROVIDER = "http";
    expect(loadConfig()).toMatchObject({ embeddingProvider: "http", embeddingProviderExplicit: true });
    delete process.env.OPENAI_API_KEY;
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    expect(loadConfig()).toMatchObject({ embeddingProvider: "disabled", embeddingProviderExplicit: true });
    delete process.env.HERMES_EMBEDDING_PROVIDER;
    expect(loadConfig()).toMatchObject({ embeddingProvider: "disabled", embeddingProviderExplicit: false });
  });

  it("has bounded defaults for the new knobs", () => {
    expect(loadConfig()).toMatchObject({
      embeddingTimeoutMs: 15_000,
      embeddingSendDimensions: true,
      semanticMinSimilarity: 0.2,
      sweepIntervalSeconds: 60,
      embeddingSweepBatch: 25
    });
    process.env.HERMES_SWEEP_INTERVAL_SECONDS = "0";
    process.env.HERMES_EMBEDDING_SEND_DIMENSIONS = "false";
    process.env.HERMES_SEMANTIC_MIN_SIMILARITY = "0.35";
    expect(loadConfig()).toMatchObject({ sweepIntervalSeconds: 0, embeddingSendDimensions: false, semanticMinSimilarity: 0.35 });
    process.env.HERMES_EMBEDDING_TIMEOUT_MS = "500";
    expect(() => loadConfig()).toThrow(/HERMES_EMBEDDING_TIMEOUT_MS must be between 1000 and 120000/);
    process.env.HERMES_EMBEDDING_TIMEOUT_MS = "15000";
    process.env.HERMES_EMBEDDING_SWEEP_BATCH = "201";
    expect(() => loadConfig()).toThrow(/HERMES_EMBEDDING_SWEEP_BATCH must be between 1 and 200/);
    process.env.HERMES_EMBEDDING_SWEEP_BATCH = "25";
    process.env.HERMES_SEMANTIC_MIN_SIMILARITY = "abc";
    expect(() => loadConfig()).toThrow(/Invalid number env var HERMES_SEMANTIC_MIN_SIMILARITY/);
  });

  it("rejects a non-https embedding URL in production", () => {
    process.env.NODE_ENV = "production";
    process.env.LIFE_ARCHIVE_AUTH0_ISSUER = "https://tenant.example.auth0.com/";
    process.env.LIFE_ARCHIVE_AUTH0_AUDIENCE = "https://archive.example/mcp";
    expect(loadConfig().embeddingUrl).toBe("https://api.openai.com/v1/embeddings");
    process.env.HERMES_EMBEDDING_URL = "http://embeddings.internal/v1/embeddings";
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    // The URL is never used without the http provider: a leftover http URL does not stop the boot.
    expect(loadConfig().embeddingProvider).toBe("disabled");
    process.env.HERMES_EMBEDDING_PROVIDER = "http";
    expect(() => loadConfig()).toThrow(/HERMES_EMBEDDING_URL must use HTTPS in production/);
    process.env.NODE_ENV = "development";
    expect(loadConfig().embeddingUrl).toBe("http://embeddings.internal/v1/embeddings");
  });

  it("ships an explicit http provider with a secret API key in the Render Blueprint", async () => {
    const blueprint = await readFile(new URL("../../render.yaml", import.meta.url), "utf8");
    expect(blueprint).toMatch(/HERMES_EMBEDDING_PROVIDER\n\s+value: http\n/);
    expect(blueprint).toMatch(/HERMES_EMBEDDING_API_KEY\n\s+sync: false/);
    expect(blueprint).toMatch(/HERMES_EMBEDDING_DIMENSIONS\n\s+value: ["']1536["']/);
    expect(blueprint).not.toMatch(/OPENAI_API_KEY/);
  });
});
