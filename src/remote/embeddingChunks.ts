// Pure text preparation for Life Archive event embeddings: the canonical text, its content hash
// and the chunker. Ported exactly to hermes_plugins/life_archive/embeddings.py
// (canonical_embedding_text, chunk_event_text); tests/fixtures/embedding_chunks.json pins both.
// All lengths are UTF-16 code units (JavaScript string indices; Python slices utf-16-le).
import { createHash } from "node:crypto";

export type EmbeddableEvent = {
  title: string;
  type: string;
  summary: string | null;
  body: string | null;
};

/** Canonical text up to which an event is embedded as a single chunk. */
export const SINGLE_CHUNK_MAX_CHARS = 2_000;
/** Body window size and overlap for long events. */
export const CHUNK_WINDOW_CHARS = 1_600;
export const CHUNK_OVERLAP_CHARS = 200;
/** A window is cut at the last separator inside its final CHUNK_CUT_SEARCH_CHARS characters. */
export const CHUNK_CUT_SEARCH_CHARS = 200;
export const CHUNK_SUMMARY_MAX_CHARS = 500;
/** Windows beyond this count are dropped. */
export const MAX_CHUNKS = 16;
/** Bumped whenever canonical text or chunking changes, so stored embeddings are recomputed. */
export const CHUNKING_VERSION = "v2";

const CUT_SEPARATORS = ["\n\n", "\n", ". ", " "] as const;

export function canonicalEmbeddingText(event: EmbeddableEvent): string {
  return [
    `Title: ${event.title}`,
    `Type: ${event.type}`,
    `Summary: ${event.summary ?? ""}`,
    `Body: ${event.body ?? ""}`
  ].join("\n");
}

export function embeddingContentHash(event: EmbeddableEvent): string {
  return createHash("sha256").update(`${CHUNKING_VERSION}\n${canonicalEmbeddingText(event)}`).digest("hex");
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

/** Moves a cut position back by one when it would split a surrogate pair. */
function safeCut(text: string, end: number): number {
  if (end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1))) return end - 1;
  return end;
}

/** Splits a body into overlapping windows, preferring paragraph, line, sentence and word breaks. */
export function bodyWindows(body: string): string[] {
  const windows: string[] = [];
  let start = 0;
  while (start < body.length) {
    let end = Math.min(start + CHUNK_WINDOW_CHARS, body.length);
    if (end < body.length) {
      const regionStart = end - CHUNK_CUT_SEARCH_CHARS;
      const region = body.slice(regionStart, end);
      for (const separator of CUT_SEPARATORS) {
        const index = region.lastIndexOf(separator);
        if (index >= 0) {
          end = regionStart + index + separator.length;
          break;
        }
      }
      end = safeCut(body, end);
    }
    windows.push(body.slice(start, end));
    if (end >= body.length) break;
    start = safeCut(body, Math.max(end - CHUNK_OVERLAP_CHARS, start + 1));
  }
  return windows;
}

export function chunkEventText(event: EmbeddableEvent): { contentHash: string; chunks: string[] } {
  const canonical = canonicalEmbeddingText(event);
  const contentHash = embeddingContentHash(event);
  if (canonical.length <= SINGLE_CHUNK_MAX_CHARS) return { contentHash, chunks: [canonical] };

  const summary = event.summary ?? "";
  const header = [
    `Title: ${event.title}`,
    `Type: ${event.type}`,
    `Summary: ${summary.slice(0, safeCut(summary, CHUNK_SUMMARY_MAX_CHARS))}`
  ].join("\n");
  const windows = bodyWindows(event.body ?? "");
  if (windows.length === 0) windows.push("");
  const kept = windows.slice(0, MAX_CHUNKS);
  const total = kept.length;
  return {
    contentHash,
    chunks: kept.map((window, index) => `${header}\nBody (part ${index + 1}/${total}): ${window}`)
  };
}

/** Windows beyond this count are dropped for plain (blob) texts. */
export const MAX_PLAIN_TEXT_CHUNKS = 64;

/**
 * Chunks an extracted blob text: one chunk `header + "\n" + text` up to SINGLE_CHUNK_MAX_CHARS,
 * otherwise the same body windows as events (at most MAX_PLAIN_TEXT_CHUNKS), each prefixed with
 * the header and "Text (part i/n): ". Node only (the Python plugin does not embed blob texts).
 */
export function chunkPlainText(text: string, header: string): { contentHash: string; chunks: string[] } {
  const contentHash = createHash("sha256").update(`${CHUNKING_VERSION}\nplain\n${header}\n${text}`).digest("hex");
  const single = `${header}\nText: ${text}`;
  if (single.length <= SINGLE_CHUNK_MAX_CHARS) return { contentHash, chunks: [single] };
  const windows = bodyWindows(text).slice(0, MAX_PLAIN_TEXT_CHUNKS);
  const total = windows.length;
  return { contentHash, chunks: windows.map((window, index) => `${header}\nText (part ${index + 1}/${total}): ${window}`) };
}
