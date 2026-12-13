import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  capText,
  extractTextInline,
  OCR_MAX_IMAGE_BYTES,
  OCR_PROMPT,
  ocrImage,
  resolveOcrApiKey,
  sniffMime
} from "../../src/remote/extract.js";
import { loadConfig } from "../../src/config/env.js";
import { extractInWorker, type WorkerFactory, type WorkerLike } from "../../src/remote/extractWorker.js";
import { makePdf } from "./helpers/pdf.js";

const originalEnv = { ...process.env };

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0]);
const GIF = new TextEncoder().encode("GIF89a....");
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0]);

class FakeWorker extends EventEmitter implements WorkerLike {
  terminated = false;
  async terminate() {
    this.terminated = true;
    return 0;
  }
}

describe.sequential("text extraction", () => {
  beforeEach(() => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    delete process.env.HERMES_OCR_API_KEY;
    delete process.env.HERMES_OCR_PROVIDER;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("sniffs pdf, png, jpeg, gif and webp from magic bytes", () => {
    expect(sniffMime(makePdf("x"))).toBe("application/pdf");
    expect(sniffMime(PNG)).toBe("image/png");
    expect(sniffMime(JPEG)).toBe("image/jpeg");
    expect(sniffMime(GIF)).toBe("image/gif");
    expect(sniffMime(WEBP)).toBe("image/webp");
    expect(sniffMime(new TextEncoder().encode("hello"))).toBeNull();
    expect(sniffMime(new Uint8Array())).toBeNull();
  });

  it("reads text and JSON as utf8, caps the length and reports empty text", async () => {
    const text = await extractTextInline({ bytes: new TextEncoder().encode("회의록 notes\u0000"), mime: "text/markdown", allowOcr: false });
    expect(text).toEqual({ extractor: "utf8", status: "ok", text: "회의록 notes" });
    const capped = await extractTextInline({ bytes: new TextEncoder().encode("x".repeat(5_000)), mime: "application/json", allowOcr: false, maxChars: 1_000 });
    expect(capped.text).toHaveLength(1_000);
    expect(await extractTextInline({ bytes: new TextEncoder().encode("  \n"), mime: "text/plain", allowOcr: false })).toEqual({ extractor: "utf8", status: "empty" });
    expect(capText("a😀", 2)).toBe("a");
  });

  it("extracts the text layer of a PDF and fails cleanly on garbage", async () => {
    const ok = await extractTextInline({ bytes: makePdf("Quarterly Report 2026"), mime: "application/pdf", allowOcr: false });
    expect(ok).toMatchObject({ extractor: "unpdf", status: "ok" });
    expect(ok.text).toContain("Quarterly Report 2026");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const bad = await extractTextInline({ bytes: new TextEncoder().encode("%PDF-1.4 broken"), mime: "application/pdf", allowOcr: false });
    expect(bad).toMatchObject({ extractor: "unpdf", status: "failed" });
  });

  it("skips images without OCR with the right reason and never calls fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    expect(await extractTextInline({ bytes: PNG, mime: "image/png", allowOcr: false })).toEqual({
      extractor: "ocr",
      status: "skipped",
      skipReason: "ocr_disabled"
    });
    expect(await extractTextInline({ bytes: PNG, mime: "image/png", allowOcr: false, ocrSkipReason: "legal_sensitive" })).toEqual({
      extractor: "ocr",
      status: "skipped",
      skipReason: "legal_sensitive"
    });
    expect(await extractTextInline({ bytes: new Uint8Array([1, 2]), mime: "application/zip", allowOcr: true })).toMatchObject({
      status: "skipped",
      skipReason: "unsupported"
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("sends an OpenAI-compatible chat completion with a data URL and a timeout signal", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify({ choices: [{ message: { content: "INVOICE 42\nDescription: a scanned invoice" } }] }), { status: 200 })
    );
    const result = await ocrImage(PNG, "image/png", { url: "https://ocr.example.com/v1/chat/completions", model: "gpt-4o-mini", timeoutMs: 1_000, apiKey: "sk-ocr", fetchImpl: fetchImpl as unknown as typeof fetch }, 1_000);
    expect(result).toEqual({ extractor: "ocr:gpt-4o-mini", status: "ok", text: "INVOICE 42\nDescription: a scanned invoice" });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://ocr.example.com/v1/chat/completions");
    expect(init!.method).toBe("POST");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer sk-ocr");
    expect(init!.signal).toBeInstanceOf(AbortSignal);
    const body = JSON.parse(String(init!.body));
    expect(body.model).toBe("gpt-4o-mini");
    expect(body.messages[0].content[0]).toEqual({ type: "text", text: OCR_PROMPT });
    expect(body.messages[0].content[1].image_url.url).toBe(`data:image/png;base64,${Buffer.from(PNG).toString("base64")}`);
  });

  it("OCR errors carry the status only; large images are skipped without a request", async () => {
    const fetchImpl = vi.fn(async () => new Response("secret upstream body", { status: 500 }));
    const options = { url: "https://ocr.example.com", model: "m", timeoutMs: 1_000, apiKey: "k", fetchImpl: fetchImpl as unknown as typeof fetch };
    const failed = await ocrImage(PNG, "image/png", options, 1_000);
    expect(failed).toEqual({ extractor: "ocr:m", status: "failed", error: "OCR request failed: 500." });
    const big = await ocrImage(new Uint8Array(OCR_MAX_IMAGE_BYTES + 1), "image/png", options, 1_000);
    expect(big).toMatchObject({ status: "skipped", skipReason: "too_large" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const timeout = await ocrImage(PNG, "image/png", {
      ...options,
      fetchImpl: (async () => {
        throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
      }) as unknown as typeof fetch
    }, 1_000);
    expect(timeout).toMatchObject({ status: "failed", error: "OCR request timed out." });
    const huge = "x".repeat(1_048_577);
    const tooLarge = await ocrImage(PNG, "image/png", {
      ...options,
      fetchImpl: (async () => new Response(huge, { status: 200 })) as unknown as typeof fetch
    }, 1_000);
    expect(tooLarge).toEqual({ extractor: "ocr:m", status: "failed", error: "OCR response too large." });
  });

  it("reuses the embedding / OpenAI key only for the host it belongs to", async () => {
    process.env.HERMES_EMBEDDING_API_KEY = "emb-key";
    process.env.OPENAI_API_KEY = "openai-key";
    // Defaults: OCR and embeddings both on api.openai.com.
    expect(await resolveOcrApiKey(loadConfig())).toBe("emb-key");
    process.env.HERMES_OCR_URL = "https://ocr.third-party.example/v1/chat/completions";
    expect(await resolveOcrApiKey(loadConfig())).toBeNull();
    process.env.HERMES_OCR_API_KEY = "ocr-key";
    expect(await resolveOcrApiKey(loadConfig())).toBe("ocr-key");
  });

  it("terminates a hung worker after the timeout and reports failed / timeout", async () => {
    const workers: FakeWorker[] = [];
    const factory: WorkerFactory = (request, options) => {
      expect(request.mime).toBe("application/pdf");
      expect(options.maxOldGenerationSizeMb).toBe(64);
      const worker = new FakeWorker();
      workers.push(worker);
      return worker;
    };
    const result = await extractInWorker({ bytes: makePdf("x"), mime: "application/pdf" }, { factory, timeoutMs: 20, maxOldGenerationSizeMb: 64 });
    expect(result).toEqual({ extractor: "unpdf", status: "failed", error: "timeout" });
    expect(workers[0]!.terminated).toBe(true);
  });

  it("reports 'worker exited' for a crash and passes a worker result through", async () => {
    const crash: WorkerFactory = () => {
      const worker = new FakeWorker();
      setTimeout(() => worker.emit("exit", 1), 1);
      return worker;
    };
    expect(await extractInWorker({ bytes: new Uint8Array([1]), mime: "text/plain" }, { factory: crash, timeoutMs: 1_000 })).toEqual({
      extractor: "utf8",
      status: "failed",
      error: "worker exited"
    });
    const oom: WorkerFactory = () => {
      const worker = new FakeWorker();
      setTimeout(() => worker.emit("error", Object.assign(new Error("heap"), { code: "ERR_WORKER_OUT_OF_MEMORY" })), 1);
      return worker;
    };
    expect((await extractInWorker({ bytes: new Uint8Array([1]), mime: "text/plain" }, { factory: oom, timeoutMs: 1_000 })).error).toBe("worker exited");
    const ok: WorkerFactory = () => {
      const worker = new FakeWorker();
      setTimeout(() => worker.emit("message", { extractor: "utf8", status: "ok", text: "hi" }), 1);
      return worker;
    };
    expect(await extractInWorker({ bytes: new Uint8Array([1]), mime: "text/plain" }, { factory: ok, timeoutMs: 1_000 })).toEqual({ extractor: "utf8", status: "ok", text: "hi" });
  });

  it("runs inline when no worker build exists (tsx / tests)", async () => {
    const result = await extractInWorker({ bytes: new TextEncoder().encode("inline text"), mime: "text/plain" }, { factory: null });
    expect(result).toEqual({ extractor: "utf8", status: "ok", text: "inline text" });
  });
});
