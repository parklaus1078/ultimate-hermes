// Capture deduplication (improvement 8): idempotency key, windowed content hash with the
// sensitivity rule, embedding near-duplicates, and the hash parity with migration 0013.
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn(),
  log: [] as string[]
}));

vi.mock("../../src/db/client.js", () => ({
  query: (...args: unknown[]) => {
    mocks.log.push("pool");
    return mocks.query(...args);
  },
  withTransaction: async (fn: (client: unknown) => Promise<unknown>) => {
    mocks.log.push("begin");
    try {
      const result = await fn({ query: mocks.transactionQuery });
      mocks.log.push("commit");
      return result;
    } catch (error) {
      mocks.log.push("rollback");
      throw error;
    }
  }
}));

import { saveCheckpoint } from "../../src/remote/checkpoints.js";
import { localContext } from "../../src/remote/context.js";
import { resetLifeEmbeddingProvider } from "../../src/remote/embeddingPipeline.js";
import { eventContentHash, LifeArchiveRepository } from "../../src/remote/lifeArchive.js";
import { parseCaptureArgs, parseSaveCheckpointArgs } from "../../src/remote/schemas.js";
import { remoteTools } from "../../src/remote/tools.js";
import { LocalDeterministicEmbeddingProvider } from "../../src/search/embedding-provider.js";

const originalEnv = { ...process.env };
type Row = Record<string, unknown>;

function eventRow(id: string, overrides: Row = {}): Row {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id,
    occurred_at: now,
    type: "decision",
    sensitivity: "personal",
    title: "Paid rent",
    summary: null,
    body: null,
    confidence: "agent_inferred",
    created_by_profile: "codex",
    session_id: null,
    platform: "remote_mcp",
    source_kind: "manual_note",
    metadata: {},
    created_at: now,
    updated_at: now,
    archived_at: null,
    ...overrides
  };
}

type StubOptions = {
  /** Row stored under the idempotency key (select ... where e.idempotency_key = $1). */
  keyRow?: Row;
  /** Chain rows for headsOf (with recursive walk). */
  chain?: Row[];
  /** Head row fetched by id after headsOf. */
  headRow?: Row;
  /** Content-hash match row (with in_scope). */
  match?: Row;
  /** The insert returns no row (lost idempotency race); the next key lookup returns keyRow. */
  raceLost?: boolean;
};

function stubTransaction(options: StubOptions = {}) {
  let keyLookups = 0;
  mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("where e.idempotency_key = $1")) {
      keyLookups += 1;
      if (options.raceLost && keyLookups === 1) return { rows: [], rowCount: 0 };
      return options.keyRow ? { rows: [options.keyRow], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes("with recursive walk")) return { rows: options.chain ?? [], rowCount: (options.chain ?? []).length };
    if (sql.includes("from life_events e where e.id = $1")) return { rows: options.headRow ? [options.headRow] : [], rowCount: options.headRow ? 1 : 0 };
    if (sql.includes("pg_advisory_xact_lock")) return { rows: [{}], rowCount: 1 };
    if (sql.includes("e.content_hash = public.life_event_content_hash")) {
      return options.match ? { rows: [options.match], rowCount: 1 } : { rows: [], rowCount: 0 };
    }
    if (sql.includes("insert into life_events")) {
      if (options.raceLost) return { rows: [], rowCount: 0 };
      return {
        rows: [eventRow(String(params[0]), { type: params[2], sensitivity: params[3], title: params[4], summary: params[5], body: params[6], metadata: JSON.parse(String(params[12])) })],
        rowCount: 1
      };
    }
    if (sql.includes("insert into life_entities")) {
      return { rows: [{ id: params[0], type: params[1], name: params[2] }], rowCount: 1 };
    }
    if (sql.includes("insert into life_edges")) {
      const rows = [];
      for (let index = 0; index < params.length; index += 7) {
        rows.push({ id: params[index], from_id: params[index + 1], to_id: params[index + 2], relation: params[index + 3], created_at: new Date(), metadata: {}, created_by_profile: params[index + 5], created_by: params[index + 6], archived_at: null });
      }
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  });
}

const sqlCalls = (): Array<[string, unknown[]]> => mocks.transactionQuery.mock.calls.map(([sql, params]) => [String(sql), (params ?? []) as unknown[]]);
const wrote = (fragment: string) => sqlCalls().some(([sql]) => sql.includes(fragment));

describe.sequential("capture deduplication", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_DEDUP_WINDOW_HOURS;
    delete process.env.HERMES_DEDUP_SIMILARITY;
    delete process.env.HERMES_EMBED_LEGAL_SENSITIVE;
    resetLifeEmbeddingProvider();
    mocks.query.mockReset();
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
    mocks.transactionQuery.mockReset();
    mocks.log.length = 0;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    resetLifeEmbeddingProvider();
    vi.restoreAllMocks();
  });

  describe("schema", () => {
    it("validates idempotencyKey, folds the aliases and defaults onDuplicate", () => {
      const parsed = parseCaptureArgs({ title: "x", idempotency_key: "retry-key-0001", on_duplicate: "Allow" });
      expect(parsed.idempotencyKey).toBe("retry-key-0001");
      expect(parsed.onDuplicate).toBe("allow");
      expect(parseCaptureArgs({ title: "x" }).onDuplicate).toBe("return_existing");
      expect(() => parseCaptureArgs({ title: "x", idempotencyKey: "short" })).toThrow();
      expect(() => parseCaptureArgs({ title: "x", idempotencyKey: "has a space in it" })).toThrow();
      expect(() => parseCaptureArgs({ title: "x", idempotencyKey: "k".repeat(201) })).toThrow();
      expect(() => parseCaptureArgs({ title: "x", onDuplicate: "merge" })).toThrow();
    });
  });

  describe("idempotency key", () => {
    it("returns the stored event without any insert, edge or entity statement", async () => {
      stubTransaction({ keyRow: eventRow("life_evt_first") });
      const result = await new LifeArchiveRepository().capture(
        parseCaptureArgs({ title: "Paid rent", idempotencyKey: "retry-key-0001", project: "home", relates_to: [{ id: "life_evt_t" }], entities: [{ name: "Kay" }] })
      );
      expect(result).toMatchObject({ deduplicated: "idempotency_key", originalId: "life_evt_first", supersededBy: null, archived: false, edges: [], entities: [] });
      expect(result.event.id).toBe("life_evt_first");
      expect(sqlCalls()[0]![1]).toEqual(["retry-key-0001"]);
      expect(wrote("insert into")).toBe(false);
      expect(wrote("pg_advisory_xact_lock")).toBe(false);
    });

    it("returns the head of the chain when the original was superseded", async () => {
      stubTransaction({
        keyRow: eventRow("life_evt_v1"),
        chain: [
          { start_id: "life_evt_v1", id: "life_evt_v1", pos: 0, is_head: false },
          { start_id: "life_evt_v1", id: "life_evt_v2", pos: 1, is_head: true }
        ],
        headRow: eventRow("life_evt_v2", { title: "Paid rent (corrected)" })
      });
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "Paid rent", idempotencyKey: "retry-key-0001" }));
      expect(result).toMatchObject({ deduplicated: "idempotency_key", originalId: "life_evt_v1", supersededBy: "life_evt_v2" });
      expect(result.event.title).toBe("Paid rent (corrected)");
      expect(wrote("insert into")).toBe(false);
    });

    it("stores a new key with on conflict do nothing", async () => {
      stubTransaction();
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "Paid rent", idempotencyKey: "retry-key-0001" }));
      expect(result.deduplicated).toBe(false);
      const insert = sqlCalls().find(([sql]) => sql.includes("insert into life_events"))!;
      expect(insert[0]).toContain("on conflict (idempotency_key) where idempotency_key is not null do nothing");
      expect(insert[1][13]).toBe("retry-key-0001");
    });

    it("falls back to the winner when a concurrent capture with the same key committed first", async () => {
      stubTransaction({ keyRow: eventRow("life_evt_winner"), raceLost: true });
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "Paid rent", idempotencyKey: "retry-key-0001" }));
      expect(result).toMatchObject({ deduplicated: "idempotency_key", originalId: "life_evt_winner" });
      expect(sqlCalls().filter(([sql]) => sql.includes("where e.idempotency_key = $1"))).toHaveLength(2);
      expect(wrote("insert into life_edges")).toBe(false);
    });
  });

  describe("windowed content hash", () => {
    it("takes the advisory lock and returns an in-window match without writing", async () => {
      stubTransaction({ match: { ...eventRow("life_evt_existing", { metadata: { project: "Home" } }), in_scope: true } });
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "  Paid rent ", project: "Home", entities: [{ name: "Landlord" }] }));
      expect(result).toMatchObject({ deduplicated: "content_hash", edges: [], entities: [], possibleDuplicates: [] });
      expect(result.event.id).toBe("life_evt_existing");
      const [lock, lookup] = sqlCalls();
      expect(lock![0]).toBe("select pg_advisory_xact_lock(hashtext(public.life_event_content_hash($1, $2, $3, $4)))");
      expect(lock![1]).toEqual(["event", "Paid rent", null, null]);
      expect(lookup![0]).toContain("e.created_at > now() - make_interval(hours => $5::integer)");
      expect(lookup![0]).toContain("coalesce(lower(btrim(e.metadata->>'project')), '') = lower(btrim($6::text))");
      expect(lookup![0]).toContain("e.archived_at is null");
      expect(lookup![0]).toContain("s.relation = 'supersedes'");
      expect(lookup![0]).not.toContain("occurred_at at time zone");
      expect(lookup![1]).toEqual(["event", "Paid rent", null, null, 24, "Home"]);
      expect(wrote("insert into")).toBe(false);
    });

    it("does not dedupe a match outside the window: inserts and reports it as possibleDuplicate", async () => {
      stubTransaction({ match: { ...eventRow("life_evt_last_month"), in_scope: false } });
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "Paid rent" }));
      expect(result.deduplicated).toBe(false);
      expect(result.possibleDuplicates).toEqual([{ id: "life_evt_last_month", title: "Paid rent", reason: "content_hash" }]);
      expect(wrote("insert into life_events")).toBe(true);
    });

    it("scopes by project and, with an explicit occurredAt, by UTC day", async () => {
      stubTransaction({ match: { ...eventRow("life_evt_other_day"), in_scope: false } });
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "Weekly review done", project: "Other", occurredAt: "2026-12-02T23:30:00-05:00" }));
      expect(result.deduplicated).toBe(false);
      expect(wrote("insert into life_events")).toBe(true);
      const lookup = sqlCalls().find(([sql]) => sql.includes("e.content_hash = public.life_event_content_hash"))!;
      expect(lookup[0]).toContain("(e.occurred_at at time zone 'UTC')::date = ($7::timestamptz at time zone 'UTC')::date");
      expect(lookup[1].slice(5)).toEqual(["Other", "2026-12-02T23:30:00-05:00"]);
    });

    it("is skipped with supersedes and with onDuplicate allow", async () => {
      stubTransaction({ match: { ...eventRow("life_evt_existing"), in_scope: true } });
      await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "Paid rent", supersedes: "life_evt_old" }));
      expect(wrote("life_event_content_hash")).toBe(false);
      expect(wrote("insert into life_events")).toBe(true);

      mocks.transactionQuery.mockClear();
      const allowed = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "Paid rent", onDuplicate: "allow" }));
      expect(allowed.deduplicated).toBe(false);
      expect(wrote("life_event_content_hash")).toBe(false);
      expect(wrote("insert into life_events")).toBe(true);
    });

    it("never collapses with a 0 h window (no lock; matches are only reported)", async () => {
      process.env.HERMES_DEDUP_WINDOW_HOURS = "0";
      stubTransaction({ match: { ...eventRow("life_evt_existing"), in_scope: false } });
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "Paid rent" }));
      expect(result.deduplicated).toBe(false);
      expect(wrote("pg_advisory_xact_lock")).toBe(false);
      const lookup = sqlCalls().find(([sql]) => sql.includes("e.content_hash = public.life_event_content_hash"))!;
      expect(lookup[0]).toContain("(false) as in_scope");
      expect(result.possibleDuplicates.map((item) => item.reason)).toEqual(["content_hash"]);
    });

    it("keeps the stricter existing classification: confidential exists, personal requested", async () => {
      stubTransaction({ match: { ...eventRow("life_evt_conf", { sensitivity: "confidential" }), in_scope: true } });
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "Paid rent", sensitivity: "personal" }));
      expect(result.deduplicated).toBe("content_hash");
      expect(result.event).toMatchObject({ id: "life_evt_conf", sensitivity: "confidential" });
      expect(wrote("insert into")).toBe(false);
    });

    it("a stricter request supersedes the weaker copy, deletes its embeddings and never calls the provider", async () => {
      process.env.HERMES_EMBEDDING_PROVIDER = "local";
      const embedMany = vi.spyOn(LocalDeterministicEmbeddingProvider.prototype, "embedMany");
      const embed = vi.spyOn(LocalDeterministicEmbeddingProvider.prototype, "embed");
      stubTransaction({ match: { ...eventRow("life_evt_personal", { sensitivity: "personal" }), in_scope: true } });
      const result = (await remoteTools.capture_event({ title: "Paid rent", sensitivity: "legal_sensitive" }, localContext())) as Record<string, unknown>;
      expect(result).toMatchObject({ deduplicated: false, sensitivityUpgradedFrom: "life_evt_personal", embedding: "skipped-legal-sensitive" });
      expect((result.event as { sensitivity: string }).sensitivity).toBe("legal_sensitive");
      expect(result.edges).toEqual([expect.objectContaining({ relation: "supersedes", toId: "life_evt_personal" })]);
      const deleted = sqlCalls().find(([sql]) => sql.includes("delete from life_embeddings"))!;
      expect(deleted[0]).toContain("hermes_object_type = 'event' and hermes_object_id = $1");
      expect(deleted[1]).toEqual(["life_evt_personal"]);
      // Chain inheritance applies to the automatic supersede.
      expect(sqlCalls().some(([sql, params]) => sql.includes("insert into life_sources") && params[1] === "life_evt_personal")).toBe(true);
      expect(embedMany).not.toHaveBeenCalled();
      expect(embed).not.toHaveBeenCalled();
      expect(mocks.query).not.toHaveBeenCalled();
    });

    it("keeps the old embeddings on an upgrade that is not legal_sensitive", async () => {
      stubTransaction({ match: { ...eventRow("life_evt_public", { sensitivity: "public" }), in_scope: true } });
      const result = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "Paid rent", sensitivity: "confidential" }));
      expect(result.sensitivityUpgradedFrom).toBe("life_evt_public");
      expect(wrote("delete from life_embeddings")).toBe(false);
    });
  });

  describe("embedding near-duplicates", () => {
    it("computes the vectors once, reports near neighbours and excludes the event itself", async () => {
      process.env.HERMES_EMBEDDING_PROVIDER = "local";
      process.env.HERMES_DEDUP_SIMILARITY = "0.9";
      const embedMany = vi.spyOn(LocalDeterministicEmbeddingProvider.prototype, "embedMany");
      const nearest = vi.spyOn(LifeArchiveRepository.prototype, "nearestEvents").mockImplementation(async (_vector, _model, options) => [
        { id: options.excludeIds![0]!, title: "self", similarity: 1 },
        { id: "life_evt_similar", title: "Rent paid", similarity: 0.95 }
      ]);
      stubTransaction();
      const result = (await remoteTools.capture_event({ title: "Paid rent", body: "transfer to landlord" })) as Record<string, unknown>;
      const eventId = (result.event as { id: string }).id;
      expect(result.deduplicated).toBe(false);
      expect(result.possibleDuplicates).toEqual([{ id: "life_evt_similar", title: "Rent paid", similarity: 0.95, reason: "embedding" }]);
      expect(nearest).toHaveBeenCalledTimes(1);
      const [vector, model, options] = nearest.mock.calls[0]!;
      expect(vector).toHaveLength(1536);
      expect(model).toBe("local-deterministic-v1");
      expect(options).toMatchObject({ limit: 3, minSimilarity: 0.9, excludeIds: [eventId] });
      expect(embedMany).toHaveBeenCalledTimes(1);
      expect(result.embedding).toBe("stored");
    });

    it("excludes the superseded target and merges with content-hash duplicates", async () => {
      process.env.HERMES_EMBEDDING_PROVIDER = "local";
      vi.spyOn(LifeArchiveRepository.prototype, "nearestEvents").mockResolvedValue([
        { id: "life_evt_old", title: "old", similarity: 0.99 },
        { id: "life_evt_month", title: "Paid rent", similarity: 1 }
      ]);
      stubTransaction({ match: { ...eventRow("life_evt_month"), in_scope: false } });
      const plain = (await remoteTools.capture_event({ title: "Paid rent" })) as Record<string, unknown>;
      expect(plain.possibleDuplicates).toEqual([
        { id: "life_evt_month", title: "Paid rent", reason: "content_hash" },
        { id: "life_evt_old", title: "old", similarity: 0.99, reason: "embedding" }
      ]);
      const superseding = (await remoteTools.capture_event({ title: "Paid rent", supersedes: "life_evt_old" })) as Record<string, unknown>;
      expect((superseding.possibleDuplicates as Array<{ id: string }>).map((item) => item.id)).toEqual(["life_evt_month"]);
    });

    it("returns embedding 'unchanged' and stores nothing when deduplicated", async () => {
      process.env.HERMES_EMBEDDING_PROVIDER = "local";
      const nearest = vi.spyOn(LifeArchiveRepository.prototype, "nearestEvents");
      stubTransaction({ match: { ...eventRow("life_evt_existing"), in_scope: true } });
      const result = (await remoteTools.capture_event({ title: "Paid rent" })) as Record<string, unknown>;
      expect(result).toMatchObject({ deduplicated: "content_hash", embedding: "unchanged", possibleDuplicates: [] });
      expect(nearest).not.toHaveBeenCalled();
      expect(wrote("insert into life_embeddings")).toBe(false);
    });

    it("queues the event without a second provider call when the precompute failed", async () => {
      process.env.HERMES_EMBEDDING_PROVIDER = "local";
      const embedMany = vi.spyOn(LocalDeterministicEmbeddingProvider.prototype, "embedMany").mockRejectedValue(new Error("Embedding request failed: network error"));
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      stubTransaction();
      const result = (await remoteTools.capture_event({ title: "Paid rent" })) as Record<string, unknown>;
      expect(result.embedding).toBe("queued");
      expect(embedMany).toHaveBeenCalledTimes(1);
      const job = mocks.query.mock.calls.find(([sql]) => String(sql).includes("insert into life_embedding_jobs"));
      expect(job?.[1]).toEqual(["event", (result.event as { id: string }).id, "local-deterministic-v1", "Embedding request failed: network error"]);
    });
  });

  it("save_checkpoint never runs the content dedupe (onDuplicate 'allow')", async () => {
    stubTransaction();
    const spy = vi.spyOn(LifeArchiveRepository.prototype, "captureInTransaction");
    await saveCheckpoint(parseSaveCheckpointArgs({ project: "ultimate-hermes", goal: "G", state: "S" }), localContext());
    expect(spy.mock.calls[0]![1]).toMatchObject({ onDuplicate: "allow" });
    expect(wrote("life_event_content_hash")).toBe(false);
    expect(wrote("insert into life_events")).toBe(true);
  });

  it("findDuplicateGroups groups heads by content hash, newest group first", async () => {
    const newest = new Date("2026-12-03T00:00:00Z");
    mocks.query.mockResolvedValue({
      rows: [
        { content_hash: "h1", count: 2, newest, id: "a2", title: "A", type: "event", sensitivity: "personal", metadata: { project: "home" }, created_at: newest, occurred_at: newest },
        { content_hash: "h1", count: 2, newest, id: "a1", title: "A", type: "event", sensitivity: "personal", metadata: {}, created_at: new Date("2026-12-01T00:00:00Z"), occurred_at: newest }
      ],
      rowCount: 2
    });
    const groups = await new LifeArchiveRepository().findDuplicateGroups({ limit: 5 });
    expect(groups).toEqual([
      expect.objectContaining({ contentHash: "h1", count: 2, events: [expect.objectContaining({ id: "a2", project: "home" }), expect.objectContaining({ id: "a1", project: null })] })
    ]);
    const [sql, params] = mocks.query.mock.calls[0]!;
    expect(String(sql)).toContain("having count(*) >= 2");
    expect(String(sql)).toContain("s.relation = 'supersedes'");
    expect(params).toEqual([5]);
  });

  it("memory_status reports duplicateGroups", async () => {
    mocks.query.mockResolvedValue({ rows: [{ active_events: 3, duplicate_groups: 2 }], rowCount: 1 });
    const status = await new LifeArchiveRepository().memoryStatus();
    expect(status.duplicateGroups).toBe(2);
    expect(String(mocks.query.mock.calls[0]![0])).toContain("as duplicate_groups");
  });
});

describe("content hash parity with migration 0013", () => {
  it("matches md5 of the SQL normalisation and the literal pinned in the smoke file", async () => {
    const md5 = (text: string) => createHash("md5").update(text, "utf8").digest("hex");
    expect(eventContentHash("event", "Hello  World", null, "a\n\n b ")).toBe(md5("event\nHello World a b"));
    expect(eventContentHash("event", "T", null, null)).toBe(eventContentHash("event", "T", "", ""));
    expect(eventContentHash("decision", "0013  dedup smoke", "same text", null)).toBe(md5("decision\n0013 dedup smoke same text"));
    expect(eventContentHash("event", "\t제목\u000b", "요약\r\n", "\f본문")).toBe(md5("event\n제목 요약 본문"));
    const smoke = await readFile(new URL("../../tests/sql/0013_capture_dedup.smoke.sql", import.meta.url), "utf8");
    expect(smoke).toContain("public.life_event_content_hash('event', 'Hello  World', null, E'a\\n\\n b ') = md5(E'event\\nHello World a b')");
    const migration = await readFile(new URL("../../src/db/migrations/0013_capture_dedup.sql", import.meta.url), "utf8");
    expect(migration).toContain("'[ \\t\\n\\r\\f\\v]+', ' ', 'g'");
  });
});
