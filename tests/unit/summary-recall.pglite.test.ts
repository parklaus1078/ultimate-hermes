// Summary-first list reads, get_event and the layered context_pack against an in-memory PGlite
// database with all migrations applied, executed as the hermes_runtime role.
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

import { localContext, type ToolContext } from "../../src/remote/context.js";
import { resetLifeEmbeddingProvider } from "../../src/remote/embeddingPipeline.js";
import { LifeArchiveRepository, resetRecallCaches } from "../../src/remote/lifeArchive.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };
const writer: ToolContext = {
  principal: { subject: "auth0|owner", clientId: "claude", requestId: "req-1", scopes: ["memory:read", "memory:write"] }
};
const reader: ToolContext = { principal: { subject: "auth0|reader", clientId: "chatgpt", requestId: null, scopes: ["memory:read"] } };

type Captured = { event: { id: string } };

describe.sequential("summary-first recall, get_event and context_pack on PGlite", () => {
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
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
    await db.exec("set role hermes_runtime");

    const capture = async (args: Record<string, unknown>) => ((await remoteTools.capture_event(args, writer)) as Captured).event.id;
    ids.ticket = await capture({ type: "ticket", title: "ENG-7 Budgeted context pack", summary: "Ticket for the pack", project: "Hermes" });
    ids.long = await capture({
      type: "document",
      title: "Long design note about budgets",
      body: `${"가".repeat(300)} blocked on review`,
      project: "Hermes",
      relates_to: [{ id: ids.ticket, relation: "part_of" }]
    });
    ids.v1 = await capture({ type: "decision", title: "Budget split v1", summary: "20/30/35/15", project: "Hermes" });
    ids.v2 = await capture({ type: "decision", title: "Budget split v2", summary: "20/30/35/rest", project: "Hermes", supersedes: ids.v1 });
    await remoteTools.link_source({ event_id: ids.v2, kind: "url", source_uri: "https://example.com/budget" }, writer);
    const checkpoint = (await remoteTools.save_checkpoint(
      { project: "Hermes", goal: "Ship the pack", state: "Layers done", nextSteps: ["Write docs"], touched: [ids.ticket], sessionId: "s-1" },
      writer
    )) as Captured;
    ids.checkpoint = checkpoint.event.id;
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    await holder.db.close();
  });

  it("list reads return summaries with an excerpt fallback and no body", async () => {
    const recent = (await remoteTools.recent_events({ limit: 10 })) as { events: Array<Record<string, unknown>>; detail: string };
    expect(recent.detail).toContain("get_event");
    const long = recent.events.find((event) => event.id === ids.long)!;
    expect(long).not.toHaveProperty("body");
    expect(long).toMatchObject({ summaryIsExcerpt: true, bodyChars: 318, project: "Hermes" });
    expect(String(long.summary)).toBe(`${"가".repeat(280)}...`);
    expect(recent.events.map((event) => event.id)).not.toContain(ids.v1);

    const recall = (await remoteTools.recall_events({ query: "budget split", sessionId: "eval:pglite" })) as { results: Array<{ event: Record<string, unknown> }> };
    expect(recall.results.length).toBeGreaterThan(0);
    for (const item of recall.results) expect(item.event).not.toHaveProperty("body");

    const status = (await remoteTools.project_status({ project: "Hermes", sessionId: "eval:pglite" })) as { possibleBlockers: Array<{ id: string }> };
    expect(status.possibleBlockers.map((event) => event.id)).toEqual([]);
  });

  it("get_event returns the full body, sources, edges and history, also for a superseded version", async () => {
    const head = (await remoteTools.get_event({ id: ids.v2, include: ["body", "sources", "edges", "history"] }, reader)) as Record<string, any>;
    expect(head).toMatchObject({ archived: false, supersededBy: null, headId: ids.v2 });
    expect(head.sources.map((source: { sourceUri: string }) => source.sourceUri)).toEqual(["https://example.com/budget"]);
    expect(head.edges.out).toEqual([expect.objectContaining({ relation: "supersedes", id: ids.v1, title: "Budget split v1", type: "decision" })]);
    expect(head.history.map((entry: { id: string }) => entry.id)).toEqual([ids.v1, ids.v2]);

    const old = (await remoteTools.get_event({ id: ids.v1 }, reader)) as Record<string, any>;
    expect(old).toMatchObject({ supersededBy: ids.v2, headId: ids.v2 });

    const long = (await remoteTools.get_event({ id: ids.long }, reader)) as Record<string, any>;
    expect(long.event.body).toBe(`${"가".repeat(300)} blocked on review`);
    expect(long.event.bodyChars).toBe(318);

    await expect(remoteTools.get_event({ id: "life_evt_unknown" }, reader)).rejects.toThrow(/No event with id/);
  });

  it("context_pack layers the project state with the resume trail and stays within the budget", async () => {
    const pack = (await remoteTools.context_pack({ query: "budget", project: "Hermes", sessionId: "eval:pglite", tokenBudget: 1500 }, localContext())) as string;
    expect(pack).toContain("## Project State: Hermes");
    expect(pack).toContain(`- [${ids.checkpoint}]`);
    expect(pack).toContain("  - Next steps: 1. Write docs");
    expect(pack).toContain(`### Latest ticket\n- [${ids.ticket}]`);
    expect(pack).toContain("### Resume trail");
    expect(pack).toContain(`- [${ids.long}]`);
    expect(pack).toContain("### Relevant decisions");
    expect(pack).not.toContain(`[${ids.v1}]`);
    expect(pack.match(new RegExp(`\\[${ids.ticket}\\]`, "g"))).toHaveLength(1);
    const tokens = Number(/Token estimate: (\d+)\/1500/.exec(pack)![1]);
    expect(tokens).toBeLessThanOrEqual(1500);

    const inferred = (await remoteTools.context_pack({ query: "budget split", sessionId: "eval:pglite" }, localContext())) as string;
    expect(inferred).toContain("## Project State: Hermes (inferred from the top results)");
  });

  it("project_status folds the project key with Postgres lower() on both sides", async () => {
    const id = ((await remoteTools.capture_event({ type: "document", title: "Greek project note", project: "ΟΔΟΣ" }, localContext())) as { event: { id: string } }).event.id;
    const exact = await new LifeArchiveRepository().projectStatus("  ΟΔΟΣ ", 20);
    expect(exact.recentEvents.map((event: { id: string }) => event.id)).toEqual([id]);
  });
});
