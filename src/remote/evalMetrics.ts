// Pure retrieval-quality metrics for the recall evaluation harness (improvement 10).
// Ranks are 1-based; `null` means "expected item not in the returned list".

export function rankOf(expectedIds: string | readonly string[], rankedIds: readonly string[]): number | null {
  const expected = new Set(typeof expectedIds === "string" ? [expectedIds] : expectedIds);
  const index = rankedIds.findIndex((id) => expected.has(id));
  return index === -1 ? null : index + 1;
}

/** Fraction of queries whose expected item is ranked within the top k. */
export function recallAtK(ranks: ReadonlyArray<number | null>, k: number): number {
  if (ranks.length === 0) return 0;
  return ranks.filter((rank) => rank !== null && rank <= k).length / ranks.length;
}

/** Mean of 1/rank over all queries (a miss contributes 0). */
export function meanReciprocalRank(ranks: ReadonlyArray<number | null>): number {
  if (ranks.length === 0) return 0;
  return ranks.reduce<number>((sum, rank) => sum + (rank && rank > 0 ? 1 / rank : 0), 0) / ranks.length;
}

/**
 * Graded relevance (in ranked order): share of the first k results graded >= threshold. When fewer
 * than k results were returned the denominator is the number returned; an empty list scores 0.
 */
export function precisionAtK(grades: readonly number[], k: number, threshold = 1): number {
  const top = grades.slice(0, Math.max(0, k));
  if (top.length === 0) return 0;
  return top.filter((grade) => grade >= threshold).length / top.length;
}

function dcg(grades: readonly number[]): number {
  return grades.reduce((sum, grade, index) => sum + (2 ** grade - 1) / Math.log2(index + 2), 0);
}

/** Normalised discounted cumulative gain over the first k graded results (ideal = same grades sorted). */
export function ndcgAtK(grades: readonly number[], k: number): number {
  const actual = dcg(grades.slice(0, k));
  const ideal = dcg([...grades].sort((a, b) => b - a).slice(0, k));
  return ideal === 0 ? 0 : actual / ideal;
}

export type RealGradeTask = {
  queryId: string;
  /** Results that were shown to the grader, with their true 1-based rank in the recall response. */
  results: ReadonlyArray<{ eventId: string; rank: number }>;
};

export type GradeSubmission = {
  query_id: string;
  grades: ReadonlyArray<{ event_id: string; grade: number }>;
};

export type AlignedRealGrades = {
  queryId: string;
  /** Event ids in recall order (from the task, never from the grader). */
  topIds: string[];
  grades: Array<{ event_id: string; rank: number; grade: number }>;
  /** Grade vector in recall order, used for precision@k / nDCG@k. */
  vector: number[];
  /** Task results the grader left out (scored 0). */
  missing: number;
  /** Graded event ids that were not among the task's results (ignored). */
  unknown: number;
};

/**
 * Rebuilds each query's grade vector from the grading tasks rather than trusting the grader's
 * output order: grades are matched by event_id, results the grader skipped score 0, unknown or
 * duplicate event_ids are ignored, and a query_id graded twice keeps its first occurrence.
 * Results removed from the task (e.g. legal_sensitive) are not part of the vector; their true
 * ranks stay visible through `rank`.
 */
export function alignRealGrades(
  tasks: readonly RealGradeTask[],
  submissions: readonly GradeSubmission[]
): { aligned: AlignedRealGrades[]; duplicates: number; unmatched: number; ungraded: number } {
  const taskById = new Map<string, RealGradeTask>();
  for (const task of tasks) if (!taskById.has(task.queryId)) taskById.set(task.queryId, task);
  const seen = new Set<string>();
  const aligned: AlignedRealGrades[] = [];
  let duplicates = 0;
  let unmatched = 0;
  for (const submission of submissions) {
    if (seen.has(submission.query_id)) {
      duplicates += 1;
      continue;
    }
    seen.add(submission.query_id);
    const task = taskById.get(submission.query_id);
    if (!task) {
      unmatched += 1;
      continue;
    }
    const byEvent = new Map<string, number>();
    for (const grade of submission.grades) if (!byEvent.has(grade.event_id)) byEvent.set(grade.event_id, grade.grade);
    const ordered = [...task.results].sort((a, b) => a.rank - b.rank);
    const taskIds = new Set(ordered.map((result) => result.eventId));
    const grades = ordered.map((result) => ({ event_id: result.eventId, rank: result.rank, grade: byEvent.get(result.eventId) ?? 0 }));
    aligned.push({
      queryId: task.queryId,
      topIds: ordered.map((result) => result.eventId),
      grades,
      vector: grades.map((grade) => grade.grade),
      missing: ordered.filter((result) => !byEvent.has(result.eventId)).length,
      unknown: [...byEvent.keys()].filter((id) => !taskIds.has(id)).length
    });
  }
  const ungraded = [...taskById.keys()].filter((id) => !seen.has(id)).length;
  return { aligned, duplicates, unmatched, ungraded };
}

export type GoldenSummary = {
  n: number;
  found: number;
  mrr: number;
  recallAt: Record<string, number>;
};

export function summarizeGolden(ranks: ReadonlyArray<number | null>, ks: readonly number[] = [1, 3, 5, 10]): GoldenSummary {
  const recallAt: Record<string, number> = {};
  for (const k of ks) recallAt[String(k)] = round(recallAtK(ranks, k));
  return {
    n: ranks.length,
    found: ranks.filter((rank) => rank !== null).length,
    mrr: round(meanReciprocalRank(ranks)),
    recallAt
  };
}

export function round(value: number, digits = 4): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

const fencePattern = /```(?:json)?\s*\n?([\s\S]*?)```/i;

/**
 * Extracts the JSON payload an agent produced. Accepts raw JSON, a ```json fenced block, or the
 * envelope printed by `claude -p --output-format json` (whose `result` field holds the text).
 * Throws when no JSON can be parsed; the caller validates the shape with zod.
 */
export function extractJsonPayload(text: string): unknown {
  const trimmed = text.trim();
  const parsed = tryParse(trimmed);
  if (parsed.ok) {
    const value = parsed.value;
    if (value && typeof value === "object" && !Array.isArray(value) && "result" in value && typeof (value as { result: unknown }).result === "string") {
      if ((value as { is_error?: unknown }).is_error === true) throw new Error("Agent reported an error instead of a result.");
      return extractJsonPayload((value as { result: string }).result);
    }
    return value;
  }
  const fenced = fencePattern.exec(trimmed);
  if (fenced?.[1] !== undefined) {
    const inner = tryParse(fenced[1].trim());
    if (inner.ok) return inner.value;
  }
  throw new Error("Agent output did not contain a JSON payload.");
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}
