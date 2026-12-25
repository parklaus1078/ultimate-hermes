// Worker-thread entry for blob text extraction (PDF and text parsing) and the main-thread helper
// that runs it with resource limits. A hostile or broken PDF can only exhaust the worker's own
// heap (resourceLimits.maxOldGenerationSizeMb) or time (a hard timeout terminates the worker);
// the server process keeps running. OCR is a fetch and runs on the main thread (extract.ts).
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { loadConfig } from "../config/env.js";
import { extractTextInline, type ExtractInput, type ExtractionResult } from "./extract.js";

type WorkerRequest = { lifeArchiveExtract: true; bytes: Uint8Array; mime: string; maxPages: number; maxChars: number };

/** The subset of node:worker_threads Worker used here (a fake in tests). */
export type WorkerLike = {
  on(event: "message", listener: (value: unknown) => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
  terminate(): Promise<number>;
};

export type WorkerFactory = (request: WorkerRequest, options: { maxOldGenerationSizeMb: number }) => WorkerLike;

const workerFile = fileURLToPath(new URL("./extractWorker.js", import.meta.url));

/** Spawns the compiled worker (dist/src/remote/extractWorker.js); null when it is not built (tsx / vitest). */
function defaultWorkerFactory(): WorkerFactory | null {
  if (!existsSync(workerFile)) return null;
  return (request, options) =>
    new Worker(workerFile, {
      workerData: request,
      resourceLimits: { maxOldGenerationSizeMb: options.maxOldGenerationSizeMb },
      stdout: false,
      stderr: false
    });
}

/**
 * Runs extractTextInline (without OCR) inside a worker thread with a heap limit and a hard
 * timeout. Timeout -> status 'failed' with error 'timeout'; a crash or an out-of-memory exit ->
 * 'failed' with error 'worker exited'. Without a built worker file (tsx, tests) extraction runs
 * inline unless a factory is given.
 */
export async function extractInWorker(
  input: Omit<ExtractInput, "allowOcr">,
  options: { factory?: WorkerFactory | null; timeoutMs?: number; maxOldGenerationSizeMb?: number } = {}
): Promise<ExtractionResult> {
  const config = loadConfig();
  const factory = options.factory === undefined ? defaultWorkerFactory() : options.factory;
  const request: WorkerRequest = {
    lifeArchiveExtract: true,
    bytes: input.bytes,
    mime: input.mime,
    maxPages: input.maxPages ?? config.extractMaxPages,
    maxChars: input.maxChars ?? config.extractMaxChars
  };
  const extractor = input.mime === "application/pdf" ? "unpdf" : "utf8";
  if (!factory) {
    return extractTextInline({ ...request, allowOcr: false });
  }
  const timeoutMs = options.timeoutMs ?? config.extractTimeoutMs;
  return new Promise<ExtractionResult>((resolve) => {
    let settled = false;
    let worker: WorkerLike;
    const finish = (result: ExtractionResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void worker?.terminate().catch(() => 0);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ extractor, status: "failed", error: "timeout" }), timeoutMs);
    try {
      worker = factory(request, { maxOldGenerationSizeMb: options.maxOldGenerationSizeMb ?? config.extractWorkerMemoryMb });
    } catch {
      clearTimeout(timer);
      settled = true;
      resolve({ extractor, status: "failed", error: "worker exited" });
      return;
    }
    worker.on("message", (value) => {
      const result = value as ExtractionResult | null;
      if (result && typeof result === "object" && typeof result.status === "string") finish(result);
      else finish({ extractor, status: "failed", error: "worker exited" });
    });
    worker.on("error", () => finish({ extractor, status: "failed", error: "worker exited" }));
    worker.on("exit", () => finish({ extractor, status: "failed", error: "worker exited" }));
  });
}

// Worker entry point.
if (!isMainThread && parentPort && (workerData as Partial<WorkerRequest> | null)?.lifeArchiveExtract === true) {
  const request = workerData as WorkerRequest;
  const port = parentPort;
  void extractTextInline({
    bytes: request.bytes,
    mime: request.mime,
    allowOcr: false,
    maxPages: request.maxPages,
    maxChars: request.maxChars
  }).then(
    (result) => port.postMessage(result),
    () => port.postMessage({ extractor: "none", status: "failed", error: "worker exited" })
  );
}
