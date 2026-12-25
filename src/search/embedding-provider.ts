import { createHash } from "node:crypto";
import { loadConfig } from "../config/env.js";
import { embeddingBridge } from "../remote/embeddingBridge.js";
import type { SecretStore } from "../secrets/secret-store.js";
import { normalizeVector } from "./vector.js";

export interface EmbeddingProvider {
  model: string;
  dimensions: number;
  embed(text: string): Promise<number[]>;
  /** Embeds several texts; the result has the same length and order as the input. */
  embedMany(texts: string[]): Promise<number[][]>;
}

export class WorkerEmbeddingProvider implements EmbeddingProvider {
  constructor(readonly model: string, readonly dimensions: number, private readonly timeoutMs: number) {}

  async embed(text: string): Promise<number[]> {
    return (await this.embedMany([text]))[0]!;
  }

  async embedMany(texts: string[]): Promise<number[][]> {
    return (await embeddingBridge.embedMany(texts, this.timeoutMs)).map(normalizeVector);
  }
}

export class LocalDeterministicEmbeddingProvider implements EmbeddingProvider {
  readonly model = "local-deterministic-v1";

  constructor(readonly dimensions = 1536) {}

  async embed(text: string): Promise<number[]> {
    const values = new Array<number>(this.dimensions).fill(0);
    const tokens = text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter(Boolean);

    const usableTokens = tokens.length ? tokens : [text.toLowerCase()];
    for (const token of usableTokens) {
      const digest = createHash("sha256").update(token).digest();
      for (let i = 0; i < digest.length; i += 2) {
        const index = digest[i]! % this.dimensions;
        const signByte = digest[i + 1] ?? digest[0] ?? 0;
        const sign = signByte % 2 === 0 ? 1 : -1;
        values[index] = (values[index] ?? 0) + sign;
      }
    }

    return normalizeVector(values);
  }

  async embedMany(texts: string[]): Promise<number[][]> {
    return Promise.all(texts.map((text) => this.embed(text)));
  }
}

/** Largest number of inputs sent in one embeddings request. */
export const EMBEDDING_BATCH_SIZE = 64;
/** Delays before the first and second retry of a failed embeddings request. */
export const EMBEDDING_RETRY_DELAYS_MS = [500, 1_500] as const;

export type HttpEmbeddingOptions = {
  timeoutMs?: number;
  /** Send `dimensions` in the request body (OpenAI text-embedding-3-*); turn off for APIs that reject it. */
  sendDimensions?: boolean;
  fetchImpl?: typeof fetch;
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
};

class RetryableEmbeddingError extends Error {}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class HttpEmbeddingProvider implements EmbeddingProvider {
  readonly model: string;
  readonly dimensions: number;
  private readonly timeoutMs: number;
  private readonly sendDimensions: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly retryDelaysMs: readonly number[];
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(
    private readonly secretStore: SecretStore,
    private readonly keyRef: { service: string; account: string },
    private readonly url = loadConfig().embeddingUrl,
    model = loadConfig().embeddingModel,
    dimensions = loadConfig().embeddingDimensions,
    options: HttpEmbeddingOptions = {}
  ) {
    this.model = model;
    this.dimensions = dimensions;
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.sendDimensions = options.sendDimensions ?? true;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.retryDelaysMs = options.retryDelaysMs ?? EMBEDDING_RETRY_DELAYS_MS;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /** Resolves the API key from the environment or the secret store; null when none is configured. */
  async resolveApiKey(): Promise<string | null> {
    const fromEnv = process.env.HERMES_EMBEDDING_API_KEY || process.env.OPENAI_API_KEY;
    if (fromEnv) return fromEnv;
    try {
      return (await this.secretStore.get(this.keyRef.service, this.keyRef.account)) || null;
    } catch {
      return null;
    }
  }

  async hasApiKey(): Promise<boolean> {
    return Boolean(await this.resolveApiKey());
  }

  async embed(text: string): Promise<number[]> {
    const [vector] = await this.embedMany([text]);
    if (!vector) throw new Error("Embedding response did not include a vector.");
    return vector;
  }

  async embedMany(texts: string[]): Promise<number[][]> {
    if (texts.length === 0) return [];
    const apiKey = await this.resolveApiKey();
    if (!apiKey) {
      throw new Error(`Missing embedding API key in ${this.keyRef.service}/${this.keyRef.account}`);
    }
    const out: number[][] = [];
    for (let start = 0; start < texts.length; start += EMBEDDING_BATCH_SIZE) {
      out.push(...(await this.requestWithRetry(apiKey, texts.slice(start, start + EMBEDDING_BATCH_SIZE))));
    }
    return out;
  }

  private async requestWithRetry(apiKey: string, batch: string[]): Promise<number[][]> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.request(apiKey, batch);
      } catch (error) {
        const delay = this.retryDelaysMs[attempt];
        if (!(error instanceof RetryableEmbeddingError) || delay === undefined) {
          throw error instanceof RetryableEmbeddingError ? new Error(error.message) : error;
        }
        await this.sleep(delay);
      }
    }
  }

  private async request(apiKey: string, batch: string[]): Promise<number[][]> {
    const body: Record<string, unknown> = { model: this.model, input: batch };
    if (this.sendDimensions) body.dimensions = this.dimensions;
    let response: Response;
    try {
      response = await this.fetchImpl(this.url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${apiKey}`,
          "content-type": "application/json"
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch {
      // Network failure or timeout. The message never carries the request or response text.
      throw new RetryableEmbeddingError("Embedding request failed: network error");
    }

    if (!response.ok) {
      // Never echo the response body: providers may reflect the submitted text.
      await response.body?.cancel().catch(() => {});
      const message = `Embedding request failed: HTTP ${response.status}`;
      if (response.status === 429 || response.status >= 500) throw new RetryableEmbeddingError(message);
      throw new Error(message);
    }

    let data: { data?: Array<{ embedding?: unknown; index?: number }> };
    try {
      const text = await response.text();
      try {
        data = JSON.parse(text) as typeof data;
      } catch {
        // A SyntaxError message quotes the start of the body: never surface it.
        throw new Error("Embedding request failed: invalid JSON response");
      }
    } catch (error) {
      if (error instanceof Error && error.message === "Embedding request failed: invalid JSON response") throw error;
      // Timeout or abort while the body was still being read: retried like a timeout during fetch().
      throw new RetryableEmbeddingError("Embedding request failed: network error");
    }
    const items = [...(data.data ?? [])].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
    if (items.length !== batch.length) {
      throw new Error(`Embedding response count mismatch: expected ${batch.length}, got ${items.length}`);
    }
    return items.map((item) => {
      const embedding = item.embedding;
      if (!Array.isArray(embedding) || !embedding.every((value) => typeof value === "number" && Number.isFinite(value))) {
        throw new Error("Embedding response did not include a numeric vector.");
      }
      if (embedding.length !== this.dimensions) {
        throw new Error(`Embedding dimension mismatch: expected ${this.dimensions}, got ${embedding.length}`);
      }
      return normalizeVector(embedding as number[]);
    });
  }
}

/**
 * Builds the configured provider. `overrides` replaces individual http options (the Life Archive
 * request path uses a shorter timeout and no retries; see getLifeEmbeddingProvider).
 */
export function createEmbeddingProvider(
  secretStore: SecretStore,
  overrides: Pick<HttpEmbeddingOptions, "timeoutMs" | "retryDelaysMs"> = {}
): EmbeddingProvider {
  const config = loadConfig();
  if (config.embeddingProvider === "worker") {
    return new WorkerEmbeddingProvider(config.embeddingModel, config.embeddingDimensions, overrides.timeoutMs ?? config.embeddingTimeoutMs);
  }
  if (config.embeddingProvider === "http") {
    return new HttpEmbeddingProvider(
      secretStore,
      config.keychain.embedding,
      config.embeddingUrl,
      config.embeddingModel,
      config.embeddingDimensions,
      { timeoutMs: config.embeddingTimeoutMs, sendDimensions: config.embeddingSendDimensions, ...overrides }
    );
  }
  return new LocalDeterministicEmbeddingProvider(config.embeddingDimensions);
}

/** Model name under which the configured provider stores life_embeddings rows. */
export function configuredEmbeddingModel(config: { embeddingProvider: string; embeddingModel: string }): string {
  return config.embeddingProvider === "local" ? new LocalDeterministicEmbeddingProvider().model : config.embeddingModel;
}
