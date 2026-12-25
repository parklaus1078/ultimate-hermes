import { describe, expect, it } from "vitest";
import { z, ZodError } from "zod";
import {
  captureEventShape,
  edgeRelationValues,
  eventTypeValues,
  includeHistoryShape,
  normalizeArgs,
  parseCaptureArgs,
  sensitivityRank,
  sensitivityValues,
  withAliases
} from "../../src/remote/schemas.js";

describe("shared tool schemas", () => {
  it("lists the enums once", () => {
    expect(eventTypeValues).toHaveLength(15);
    expect(eventTypeValues).toContain("checkpoint");
    expect(sensitivityValues.map((value) => sensitivityRank[value])).toEqual([0, 1, 2, 3]);
    expect(edgeRelationValues).toContain("supersedes");
    expect(edgeRelationValues).toContain("relates_to");
  });

  it("declares every alias as an optional twin without the default", () => {
    const shape = withAliases({ kind: z.enum(["a", "b"]).default("a").describe("Kind.") }, { kind: "kind_alias" });
    expect(shape.kind_alias!.description).toBe("Alias of kind");
    // The MCP shape leaves the canonical default to the handler's schema, so a value sent under
    // the alias is not shadowed by a default the SDK filled in.
    expect(z.object(shape).parse({})).toEqual({});
    expect(shape.kind!.description).toBe("Kind.");
    expect(normalizeArgs(z.object(shape).parse({ kind_alias: "b" }), { kind: "kind_alias" })).toEqual({ kind: "b" });
    expect(Object.keys(captureEventShape)).toEqual(expect.arrayContaining(["relates_to", "relatesTo", "supersedes", "occurred_at", "session_id", "created_by_profile", "source_kind"]));
    expect(Object.keys(includeHistoryShape)).toEqual(["include_history", "includeHistory"]);
  });

  it("folds aliases into canonical keys; the canonical key wins", () => {
    expect(normalizeArgs({ relatesTo: [1], other: 2 }, { relates_to: "relatesTo" })).toEqual({ relates_to: [1], other: 2 });
    expect(normalizeArgs({ relates_to: [1], relatesTo: [2] }, { relates_to: "relatesTo" })).toEqual({ relates_to: [1] });
    expect(normalizeArgs(null, { relates_to: "relatesTo" })).toEqual({});
  });

  it("parses capture arguments strictly", () => {
    const parsed = parseCaptureArgs({
      title: "  Decision  ",
      type: " Decision ",
      relatesTo: [{ id: "life_evt_a" }],
      occurred_at: "2026-12-01T09:00:00+09:00",
      session_id: "s1"
    });
    expect(parsed).toMatchObject({
      title: "Decision",
      type: "decision",
      sensitivity: "personal",
      confidence: "agent_inferred",
      relates_to: [{ id: "life_evt_a", relation: "relates_to" }],
      occurredAt: "2026-12-01T09:00:00+09:00",
      sessionId: "s1"
    });
    expect(parsed).not.toHaveProperty("relatesTo");
    expect(() => parseCaptureArgs({ title: "x", type: "unknown" })).toThrow(ZodError);
    expect(() => parseCaptureArgs({ title: "x", relates_to: [{ id: "a", relation: "likes" }] })).toThrow(ZodError);
    expect(() => parseCaptureArgs({ title: "x", relates_to: Array.from({ length: 21 }, (_, index) => ({ id: `e${index}` })) })).toThrow(ZodError);
    expect(() => parseCaptureArgs({ title: "   " })).toThrow(ZodError);
    expect(() => parseCaptureArgs({ title: "x", supersedes: "" })).toThrow(ZodError);
  });
});
