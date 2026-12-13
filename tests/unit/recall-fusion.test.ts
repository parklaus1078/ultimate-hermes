import { describe, expect, it } from "vitest";
import { matchKindFor, reciprocalRankFusion, RRF_K } from "../../src/remote/recallFusion.js";

describe("reciprocal rank fusion", () => {
  it("sums 1/(k + rank) across lists and records ranks", () => {
    const fused = reciprocalRankFusion([
      { name: "fts", ids: ["a", "b", "c"] },
      { name: "trigram", ids: ["b", "d"] },
      { name: "semantic", ids: ["d", "b"] }
    ]);
    expect(RRF_K).toBe(60);
    expect(fused.map((item) => item.id)).toEqual(["b", "d", "a", "c"]);
    const b = fused[0]!;
    expect(b.score).toBeCloseTo(1 / 62 + 1 / 61 + 1 / 62, 12);
    expect(b.matchedBy).toEqual(["fts", "trigram", "semantic"]);
    expect(b.ranks).toEqual({ fts: 2, trigram: 1, semantic: 2 });
  });

  it("is not swayed by raw score scales, only by ranks", () => {
    // A single first place in one list loses to second places in two lists.
    const fused = reciprocalRankFusion([
      { name: "fts", ids: ["solo", "both"] },
      { name: "semantic", ids: ["other", "both"] }
    ]);
    expect(fused[0]!.id).toBe("both");
  });

  it("breaks ties by best rank, then by first appearance, and ignores duplicates within a list", () => {
    const fused = reciprocalRankFusion([
      { name: "fts", ids: ["x", "x", "y"] },
      { name: "trigram", ids: ["z"] }
    ]);
    expect(fused.map((item) => item.id)).toEqual(["x", "z", "y"]);
    expect(fused[0]!.score).toBeCloseTo(1 / 61, 12);
  });

  it("honours a custom k and handles empty input", () => {
    expect(reciprocalRankFusion([])).toEqual([]);
    expect(reciprocalRankFusion([{ name: "fts", ids: ["a"] }], 1)[0]!.score).toBe(0.5);
  });

  it("maps matched lists to the existing matchKind union", () => {
    expect(matchKindFor(["fts"])).toBe("keyword");
    expect(matchKindFor(["fts", "trigram"])).toBe("keyword");
    expect(matchKindFor(["trigram"])).toBe("fuzzy");
    expect(matchKindFor(["substring"])).toBe("fuzzy");
    expect(matchKindFor(["semantic"])).toBe("semantic");
    expect(matchKindFor(["fts", "semantic"])).toBe("keyword+semantic");
    expect(matchKindFor(["substring", "semantic"])).toBe("fuzzy+semantic");
  });
});
