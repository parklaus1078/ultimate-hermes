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

import { localContext } from "../../src/remote/context.js";
import { ArchiveConflictError, ArchiveNotFoundError, ArchiveValidationError } from "../../src/remote/errors.js";
import { LifeArchiveRepository, mapCaptureError } from "../../src/remote/lifeArchive.js";
import { parseCaptureArgs } from "../../src/remote/schemas.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };

function eventRow(id: string, metadata: Record<string, unknown> = {}) {
  const now = new Date("2026-12-01T00:00:00Z");
  return {
    id,
    occurred_at: now,
    type: "decision",
    sensitivity: "personal",
    title: "title",
    summary: null,
    body: null,
    confidence: "agent_inferred",
    created_by_profile: "codex",
    session_id: null,
    platform: "remote_mcp",
    source_kind: "manual_note",
    metadata,
    created_at: now,
    updated_at: now,
    archived_at: null
  };
}

/** Transaction stub: echoes the inserted event, returns no edge rows unless told otherwise. */
function stubTransaction(options: { failOn?: string; error?: unknown } = {}) {
  mocks.transactionQuery.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (options.failOn && sql.includes(options.failOn)) throw options.error;
    if (sql.includes("insert into life_events")) {
      return { rows: [eventRow(String(params[0]), JSON.parse(String(params[12])))], rowCount: 1 };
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
    return { rows: [], rowCount: 1 };
  });
}

/** Parameters of the (last) life_events insert on the transaction client. */
function insertParams(): unknown[] {
  const call = mocks.transactionQuery.mock.calls.filter(([sql]) => String(sql).includes("insert into life_events")).at(-1);
  return (call?.[1] ?? []) as unknown[];
}

const principal = { subject: "auth0|owner", clientId: "chatgpt", requestId: "req-1", scopes: ["memory:read", "memory:write"] };

describe.sequential("capture with edges and version chains", () => {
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

  it("runs the event insert, edges and the source copy on the transaction client, in order", async () => {
    stubTransaction();
    const repo = new LifeArchiveRepository();
    const spy = vi.spyOn(repo, "captureInTransaction");
    const result = await repo.capture(
      parseCaptureArgs({ title: "v2", relates_to: [{ id: "life_evt_ticket", relation: "touches" }], supersedes: "life_evt_old", createdByProfile: "codex" }),
      { principal }
    );
    expect(spy.mock.calls[0]![0]).toBe(mocks.client);
    expect(mocks.query).not.toHaveBeenCalled();
    expect(mocks.log).toEqual(["begin", "commit"]);

    // First the supersedes target's archive state (an archived event cannot be superseded).
    expect(String(mocks.transactionQuery.mock.calls[0]![0])).toContain("select archived_at, sensitivity from life_events where id = $1");
    expect(mocks.transactionQuery.mock.calls[0]![1]).toEqual(["life_evt_old"]);
    const calls = mocks.transactionQuery.mock.calls.slice(1);
    const sql = calls.map(([text]) => String(text));
    expect(sql[0]).toContain("insert into life_events");
    expect(sql[1]).toContain("insert into life_edges");
    expect(sql[2]).toContain("insert into life_sources");
    expect(sql[2]).toContain("'life_src_' || replace(gen_random_uuid()::text, '-', '')");
    expect(sql[2]).toContain("metadata || jsonb_build_object('copiedFrom', id)");
    expect(sql[2]).toContain("where event_id = $2");
    expect(sql[2]).toContain("o.archived_at is null");
    const eventId = String(calls[0]![1]![0]);
    expect(calls[2]![1]).toEqual([eventId, "life_evt_old"]);

    const edgeParams = calls[1]![1] as unknown[];
    expect(edgeParams.slice(1, 4)).toEqual([eventId, "life_evt_ticket", "touches"]);
    expect(edgeParams.slice(8, 11)).toEqual([eventId, "life_evt_old", "supersedes"]);
    expect(edgeParams[5]).toBe("codex");
    expect(edgeParams[6]).toBe("auth0|owner");
    expect(result.edges.map((edge) => edge.relation)).toEqual(["touches", "supersedes"]);
  });

  it("does not copy sources without supersedes", async () => {
    stubTransaction();
    await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "plain" }));
    // Without supersedes the windowed content-hash check (lock + lookup) runs before the insert.
    const sql = mocks.transactionQuery.mock.calls.map(([text]) => String(text));
    expect(sql).toHaveLength(3);
    expect(sql[0]).toContain("pg_advisory_xact_lock");
    expect(sql[1]).toContain("e.content_hash = public.life_event_content_hash($1, $2, $3, $4)");
    expect(sql[2]).toContain("insert into life_events");
  });

  it("stamps metadata.auth from the principal and never from the arguments", async () => {
    stubTransaction();
    await new LifeArchiveRepository().capture(
      parseCaptureArgs({ title: "x", project: " hermes ", metadata: { auth: { sub: "forged" }, keep: 1 } }),
      { principal }
    );
    const metadata = JSON.parse(String(insertParams()[12]));
    expect(metadata).toEqual({ keep: 1, project: "hermes", auth: { sub: "auth0|owner", clientId: "chatgpt", requestId: "req-1" } });

    mocks.transactionQuery.mockClear();
    await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "x", metadata: { auth: { sub: "forged" } } }));
    expect(JSON.parse(String(insertParams()[12]))).toEqual({});

    mocks.transactionQuery.mockClear();
    await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "x" }), localContext());
    expect(JSON.parse(String(insertParams()[12])).auth).toEqual({ sub: "local-cli", clientId: null, requestId: null });
  });

  it("maps a second supersede to ArchiveConflictError naming the head, after the rollback", async () => {
    stubTransaction({
      failOn: "insert into life_edges",
      error: Object.assign(new Error("duplicate key value violates unique constraint"), { code: "23505", constraint: "life_edges_one_successor_idx" })
    });
    mocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes("select from_id from life_edges")) return { rows: [{ from_id: "life_evt_v2" }], rowCount: 1 };
      if (sql.includes("with recursive walk")) {
        return {
          rows: [
            { start_id: "life_evt_v1", id: "life_evt_v1", pos: 0, is_head: false },
            { start_id: "life_evt_v1", id: "life_evt_v2", pos: 1, is_head: false },
            { start_id: "life_evt_v1", id: "life_evt_v3", pos: 2, is_head: true }
          ],
          rowCount: 3
        };
      }
      return { rows: [], rowCount: 0 };
    });
    const error = await new LifeArchiveRepository().capture(parseCaptureArgs({ title: "v2b", supersedes: "life_evt_v1" })).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ArchiveConflictError);
    expect((error as Error).message).toBe("Event life_evt_v1 was already superseded by life_evt_v2. Supersede the current head life_evt_v3 instead.");
    expect(mocks.log.indexOf("rollback")).toBeGreaterThan(-1);
    expect(mocks.log.indexOf("rollback")).toBeLessThan(mocks.log.indexOf("pool"));
    expect(mocks.transactionQuery.mock.calls.some(([sql]) => String(sql).includes("insert into life_sources"))).toBe(false);
  });

  it("maps foreign key and check violations", async () => {
    const input = parseCaptureArgs({ title: "x", relates_to: [{ id: "missing" }] });
    expect(await mapCaptureError(Object.assign(new Error("fk"), { code: "23503" }), input)).toBeInstanceOf(ArchiveNotFoundError);
    expect(await mapCaptureError(Object.assign(new Error("check"), { code: "23514", constraint: "life_edges_no_self_loop" }), input)).toBeInstanceOf(ArchiveValidationError);
    const other = new Error("boom");
    expect(await mapCaptureError(other, input)).toBe(other);
  });

  it("rejects two different supersedes targets", async () => {
    stubTransaction();
    const error = await new LifeArchiveRepository()
      .capture(parseCaptureArgs({ title: "x", supersedes: "a", relates_to: [{ id: "b", relation: "supersedes" }] }))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ArchiveValidationError);
  });

  it("capture_event validates strictly and returns the edges", async () => {
    stubTransaction();
    await expect(remoteTools.capture_event({ title: "x", type: "not-a-type" })).rejects.toThrow();
    await expect(remoteTools.capture_event({ title: "x", relates_to: [{ id: "a", relation: "likes" }] })).rejects.toThrow();
    const result = (await remoteTools.capture_event({ title: "x", type: "Decision", relatesTo: [{ id: "a" }] }, { principal })) as Record<string, unknown>;
    expect(result.edges).toEqual([expect.objectContaining({ toId: "a", relation: "relates_to", createdBy: "auth0|owner" })]);
    expect(result.embedding).toBe("disabled");
    expect(insertParams()[2]).toBe("decision");
  });
});
