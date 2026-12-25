// Core memory SQL (distinct-on reads, append-only writes, snapshots) against an in-memory PGlite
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
import { CORE_MEMORY_FRAME_LINE, CoreMemoryRepository } from "../../src/remote/coreMemory.js";
import { resetLifeEmbeddingProvider } from "../../src/remote/embeddingPipeline.js";
import { resetRecallCaches } from "../../src/remote/lifeArchive.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };
const remoteCtx: ToolContext = {
  principal: { subject: "auth0|owner", clientId: "claude", requestId: "req-9", scopes: ["memory:read", "memory:write"] }
};

describe.sequential("core memory on PGlite as hermes_runtime", () => {
  beforeAll(async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES;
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
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    await holder.db.close();
  });

  it("keeps every slot version, returns the latest and treats an empty row as cleared", async () => {
    const repo = new CoreMemoryRepository();
    const auth = { sub: "local-cli", clientId: null, requestId: null };
    await holder.db.transaction((tx) => repo.setSlot(tx as never, "identity", "Kay v1", { createdByProfile: "cli", auth }));
    await holder.db.transaction((tx) => repo.setSlot(tx as never, "identity", "Kay v2", { createdByProfile: "cli", auth }));
    await holder.db.transaction((tx) => repo.setSlot(tx as never, "notes", "note", { auth }));
    await holder.db.transaction((tx) => repo.setSlot(tx as never, "notes", "", { auth }));

    const profile = await repo.getProfile();
    expect(profile.identity?.content).toBe("Kay v2");
    expect(profile.notes).toBeNull();
    expect((await repo.slotHistory("identity")).map((entry) => entry.content)).toEqual(["Kay v2", "Kay v1"]);
  });

  it("writes project snapshots through update_core_memory and lists only the latest active one per project", async () => {
    await remoteTools.update_core_memory({ scope: "project", project: "Hermes", content: "Building P05.", title: "Hermes archive" }, remoteCtx);
    await remoteTools.update_core_memory({ scope: "project", project: "hermes", content: "P05 done." }, remoteCtx);
    await remoteTools.update_core_memory({ scope: "project", project: "Side", content: "Parked.", status: "paused" }, remoteCtx);

    const repo = new CoreMemoryRepository();
    const active = await repo.latestSnapshots();
    expect(active.map((item) => [item.projectKey, item.title, item.summary, item.status])).toEqual([["hermes", "Hermes archive", "P05 done.", "active"]]);
    expect(active[0]!.metadata.auth).toEqual({ sub: "auth0|owner", clientId: "claude", requestId: "req-9" });
    expect((await repo.snapshotHistory("HERMES")).map((item) => item.summary)).toEqual(["P05 done.", "Building P05."]);

    const state = (await remoteTools.core_memory({ project: "side" })) as { project: { status: string }; markdown: string };
    expect(state.project.status).toBe("paused");
    expect(state.markdown.startsWith(CORE_MEMORY_FRAME_LINE)).toBe(true);
    expect(state.markdown).toContain("## Identity\nKay v2");
    expect(state.markdown).toMatch(/- Hermes archive \(hermes\) \[active, updated \d{4}-\d{2}-\d{2}\]: P05 done\./);
    expect(state.markdown).toContain("- Side [paused");

    const status = (await remoteTools.project_status({ project: "Hermes", sessionId: "eval:pglite" })) as { snapshot: { summary: string } };
    expect(status.snapshot.summary).toBe("P05 done.");

    const pack = (await remoteTools.context_pack({ query: "anything", sessionId: "eval:pglite" }, localContext())) as string;
    expect(pack).toContain("## Core Memory");
    expect(pack).toContain("### Identity\nKay v2");
  });

  it("refuses profile writes from remote clients by default and stores nothing", async () => {
    await expect(remoteTools.update_core_memory({ scope: "profile", slot: "identity", content: "forged" }, remoteCtx)).rejects.toThrow(/local CLI/);
    expect((await new CoreMemoryRepository().getProfile()).identity?.content).toBe("Kay v2");
  });
});
