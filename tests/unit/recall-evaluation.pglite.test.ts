// End-to-end check of the recall instrumentation and EvalRepository SQL against an in-memory
// PGlite database with all migrations applied, executed as the hermes_runtime role.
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

import { EvalRepository } from "../../src/remote/evaluation.js";
import { LifeArchiveRepository } from "../../src/remote/lifeArchive.js";

const originalEnv = { ...process.env };

describe.sequential("recall evaluation on PGlite as hermes_runtime", () => {
  beforeAll(async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    const db = await PGlite.create({ extensions: { vector, pg_trgm } });
    holder.db = db;
    for (const role of ["anon", "authenticated", "service_role"]) await db.exec(`create role ${role} nologin`);
    await db.exec("create table schema_migrations (id text primary key, applied_at timestamptz not null default now())");
    const dir = new URL("../../src/db/migrations/", import.meta.url);
    for (const file of (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(file, dir), "utf8"));
    }
    await db.exec(`
      insert into life_events (id, type, title, summary, created_at) values
        ('e1', 'decision', 'Embedding provider decision', 'we chose an http provider', now() - interval '10 days'),
        ('e2', 'ticket', 'Archive dashboard ticket', 'build the dashboard', now() - interval '5 days');
      insert into life_events (id, type, title, sensitivity, created_at) values ('e3', 'legal', 'Legal matter', 'legal_sensitive', now());
      insert into life_events (id, type, title, source_kind, created_at) values ('e4', 'event', 'Hermes turn', 'hermes_turn', now());
      set role hermes_runtime;
    `);
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    await holder.db.close();
  });

  it("logs ranked, zero-result and filtered recalls but not marker sessions", async () => {
    const warn = vi.spyOn(console, "warn");
    const repo = new LifeArchiveRepository();
    expect((await repo.recall("embedding provider", { sessionId: "s1", tool: "recall_events" })).length).toBeGreaterThan(0);
    await repo.recall("embedding provider", { sessionId: "eval:life_evalrun_x", tool: "recall_events" });
    await repo.recall("qqqqxxxxzzzz", { sessionId: "s1", tool: "recall_events", eventType: "ticket" });
    await repo.recall("dashboard", { sessionId: "s2", tool: "recall_events", sensitivity: "legal_sensitive" });
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
    const hits = await holder.db.query<Row>("select query, event_id, rank, tool, fusion, session_id from life_recall_hits order by created_at, rank");
    expect(hits.rows.some((row) => row.session_id === "eval:life_evalrun_x")).toBe(false);
    expect(hits.rows[0]).toMatchObject({ query: "embedding provider", event_id: "e1", rank: 1, tool: "recall_events", fusion: "rrf" });
    expect(hits.rows.find((row) => row.query === "qqqqxxxxzzzz")).toMatchObject({ event_id: null, rank: null });
  });

  it("samples golden events, imports questions and refreshes", async () => {
    const evals = new EvalRepository();
    expect(await evals.goldenCount()).toBe(0);
    expect((await evals.sampleEventsForGolden({ n: 10 })).map((item) => item.id).sort()).toEqual(["e1", "e2"]);
    const imported = await evals.insertGoldenQueries(
      [
        { event_id: "e1", question: "which embedding provider did we choose?" },
        { event_id: "e1", question: "which embedding provider did we choose?" },
        { event_id: "missing", question: "where is it?" }
      ],
      "test"
    );
    expect(imported).toEqual({ inserted: 1, duplicates: 1, unknownEventIds: ["missing"] });
    expect((await evals.sampleEventsForGolden({ n: 10 })).map((item) => item.id)).toEqual(["e2"]);
  });

  it("scores only golden queries whose expected event is still active", async () => {
    const evals = new EvalRepository();
    await evals.insertGoldenQueries([{ event_id: "e2", question: "what was the dashboard ticket about?" }], "test");
    expect((await evals.listGoldenForRun()).queries.map((item) => item.expectedEventId).sort()).toEqual(["e1", "e2"]);
    await holder.db.exec("reset role; update life_events set archived_at = now() where id = 'e2'; set role hermes_runtime;");
    const run = await evals.listGoldenForRun();
    expect(run.queries.map((item) => item.expectedEventId)).toEqual(["e1"]);
    expect(run.skippedArchived).toBe(1);
    await holder.db.exec("reset role; update life_events set archived_at = null where id = 'e2'; set role hermes_runtime;");
  });

  it("samples real queries without legal filters and keeps them stable", async () => {
    const evals = new EvalRepository();
    const first = await evals.sampleRealQueries({ n: 5, max: 10 });
    expect(first.map((item) => item.query).sort()).toEqual(["embedding provider", "qqqqxxxxzzzz"]);
    expect(first.every((item) => item.kind === "real")).toBe(true);
    const again = await evals.sampleRealQueries({ n: 5, max: 10 });
    expect(again.map((item) => item.id)).toEqual(first.map((item) => item.id));
  });

  it("stores runs with results and lists them", async () => {
    const evals = new EvalRepository();
    const [golden] = await evals.listQueries("golden");
    await evals.insertRun(
      { id: "life_evalrun_t1", kind: "golden", transport: "stdio", k: 10, metrics: { mrr: 1 }, config: { k: 10 }, startedAt: new Date(), finishedAt: new Date() },
      [{ queryId: golden!.id, rank: 1, topIds: ["e1"] }]
    );
    const runs = await evals.listRuns("golden", 5);
    expect(runs[0]).toMatchObject({ id: "life_evalrun_t1", queryCount: 1, metrics: { mrr: 1 } });
    expect((await evals.latestRun("golden", "stdio"))?.id).toBe("life_evalrun_t1");
    expect(await evals.latestRun("golden", "http")).toBeNull();
  });
});
