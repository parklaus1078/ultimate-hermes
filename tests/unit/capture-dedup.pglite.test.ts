// Capture deduplication against an in-memory PGlite database with all migrations applied,
// executed as the hermes_runtime role: the real advisory lock, window, project, day and
// sensitivity predicates, the idempotency index and the embedding near-duplicate query.
import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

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

import { localContext } from "../../src/remote/context.js";
import { resetLifeEmbeddingProvider } from "../../src/remote/embeddingPipeline.js";
import { eventContentHash, LifeArchiveRepository, resetRecallCaches } from "../../src/remote/lifeArchive.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };

type Captured = {
  event: { id: string; sensitivity: string };
  edges: Array<{ relation: string; toId: string }>;
  deduplicated: false | "idempotency_key" | "content_hash";
  possibleDuplicates: Array<{ id: string; reason: string; similarity?: number }>;
  sensitivityUpgradedFrom?: string;
  originalId?: string;
  supersededBy?: string | null;
  embedding: string;
};

const capture = async (args: Record<string, unknown>) => (await remoteTools.capture_event(args, localContext())) as Captured;

describe.sequential("capture deduplication on PGlite as hermes_runtime", () => {
  beforeAll(async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_DEDUP_WINDOW_HOURS;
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
    // Seeded as owner: the same content captured two days ago (outside the 24 h window).
    await db.exec(`
      insert into life_events (id, type, title, metadata, occurred_at, created_at) values
        ('rent_old', 'event', 'Paid  rent', '{"project":"home"}', now() - interval '2 days', now() - interval '2 days');
      set role hermes_runtime;
    `);
  });

  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    resetLifeEmbeddingProvider();
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    resetLifeEmbeddingProvider();
    await holder.db.close();
  });

  it("stores the generated content hash the Node mirror computes", async () => {
    const row = (await holder.db.query<Row>("select content_hash from life_events where id = 'rent_old'")).rows[0]!;
    expect(row.content_hash).toBe(eventContentHash("event", "Paid  rent", null, null));
  });

  let first = "";
  let otherDayId = "";

  it("never collapses a recurring event outside the window, but reports it", async () => {
    const result = await capture({ title: "Paid rent", project: "Home" });
    expect(result.deduplicated).toBe(false);
    expect(result.possibleDuplicates).toEqual([expect.objectContaining({ id: "rent_old", reason: "content_hash" })]);
    first = result.event.id;
  });

  it("returns the existing head for identical content inside the window and the same project", async () => {
    const again = await capture({ title: "  Paid   rent ", project: "home" });
    expect(again).toMatchObject({ deduplicated: "content_hash", embedding: "unchanged" });
    expect(again.event.id).toBe(first);
  });

  it("inserts for another project and for an explicit occurredAt on another day", async () => {
    const otherProject = await capture({ title: "Paid rent", project: "office" });
    expect(otherProject.deduplicated).toBe(false);
    const tenDaysAgo = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const otherDay = await capture({ title: "Paid rent", project: "home", occurredAt: tenDaysAgo });
    expect(otherDay.deduplicated).toBe(false);
    otherDayId = otherDay.event.id;
    // Same project, same UTC day as `first` (occurred now): deduplicated.
    const sameDay = await capture({ title: "Paid rent", project: "home", occurredAt: new Date().toISOString() });
    expect([sameDay.deduplicated, sameDay.event.id]).toEqual(["content_hash", first]);
  });

  it("a stricter request supersedes the weaker copy; the weaker request then gets the stricter head", async () => {
    // Without occurredAt the newest in-window head of the project matches: the other-day copy.
    const legal = await capture({ title: "Paid rent", project: "home", sensitivity: "legal_sensitive" });
    expect(legal).toMatchObject({ deduplicated: false, sensitivityUpgradedFrom: otherDayId, embedding: "skipped-legal-sensitive" });
    expect(legal.edges).toEqual([expect.objectContaining({ relation: "supersedes", toId: otherDayId })]);
    const personal = await capture({ title: "Paid rent", project: "home", sensitivity: "personal" });
    expect(personal).toMatchObject({ deduplicated: "content_hash" });
    expect(personal.event).toMatchObject({ id: legal.event.id, sensitivity: "legal_sensitive" });
  });

  it("the embedding sweep does not re-embed a copy superseded by a legal_sensitive head", async () => {
    const repo = new LifeArchiveRepository();
    const legalHead = (await holder.db.query<Row>(
      "select from_id from life_edges where relation = 'supersedes' and to_id = $1 and archived_at is null",
      [otherDayId]
    )).rows[0]!.from_id as string;
    const pending = (await repo.listEventsNeedingEmbedding("sweep-model", 500, false)).map((event) => event.id);
    expect(pending).toContain(first);
    expect(pending).not.toContain(otherDayId);
    expect(pending).not.toContain(legalHead);
    const withLegal = (await repo.listEventsNeedingEmbedding("sweep-model", 500, true)).map((event) => event.id);
    expect(withLegal).toEqual(expect.arrayContaining([otherDayId, legalHead]));
    expect(await repo.countEventsNeedingEmbedding("sweep-model", false)).toBe(pending.length);
  });

  it("skips the content dedupe with onDuplicate allow", async () => {
    const allowed = await capture({ title: "Paid rent", project: "home", onDuplicate: "allow" });
    expect(allowed.deduplicated).toBe(false);
  });

  it("returns the first row (and its head) for a reused idempotency key", async () => {
    const one = await capture({ title: "Keyed capture", idempotencyKey: "pglite-key-0001" });
    const two = await capture({ title: "Keyed capture, different text", idempotency_key: "pglite-key-0001" });
    expect(two).toMatchObject({ deduplicated: "idempotency_key", originalId: one.event.id, supersededBy: null });
    expect(two.event.id).toBe(one.event.id);
    const v2 = await capture({ title: "Keyed capture v2", supersedes: one.event.id });
    const three = await capture({ title: "Keyed capture", idempotencyKey: "pglite-key-0001" });
    expect(three).toMatchObject({ deduplicated: "idempotency_key", originalId: one.event.id, supersededBy: v2.event.id });
    expect(three.event.id).toBe(v2.event.id);
    const count = (await holder.db.query<Row>("select count(*)::int as n from life_events where idempotency_key = 'pglite-key-0001'")).rows[0]!;
    expect(count.n).toBe(1);
  });

  it("a superseding capture keeps the predecessor's stricter sensitivity", async () => {
    const secret = await capture({ type: "decision", title: "Confidential decision", sensitivity: "confidential" });
    const v2 = (await capture({ type: "decision", title: "Confidential decision (corrected)", supersedes: secret.event.id })) as Captured & { sensitivityInheritedFrom?: string };
    expect(v2.event.sensitivity).toBe("confidential");
    expect(v2.sensitivityInheritedFrom).toBe(secret.event.id);
    const v3 = (await capture({ type: "decision", title: "Now legal", sensitivity: "legal_sensitive", supersedes: v2.event.id })) as Captured & { sensitivityInheritedFrom?: string };
    expect(v3.event.sensitivity).toBe("legal_sensitive");
    expect(v3.sensitivityInheritedFrom).toBeUndefined();
  });

  it("an idempotency replay of an archived head shows a non-admin no content", async () => {
    const original = await capture({ title: "Archived keyed", body: "secret body text", idempotencyKey: "pglite-key-arch1" });
    await holder.db.query("select set_config('life_archive.actor', 'test', false)");
    await holder.db.query("update life_events set archived_at = now() where id = $1", [original.event.id]);
    await holder.db.query("select set_config('life_archive.actor', '', false)");
    const writer = { principal: { subject: "writer", clientId: "c", requestId: null, scopes: ["memory:read", "memory:write"] } };
    const replay = (await remoteTools.capture_event({ title: "x", idempotencyKey: "pglite-key-arch1" }, writer)) as Record<string, any>;
    expect(replay).toMatchObject({ deduplicated: "idempotency_key", archived: true, originalId: original.event.id });
    expect(replay.event).toMatchObject({ id: original.event.id, title: "Archived keyed", body: null, summary: null, metadata: {} });
    const admin = (await capture({ title: "x", idempotencyKey: "pglite-key-arch1" })) as Record<string, any>;
    expect(admin.event.body).toBe("secret body text");
  });

  it("capture_event redacts credentials before storing and reports redacted", async () => {
    const result = (await capture({ title: "Secret test", body: "OPENAI key sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCDEF and redis://:pw12345678@cache:6379" })) as Captured & { redacted?: boolean };
    expect(result.redacted).toBe(true);
    const stored = (await holder.db.query<Row>("select body from life_events where id = $1", [result.event.id])).rows[0]!;
    expect(stored.body).toBe("OPENAI key [REDACTED:openai_key] and redis://:[REDACTED:db_password]@cache:6379");
    const plain = (await capture({ title: "No secret here" })) as Captured & { redacted?: boolean };
    expect(plain.redacted).toBeUndefined();
  });

  it("reports duplicate groups of heads sharing a content hash", async () => {
    const repo = new LifeArchiveRepository();
    const groups = await repo.findDuplicateGroups();
    const rent = groups.find((group) => group.events.some((event) => event.id === "rent_old"))!;
    // rent_old, first, office, the legal head and the allowed copy; the other-day copy is superseded.
    expect(rent.count).toBe(5);
    expect(rent.events.map((event) => event.id)).toContain(first);
    expect(rent.events.map((event) => event.id)).not.toContain(otherDayId);
    expect((await repo.memoryStatus()).duplicateGroups).toBe(groups.length);
  });

  it("reports embedding near-duplicates with the local provider (heads only, never itself)", async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "local";
    resetLifeEmbeddingProvider();
    const one = await capture({ title: "Embedding twin", body: "same body text for the vector" });
    expect(one.embedding).toBe("stored");
    expect(one.possibleDuplicates).toEqual([]);
    const two = await capture({ title: "Embedding twin", body: "same body text for the vector", onDuplicate: "allow" });
    expect(two.embedding).toBe("stored");
    expect(two.possibleDuplicates).toEqual([{ id: one.event.id, title: "Embedding twin", similarity: 1, reason: "embedding" }]);
    const chunks = (await holder.db.query<Row>("select count(*)::int as n from life_embeddings where hermes_object_id = $1", [two.event.id])).rows[0]!;
    expect(chunks.n).toBe(1);
  });
});
