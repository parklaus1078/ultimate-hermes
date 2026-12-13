import { describe, expect, it } from "vitest";
import {
  alignRealGrades,
  extractJsonPayload,
  meanReciprocalRank,
  ndcgAtK,
  precisionAtK,
  rankOf,
  recallAtK,
  summarizeGolden
} from "../../src/remote/evalMetrics.js";

describe("evaluation metrics", () => {
  it("finds the 1-based rank of the first expected id", () => {
    expect(rankOf("b", ["a", "b", "c"])).toBe(2);
    expect(rankOf(["x", "c"], ["a", "b", "c"])).toBe(3);
    expect(rankOf("z", ["a"])).toBeNull();
  });

  it("computes recall@k and MRR with misses counted as zero", () => {
    const ranks = [1, 3, null, 10];
    expect(recallAtK(ranks, 1)).toBe(0.25);
    expect(recallAtK(ranks, 3)).toBe(0.5);
    expect(recallAtK(ranks, 10)).toBe(0.75);
    expect(recallAtK([], 5)).toBe(0);
    expect(meanReciprocalRank(ranks)).toBeCloseTo((1 + 1 / 3 + 0 + 0.1) / 4, 10);
    expect(meanReciprocalRank([])).toBe(0);
  });

  it("computes graded precision and nDCG", () => {
    expect(precisionAtK([2, 0, 1, 0, 0], 5)).toBe(0.4);
    // Fewer than k results: the denominator is the number returned; empty lists score 0.
    expect(precisionAtK([2, 0, 1], 5, 2)).toBeCloseTo(1 / 3, 10);
    expect(precisionAtK([], 5)).toBe(0);
    expect(precisionAtK([1, 1, 1, 1, 1, 0], 5)).toBe(1);
    expect(ndcgAtK([2, 1, 0], 5)).toBe(1);
    expect(ndcgAtK([0, 0], 5)).toBe(0);
    const swapped = ndcgAtK([0, 2], 5);
    expect(swapped).toBeGreaterThan(0);
    expect(swapped).toBeLessThan(1);
  });

  it("aligns real grades to the task order, ignoring the grader's order, duplicates and unknown ids", () => {
    const tasks = [
      // e2 (rank 2) was a legal_sensitive result removed from the task.
      { queryId: "q1", results: [{ eventId: "e1", rank: 1 }, { eventId: "e3", rank: 3 }, { eventId: "e4", rank: 4 }] },
      { queryId: "q2", results: [{ eventId: "f1", rank: 1 }] },
      { queryId: "q3", results: [{ eventId: "g1", rank: 1 }] }
    ];
    const result = alignRealGrades(tasks, [
      {
        query_id: "q1",
        grades: [
          { event_id: "e4", grade: 2 },
          { event_id: "bogus", grade: 2 },
          { event_id: "e1", grade: 0 },
          { event_id: "e4", grade: 0 }
        ]
      },
      { query_id: "q1", grades: [{ event_id: "e1", grade: 2 }] },
      { query_id: "unknown-query", grades: [{ event_id: "x", grade: 2 }] },
      { query_id: "q2", grades: [{ event_id: "f1", grade: 1 }] }
    ]);
    expect(result.duplicates).toBe(1);
    expect(result.unmatched).toBe(1);
    expect(result.ungraded).toBe(1);
    expect(result.aligned).toHaveLength(2);
    const q1 = result.aligned[0]!;
    expect(q1.queryId).toBe("q1");
    expect(q1.topIds).toEqual(["e1", "e3", "e4"]);
    expect(q1.vector).toEqual([0, 0, 2]);
    expect(q1.grades).toEqual([
      { event_id: "e1", rank: 1, grade: 0 },
      { event_id: "e3", rank: 3, grade: 0 },
      { event_id: "e4", rank: 4, grade: 2 }
    ]);
    expect(q1.missing).toBe(1);
    expect(q1.unknown).toBe(1);
    expect(precisionAtK(q1.vector, 5)).toBeCloseTo(1 / 3, 10);
    expect(ndcgAtK(q1.vector, 5)).toBeLessThan(1);
    expect(result.aligned[1]!.vector).toEqual([1]);
  });

  it("summarizes a golden run", () => {
    expect(summarizeGolden([1, 2, null, 6])).toEqual({
      n: 4,
      found: 3,
      mrr: 0.4167,
      recallAt: { "1": 0.25, "3": 0.5, "5": 0.5, "10": 0.75 }
    });
  });

  it("extracts JSON from raw text, fences and the claude -p JSON envelope", () => {
    expect(extractJsonPayload('[{"a":1}]')).toEqual([{ a: 1 }]);
    expect(extractJsonPayload('Here you go:\n```json\n[{"a":2}]\n```\n')).toEqual([{ a: 2 }]);
    const envelope = JSON.stringify({ type: "result", is_error: false, result: '```json\n[{"a":3}]\n```' });
    expect(extractJsonPayload(envelope)).toEqual([{ a: 3 }]);
    expect(() => extractJsonPayload(JSON.stringify({ type: "result", is_error: true, result: "boom" }))).toThrow(/error/);
    expect(() => extractJsonPayload("no json here")).toThrow(/JSON payload/);
  });
});
