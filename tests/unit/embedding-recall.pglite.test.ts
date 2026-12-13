// End-to-end check of chunked embeddings, the embedding retry queue and RRF recall against an
// in-memory PGlite database with all migrations applied, executed as the hermes_runtime role.
import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

vi.mock("../../src/db/client.js", () => {
  const run = async (target: { query: PGlite["query"] }, text: string, params: unknown[] = []) => {
    const result = await target.query<Row>(text, params);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  return {
    query: (text: string, params?: unknown[]) => run(holder.db, text, params),
    withTransaction: (fn: (client: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) =>
      holder.db.transaction((tx) => fn({ query: (text: string, params?: unknown[]) => run(tx, text, params) }))
  };
});

import { embedEvent, resetLifeEmbeddingProvider, runEmbeddingSweep } from "../../src/remote/embeddingPipeline.js";
import { LifeArchiveRepository, resetRecallCaches } from "../../src/remote/lifeArchive.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };
const MODEL = "local-deterministic-v1";

async function chunkRows(eventId: string) {
  return (
    await holder.db.query<Row>(
      "select chunk_index, chunk_count, content_hash from life_embeddings where hermes_object_id = $1 and embedding_model = $2 order by chunk_index",
      [eventId, MODEL]
    )
  ).rows;
}

describe.sequential("embeddings and RRF recall on PGlite as hermes_runtime", () => {
  beforeAll(async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_EMBED_LEGAL_SENSITIVE;
    resetLifeEmbeddingProvider();
    resetRecallCaches();
    const db = await PGlite.create({ extensions: { vector, pg_trgm } });
    holder.db = db;
    for (const role of ["anon", "authenticated", "service_role"]) await db.exec(`create role ${role} nologin`);
    await db.exec("create table schema_migrations (id text primary key, applied_at timestamptz not null default now())");
    const dir = new URL("../../src/db/migrations/", import.meta.url);
    for (const file of (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(file, dir), "utf8"));
    }
    await db.exec(`
      insert into life_events (id, type, title, summary, body, occurred_at) values
        ('k1', 'project', '프로젝트 계획', '임베딩 백필 일정', null, now() - interval '3 days'),
        ('p1', 'decision', 'Discount policy', 'We give 50% off to members', 'pricing body', now() - interval '2 days'),
        ('p2', 'decision', 'Score policy', 'A score of 500 points', 'other body', now() - interval '1 day'),
        ('l1', 'legal', 'Legal matter', 'private', null, now());
      update life_events set sensitivity = 'legal_sensitive' where id = 'l1';
      set role hermes_runtime;
    `);
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    resetLifeEmbeddingProvider();
    await holder.db.close();
  });

  it("capture_event stores one row per chunk with the local provider", async () => {
    const body = Array.from({ length: 30 }, (_, index) => `Paragraph ${index} about the embedding backfill. ${"detail ".repeat(40)}`).join("\n\n");
    const result = (await remoteTools.capture_event({ title: "Long embedding note", type: "document", body })) as { embedding: string; event: { id: string } };
    expect(result.embedding).toBe("stored");
    const rows = await chunkRows(result.event.id);
    expect(rows.length).toBeGreaterThan(1);
    expect(rows.map((row) => row.chunk_index)).toEqual(rows.map((_, index) => index));
    expect(new Set(rows.map((row) => row.chunk_count))).toEqual(new Set([rows.length]));
  });

  it("replacing embeddings drops chunks above the new count and other content hashes", async () => {
    const repo = new LifeArchiveRepository();
    const [event] = await repo.recent(50).then((events) => events.filter((item) => item.title === "Long embedding note"));
    const unit = Array.from({ length: 1536 }, (_, index) => (index === 0 ? 1 : 0));
    await repo.replaceEventEmbeddings(event!, MODEL, "other-hash", [unit, unit]);
    expect((await chunkRows(event!.id)).map((row) => [row.chunk_index, row.chunk_count, row.content_hash])).toEqual([
      [0, 2, "other-hash"],
      [1, 2, "other-hash"]
    ]);
  });

  it("recall finds a Korean inflection through trigram and reports semantic recall as enabled", async () => {
    const response = (await remoteTools.recall_events({ query: "프로젝트를", sessionId: "eval:pglite" })) as {
      semanticRecall: string;
      results: Array<{ event: { id: string }; matchedBy: string[]; score: number }>;
    };
    expect(response.semanticRecall).toBe("enabled");
    const hit = response.results.find((item) => item.event.id === "k1");
    expect(hit?.matchedBy).toContain("trigram");
    expect(hit!.score).toBeGreaterThan(0);
  });

  it("treats % in the query literally", async () => {
    const results = await new LifeArchiveRepository().recall("50%", { sessionId: "eval:pglite" });
    const ids = results.filter((item) => item.matchedBy.includes("substring")).map((item) => item.event.id);
    expect(ids).toEqual(["p1"]);
  });

  it("queues failures with backoff, marks them dead after 8 attempts and can reset them", async () => {
    const repo = new LifeArchiveRepository();
    expect((await repo.listEventsNeedingEmbedding(MODEL, 50, false)).map((event) => event.id).sort()).toEqual(["k1", "p1", "p2"]);
    await repo.recordEmbeddingFailure("event", "p1", MODEL, "Embedding request failed: HTTP 429");
    const first = (await holder.db.query<Row>("select status, attempts, next_attempt_at > now() as later from life_embedding_jobs where object_id = 'p1'")).rows[0];
    expect(first).toMatchObject({ status: "failed", attempts: 1, later: true });
    expect((await repo.listEventsNeedingEmbedding(MODEL, 50, false)).map((event) => event.id)).not.toContain("p1");
    for (let attempt = 2; attempt <= 8; attempt += 1) await repo.recordEmbeddingFailure("event", "p1", MODEL, "again");
    const dead = (await holder.db.query<Row>("select status, attempts, last_error from life_embedding_jobs where object_id = 'p1'")).rows[0];
    expect(dead).toMatchObject({ status: "dead", attempts: 8, last_error: "again" });
    expect(await repo.embeddingHealth(MODEL)).toMatchObject({ jobsDead: 1, jobsFailed: 0 });
    expect(await repo.resetEmbeddingJobs({ status: "dead" })).toBe(1);
    expect((await repo.listEventsNeedingEmbedding(MODEL, 50, false)).map((event) => event.id)).toContain("p1");
  });

  it("the sweep embeds the remaining eligible events and skips legal_sensitive ones", async () => {
    const result = await runEmbeddingSweep({ limit: 10 });
    expect(result).toMatchObject({ attempted: 3, stored: 3, failed: 0, remaining: 0 });
    const repo = new LifeArchiveRepository();
    expect(await chunkRows("l1")).toEqual([]);
    const status = (await repo.memoryStatus()) as Record<string, unknown>;
    expect(status).toMatchObject({
      embeddingProvider: "local",
      embeddingProviderExplicit: true,
      embeddingModel: MODEL,
      embeddedEvents: 4,
      eventsWithoutEmbeddings: 0,
      jobsFailed: 0,
      jobsDead: 0
    });
    const [legal] = (await repo.recent(50)).filter((event) => event.id === "l1");
    // List reads return summaries; embedEvent needs the full record (the body is not used here).
    expect(await embedEvent(repo, { ...legal!, body: null })).toBe("skipped-legal-sensitive");
  });
});
