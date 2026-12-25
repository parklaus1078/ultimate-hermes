import { readFile } from "node:fs/promises";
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

import { embedBackfill } from "../../src/cli/commands/life-embeddings.js";
import { embeddingBridge, EmbeddingWorkerUnavailableError } from "../../src/remote/embeddingBridge.js";
import {
  addSemanticQuery,
  canonicalEmbeddingText,
  chunkEventText,
  embedEvent,
  embedQuery,
  getLifeEmbeddingProvider,
  precomputeEventEmbedding,
  registerEmbeddingSweepStep,
  resetLifeEmbeddingProvider,
  runEmbeddingSweep,
  type EmbeddingRepository
} from "../../src/remote/embeddingPipeline.js";
import { loadConfig } from "../../src/config/env.js";
import type { LifeArchiveEvent } from "../../src/remote/lifeArchive.js";
import { clearSweepSteps, registeredSweepSteps } from "../../src/remote/sweeper.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };

type FixtureText = string | null | { repeat: string; count: number };
type FixtureCase = {
  name: string;
  event: { title: string; type: string; summary: FixtureText; body: FixtureText };
  contentHash: string;
  chunkCount: number;
  chunks: Array<{ length: number; head: string }>;
};

function expand(value: FixtureText): string | null {
  if (value === null || typeof value === "string") return value;
  return value.repeat.repeat(value.count);
}

function makeEvent(overrides: Partial<LifeArchiveEvent> = {}): LifeArchiveEvent {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id: "life_evt_1",
    occurredAt: now,
    type: "decision",
    sensitivity: "personal",
    title: "Embedding provider decision",
    summary: "We chose the http provider.",
    body: "Body",
    confidence: "agent_inferred",
    createdByProfile: "test",
    sessionId: null,
    platform: "remote_mcp",
    sourceKind: "manual_note",
    metadata: {},
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    ...overrides
  };
}

function fakeRepo(events: LifeArchiveEvent[] = []) {
  const calls: string[] = [];
  const repo = {
    replaceEventEmbeddings: vi.fn(async () => {
      calls.push("replace");
    }),
    recordEmbeddingFailure: vi.fn(async (_type: string, _id: string, _model: string, _error: string) => {
      calls.push("failure");
    }),
    resetEmbeddingJobs: vi.fn(async () => {
      calls.push("reset");
      return 3;
    }),
    listEventsNeedingEmbedding: vi.fn(async (_model: string, _limit: number, _includeLegal: boolean) => {
      calls.push("list");
      return events;
    }),
    countEventsNeedingEmbedding: vi.fn(async () => {
      calls.push("count");
      return 0;
    }),
    embeddingHealth: vi.fn(async () => ({ embeddedEvents: 0, eventsWithoutEmbeddings: 0, chunks: 0, jobsFailed: 0, jobsDead: 2 })),
    countBlobTextsNeedingEmbedding: vi.fn(async () => 5)
  };
  return {
    repo: repo as unknown as EmbeddingRepository & {
      embeddingHealth: typeof repo.embeddingHealth;
      countBlobTextsNeedingEmbedding: typeof repo.countBlobTextsNeedingEmbedding;
    },
    raw: repo,
    calls
  };
}

describe.sequential("embedding pipeline", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_SECRET_HERMES_EMBEDDING_DEFAULT;
    delete process.env.HERMES_EMBED_LEGAL_SENSITIVE;
    process.env.HERMES_SECRET_STORE = "env";
    resetLifeEmbeddingProvider();
    clearSweepSteps();
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    resetLifeEmbeddingProvider();
    clearSweepSteps();
    vi.restoreAllMocks();
  });

  it("keeps captures pending and falls back to keyword search while the worker is offline", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "worker";
    process.env.HERMES_EMBEDDING_WORKER_TOKEN_SHA256 = "ab".repeat(32);
    process.env.OPENAI_API_KEY = "not-used";
    const request = vi.spyOn(globalThis, "fetch");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const event = makeEvent();
    const { repo, calls } = fakeRepo([event]);
    const precomputed = await precomputeEventEmbedding(event);
    expect(precomputed?.deferred).toBe(true);
    expect(await embedEvent(repo, event, precomputed!)).toBe("queued");
    expect(await embedEvent(repo, event)).toBe("queued");
    expect(await addSemanticQuery("검색", {})).toEqual({ status: "unavailable", options: {} });
    expect(await runEmbeddingSweep({ limit: 10 }, repo)).toMatchObject({ attempted: 0, skipped: "worker_offline" });
    expect(request).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    expect(JSON.stringify([warn.mock.calls, log.mock.calls])).not.toContain("검색");
  });

  it("uses worker vectors on capture, query and catch-up without retrying a disconnected worker", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "worker";
    process.env.HERMES_EMBEDDING_WORKER_TOKEN_SHA256 = "ab".repeat(32);
    const mock = vi.spyOn(embeddingBridge, "embedMany").mockImplementation(async input => input.map(() => [3, 4]));
    vi.spyOn(embeddingBridge, "connected").mockReturnValue(true);
    const event = makeEvent();
    const { repo, raw } = fakeRepo(Array.from({ length: 6 }, (_, i) => makeEvent({ id: String(i) })));
    expect(await precomputeEventEmbedding(makeEvent({ sensitivity: "legal_sensitive" }))).toBeNull();
    expect(mock).not.toHaveBeenCalled();
    expect(await embedQuery("검색")).toEqual({ embedding: [0.6, 0.8], model: "qwen3-embedding:4b" });
    expect(mock).toHaveBeenCalledWith([expect.stringMatching(/^Instruct: .*\nQuery:검색$/)], 5000);
    const precomputed = await precomputeEventEmbedding(event);
    expect(mock).toHaveBeenLastCalledWith([canonicalEmbeddingText(event)], 5000);
    expect(await embedEvent(repo, event, precomputed!)).toBe("stored");
    expect(mock).toHaveBeenCalledTimes(2);
    mock.mockRejectedValueOnce(new EmbeddingWorkerUnavailableError());
    expect(await runEmbeddingSweep({ limit: 6 }, repo)).toMatchObject({ attempted: 6, stored: 5, failed: 1 });
    expect(raw.replaceEventEmbeddings).toHaveBeenCalledTimes(6);
    expect(raw.recordEmbeddingFailure).not.toHaveBeenCalled();
  });

  it("builds the canonical text and one chunk for short events", () => {
    const event = makeEvent();
    expect(canonicalEmbeddingText(event)).toBe(
      "Title: Embedding provider decision\nType: decision\nSummary: We chose the http provider.\nBody: Body"
    );
    const { contentHash, chunks } = chunkEventText(event);
    expect(chunks).toEqual([canonicalEmbeddingText(event)]);
    expect(contentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("windows long bodies with a header, overlap and a 16-chunk cap", () => {
    const body = Array.from({ length: 40 }, (_, index) => `Paragraph ${index}. ${"lorem ipsum ".repeat(30)}`).join("\n\n");
    const { chunks } = chunkEventText(makeEvent({ summary: "s".repeat(800), body }));
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[0]).toMatch(/^Title: Embedding provider decision\nType: decision\nSummary: s{500}\nBody \(part 1\/\d+\): Paragraph 0\./);
    const windows = chunks.map((chunk) => chunk.slice(chunk.indexOf("): ") + 3));
    for (const window of windows) expect(window.length).toBeLessThanOrEqual(1600);
    // consecutive windows overlap by 200 characters
    expect(windows[1]!.startsWith(windows[0]!.slice(-200))).toBe(true);
    expect(chunkEventText(makeEvent({ body: "word ".repeat(20_000) })).chunks).toHaveLength(16);
  });

  it("matches the shared chunk fixture (also asserted by the Python plugin tests)", async () => {
    const fixture = JSON.parse(await readFile(new URL("../fixtures/embedding_chunks.json", import.meta.url), "utf8")) as { cases: FixtureCase[] };
    expect(fixture.cases.length).toBeGreaterThanOrEqual(3);
    for (const item of fixture.cases) {
      const result = chunkEventText({
        title: item.event.title,
        type: item.event.type,
        summary: expand(item.event.summary),
        body: expand(item.event.body)
      });
      expect(result.contentHash, item.name).toBe(item.contentHash);
      expect(result.chunks.length, item.name).toBe(item.chunkCount);
      expect(result.chunks.map((chunk) => ({ length: chunk.length, head: chunk.slice(0, 40) })), item.name).toEqual(item.chunks);
    }
  });

  it("returns 'disabled' without a provider and skips legal_sensitive events", async () => {
    const { repo, raw } = fakeRepo();
    expect(getLifeEmbeddingProvider()).toBeNull();
    expect(await embedEvent(repo, makeEvent())).toBe("disabled");
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    expect(await embedEvent(repo, makeEvent({ sensitivity: "legal_sensitive" }))).toBe("skipped-legal-sensitive");
    expect(raw.replaceEventEmbeddings).not.toHaveBeenCalled();
  });

  it("stores every chunk vector with the local provider", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    const { repo, raw } = fakeRepo();
    const event = makeEvent({ body: "word ".repeat(1_000) });
    expect(await embedEvent(repo, event)).toBe("stored");
    const [storedEvent, model, contentHash, vectors] = raw.replaceEventEmbeddings.mock.calls[0] as unknown as [LifeArchiveEvent, string, string, number[][]];
    expect(storedEvent.id).toBe(event.id);
    expect(model).toBe("local-deterministic-v1");
    expect(contentHash).toBe(chunkEventText(event).contentHash);
    expect(vectors).toHaveLength(chunkEventText(event).chunks.length);
    expect(vectors[0]).toHaveLength(1536);
  });

  it("queues a failure instead of failing the capture and logs no event text", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    const provider = getLifeEmbeddingProvider()!;
    vi.spyOn(provider, "embedMany").mockRejectedValueOnce(new Error("Embedding request failed: HTTP 503"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { repo, raw } = fakeRepo();
    expect(await embedEvent(repo, makeEvent({ title: "secret title" }))).toBe("queued");
    expect(raw.recordEmbeddingFailure).toHaveBeenCalledWith("event", "life_evt_1", "local-deterministic-v1", "Embedding request failed: HTTP 503");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]![0]))).toMatchObject({ event: "embedding_failed", objectId: "life_evt_1" });
    expect(String(warn.mock.calls[0]![0])).not.toContain("secret title");
  });

  it("still reports 'queued' when the failure cannot be recorded", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { repo, raw } = fakeRepo();
    raw.replaceEventEmbeddings.mockRejectedValueOnce(Object.assign(new Error("db down with text"), { name: "DatabaseError" }));
    raw.recordEmbeddingFailure.mockRejectedValueOnce(new Error("also down"));
    expect(await embedEvent(repo, makeEvent())).toBe("queued");
    expect(raw.recordEmbeddingFailure.mock.calls[0]![3]).toBe("DatabaseError");
  });

  it("caches query embeddings", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    const provider = getLifeEmbeddingProvider(loadConfig(), { interactive: true })!;
    const embed = vi.spyOn(provider, "embed");
    const first = await embedQuery("프로젝트 계획");
    const second = await embedQuery("프로젝트 계획");
    expect(second).toEqual(first);
    expect(first?.model).toBe("local-deterministic-v1");
    expect(embed).toHaveBeenCalledTimes(1);
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    expect(await embedQuery("anything")).toBeNull();
  });

  it("embeds on the request path with one bounded attempt and keeps retries for the sweep", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "http";
    process.env.HERMES_EMBEDDING_API_KEY = "sk-test-not-used";
    process.env.HERMES_EMBEDDING_TIMEOUT_MS = "15000";
    const fetchMock = vi.fn(async () => new Response("overloaded", { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(embedQuery("프로젝트 계획")).rejects.toThrow("Embedding request failed: HTTP 503");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      // A failed query embedding is not cached: the next recall tries again, once.
      await expect(embedQuery("프로젝트 계획")).rejects.toThrow("HTTP 503");
      expect(fetchMock).toHaveBeenCalledTimes(2);

      fetchMock.mockClear();
      const { repo, raw } = fakeRepo();
      expect(await embedEvent(repo, makeEvent(), undefined, { interactive: true })).toBe("queued");
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(raw.recordEmbeddingFailure).toHaveBeenCalledWith("event", "life_evt_1", "text-embedding-3-small", "Embedding request failed: HTTP 503");
      expect(warn).toHaveBeenCalledTimes(1);

      const interactive = getLifeEmbeddingProvider(loadConfig(), { interactive: true }) as unknown as { timeoutMs: number; retryDelaysMs: number[] };
      const batch = getLifeEmbeddingProvider(loadConfig()) as unknown as { timeoutMs: number; retryDelaysMs: number[] };
      expect(interactive).not.toBe(batch);
      expect(interactive.timeoutMs).toBe(5000);
      expect(interactive.retryDelaysMs).toEqual([]);
      expect(batch.timeoutMs).toBe(15000);
      expect(batch.retryDelaysMs).toEqual([500, 1500]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects an http provider whose dimensions do not fit vector(1536)", () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "http";
    process.env.HERMES_EMBEDDING_DIMENSIONS = "3072";
    expect(() => getLifeEmbeddingProvider()).toThrow(/HERMES_EMBEDDING_DIMENSIONS must be 1536/);
  });

  it("never sweeps when the provider is only implied by an API key", async () => {
    delete process.env.HERMES_EMBEDDING_PROVIDER;
    process.env.OPENAI_API_KEY = "sk-test-not-used";
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const { repo, calls } = fakeRepo([makeEvent()]);
    const result = await runEmbeddingSweep({ limit: 10, retryDead: true }, repo);
    expect(result).toMatchObject({ attempted: 0, skipped: "implicit_provider" });
    expect(calls).toEqual([]);
    expect(JSON.parse(String(log.mock.calls[0]![0]))).toEqual({ event: "embedding_sweep_skipped", reason: "implicit_provider" });
  });

  it("skips the sweep when disabled or when http has no key", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { repo, calls } = fakeRepo([makeEvent()]);
    expect((await runEmbeddingSweep({ limit: 5 }, repo)).skipped).toBe("disabled");
    process.env.HERMES_EMBEDDING_PROVIDER = "http";
    expect((await runEmbeddingSweep({ limit: 5 }, repo)).skipped).toBe("missing_api_key");
    expect(calls).toEqual([]);
  });

  it("resets dead jobs before listing when retryDead is set, and counts results", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { repo, raw, calls } = fakeRepo([makeEvent({ id: "a" }), makeEvent({ id: "b" })]);
    raw.replaceEventEmbeddings.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("Embedding request failed: HTTP 500"));
    const result = await runEmbeddingSweep({ limit: 25, retryDead: true }, repo);
    expect(calls[0]).toBe("reset");
    expect(raw.resetEmbeddingJobs).toHaveBeenCalledWith({ status: "dead" });
    expect(raw.listEventsNeedingEmbedding).toHaveBeenCalledWith("local-deterministic-v1", 25, false);
    expect(result).toEqual({ attempted: 2, stored: 1, failed: 1, remaining: 0, resetDead: 3 });
  });

  it("is single-flight: a sweep started while another runs is skipped", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { repo, raw } = fakeRepo([makeEvent({ id: "a" })]);
    let release: () => void = () => {};
    raw.listEventsNeedingEmbedding.mockImplementationOnce(() => new Promise((resolve) => (release = () => resolve([]))));
    const first = runEmbeddingSweep({ limit: 5 }, repo);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await runEmbeddingSweep({ limit: 5 }, repo)).toMatchObject({ attempted: 0, skipped: "already_running" });
    release();
    expect((await first).skipped).toBeUndefined();
    expect((await runEmbeddingSweep({ limit: 5 }, repo)).skipped).toBeUndefined();
  });

  it("registers the sweep step only for an explicit, enabled provider", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    delete process.env.HERMES_EMBEDDING_PROVIDER;
    process.env.OPENAI_API_KEY = "sk-test-not-used";
    expect(loadConfig().embeddingProvider).toBe("http");
    expect(registerEmbeddingSweepStep(loadConfig())).toBe(false);
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    expect(registerEmbeddingSweepStep(loadConfig())).toBe(false);
    expect(registeredSweepSteps()).toEqual([]);
    expect(log.mock.calls.map(([line]) => JSON.parse(String(line)))).toEqual([
      { event: "embedding_sweeper_not_started", reason: "implicit_provider" },
      { event: "embedding_sweeper_not_started", reason: "disabled" }
    ]);
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    expect(registerEmbeddingSweepStep(loadConfig())).toBe(true);
    expect(registeredSweepSteps()).toEqual(["embeddings"]);
  });

  it("embed-backfill refuses without an explicit provider and dry-runs with one", async () => {
    delete process.env.HERMES_EMBEDDING_PROVIDER;
    process.env.OPENAI_API_KEY = "sk-test-not-used";
    const { repo, raw } = fakeRepo();
    await expect(embedBackfill({}, repo)).rejects.toThrow(/not set explicitly/);
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    raw.countEventsNeedingEmbedding.mockResolvedValueOnce(7);
    expect(await embedBackfill({ dryRun: true, retryDead: true }, repo)).toMatchObject({
      dryRun: true,
      remaining: 7,
      deadJobs: 2,
      attempted: 0,
      blobTexts: { attempted: 0, remaining: 5 }
    });
    expect(raw.resetEmbeddingJobs).not.toHaveBeenCalled();
    // A dry run counts the backlog before the key is configured; a real run still refuses.
    process.env.HERMES_EMBEDDING_PROVIDER = "http";
    delete process.env.OPENAI_API_KEY;
    raw.countEventsNeedingEmbedding.mockResolvedValueOnce(4);
    expect(await embedBackfill({ dryRun: true }, repo)).toMatchObject({ dryRun: true, remaining: 4, blocker: "missing_api_key" });
    await expect(embedBackfill({}, repo)).rejects.toThrow(/no embedding API key/);
  });

  it("embed-backfill loops in batches until nothing is left", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { repo, raw } = fakeRepo();
    raw.listEventsNeedingEmbedding
      .mockResolvedValueOnce([makeEvent({ id: "a" }), makeEvent({ id: "b" })])
      .mockResolvedValueOnce([makeEvent({ id: "c" })]);
    raw.countEventsNeedingEmbedding.mockResolvedValueOnce(1).mockResolvedValueOnce(0);
    const blobSweep = vi
      .fn()
      .mockResolvedValueOnce({ attempted: 2, stored: 2, failed: 0 })
      .mockResolvedValueOnce({ attempted: 0, stored: 0, failed: 0 });
    const summary = await embedBackfill({ limit: "10", batch: "2" }, repo, blobSweep);
    expect(summary).toMatchObject({ batches: 2, attempted: 3, stored: 3, failed: 0, remaining: 0, blobTexts: { attempted: 2, stored: 2, failed: 0 } });
    expect(blobSweep.mock.calls.map((call) => call[0])).toEqual([{ limit: 2 }, { limit: 2 }]);
    expect(raw.listEventsNeedingEmbedding.mock.calls.map((call) => call[1])).toEqual([2, 2]);
  });

  it("capture_event stores chunk rows with the local provider", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    const now = new Date();
    // The event insert runs on the capture transaction's client (captureInTransaction); the
    // content-hash dedupe check before it finds nothing.
    const insertedRow = {
      rows: [
        {
          id: "life_evt_x",
          occurred_at: now,
          type: "decision",
          sensitivity: "personal",
          title: "Chunked capture",
          summary: null,
          body: "word ".repeat(1_000),
          confidence: "agent_inferred",
          created_by_profile: "remote_agent",
          session_id: null,
          platform: "remote_mcp",
          source_kind: "manual_note",
          metadata: {},
          created_at: now,
          updated_at: now,
          archived_at: null
        }
      ],
      rowCount: 1
    };
    mocks.transactionQuery.mockImplementation(async (sql: string) =>
      String(sql).includes("insert into life_events") ? insertedRow : { rows: [], rowCount: 1 }
    );
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const result = (await remoteTools.capture_event({ title: "Chunked capture", body: "word ".repeat(1_000) })) as Record<string, unknown>;
    expect(result.embedding).toBe("stored");
    const inserts = mocks.transactionQuery.mock.calls.filter(([sql]) => String(sql).includes("insert into life_embeddings"));
    expect(inserts.length).toBeGreaterThan(1);
    expect(inserts.map(([, params]) => (params as unknown[])[6])).toEqual(inserts.map((_, index) => index));
    expect(String(inserts[0]![0])).toContain("on conflict (hermes_object_type, hermes_object_id, embedding_model, content_hash, chunk_index)");
    const cleanup = mocks.transactionQuery.mock.calls.find(([sql]) => String(sql).includes("chunk_index >= $4"));
    expect(cleanup?.[1]).toEqual(["life_evt_x", "local-deterministic-v1", expect.stringMatching(/^[0-9a-f]{64}$/), inserts.length]);
    expect(mocks.transactionQuery.mock.calls.some(([sql]) => String(sql).includes("delete from life_embedding_jobs"))).toBe(true);
  });

  it("recall reports semanticRecall 'enabled' with the local provider and 'disabled' without", async () => {
    mocks.transactionQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    mocks.query.mockResolvedValue({ rows: [{ extversion: "0.8.2" }], rowCount: 1 });
    expect(((await remoteTools.recall_events({ query: "프로젝트를" })) as Record<string, unknown>).semanticRecall).toBe("disabled");
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    expect(((await remoteTools.recall_events({ query: "프로젝트를" })) as Record<string, unknown>).semanticRecall).toBe("enabled");
    expect(mocks.transactionQuery.mock.calls.some(([sql]) => String(sql).includes("from life_embeddings emb"))).toBe(true);
  });

  it("reports 'unavailable' when the query embedding fails", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "http";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.transactionQuery.mockResolvedValue({ rows: [], rowCount: 0 });
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
    expect(((await remoteTools.recall_events({ query: "q" })) as Record<string, unknown>).semanticRecall).toBe("unavailable");
  });
});
