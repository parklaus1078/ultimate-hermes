// Reciprocal rank fusion of independently ranked recall candidate lists. Scores from FTS rank,
// trigram similarity and cosine similarity are not comparable; ranks are.

export type RecallListName = "fts" | "trigram" | "substring" | "source_text" | "semantic" | (string & {});

export type RankedList = { name: RecallListName; ids: string[] };

export type FusedCandidate = {
  id: string;
  /** Sum over lists of 1 / (k + rank), rank starting at 1. */
  score: number;
  /** Lists that contained the id, in the order the lists were given. */
  matchedBy: string[];
  /** 1-based rank of the id in each list that contained it. */
  ranks: Record<string, number>;
};

export const RRF_K = 60;

export function reciprocalRankFusion(lists: RankedList[], k: number = RRF_K): FusedCandidate[] {
  const byId = new Map<string, FusedCandidate & { bestRank: number; firstSeen: number }>();
  let seen = 0;
  for (const list of lists) {
    const unique = [...new Set(list.ids)];
    unique.forEach((id, index) => {
      const rank = index + 1;
      let entry = byId.get(id);
      if (!entry) {
        entry = { id, score: 0, matchedBy: [], ranks: {}, bestRank: rank, firstSeen: seen++ };
        byId.set(id, entry);
      }
      entry.score += 1 / (k + rank);
      entry.matchedBy.push(list.name);
      entry.ranks[list.name] = rank;
      entry.bestRank = Math.min(entry.bestRank, rank);
    });
  }
  return [...byId.values()]
    .sort((a, b) => b.score - a.score || a.bestRank - b.bestRank || a.firstSeen - b.firstSeen)
    .map(({ id, score, matchedBy, ranks }) => ({ id, score, matchedBy, ranks }));
}

export type FusedMatchKind = "keyword" | "fuzzy" | "semantic" | "keyword+semantic" | "fuzzy+semantic";

/** Maps the lists that matched to the existing matchKind union. */
export function matchKindFor(matchedBy: string[]): FusedMatchKind {
  const semantic = matchedBy.includes("semantic");
  // source_text (extracted text of attached files) is FTS / substring based: treated like fts.
  const lexical = matchedBy.includes("fts") || matchedBy.includes("source_text")
    ? "keyword"
    : matchedBy.some((name) => name !== "semantic")
      ? "fuzzy"
      : null;
  if (lexical && semantic) return `${lexical}+semantic`;
  if (lexical) return lexical;
  return "semantic";
}
