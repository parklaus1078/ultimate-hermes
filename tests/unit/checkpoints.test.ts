import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn(),
  log: [] as string[],
  client: null as unknown
}));

vi.mock("../../src/db/client.js", () => ({
  query: (...args: unknown[]) => {
    mocks.log.push("pool");
    return mocks.query(...args);
  },
  withTransaction: async (fn: (client: unknown) => Promise<unknown>) => {
    const client = { query: mocks.transactionQuery };
    mocks.client = client;
    mocks.log.push("begin");
    try {
      const result = await fn(client);
      mocks.log.push("commit");
      return result;
    } catch (error) {
      mocks.log.push("rollback");
      throw error;
    }
  }
}));

import {
  checkpointFromTranscript,
  extractNextSteps,
  resolveTranscriptPath,
  runCheckpointHook
} from "../../src/cli/commands/life-checkpoint.js";
import { renderCheckpointBody, saveCheckpoint } from "../../src/remote/checkpoints.js";
import { localContext } from "../../src/remote/context.js";
import { ArchiveConflictError, ArchiveNotFoundError } from "../../src/remote/errors.js";
import { LifeArchiveRepository } from "../../src/remote/lifeArchive.js";
import { parseSaveCheckpointArgs } from "../../src/remote/schemas.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };

function eventRow(id: string, overrides: Record<string, unknown> = {}) {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id,
    occurred_at: now,
    type: "checkpoint",
    sensitivity: "personal",
    title: "title",
    summary: null,
    body: null,
    confidence: "agent_inferred",
    created_by_profile: "codex",
    session_id: null,
    platform: "remote_mcp",
    source_kind: "checkpoint",
    metadata: {},
    created_at: now,
    updated_at: now,
    archived_at: null,
    ...overrides
  };
}

const pgError = (code: string, constraint?: string) => Object.assign(new Error(`pg ${code}`), { code, constraint });

/**
 * Transaction stub. sameSession / latest: the checkpoint rows latestCheckpoint returns with and
 * without a session filter; project: the 'project' event latestByType returns; edgeErrors: errors
 * thrown by successive life_edges inserts (undefined = succeed).
 */
function stubTransaction(options: { sameSession?: string; latest?: string; project?: string; edgeErrors?: unknown[] } = {}) {
  const edgeErrors = [...(options.edgeErrors ?? [])];
  mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes("e.type = 'checkpoint'")) {
      const id = params.length === 2 ? options.sameSession : options.latest;
      return { rows: id ? [eventRow(id, { session_id: params[1] ?? "other" })] : [], rowCount: id ? 1 : 0 };
    }
    if (sql.includes("e.type = any($2::text[])")) {
      return { rows: options.project ? [eventRow(options.project, { type: "project" })] : [], rowCount: options.project ? 1 : 0 };
    }
    if (sql.includes("insert into life_events")) {
      return {
        rows: [eventRow(String(params[0]), { sensitivity: params[3], title: params[4], summary: params[5], body: params[6], session_id: params[9], metadata: JSON.parse(String(params[12])) })],
        rowCount: 1
      };
    }
    if (sql.includes("insert into life_entities")) {
      return { rows: [{ id: params[0], type: params[1], name: params[2] }], rowCount: 1 };
    }
    if (sql.includes("insert into life_edges")) {
      const error = edgeErrors.shift();
      if (error) throw error;
      const rows = [];
      for (let index = 0; index < params.length; index += 7) {
        rows.push({ id: params[index], from_id: params[index + 1], to_id: params[index + 2], relation: params[index + 3], created_at: new Date(), metadata: {}, created_by_profile: params[index + 5], created_by: params[index + 6], archived_at: null });
      }
      return { rows, rowCount: rows.length };
    }
    return { rows: [], rowCount: 0 };
  });
}

function insertCalls(fragment: string) {
  return mocks.transactionQuery.mock.calls.filter(([sql]) => String(sql).includes(fragment));
}

function edgeTriples(): Array<[string, string]> {
  const call = insertCalls("insert into life_edges").at(-1);
  if (!call) return [];
  const params = call[1] as unknown[];
  const triples: Array<[string, string]> = [];
  for (let index = 0; index < params.length; index += 7) triples.push([String(params[index + 2]), String(params[index + 3])]);
  return triples;
}

const base = { project: "ultimate-hermes", goal: "Ship P04", state: "Hooks done, docs pending" };

describe.sequential("checkpoints", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    mocks.log.length = 0;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("renders the Markdown body with empty sections omitted and caps it at 20000", () => {
    const body = renderCheckpointBody({ goal: "G", state: "S", decisions: ["d1"], rejected: [], openQuestions: undefined, nextSteps: ["n1", "n2"] });
    expect(body).toBe("## Goal\nG\n\n## State\nS\n\n## Decisions\n- d1\n\n## Next steps\n- n1\n- n2");
    expect(body).not.toContain("Tried and rejected");
    expect(renderCheckpointBody({ goal: "G", state: "S", rejected: ["r (too slow)"], openQuestions: ["q?"] })).toContain("## Tried and rejected\n- r (too slow)\n\n## Open questions\n- q?");
    const long = renderCheckpointBody({ goal: "G", state: "x".repeat(30_000) });
    expect(long.length).toBe(20_000);
    expect(long.endsWith("\n[truncated]")).toBe(true);
  });

  it("supersedes the same session's checkpoint, through captureInTransaction on the transaction client with onDuplicate 'allow'", async () => {
    stubTransaction({ sameSession: "life_evt_same", latest: "life_evt_other", project: "life_evt_project" });
    const spy = vi.spyOn(LifeArchiveRepository.prototype, "captureInTransaction");
    const result = await saveCheckpoint(parseSaveCheckpointArgs({ ...base, session_id: "s1", nextSteps: ["write docs"] }), localContext());

    expect(mocks.log).toEqual(["begin", "commit"]);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(spy).toHaveBeenCalledTimes(1);
    const [db, input] = spy.mock.calls[0]!;
    expect(db).toBe(mocks.client);
    expect(input).toMatchObject({ type: "checkpoint", sourceKind: "checkpoint", confidence: "agent_inferred", onDuplicate: "allow", supersedes: "life_evt_same", sessionId: "s1", project: "ultimate-hermes" });
    expect(input.summary).toBe("Goal: Ship P04 Next: write docs");

    const lookups = insertCalls("e.type = 'checkpoint'");
    expect(lookups[0]![1]).toEqual(["ultimate-hermes", "s1"]);
    expect(String(lookups[0]![0])).toContain("lower(btrim(e.metadata->>'project')) = lower($1)");
    expect(String(lookups[0]![0])).toContain("not exists (select 1 from life_edges s where s.relation = 'supersedes'");
    expect(edgeTriples()).toEqual([["life_evt_project", "part_of"], ["life_evt_same", "supersedes"]]);
    expect(insertCalls("insert into life_sources")).toHaveLength(1);
    expect(result.supersededCheckpointId).toBe("life_evt_same");
    expect(result.previousCheckpointId).toBe("life_evt_same");

    const metadata = JSON.parse(String(insertCalls("insert into life_events")[0]![1]![12]));
    expect(metadata).toMatchObject({
      project: "ultimate-hermes",
      trigger: "mcp",
      checkpoint: { goal: "Ship P04", state: "Hooks done, docs pending", nextSteps: ["write docs"], decisions: [], touched: [] },
      auth: { sub: "local-cli" }
    });
    expect(metadata.redacted).toBeUndefined();
  });

  it("follows the project's previous checkpoint from another session and touches each touched id", async () => {
    stubTransaction({ latest: "life_evt_prev" });
    const result = await saveCheckpoint(
      parseSaveCheckpointArgs({ ...base, sessionId: "s2", touched: ["life_evt_ticket", "life_evt_doc", "life_evt_ticket"] }),
      localContext(),
      { trigger: "cli" }
    );
    expect(edgeTriples()).toEqual([
      ["life_evt_prev", "follows"],
      ["life_evt_ticket", "touches"],
      ["life_evt_doc", "touches"]
    ]);
    expect(insertCalls("insert into life_sources")).toHaveLength(0);
    expect(result.supersededCheckpointId).toBeNull();
    expect(result.previousCheckpointId).toBe("life_evt_prev");
    expect(result.edges.map((edge) => edge.relation)).toEqual(["follows", "touches", "touches"]);
  });

  it("writes a first checkpoint without edges when nothing exists", async () => {
    stubTransaction();
    const result = await saveCheckpoint(parseSaveCheckpointArgs(base));
    expect(insertCalls("insert into life_edges")).toHaveLength(0);
    // Without a session only the project-wide lookup runs.
    expect(insertCalls("e.type = 'checkpoint'").map(([, params]) => params)).toEqual([["ultimate-hermes"]]);
    expect(result.previousCheckpointId).toBeNull();
  });

  it("retries a one-successor conflict exactly once in a second transaction", async () => {
    stubTransaction({ sameSession: "life_evt_same", edgeErrors: [pgError("23505", "life_edges_one_successor_idx")] });
    const result = await saveCheckpoint(parseSaveCheckpointArgs({ ...base, sessionId: "s1" }));
    expect(mocks.log).toEqual(["begin", "rollback", "begin", "commit"]);
    expect(result.supersededCheckpointId).toBe("life_evt_same");
  });

  it("gives up after the second conflict with ArchiveConflictError", async () => {
    const conflict = pgError("23505", "life_edges_one_successor_idx");
    stubTransaction({ sameSession: "life_evt_same", edgeErrors: [conflict, conflict] });
    mocks.query.mockResolvedValue({ rows: [], rowCount: 0 });
    const error = await saveCheckpoint(parseSaveCheckpointArgs({ ...base, sessionId: "s1" })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ArchiveConflictError);
    expect(mocks.log.filter((entry) => entry === "begin")).toHaveLength(2);
  });

  it("maps an unknown touched id to ArchiveNotFoundError and rolls everything back", async () => {
    stubTransaction({ edgeErrors: [pgError("23503")] });
    const error = await saveCheckpoint(parseSaveCheckpointArgs({ ...base, touched: ["life_evt_missing"] })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ArchiveNotFoundError);
    expect(mocks.log).toEqual(["begin", "rollback"]);
  });

  it("keeps the title within 500 characters for the longest project and goal", async () => {
    stubTransaction();
    const { event } = await saveCheckpoint(parseSaveCheckpointArgs({ project: "p".repeat(200), goal: "g".repeat(2_000), state: "s" }));
    expect(event.title.length).toBeLessThanOrEqual(500);
    expect(event.title).toBe(`Checkpoint: ${"p".repeat(200)} - ${"g".repeat(80)}`);
    expect(() => parseSaveCheckpointArgs({ project: "p".repeat(201), goal: "g", state: "s" })).toThrow();
  });

  it("validates arguments, folds aliases and requires remote writes in the tool handler", async () => {
    stubTransaction();
    expect(parseSaveCheckpointArgs({ ...base, open_questions: ["q"], next_steps: ["n"], session_id: "s", created_by_profile: "codex", sensitivity: "Confidential" })).toMatchObject({
      openQuestions: ["q"],
      nextSteps: ["n"],
      sessionId: "s",
      createdByProfile: "codex",
      sensitivity: "confidential"
    });
    expect(() => parseSaveCheckpointArgs({ ...base, nextSteps: Array.from({ length: 31 }, () => "x") })).toThrow();
    expect(() => parseSaveCheckpointArgs({ ...base, sensitivity: "secret" })).toThrow();

    const result = (await remoteTools.save_checkpoint(base, localContext())) as Record<string, unknown>;
    expect(result).toMatchObject({ sourceTable: "life_events", embedding: "disabled", supersededCheckpointId: null, previousCheckpointId: null });

    process.env.HERMES_ALLOW_REMOTE_WRITES = "false";
    await expect(remoteTools.save_checkpoint(base)).rejects.toThrow(/Remote writes are disabled/);
  });

  it("builds a mechanical checkpoint from transcript lines", () => {
    const line = (value: unknown) => JSON.stringify(value);
    const lines = [
      line({ type: "user", isMeta: true, message: { role: "user", content: "<local-command-caveat>ignore</local-command-caveat>" } }),
      line({ type: "user", message: { role: "user", content: "<command-name>/clear</command-name>" } }),
      line({ type: "user", message: { role: "user", content: "Fix the flaky recall test" } }),
      "not json",
      line({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "Looking" }, { type: "tool_use", name: "Bash" }] } }),
      line({ type: "user", message: { role: "user", content: [{ type: "tool_result", content: "ok" }] } }),
      line({
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Fixed the seed.\n- Next: add a regression test\n다음 단계: 문서 업데이트\n1. TODO rerun eval\nNextjs is unrelated\nnothing" }]
        }
      })
    ];
    const checkpoint = checkpointFromTranscript(lines);
    expect(checkpoint.goal).toBe("Fix the flaky recall test");
    expect(checkpoint.state).toContain("Fixed the seed.");
    expect(checkpoint.nextSteps).toEqual(["- Next: add a regression test", "다음 단계: 문서 업데이트", "1. TODO rerun eval"]);
    expect(extractNextSteps("Done.\n다음 단계:\n- 통합 테스트 실행\n- 운영 배포\n\n- not a step\n**Next steps:**\n1. write docs\nafter")).toEqual([
      "통합 테스트 실행",
      "운영 배포",
      "write docs"
    ]);

    const codex = checkpointFromTranscript([
      line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>x</environment_context>" }] } }),
      line({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "codex goal" }] } }),
      line({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "x".repeat(4_000) }] } })
    ]);
    expect(codex.goal).toBe("codex goal");
    expect(codex.state).toHaveLength(3_000);
    expect(codex.redacted).toBe(false);
    expect(checkpointFromTranscript([])).toEqual({ goal: "", state: "", nextSteps: [], redacted: false });
  });

  it("redacts transcript texts before cutting them to length", () => {
    const line = (value: unknown) => JSON.stringify(value);
    const keyBody = Array.from({ length: 70 }, () => "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAABlwAAAAdzc2gtcn").join("\n");
    const pem = `-----BEGIN OPENSSH PRIVATE KEY-----\n${keyBody}\n-----END OPENSSH PRIVATE KEY-----`;
    const goal = `${"g".repeat(495)} sk-ant-api03-FAKEFAKEFAKEFAKE_abc-123`;
    const state = `${"s".repeat(100)}\n${pem}\nNext: rotate the key`;
    expect(state.length).toBeGreaterThan(3_000);
    const checkpoint = checkpointFromTranscript([
      line({ type: "user", message: { role: "user", content: goal } }),
      line({ type: "assistant", message: { role: "assistant", content: state } })
    ]);
    expect(checkpoint.redacted).toBe(true);
    expect(checkpoint.goal).not.toContain("sk-ant");
    expect(checkpoint.state).not.toContain("b3BlbnNzaC1");
    expect(checkpoint.state).not.toContain("BEGIN OPENSSH");
    expect(checkpoint.state).toContain("[REDACTED:pem]");
    expect(checkpoint.nextSteps).toEqual(["Next: rotate the key"]);
  });

  describe("hook path", () => {
    let root: string;
    let home: string;

    beforeEach(async () => {
      root = await mkdtemp(path.join(tmpdir(), "life-hook-"));
      home = path.join(root, "home");
      await mkdir(path.join(home, "project"), { recursive: true });
    });

    afterEach(async () => {
      await rm(root, { recursive: true, force: true });
    });

    const transcript = [
      JSON.stringify({ type: "user", message: { role: "user", content: "Deploy with key sk-proj-AbCdEfGhIjKlMnOpQrStUvWx123456 please" } }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: "Used postgresql://hermes_runtime:pa55-w0rd@db.example.invalid:5432/postgres\nNext: rotate the key" }
      })
    ].join("\n");

    it("redacts a fake key and a DSN password and stores a confidential checkpoint", async () => {
      stubTransaction();
      const file = path.join(home, "project", "session.jsonl");
      await writeFile(file, transcript);
      const log = vi.fn(async () => undefined);
      const outcome = await runCheckpointHook(
        JSON.stringify({ session_id: "cc-1", transcript_path: file, cwd: "/work/ultimate-hermes", hook_event_name: "PreCompact" }),
        { home, log }
      );
      expect(outcome.status).toBe("saved");
      const params = insertCalls("insert into life_events")[0]![1] as unknown[];
      expect(params[3]).toBe("confidential");
      expect(params[9]).toBe("cc-1");
      const stored = JSON.stringify(params);
      expect(stored).not.toContain("sk-proj-AbCd");
      expect(stored).not.toContain("pa55-w0rd");
      expect(stored).toContain("[REDACTED:openai_key]");
      expect(stored).toContain("[REDACTED:db_password]");
      const metadata = JSON.parse(String(params[12]));
      expect(metadata).toMatchObject({ project: "ultimate-hermes", trigger: "PreCompact", redacted: true, checkpoint: { nextSteps: ["Next: rotate the key"] } });
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "checkpoint_saved", trigger: "PreCompact" }));
    });

    it("never opens a transcript outside home or without the .jsonl extension", async () => {
      stubTransaction();
      const outside = path.join(root, "outside.jsonl");
      const notJsonl = path.join(home, "project", "session.txt");
      await writeFile(outside, transcript);
      await writeFile(notJsonl, transcript);
      expect(await resolveTranscriptPath(outside, home)).toEqual({ skipped: "transcript_outside_home" });
      expect(await resolveTranscriptPath(notJsonl, home)).toEqual({ skipped: "transcript_not_jsonl" });
      expect(await resolveTranscriptPath(path.join(home, "missing.jsonl"), home)).toEqual({ skipped: "transcript_not_found" });
      expect(await resolveTranscriptPath(undefined, home)).toEqual({ skipped: "no_transcript_path" });

      const log = vi.fn(async () => undefined);
      for (const file of [outside, notJsonl]) {
        const outcome = await runCheckpointHook(JSON.stringify({ transcript_path: file, cwd: "/work/x", hook_event_name: "SessionEnd" }), { home, log });
        expect(outcome.status).toBe("skipped");
      }
      expect(mocks.log).toEqual([]);
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "transcript_skipped", reason: "transcript_outside_home" }));
    });
  });
});
