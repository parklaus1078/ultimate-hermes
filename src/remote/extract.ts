// Text extraction for Life Archive blobs (improvement 9): mime sniffing, utf8 text, PDF text
// layers (unpdf) and optional image OCR through an OpenAI-compatible chat completion endpoint.
// extractTextInline is pure apart from the OCR fetch; PDF parsing runs inside a resource-limited
// worker thread (extractWorker.ts) when called through extractInWorker.
import { loadConfig, type AppConfig } from "../config/env.js";
import { createSecretStore } from "../secrets/index.js";

export type ExtractionStatus = "pending" | "ok" | "empty" | "failed" | "skipped";
export type SkipReason = "legal_sensitive" | "ocr_disabled" | "too_large" | "unsupported";

export type ExtractionResult = {
  extractor: string;
  status: Exclude<ExtractionStatus, "pending">;
  skipReason?: SkipReason;
  text?: string;
  error?: string;
};

export type ExtractInput = {
  bytes: Uint8Array;
  mime: string;
  /** OCR is allowed for this blob (provider enabled and not legal-sensitive, see processPendingExtractions). */
  allowOcr: boolean;
  /** Why OCR is not allowed when allowOcr is false: 'legal_sensitive' or 'ocr_disabled' (default). */
  ocrSkipReason?: "legal_sensitive" | "ocr_disabled";
  maxPages?: number;
  maxChars?: number;
};

/** Images larger than this are never sent to the OCR provider. */
export const OCR_MAX_IMAGE_BYTES = 8 * 1024 * 1024;

export const OCR_PROMPT =
  "Transcribe all visible text verbatim, then add one line starting with 'Description:' describing the image.";

/** Mime types sniffable from magic bytes (binary formats whose declared type must agree). */
export type SniffedMime = "application/pdf" | "image/png" | "image/jpeg" | "image/gif" | "image/webp";

function startsWith(bytes: Uint8Array, signature: number[], offset = 0): boolean {
  if (bytes.length < offset + signature.length) return false;
  return signature.every((value, index) => bytes[offset + index] === value);
}

/** Detects pdf, png, jpeg, gif and webp from magic bytes; null for anything else. */
export function sniffMime(bytes: Uint8Array): SniffedMime | null {
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return "application/pdf"; // %PDF-
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) || startsWith(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])) return "image/gif";
  if (startsWith(bytes, [0x52, 0x49, 0x46, 0x46]) && startsWith(bytes, [0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  return null;
}

/** True for mime types that are read as utf8 text. */
export function isTextMime(mime: string): boolean {
  return mime.startsWith("text/") || mime === "application/json";
}

/** Caps text at maxChars without splitting a surrogate pair. */
export function capText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

function textResult(extractor: string, text: string, maxChars: number): ExtractionResult {
  // NUL is not storable in a Postgres text column.
  const cleaned = capText(text.replaceAll("\u0000", ""), maxChars);
  if (!cleaned.trim()) return { extractor, status: "empty" };
  return { extractor, status: "ok", text: cleaned };
}

/** PDF text layer of the first `maxPages` pages; 'empty' when there is none (e.g. a scan). */
export async function extractPdfText(bytes: Uint8Array, maxPages: number, maxChars: number): Promise<ExtractionResult> {
  const { extractText, getDocumentProxy } = await import("unpdf");
  // unpdf / pdf.js may transfer (detach) the buffer it is given: pass a copy.
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  try {
    const pages = Array.from({ length: Math.min(pdf.numPages, maxPages) }, (_, index) => index + 1);
    const { text } = await extractText(pdf, { pages, mergePages: false });
    return textResult("unpdf", text.join("\n\n"), maxChars);
  } finally {
    await (pdf as unknown as { destroy?: () => Promise<void> }).destroy?.().catch(() => {});
  }
}

export type OcrOptions = {
  url: string;
  model: string;
  timeoutMs: number;
  apiKey: string | null;
  fetchImpl?: typeof fetch;
};

/** OCR API key: HERMES_OCR_API_KEY, else the embedding key (env or secret store). */
export async function resolveOcrApiKey(config: AppConfig = loadConfig()): Promise<string | null> {
  if (process.env.HERMES_OCR_API_KEY) return process.env.HERMES_OCR_API_KEY;
  // The embedding / OpenAI key is reused only for the host it belongs to: an OCR endpoint on a
  // third-party host must have its own HERMES_OCR_API_KEY, never receive the OpenAI secret.
  const hostOf = (url: string) => {
    try {
      return new URL(url).host.toLowerCase();
    } catch {
      return "";
    }
  };
  const ocrHost = hostOf(config.ocrUrl);
  if (!ocrHost) return null;
  const sameAsEmbedding = ocrHost === hostOf(config.embeddingUrl);
  if (sameAsEmbedding && process.env.HERMES_EMBEDDING_API_KEY) return process.env.HERMES_EMBEDDING_API_KEY;
  if ((sameAsEmbedding || ocrHost === "api.openai.com") && process.env.OPENAI_API_KEY) return process.env.OPENAI_API_KEY;
  if (!sameAsEmbedding) return null;
  try {
    return (await createSecretStore().get(config.keychain.embedding.service, config.keychain.embedding.account)) || null;
  } catch {
    return null;
  }
}

/** The response body as text, or null once it exceeds capBytes (the rest is cancelled). */
async function readBodyCapped(response: Response, capBytes: number): Promise<string | null> {
  const declared = Number(response.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > capBytes) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > capBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Image OCR through an OpenAI-compatible chat completion with a data URL. Errors carry the
 * status only (never the response body); a timeout aborts the request.
 */
export async function ocrImage(bytes: Uint8Array, mime: string, options: OcrOptions, maxChars: number): Promise<ExtractionResult> {
  const extractor = `ocr:${options.model}`.slice(0, 100);
  if (bytes.byteLength > OCR_MAX_IMAGE_BYTES) return { extractor, status: "skipped", skipReason: "too_large" };
  if (!options.apiKey) return { extractor, status: "failed", error: "Missing OCR API key." };
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  const dataUrl = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
  let response: Response;
  try {
    response = await fetchImpl(options.url, {
      method: "POST",
      headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: options.model,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: OCR_PROMPT },
              { type: "image_url", image_url: { url: dataUrl } }
            ]
          }
        ]
      }),
      signal: AbortSignal.timeout(options.timeoutMs)
    });
  } catch (error) {
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    return { extractor, status: "failed", error: timeout ? "OCR request timed out." : "OCR request failed: network error." };
  }
  if (!response.ok) return { extractor, status: "failed", error: `OCR request failed: ${response.status}.` };
  let payload: { choices?: Array<{ message?: { content?: unknown } }> };
  // The body is read with a byte cap: a misbehaving endpoint must not buffer an arbitrarily large
  // response in the server process (the text is capped at maxChars afterwards anyway).
  const capBytes = Math.max(1_048_576, maxChars * 16);
  let raw: string | null;
  try {
    raw = await readBodyCapped(response, capBytes);
  } catch {
    return { extractor, status: "failed", error: "OCR request failed: network error." };
  }
  if (raw === null) return { extractor, status: "failed", error: "OCR response too large." };
  try {
    payload = JSON.parse(raw) as typeof payload;
  } catch {
    return { extractor, status: "failed", error: "OCR response was not JSON." };
  }
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content !== "string") return { extractor, status: "failed", error: "OCR response had no text." };
  return textResult(extractor, content, maxChars);
}

/**
 * Extracts text from a blob: text/* and application/json as utf8, application/pdf through unpdf,
 * image/* through OCR when allowOcr (else 'skipped' with ocr_disabled / legal_sensitive). Text is
 * capped at maxChars (HERMES_EXTRACT_MAX_CHARS). Never throws for a parse failure.
 */
export async function extractTextInline(input: ExtractInput, ocr?: OcrOptions): Promise<ExtractionResult> {
  const config = loadConfig();
  const maxChars = input.maxChars ?? config.extractMaxChars;
  const mime = input.mime.toLowerCase();
  try {
    if (isTextMime(mime)) {
      return textResult("utf8", new TextDecoder("utf-8", { fatal: false }).decode(input.bytes), maxChars);
    }
    if (mime === "application/pdf") {
      return await extractPdfText(input.bytes, input.maxPages ?? config.extractMaxPages, maxChars);
    }
    if (mime.startsWith("image/")) {
      if (!input.allowOcr) {
        return { extractor: "ocr", status: "skipped", skipReason: input.ocrSkipReason ?? "ocr_disabled" };
      }
      const options: OcrOptions = ocr ?? {
        url: config.ocrUrl,
        model: config.ocrModel,
        timeoutMs: config.ocrTimeoutMs,
        apiKey: await resolveOcrApiKey(config)
      };
      return await ocrImage(input.bytes, mime, options, maxChars);
    }
    return { extractor: "none", status: "skipped", skipReason: "unsupported" };
  } catch (error) {
    return { extractor: mime === "application/pdf" ? "unpdf" : "none", status: "failed", error: `Extraction failed (${error instanceof Error ? error.name : "error"}).` };
  }
}
