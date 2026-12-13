/**
 * Korean particle stripping for the lexical recall lists. The 'simple' text search config keeps
 * '마이그레이션을' as one token, so a query '마이그레이션은' matches neither FTS nor the literal
 * substring when the stem appears only in the body. Each query term that ends with a common
 * particle yields its stem (at least two characters), which the substring and source_text lists
 * then match as an additional ilike pattern. Over-stripping a noun that happens to end in a
 * particle syllable only broadens the match; ranking is still fused.
 * Mirrored by hermes_plugins/life_archive/db.py (KOREAN_PARTICLES / particle_stems).
 */
export const KOREAN_PARTICLES = [
  "에서부터", "으로부터", "에게서", "한테서", "에서는", "에게는", "으로는", "이라고", "이라는",
  "에서", "에게", "한테", "으로", "까지", "부터", "처럼", "보다", "마저", "조차", "이나", "이랑", "라고",
  "을", "를", "은", "는", "이", "가", "의", "에", "로", "와", "과", "도", "만", "랑"
] as const;

const HANGUL = /[가-힣]$/u;
const MAX_STEMS = 8;

/** Distinct stems of the query terms that end in a particle (terms without one are skipped). */
export function particleStems(query: string): string[] {
  const stems: string[] = [];
  for (const raw of query.split(/\s+/u)) {
    const term = raw.replace(/[\p{P}\p{S}]+$/u, "");
    if (!HANGUL.test(term)) continue;
    const particle = KOREAN_PARTICLES.find((candidate) => term.endsWith(candidate));
    if (!particle) continue;
    const stem = term.slice(0, term.length - particle.length);
    if ([...stem].length < 2 || stems.includes(stem)) continue;
    stems.push(stem);
    if (stems.length >= MAX_STEMS) break;
  }
  return stems;
}
