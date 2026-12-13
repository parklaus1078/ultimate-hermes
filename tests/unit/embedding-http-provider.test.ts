import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EMBEDDING_BATCH_SIZE, HttpEmbeddingProvider, LocalDeterministicEmbeddingProvider } from "../../src/search/embedding-provider.js";
import { MemorySecretStore } from "../../src/secrets/memory-secret-store.js";

const originalEnv = { ...process.env };

function okResponse(inputs: string[], dimensions = 3, shuffle = false) {
  const data = inputs.map((_, index) => ({ index, embedding: Array.from({ length: dimensions }, (_, d) => index + d + 1) }));
  if (shuffle) data.reverse();
  return new Response(JSON.stringify({ data }), { status: 200, headers: { "content-type": "application/json" } });
}

function provider(fetchImpl: typeof fetch, options: { sendDimensions?: boolean; dimensions?: number } = {}) {
  return new HttpEmbeddingProvider(
    new MemorySecretStore(),
    { service: "hermes-embedding", account: "default" },
    "https://embeddings.example/v1/embeddings",
    "text-embedding-3-small",
    options.dimensions ?? 3,
    { timeoutMs: 1234, sendDimensions: options.sendDimensions, fetchImpl, sleep: async () => {} }
  );
}

describe.sequential("HttpEmbeddingProvider", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    process.env.HERMES_EMBEDDING_API_KEY = "test-key";
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("sends model, input and dimensions with a timeout signal", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => okResponse(JSON.parse(String(init!.body)).input));
    const vector = await provider(fetchImpl as unknown as typeof fetch).embed("hello");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://embeddings.example/v1/embeddings");
    expect(JSON.parse(String(init!.body))).toEqual({ model: "text-embedding-3-small", input: ["hello"], dimensions: 3 });
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer test-key");
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    expect(Math.hypot(...vector)).toBeCloseTo(1, 10);
  });

  it("omits dimensions when configured not to send them", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => okResponse(JSON.parse(String(init!.body)).input));
    await provider(fetchImpl as unknown as typeof fetch, { sendDimensions: false }).embed("hello");
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body))).not.toHaveProperty("dimensions");
  });

  it("batches at most 64 inputs per request and restores order by index", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => okResponse(JSON.parse(String(init!.body)).input, 3, true));
    const texts = Array.from({ length: 130 }, (_, index) => `t${index}`);
    const vectors = await provider(fetchImpl as unknown as typeof fetch).embedMany(texts);
    expect(EMBEDDING_BATCH_SIZE).toBe(64);
    expect(fetchImpl.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).input.length)).toEqual([64, 64, 2]);
    expect(vectors).toHaveLength(130);
    // index 0 of every batch is [1,2,3] normalised; shuffled responses must not change that
    const first = [1, 2, 3].map((value) => value / Math.hypot(1, 2, 3));
    vectors.slice(0, 1).forEach((vector) => vector.forEach((value, d) => expect(value).toBeCloseTo(first[d]!, 10)));
    vectors[64]!.forEach((value, d) => expect(value).toBeCloseTo(first[d]!, 10));
  });

  it("retries 429 and 5xx twice, then fails without echoing the response body", async () => {
    const sleep = vi.fn(async (_ms: number) => {});
    const fetchImpl = vi.fn(async () => new Response("rate limited for text: SECRET INPUT", { status: 429 }));
    const target = new HttpEmbeddingProvider(new MemorySecretStore(), { service: "s", account: "a" }, "https://x.example/e", "m", 3, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep
    });
    const error = await target.embed("SECRET INPUT").catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Embedding request failed: HTTP 429");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual([500, 1500]);
  });

  it("recovers when a retry succeeds and retries network errors", async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockImplementationOnce(async (_url: string, init: RequestInit) => okResponse(JSON.parse(String(init.body)).input));
    const vector = await provider(fetchImpl as unknown as typeof fetch).embed("x");
    expect(vector).toHaveLength(3);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("does not retry client errors and validates the vector length", async () => {
    const badRequest = vi.fn(async () => new Response("bad input echo", { status: 400 }));
    await expect(provider(badRequest as unknown as typeof fetch).embed("x")).rejects.toThrow(/^Embedding request failed: HTTP 400$/);
    expect(badRequest).toHaveBeenCalledTimes(1);
    const wrongLength = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => okResponse(JSON.parse(String(init!.body)).input, 4));
    await expect(provider(wrongLength as unknown as typeof fetch).embed("x")).rejects.toThrow(/dimension mismatch: expected 3, got 4/);
  });

  it("a non-JSON 200 body fails without quoting the body", async () => {
    const html = vi.fn(async () => new Response("<html>SECRET INPUT echoed</html>", { status: 200 }));
    const error = await provider(html as unknown as typeof fetch).embed("x").catch((caught: Error) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Embedding request failed: invalid JSON response");
    expect(html).toHaveBeenCalledTimes(1);
  });

  it("fails before any request when no API key is configured", async () => {
    delete process.env.HERMES_EMBEDDING_API_KEY;
    const fetchImpl = vi.fn();
    const target = provider(fetchImpl as unknown as typeof fetch);
    expect(await target.hasApiKey()).toBe(false);
    await expect(target.embed("x")).rejects.toThrow(/Missing embedding API key/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("local provider maps embedMany over embed", async () => {
    const local = new LocalDeterministicEmbeddingProvider(8);
    const [a, b] = await local.embedMany(["alpha", "beta"]);
    expect(a).toEqual(await local.embed("alpha"));
    expect(b).toEqual(await local.embed("beta"));
  });
});
