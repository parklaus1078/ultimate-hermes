// Archive export (improvement 11): SQL shape (keyset paging, explicit columns, exclusion
// predicate on every table) with a fake Queryable, then real JSONL / Markdown / blob exports
// against an in-memory PGlite database with all migrations applied, read as hermes_runtime.
import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { blobKey, LocalDirBlobStore, sha256Hex, type BlobStore } from "../../src/remote/blobStore.js";
import type { Queryable } from "../../src/remote/db-types.js";
import {
  buildPageQuery,
  EXPORT_PAGE_SIZE,
  pageSizeOf,
  excludedEventPredicate,
  exportRows,
  exportTables,
  parseExportOptions,
  parseExportQuery,
  parseSensitivityCsv,
  renderEventMarkdown,
  runExport,
  safeFileId,
  tablesFor,
  verifyExport,
  withExportSnapshot,
  type ExportTable
} from "../../src/remote/exporter.js";

type Row = Record<string, unknown>;
const tx = vi.hoisted(() => ({ statements: [] as string[] }));

vi.mock("../../src/db/client.js", () => ({
  requiredSchemaMigration: "0015_audit_log.sql",
  query: async () => ({ rows: [], rowCount: 0 }),
  withTransaction: async (fn: (client: { query: (text: string) => Promise<unknown> }) => Promise<unknown>) =>
    fn({ query: async (text: string) => (tx.statements.push(text), { rows: [], rowCount: 0 }) })
}));
const EXCLUSION = "xe.sensitivity = any($1::text[])";

describe("export SQL", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
  });

  it("lists the tables in restore order, embeddings and telemetry only when asked", () => {
    expect(tablesFor({ includeEmbeddings: false, includeTelemetry: false })).toEqual([...exportTables]);
    expect(tablesFor({ includeEmbeddings: true, includeTelemetry: true })).toEqual([
      ...exportTables,
      "life_embeddings",
      "life_recall_hits",
      "life_eval_queries",
      "life_eval_runs",
      "life_eval_results"
    ]);
    expect(exportTables[0]).toBe("life_events");
    expect(exportTables.indexOf("life_entities")).toBeLessThan(exportTables.indexOf("life_event_entities"));
  });

  it("selects explicit columns, never search_vector or other generated columns, vectors only as text", () => {
    for (const table of tablesFor({ includeEmbeddings: true, includeTelemetry: true })) {
      const { text } = buildPageQuery(table, { excludeSensitivity: [] }, null);
      expect(text).not.toContain("search_vector");
      expect(text).not.toContain("*");
      expect(text).not.toMatch(/\bname_key\b|\balias_key\b/);
      expect(text).toMatch(new RegExp(`from public\\.${table} t`));
    }
    expect(buildPageQuery("life_events", { excludeSensitivity: [] }, null).text).not.toContain("content_hash");
    expect(buildPageQuery("life_embeddings", { excludeSensitivity: [] }, null).text).toContain("t.embedding::text as embedding");
    expect(buildPageQuery("life_events", { excludeSensitivity: [] }, null).text).toContain("to_json(t.occurred_at) #>> '{}' as occurred_at");
  });

  it("pages tables with large rows in smaller pages", () => {
    expect(pageSizeOf("life_events")).toBe(EXPORT_PAGE_SIZE);
    expect(pageSizeOf("life_blob_texts")).toBe(20);
    expect(pageSizeOf("life_embeddings")).toBe(100);
    expect(buildPageQuery("life_blob_texts", { excludeSensitivity: [] }, null).params.at(-1)).toBe(20);
    expect(buildPageQuery("life_embeddings", { excludeSensitivity: [] }, null).params.at(-1)).toBe(100);
    expect(buildPageQuery("life_events", { excludeSensitivity: [] }, null).params.at(-1)).toBe(EXPORT_PAGE_SIZE);
  });

  it("applies the exclusion predicate to every table that references events", () => {
    const referencing: ExportTable[] = [
      "life_events",
      "life_sources",
      "life_edges",
      "life_event_entities",
      "life_embeddings",
      "life_blobs",
      "life_blob_texts",
      "life_external_refs",
      "life_entities",
      "life_entity_aliases",
      "life_entity_merges",
      "life_recall_hits",
      "life_eval_queries",
      "life_eval_results",
      "life_audit_log"
    ];
    for (const table of referencing) {
      const { text, params } = buildPageQuery(table, { excludeSensitivity: ["legal_sensitive"] }, null);
      expect(text, table).toContain(EXCLUSION);
      expect(params[0], table).toEqual(["legal_sensitive"]);
      // Without exclusions there is no predicate and no parameter for it.
      const plain = buildPageQuery(table, { excludeSensitivity: [] }, null);
      expect(plain.text, table).not.toContain("xe.sensitivity");
      expect(plain.params, table).toEqual([pageSizeOf(table)]);
    }
    expect(buildPageQuery("life_edges", { excludeSensitivity: ["legal_sensitive"] }, null).text).toContain(
      `not ${excludedEventPredicate("t.from_id")} and not ${excludedEventPredicate("t.to_id")}`
    );
    expect(buildPageQuery("life_blobs", { excludeSensitivity: ["legal_sensitive"] }, null).text).toContain("bs.sha256 = t.sha256");
    expect(buildPageQuery("life_eval_results", { excludeSensitivity: ["legal_sensitive"] }, null).text).toContain("rq.id = t.query_id");
    // Core memory, snapshots and eval runs are always exported whole.
    for (const table of ["life_core_memory", "life_project_snapshots", "life_eval_runs"] as const) {
      expect(buildPageQuery(table, { excludeSensitivity: ["legal_sensitive"] }, null).text).not.toContain("xe.sensitivity");
    }
  });

  it("pages with a keyset on the primary key (composite for life_event_entities) and a since bound", () => {
    const first = buildPageQuery("life_events", { excludeSensitivity: ["legal_sensitive"], since: "2026-01-01T00:00:00Z" }, null);
    expect(first.text).toContain("t.created_at >= $2::timestamptz");
    expect(first.text).toMatch(/order by t\.id limit \$3$/);
    expect(first.params).toEqual([["legal_sensitive"], "2026-01-01T00:00:00Z", 500]);
    const next = buildPageQuery("life_events", { excludeSensitivity: [] }, ["life_evt_b"]);
    expect(next.text).toContain("t.id > $1");
    expect(next.params).toEqual(["life_evt_b", 500]);
    const composite = buildPageQuery("life_event_entities", { excludeSensitivity: [] }, ["e1", "n1", "mentions"]);
    expect(composite.text).toContain("(t.event_id, t.entity_id, t.relation) > ($1, $2, $3)");
    expect(composite.text).toContain("order by t.event_id, t.entity_id, t.relation");
  });

  it("exportRows follows the cursor until a short page", async () => {
    const all = ["a", "b", "c", "d", "e"].map((id) => ({ id }));
    const calls: unknown[][] = [];
    const db: Queryable = {
      query: async (_text, params = []) => {
        calls.push(params);
        const after = params.length === 2 ? String(params[0]) : "";
        const limit = Number(params.at(-1));
        const rows = all.filter((row) => row.id > after).slice(0, limit);
        return { rows, rowCount: rows.length };
      }
    };
    const seen: string[] = [];
    for await (const row of exportRows(db, "life_events", { excludeSensitivity: [] }, 2)) seen.push(String(row.id));
    expect(seen).toEqual(["a", "b", "c", "d", "e"]);
    expect(calls).toEqual([[2], ["b", 2], ["d", 2]]);
  });

  it("parses options: CLI csv, HTTP default excludes legal_sensitive, include_legal honoured", () => {
    expect(parseSensitivityCsv(" Legal_Sensitive, confidential ,")).toEqual(["legal_sensitive", "confidential"]);
    expect(() => parseSensitivityCsv("secret")).toThrow();
    expect(parseExportOptions({})).toMatchObject({ format: "both", excludeSensitivity: [], includeEmbeddings: false, includeTelemetry: false });
    expect(() => parseExportOptions({ format: "xml" })).toThrow();
    expect(parseExportQuery({})).toMatchObject({ format: "jsonl", excludeSensitivity: ["legal_sensitive"] });
    expect(parseExportQuery({ include_legal: "true" }).excludeSensitivity).toEqual([]);
    expect(parseExportQuery({ include_legal: "1", exclude_sensitivity: "confidential" }).excludeSensitivity).toEqual(["confidential"]);
    expect(parseExportQuery({ exclude_sensitivity: "personal", include_telemetry: "true" })).toMatchObject({
      excludeSensitivity: ["legal_sensitive", "personal"],
      includeTelemetry: true
    });
    expect(() => parseExportQuery({ format: "markdown" })).toThrow();
    expect(() => parseExportQuery({ include_legal: "yes" })).toThrow();
    expect(() => parseExportQuery({ other: "1" })).toThrow();
  });

  it("withExportSnapshot starts a read-only repeatable-read transaction before any read", async () => {
    tx.statements.length = 0;
    await withExportSnapshot(async (db) => db.query("select 1"));
    expect(tx.statements).toEqual([
      "set transaction isolation level repeatable read, read only",
      "set local idle_in_transaction_session_timeout = '15min'",
      "select 1"
    ]);
  });

  it("sanitises ids for file names", () => {
    expect(safeFileId("life_evt_0123abcd")).toBe("life_evt_0123abcd");
    const evil = safeFileId("../../etc/passwd");
    expect(evil).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(evil).not.toBe(safeFileId("..__..__etc_passwd"));
    expect(safeFileId("")).toMatch(/^id_[0-9a-f]{12}$/);
    expect(safeFileId("a/b")).not.toBe(safeFileId("a_b"));
  });

  it("renders YAML front matter that survives quotes, newlines and Korean text", () => {
    const markdown = renderEventMarkdown(
      { id: "e1", type: "decision", occurred_at: "2026-03-04T05:06:07.123456+00:00", sensitivity: "personal", confidence: "human_confirmed", title: '이사 결정 "A"\nline', summary: "첫 줄\n둘째 줄", body: "본문", metadata: { project: "Home: 서울" }, created_by_profile: "cli", archived_at: null },
      { sources: [], edges: [{ id: "x", relation: "supersedes", direction: "out", other: "e0", archived: false }], entities: [{ id: "n1", type: "project", name: "Home: 서울", relation: "part_of" }] }
    );
    const front = markdown.split("---")[1]!;
    expect(front).toContain('project: "Home: 서울"');
    expect(front).toContain('supersedes: ["e0"]');
    expect(front).toContain("supersededBy: []");
    expect(markdown).toContain('# 이사 결정 "A" line');
    expect(markdown).toContain("> 첫 줄\n> 둘째 줄");
    expect(markdown).toContain("- supersedes -> `e0`");
  });
});

describe.sequential("export on PGlite as hermes_runtime", () => {
  let db: PGlite;
  let dir: string;
  let storeDir: string;
  let store: LocalDirBlobStore;
  const pool: Queryable = {
    query: async (text, params) => {
      const result = await db.query<Row>(text, params);
      return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
    }
  };
  const snapshot = <T>(fn: (q: Queryable) => Promise<T>): Promise<T> =>
    db.transaction(async (tx) => {
      const q: Queryable = {
        query: async (text, params) => {
          const result = await tx.query<Row>(text, params);
          return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
        }
      };
      await q.query("set transaction isolation level repeatable read, read only");
      await q.query("set local idle_in_transaction_session_timeout = '15min'");
      return fn(q);
    }) as Promise<T>;
  const personalBytes = new TextEncoder().encode("personal blob bytes");
  const legalBytes = new TextEncoder().encode("legal blob bytes");
  const corruptBytes = new TextEncoder().encode("bytes that will be corrupted");
  const personalSha = sha256Hex(personalBytes);
  const legalSha = sha256Hex(legalBytes);
  const corruptSha = sha256Hex(corruptBytes);

  beforeAll(async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    vi.spyOn(console, "error").mockImplementation(() => {});
    dir = await mkdtemp(path.join(os.tmpdir(), "life-export-"));
    storeDir = await mkdtemp(path.join(os.tmpdir(), "life-export-store-"));
    store = new LocalDirBlobStore(storeDir);
    for (const [sha, bytes] of [[personalSha, personalBytes], [legalSha, legalBytes], [corruptSha, corruptBytes]] as const) {
      await store.put(blobKey(sha), bytes, "text/plain", sha);
    }
    await writeFile(path.join(storeDir, "sha256", corruptSha.slice(0, 2), corruptSha), "tampered");

    db = await PGlite.create({ extensions: { vector, pg_trgm } });
    for (const role of ["anon", "authenticated", "service_role"]) await db.exec(`create role ${role} nologin`);
    await db.exec("create table schema_migrations (id text primary key, applied_at timestamptz not null default now())");
    const migrations = new URL("../../src/db/migrations/", import.meta.url);
    for (const file of (await readdir(migrations)).filter((name) => name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(file, migrations), "utf8"));
      await db.query("insert into schema_migrations (id) values ($1)", [file]);
    }
    const vec = `[${Array.from({ length: 1536 }, () => "0.1").join(",")}]`;
    await db.exec(`
      insert into life_events (id, occurred_at, type, title, summary, body, sensitivity, metadata, archived_at) values
        ('ev_a', '2026-03-04T05:06:07Z', 'decision', '서울로 이사하기로 결정', '요약 첫 줄', 'Body A', 'personal', '{"project":"Home"}', null),
        ('ev_b', '2026-03-10T00:00:00Z', 'decision', 'Move decision v2', null, 'Body B', 'personal', '{"project":"Home"}', null),
        ('ev_old', '2025-12-31T23:30:00Z', 'note', 'Archived note', null, null, 'confidential', '{}', '2026-01-01T00:00:00Z'),
        ('ev_legal', '2026-02-01T00:00:00Z', 'legal', 'Court case', 'legal summary', 'legal body', 'legal_sensitive', '{}', null),
        ('ev/../odd id', '2026-02-02T00:00:00Z', 'note', 'Odd id', null, null, 'public', '{}', null);
      insert into life_sources (id, event_id, kind, source_uri, sha256) values
        ('src_a', 'ev_a', 'file', 'blob:personal', '${personalSha}'),
        ('src_c', 'ev_a', 'file', 'blob:corrupt', '${corruptSha}'),
        ('src_legal', 'ev_legal', 'file', 'blob:legal', '${legalSha}'),
        ('src_b', 'ev_b', 'url', 'https://example.com', null);
      insert into life_edges (id, from_id, to_id, relation) values
        ('edge_sup', 'ev_b', 'ev_a', 'supersedes'),
        ('edge_legal', 'ev_a', 'ev_legal', 'relates_to');
      insert into life_entities (id, type, name) values
        ('ent_home', 'project', 'Home'), ('ent_court', 'organization', 'Court'), ('ent_lonely', 'concept', 'Unlinked'),
        ('ent_home2', 'project', 'Home dup');
      insert into life_entity_aliases (id, entity_id, alias) values ('al_home', 'ent_home', '집'), ('al_court', 'ent_court', 'Tribunal');
      insert into life_entity_merges (from_entity_id, into_entity_id, created_by) values ('ent_home2', 'ent_home', 'test');
      insert into life_event_entities (event_id, entity_id, relation) values
        ('ev_a', 'ent_home', 'part_of'), ('ev_b', 'ent_home', 'part_of'), ('ev_legal', 'ent_court', 'mentions');
      insert into life_external_refs (id, hermes_object_type, hermes_object_id, system, external_id) values
        ('ref_a', 'event', 'ev_a', 'linear', 'L-1'), ('ref_legal', 'event', 'ev_legal', 'linear', 'L-2');
      insert into life_core_memory (id, slot, content, created_by_profile) values ('core_1', 'identity', 'I live in 서울.', 'cli');
      insert into life_project_snapshots (id, project_key, title, summary, status, metadata) values
        ('snap_1', 'home', 'Home', 'Moving', 'active', '{"project":"Home"}');
      insert into life_blobs (sha256, storage_key, byte_size, mime_type) values
        ('${personalSha}', 'k1', ${personalBytes.byteLength}, 'text/plain'),
        ('${legalSha}', 'k2', ${legalBytes.byteLength}, 'text/plain'),
        ('${corruptSha}', 'k3', ${corruptBytes.byteLength}, 'text/plain');
      insert into life_blob_texts (id, sha256, extractor, status, text, char_count) values
        ('btx_p', '${personalSha}', 'utf8', 'ok', 'personal blob bytes', 19),
        ('btx_l', '${legalSha}', 'utf8', 'ok', 'legal blob bytes', 16);
      insert into life_embeddings (id, hermes_object_type, hermes_object_id, embedding_model, embedding, content_hash, sensitivity, chunk_index, chunk_count) values
        ('emb_a', 'event', 'ev_a', 'm', '${vec}', 'h', 'personal', 0, 1),
        ('emb_l', 'event', 'ev_legal', 'm', '${vec}', 'h', 'legal_sensitive', 0, 1),
        ('emb_bp', 'blob_text', '${personalSha}', 'm', '${vec}', 'h', 'personal', 0, 1),
        ('emb_bl', 'blob_text', '${legalSha}', 'm', '${vec}', 'h', 'legal_sensitive', 0, 1);
      insert into life_audit_log (id, profile, action, target_type, target_id) values
        ('aud_a', 'x', 'event.edit', 'event', 'ev_a'), ('aud_l', 'x', 'event.edit', 'event', 'ev_legal'), ('aud_n', 'x', 'archive.export', 'archive', null);
      insert into life_recall_hits (id, query, event_id, match_kind, score) values
        ('hit_a', 'q', 'ev_a', 'keyword', 1), ('hit_l', 'q', 'ev_legal', 'keyword', 1);
      insert into life_eval_queries (id, kind, query, expected_event_id, source) values
        ('evq_a', 'golden', 'q a', 'ev_a', 'test'), ('evq_l', 'golden', 'q l', 'ev_legal', 'test');
      insert into life_eval_runs (id, kind, transport, k, query_count) values ('run_1', 'golden', 'direct', 5, 2);
      insert into life_eval_results (id, run_id, query_id, rank, top_ids) values
        ('res_a', 'run_1', 'evq_a', 1, '[]'), ('res_l', 'run_1', 'evq_l', 1, '[]');
      set role hermes_runtime;
    `);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await db.close();
    await rm(dir, { recursive: true, force: true });
    await rm(storeDir, { recursive: true, force: true });
  });

  async function jsonl(root: string, table: string): Promise<Row[]> {
    const text = await readFile(path.join(root, "jsonl", `${table}.jsonl`), "utf8");
    return text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as Row);
  }

  it("writes a JSONL + Markdown export without legal_sensitive, with matching manifest hashes and 0600 files", async () => {
    const out = path.join(dir, "filtered");
    const manifest = await runExport(
      out,
      { format: "both", excludeSensitivity: ["legal_sensitive"], includeEmbeddings: true, includeTelemetry: true },
      { store, withBlobs: true, snapshot, now: () => new Date("2026-12-11T00:00:00Z") }
    );
    expect(manifest.formatVersion).toBe(1);
    expect(manifest.schemaMigration).toMatch(/^00\d\d_.*\.sql$/);
    expect(manifest.options).toMatchObject({ excludeSensitivity: ["legal_sensitive"], withBlobs: true });

    // Manifest rows and sha256 match the files byte for byte.
    for (const [table, digest] of Object.entries(manifest.tables)) {
      const content = await readFile(path.join(out, "jsonl", `${table}.jsonl`));
      expect(createHash("sha256").update(content).digest("hex"), table).toBe(digest.sha256);
      expect(content.toString("utf8").split("\n").filter(Boolean).length, table).toBe(digest.rows);
      expect((await stat(path.join(out, "jsonl", `${table}.jsonl`))).mode & 0o777, table).toBe(0o600);
    }
    expect((await stat(out)).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(out, "jsonl"))).mode & 0o777).toBe(0o700);
    expect((await stat(path.join(out, "manifest.json"))).mode & 0o777).toBe(0o600);

    // No table carries a trace of the legal event, its blob or its entity.
    const ids = async (table: string, key = "id") => (await jsonl(out, table)).map((row) => row[key]).sort();
    expect(await ids("life_events")).toEqual(["ev/../odd id", "ev_a", "ev_b", "ev_old"]);
    expect(await ids("life_sources")).toEqual(["src_a", "src_b", "src_c"]);
    expect(await ids("life_edges")).toEqual(["edge_sup"]);
    expect(await ids("life_entities")).toEqual(["ent_home", "ent_home2", "ent_lonely"]);
    expect(await ids("life_entity_aliases")).toEqual(["al_home"]);
    expect(await ids("life_entity_merges", "from_entity_id")).toEqual(["ent_home2"]);
    expect((await jsonl(out, "life_event_entities")).map((row) => row.event_id).sort()).toEqual(["ev_a", "ev_b"]);
    expect(await ids("life_external_refs")).toEqual(["ref_a"]);
    expect(await ids("life_blobs", "sha256")).toEqual([corruptSha, personalSha].sort());
    expect(await ids("life_blob_texts")).toEqual(["btx_p"]);
    expect(await ids("life_embeddings")).toEqual(["emb_a", "emb_bp"]);
    expect(await ids("life_audit_log")).toEqual(["aud_a", "aud_n"]);
    expect(await ids("life_recall_hits")).toEqual(["hit_a"]);
    expect(await ids("life_eval_queries")).toEqual(["evq_a"]);
    expect(await ids("life_eval_results")).toEqual(["res_a"]);
    expect(await ids("life_eval_runs")).toEqual(["run_1"]);
    expect(await ids("life_core_memory")).toEqual(["core_1"]);
    expect(await ids("life_project_snapshots")).toEqual(["snap_1"]);
    const raw = (await Promise.all(Object.keys(manifest.tables).map((table) => readFile(path.join(out, "jsonl", `${table}.jsonl`), "utf8")))).join("");
    expect(raw).not.toContain("legal");
    expect(raw).not.toContain("search_vector");

    // Archived rows are included; timestamps keep their precision; vectors are text.
    const events = await jsonl(out, "life_events");
    expect(events.find((row) => row.id === "ev_old")).toMatchObject({ archived_at: expect.stringMatching(/^2026-01-01T00:00:00/) });
    expect(events[0]).not.toHaveProperty("search_vector");
    expect(events[0]).not.toHaveProperty("content_hash");
    expect(String((await jsonl(out, "life_embeddings"))[0]!.embedding)).toMatch(/^\[0\.1,/);

    // Markdown: front matter, Korean title in the index, sanitised file names, private modes.
    const markdownA = await readFile(path.join(out, "markdown", "events", "2026", "03", "ev_a.md"), "utf8");
    expect(markdownA).toMatch(/^---\nid: "ev_a"\ntype: "decision"\noccurredAt: "2026-03-04T05:06:07/);
    expect(markdownA).toContain('project: "Home"');
    expect(markdownA).toContain('supersededBy: ["ev_b"]');
    expect(markdownA).toContain('"name":"Home"');
    expect(markdownA).toContain(`"sha256":"${personalSha}"`);
    expect(markdownA).toContain("# 서울로 이사하기로 결정");
    expect(markdownA).toContain("> 요약 첫 줄");
    expect(markdownA).not.toContain("ev_legal");
    expect((await stat(path.join(out, "markdown", "events", "2026", "03", "ev_a.md"))).mode & 0o777).toBe(0o600);
    expect((await stat(path.join(out, "markdown", "events", "2026", "03"))).mode & 0o777).toBe(0o700);
    const markdownB = await readFile(path.join(out, "markdown", "events", "2026", "03", "ev_b.md"), "utf8");
    expect(markdownB).toContain('supersedes: ["ev_a"]');
    const index = await readFile(path.join(out, "markdown", "index.md"), "utf8");
    expect(index).toContain("[서울로 이사하기로 결정](events/2026/03/ev_a.md)");
    expect(index).toContain("(archived)");
    expect(index.indexOf("ev_b.md")).toBeLessThan(index.indexOf("ev_a.md"));
    expect(index).not.toContain("Court case");
    const oddFiles = await readdir(path.join(out, "markdown", "events", "2026", "02"));
    expect(oddFiles).toHaveLength(1);
    expect(oddFiles[0]).toMatch(/^ev____odd_id_[0-9a-f]{12}\.md$/);
    expect(await readFile(path.join(out, "markdown", "entities.md"), "utf8")).toContain("merged into `ent_home`");
    expect(await readFile(path.join(out, "markdown", "core-memory.md"), "utf8")).toContain("I live in 서울.");
    expect(manifest.markdown).toEqual({ events: 4, entities: 3 });

    // Blobs: exactly the filtered set; the tampered object is reported, not copied.
    expect((await readdir(path.join(out, "blobs"))).sort()).toEqual([personalSha]);
    expect(manifest.blobs).toEqual({ count: 2, copied: 1, bytes: personalBytes.byteLength });
    expect(manifest.blobProblems).toEqual([{ sha256: corruptSha, problem: "integrity_failed" }]);
    const verified = await verifyExport(out);
    expect(verified.ok).toBe(false);
    expect(verified.problems).toEqual([`blob ${corruptSha}: integrity_failed at export time`]);
  });

  it("downloads blob bytes only after the snapshot transaction has finished", async () => {
    let inSnapshot = false;
    const callsInSnapshot: string[] = [];
    let calls = 0;
    const watched: BlobStore = {
      kind: store.kind,
      put: (...args) => store.put(...args),
      get: async (key) => {
        calls += 1;
        if (inSnapshot) callsInSnapshot.push(`get ${key}`);
        return store.get(key);
      },
      exists: async (key) => {
        if (inSnapshot) callsInSnapshot.push(`exists ${key}`);
        return store.exists(key);
      }
    };
    const trackingSnapshot = <T>(fn: (q: Queryable) => Promise<T>): Promise<T> =>
      snapshot(async (q) => {
        inSnapshot = true;
        try {
          return await fn(q);
        } finally {
          inSnapshot = false;
        }
      });
    const out = path.join(dir, "blobs-after-snapshot");
    const manifest = await runExport(out, { format: "jsonl", excludeSensitivity: ["legal_sensitive"] }, { store: watched, withBlobs: true, snapshot: trackingSnapshot });
    expect(callsInSnapshot).toEqual([]);
    expect(calls).toBe(2);
    expect(manifest.blobs).toEqual({ count: 2, copied: 1, bytes: personalBytes.byteLength });
  });

  it("exports everything by default and verify passes; a tampered file fails verification", async () => {
    const out = path.join(dir, "full");
    const manifest = await runExport(out, { format: "jsonl" }, { snapshot });
    expect(manifest.markdown).toBeUndefined();
    expect(Object.keys(manifest.tables)).toEqual([...exportTables]);
    expect(manifest.tables.life_events!.rows).toBe(5);
    expect(manifest.tables.life_edges!.rows).toBe(2);
    expect((await jsonl(out, "life_blobs")).length).toBe(3);
    expect(await verifyExport(out)).toMatchObject({ ok: true, problems: [], tables: exportTables.length });
    await writeFile(path.join(out, "jsonl", "life_edges.jsonl"), "{}\n");
    const tampered = await verifyExport(out);
    expect(tampered.ok).toBe(false);
    expect(tampered.problems).toEqual(["life_edges: 1 rows, manifest says 2", "life_edges: sha256 mismatch"]);
  });

  it("pages through more rows than one page without losing or repeating any", async () => {
    const seen: string[] = [];
    for await (const row of exportRows(pool, "life_events", { excludeSensitivity: [] }, 2)) seen.push(String(row.id));
    expect(seen).toEqual(["ev/../odd id", "ev_a", "ev_b", "ev_legal", "ev_old"]);
    const since: string[] = [];
    for await (const row of exportRows(pool, "life_events", { excludeSensitivity: ["legal_sensitive"], since: "2000-01-01T00:00:00Z" }, 2)) {
      since.push(String(row.id));
    }
    expect(since).toHaveLength(4);
  });
});
