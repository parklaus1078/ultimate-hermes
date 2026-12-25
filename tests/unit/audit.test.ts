// Audit log helpers: content digesting, recordAudit SQL, withAudit transaction semantics.
import { createHash } from "node:crypto";
import type express from "express";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  transactionQuery: vi.fn(),
  log: [] as string[]
}));

vi.mock("../../src/db/client.js", () => ({
  query: mocks.query,
  withTransaction: async (fn: (client: { query: typeof mocks.transactionQuery }) => Promise<unknown>) => {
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

import { AUDIT_MAX_VERBATIM_CHARS, auditDigest, recordAudit, withAudit } from "../../src/remote/audit.js";

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");

function fakeRes(locals: Record<string, unknown>, requestId: string | null = "req-1"): express.Response {
  return {
    locals,
    getHeader: (name: string) => (name.toLowerCase() === "x-hermes-request-id" ? requestId ?? undefined : undefined)
  } as unknown as express.Response;
}
const fakeReq = { method: "POST", path: "/api/v1/admin/events/e1/archive" } as express.Request;

describe.sequential("audit", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    mocks.query.mockReset();
    mocks.transactionQuery.mockReset();
    mocks.transactionQuery.mockResolvedValue({ rows: [], rowCount: 1 });
    mocks.log.length = 0;
  });

  it("auditDigest replaces long strings and content fields by {chars, sha256}, keeps ids, enums, counts and options", () => {
    const long = "가".repeat(AUDIT_MAX_VERBATIM_CHARS + 1);
    const digested = auditDigest({
      id: "life_evt_0123",
      type: "decision",
      count: 3,
      includeLegal: false,
      fields: ["title", "body"],
      title: "short",
      summary: "s",
      body: "x".repeat(10),
      content: null,
      text: "t",
      note: long,
      nested: { Body: "b", list: [long, "ok"] },
      bytes: new Uint8Array(5),
      when: new Date("2026-12-11T00:00:00Z"),
      skipped: undefined
    }) as Record<string, any>;
    expect(digested).toMatchObject({ id: "life_evt_0123", type: "decision", count: 3, includeLegal: false, fields: ["title", "body"] });
    expect(digested.title).toEqual({ chars: 5, sha256: sha("short") });
    expect(digested.summary).toEqual({ chars: 1, sha256: sha("s") });
    expect(digested.body).toEqual({ chars: 10, sha256: sha("x".repeat(10)) });
    expect(digested.text).toEqual({ chars: 1, sha256: sha("t") });
    expect(digested.content).toBeNull();
    expect(digested.note).toEqual({ chars: AUDIT_MAX_VERBATIM_CHARS + 1, sha256: sha(long) });
    expect(digested.nested.Body).toEqual({ chars: 1, sha256: sha("b") });
    expect(digested.nested.list).toEqual([{ chars: AUDIT_MAX_VERBATIM_CHARS + 1, sha256: sha(long) }, "ok"]);
    expect(digested.bytes).toEqual({ bytes: 5 });
    expect(digested.when).toBe("2026-12-11T00:00:00.000Z");
    expect("skipped" in digested).toBe(false);
    // A 64-character string is kept verbatim; a content field that is an object is digested as JSON.
    expect(auditDigest({ k: "a".repeat(64) })).toEqual({ k: "a".repeat(64) });
    expect(auditDigest({ body: { a: 1 } })).toEqual({ body: { chars: 7, sha256: sha('{"a":1}') } });
    expect(JSON.stringify(auditDigest({ note: "secret\u0000" }))).not.toContain("secret");
  });

  it("recordAudit inserts one row with digested input/output and returns its id", async () => {
    const db = { query: vi.fn().mockResolvedValue({ rows: [], rowCount: 1 }) };
    const id = await recordAudit(db, {
      actor: "auth0|owner",
      action: "archive.export",
      targetType: "archive",
      targetId: null,
      requestId: "req-9",
      input: { format: "jsonl", title: "Private title" },
      output: { rows: 12 }
    });
    expect(id).toMatch(/^life_audit_[0-9a-f]{32}$/);
    const [text, params] = db.query.mock.calls[0]!;
    expect(text).toContain("insert into life_audit_log (id, profile, action, target_type, target_id, request_id, input, output)");
    expect(params.slice(0, 6)).toEqual([id, "auth0|owner", "archive.export", "archive", null, "req-9"]);
    expect(JSON.parse(params[6])).toEqual({ format: "jsonl", title: { chars: 13, sha256: sha("Private title") } });
    expect(params[6]).not.toContain("Private title");
    expect(JSON.parse(params[7])).toEqual({ rows: 12 });
    await expect(recordAudit(db, { actor: "", action: "x" })).rejects.toThrow(/actor/);
  });

  it("withAudit sets both settings, runs the write and writes the audit row on the same client before commit", async () => {
    const res = fakeRes({ hermesClient: { subject: "auth0|owner", keyId: "auth0:key" } });
    const result = await withAudit(fakeReq, res, "event.archive", async (db, audit) => {
      await db.query("update life_events set archived_at = now() where id = $1", ["e1"]);
      audit.set("event", "e1", { reason: "duplicate" }, { archived: true });
      return "done";
    });
    expect(result).toBe("done");
    expect(mocks.query).not.toHaveBeenCalled();
    const statements = mocks.transactionQuery.mock.calls.map((call) => String(call[0]));
    expect(statements[0]).toBe("select set_config('life_archive.actor', $1, true), set_config('life_archive.request_id', $2, true)");
    expect(mocks.transactionQuery.mock.calls[0]![1]).toEqual(["auth0|owner", "req-1"]);
    expect(statements[1]).toContain("update life_events");
    expect(statements[2]).toContain("insert into life_audit_log");
    expect(mocks.transactionQuery.mock.calls[2]![1].slice(1, 6)).toEqual(["auth0|owner", "event.archive", "event", "e1", "req-1"]);
    expect(mocks.log).toEqual(["begin", "commit"]);
  });

  it("falls back to the key id as actor and records the route when fn sets nothing", async () => {
    await withAudit(fakeReq, fakeRes({ hermesClient: { subject: "", keyId: "auth0:key" } }, null), "noop", async () => null);
    expect(mocks.transactionQuery.mock.calls[0]![1]).toEqual(["auth0:key", ""]);
    const params = mocks.transactionQuery.mock.calls[1]![1];
    expect(params[1]).toBe("auth0:key");
    expect(JSON.parse(params[6])).toEqual({ route: "POST /api/v1/admin/events/e1/archive" });
  });

  it("a failed audit insert rejects and nothing commits", async () => {
    mocks.transactionQuery.mockImplementation(async (text: string) => {
      if (text.includes("insert into life_audit_log")) throw new Error("permission denied for table life_audit_log");
      return { rows: [], rowCount: 1 };
    });
    await expect(
      withAudit(fakeReq, fakeRes({ hermesClient: { subject: "auth0|owner" } }), "event.archive", async (db) => {
        await db.query("update life_events set archived_at = now() where id = $1", ["e1"]);
        return "done";
      })
    ).rejects.toThrow(/permission denied/);
    expect(mocks.log).toEqual(["begin", "rollback"]);
  });

  it("a failed write leaves no audit row", async () => {
    await expect(
      withAudit(fakeReq, fakeRes({ hermesClient: { subject: "auth0|owner" } }), "event.archive", async () => {
        throw new Error("write failed");
      })
    ).rejects.toThrow("write failed");
    expect(mocks.transactionQuery.mock.calls.some((call) => String(call[0]).includes("life_audit_log"))).toBe(false);
    expect(mocks.log).toEqual(["begin", "rollback"]);
  });
});
