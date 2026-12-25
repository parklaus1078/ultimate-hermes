// `life export` CLI: target directory checks, option parsing, audit row, cron example.
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkExportDir, exportArchive } from "../../src/cli/commands/life-export.js";
import type { ExportManifest, runExport } from "../../src/remote/exporter.js";

const originalEnv = { ...process.env };

function manifestFor(options: Record<string, unknown>, extra: Partial<ExportManifest> = {}): ExportManifest {
  return {
    formatVersion: 1,
    exportedAt: "2026-12-11T00:00:00.000Z",
    schemaMigration: "0015_audit_log.sql",
    options: options as ExportManifest["options"],
    tables: { life_events: { rows: 3, sha256: "a".repeat(64) }, life_sources: { rows: 1, sha256: "b".repeat(64) } },
    ...extra
  };
}

describe.sequential("life export CLI", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "life-export-cli-"));
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.LIFE_ARCHIVE_BLOB_STORE = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a non-empty directory without --force and a path that is a file", async () => {
    await expect(checkExportDir(path.join(dir, "new"), false)).resolves.toBeUndefined();
    await expect(checkExportDir(dir, false)).resolves.toBeUndefined();
    await writeFile(path.join(dir, "old.txt"), "x");
    await expect(checkExportDir(dir, false)).rejects.toThrow(/not empty/);
    await expect(checkExportDir(dir, true)).resolves.toBeUndefined();
    await expect(checkExportDir(path.join(dir, "old.txt"), true)).rejects.toThrow(/not a directory/);
  });

  it("runs the export with the parsed options and writes an archive.export audit row as local-cli", async () => {
    const run = vi.fn(async (_dir: string, input: unknown) => manifestFor(input as Record<string, unknown>)) as unknown as typeof runExport;
    const db = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }) };
    const result = await exportArchive(
      { out: path.join(dir, "out"), format: "JSONL", excludeSensitivity: "legal_sensitive,confidential", includeTelemetry: true, since: "2026-01-01T00:00:00+09:00" },
      { run, db }
    );
    expect(vi.mocked(run).mock.calls[0]![0]).toBe(path.join(dir, "out"));
    expect(vi.mocked(run).mock.calls[0]![1]).toEqual({
      format: "jsonl",
      excludeSensitivity: ["legal_sensitive", "confidential"],
      includeEmbeddings: false,
      includeTelemetry: true,
      since: "2026-01-01T00:00:00+09:00"
    });
    expect(vi.mocked(run).mock.calls[0]![2]).toEqual({ store: null, withBlobs: false });
    expect(result).toMatchObject({ ok: true, tables: { life_events: 3, life_sources: 1 }, auditId: expect.stringMatching(/^life_audit_/) });
    const [text, params] = db.query.mock.calls[0]!;
    expect(text).toContain("insert into life_audit_log");
    expect(params.slice(1, 4)).toEqual(["local-cli", "archive.export", "archive"]);
    expect(JSON.parse(params[6])).toMatchObject({ format: "jsonl", withBlobs: false, force: false });
    expect(JSON.parse(params[7])).toEqual({ tables: { life_events: 3, life_sources: 1 } });
  });

  it("defaults to both formats and everything included; reports blob problems as not ok", async () => {
    const run = vi.fn(async (_dir: string, input: unknown) =>
      manifestFor(input as Record<string, unknown>, {
        blobs: { count: 2, copied: 1, bytes: 10 },
        blobProblems: [{ sha256: "c".repeat(64), problem: "missing" }]
      })
    ) as unknown as typeof runExport;
    const store = { kind: "local" as const, put: vi.fn(), get: vi.fn(), exists: vi.fn() };
    const db = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }) };
    const result = await exportArchive({ out: dir, withBlobs: true }, { run, db, store });
    expect(vi.mocked(run).mock.calls[0]![1]).toEqual({ format: "both", excludeSensitivity: [], includeEmbeddings: false, includeTelemetry: false });
    expect(result.ok).toBe(false);
    expect(JSON.parse(db.query.mock.calls[0]![1][7])).toMatchObject({ blobs: { copied: 1 }, blobProblems: 1 });
  });

  it("rejects missing --out, bad options and --with-blobs without a blob store", async () => {
    const run = vi.fn() as unknown as typeof runExport;
    const db = { query: vi.fn() };
    await expect(exportArchive({}, { run, db })).rejects.toThrow(/--out/);
    await expect(exportArchive({ out: dir, format: "pdf" }, { run, db })).rejects.toThrow();
    await expect(exportArchive({ out: dir, excludeSensitivity: "secret" }, { run, db })).rejects.toThrow();
    await expect(exportArchive({ out: dir, since: "last week" }, { run, db })).rejects.toThrow();
    await expect(exportArchive({ out: dir, withBlobs: true }, { run, db })).rejects.toThrow(/LIFE_ARCHIVE_BLOB_STORE=disabled/);
    expect(run).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
  });

  it("audits a failed run too, then rethrows", async () => {
    const run = vi.fn(async () => {
      throw new TypeError("disk full");
    }) as unknown as typeof runExport;
    const db = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }) };
    await expect(exportArchive({ out: path.join(dir, "out") }, { run, db })).rejects.toThrow("disk full");
    const [text, params] = db.query.mock.calls[0]!;
    expect(text).toContain("insert into life_audit_log");
    expect(params[2]).toBe("archive.export");
    expect(JSON.parse(params[7])).toEqual({ failed: true, error: "TypeError" });
  });

  it("the weekly export cron example uses the wrapper, a new dated directory and verifies it", async () => {
    const crontab = await readFile(new URL("../../examples/cron/life-archive-export.crontab", import.meta.url), "utf8");
    expect(crontab).toContain("LIFE_ARCHIVE_CLI=__HOME__/.hermes/bin/life-archive-cli");
    // verify runs whenever a manifest exists, also after an export that exited 1 for blob problems.
    expect(crontab).toMatch(/^30 3 \* \* 0 .*"\$LIFE_ARCHIVE_CLI" life export --out "\$D" --with-blobs; \[ -f "\$D\/manifest\.json" \] && "\$LIFE_ARCHIVE_CLI" life export verify "\$D"/m);
    expect(crontab).toContain("date +\\%Y-\\%m-\\%d");
    expect(crontab).not.toMatch(/(^|[^-\w/])hermes\s+life\b/m);
    const doc = await readFile(new URL("../../docs/export.md", import.meta.url), "utf8");
    expect(doc).not.toMatch(/(^|[^-\w/])hermes\s+life\b/m);
  });
});
