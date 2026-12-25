import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, Server } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer, type RawData } from "ws";

const WORKER_PATH = "/api/v1/embedding-worker";
const MAX_PENDING = 8;
const MAX_BATCH = 16;
const HEARTBEAT_MS = 20_000;

type BridgeConfig = { tokenSha256: string; model: string; dimensions: number };
type PendingJob = {
  count: number;
  timer: NodeJS.Timeout;
  resolve: (result: number[][]) => void;
  reject: (error: Error) => void;
};

/** Availability failures should not consume the archive's per-record retry budget. */
export class EmbeddingWorkerUnavailableError extends Error {
  constructor(message = "Embedding worker unavailable.") {
    super(message);
    this.name = "EmbeddingWorkerUnavailableError";
  }
}

function rejectUpgrade(socket: Duplex, status: string): void {
  socket.once("error", () => socket.destroy());
  socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** A single authenticated worker connects outbound to this process. No archive text is logged. */
export class EmbeddingBridge {
  private worker?: WebSocket;
  private heartbeat?: NodeJS.Timeout;
  private detach?: () => void;
  private readonly pending = new Map<string, PendingJob>();

  attach(server: Server, { tokenSha256, model, dimensions }: BridgeConfig): void {
    if (this.detach) throw new Error("Embedding bridge is already attached.");
    if (!/^[a-fA-F0-9]{64}$/.test(tokenSha256) || !model.trim() || !Number.isSafeInteger(dimensions) || dimensions < 1) {
      throw new Error("Invalid embedding worker configuration.");
    }
    const digest = Buffer.from(tokenSha256, "hex");
    const wss = new WebSocketServer({
      noServer: true,
      clientTracking: false,
      perMessageDeflate: false,
      maxPayload: 1024 * 1024 // 16 vectors of 1536 numbers, including JSON overhead.
    });
    const upgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      if (req.url !== WORKER_PATH) return rejectUpgrade(socket, "404 Not Found");
      const token = /^Bearer (\S+)$/i.exec(req.headers.authorization ?? "")?.[1];
      if (!token || !timingSafeEqual(createHash("sha256").update(token).digest(), digest)) {
        return rejectUpgrade(socket, "401 Unauthorized");
      }
      if (this.worker || req.headers["x-embedding-model"] !== model || req.headers["x-embedding-dimensions"] !== String(dimensions)) {
        return rejectUpgrade(socket, "409 Conflict");
      }
      wss.handleUpgrade(req, socket, head, (worker) => this.accept(worker, dimensions));
    };
    server.on("upgrade", upgrade);
    this.detach = () => {
      server.off("upgrade", upgrade);
      wss.close();
    };
  }

  connected(): boolean {
    return this.worker?.readyState === WebSocket.OPEN;
  }

  close(): void {
    this.detach?.();
    this.detach = undefined;
    if (this.worker) this.disconnect(this.worker);
  }

  private accept(worker: WebSocket, dimensions: number): void {
    this.worker = worker;
    let alive = true;
    worker.on("pong", () => { alive = true; });
    worker.on("error", () => this.disconnect(worker));
    worker.on("close", () => this.disconnect(worker));
    worker.on("message", (data, binary) => {
      if (worker !== this.worker) return;
      if (binary) return this.disconnect(worker);
      this.receive(data, dimensions);
    });
    this.heartbeat = setInterval(() => {
      if (!alive || !this.connected()) return this.disconnect(worker);
      alive = false;
      worker.ping();
    }, HEARTBEAT_MS);
    this.heartbeat.unref();
  }

  private disconnect(worker: WebSocket): void {
    if (worker !== this.worker) return;
    this.worker = undefined;
    clearInterval(this.heartbeat);
    worker.terminate();
    for (const job of this.pending.values()) {
      clearTimeout(job.timer);
      job.reject(new EmbeddingWorkerUnavailableError());
    }
    this.pending.clear();
  }

  private receive(data: RawData, dimensions: number): void {
    let message: { id?: unknown; embeddings?: unknown; error?: unknown } | null;
    try {
      message = JSON.parse(data.toString());
    } catch {
      // A JSON parse error may include the worker's response. Never propagate it.
      if (this.worker) this.disconnect(this.worker);
      return;
    }
    if (typeof message?.id !== "string") return;
    const job = this.pending.get(message.id);
    if (!job) return; // Late response to a timed-out request.
    this.pending.delete(message.id);
    clearTimeout(job.timer);
    const vectors = message.embeddings;
    if (message.error !== undefined) {
      job.reject(new Error("Embedding worker failed."));
    } else if (!Array.isArray(vectors) || vectors.length !== job.count ||
      !vectors.every((row) => Array.isArray(row) && row.length === dimensions && row.every(Number.isFinite))) {
      job.reject(new Error("Embedding worker returned invalid vectors."));
    } else {
      job.resolve(vectors);
    }
  }

  async embedMany(input: string[], timeoutMs: number): Promise<number[][]> {
    if (input.some((text) => typeof text !== "string" || text.length > 8192)) {
      throw new Error("Invalid embedding input.");
    }
    const deadline = Date.now() + timeoutMs;
    const vectors: number[][] = [];
    for (let start = 0; start < input.length; start += MAX_BATCH) {
      const batch = input.slice(start, start + MAX_BATCH);
      vectors.push(...await this.send(batch, deadline - Date.now()));
    }
    return vectors;
  }

  private send(input: string[], timeoutMs: number): Promise<number[][]> {
    const worker = this.worker;
    if (!worker || !this.connected()) throw new EmbeddingWorkerUnavailableError();
    if (this.pending.size >= MAX_PENDING) throw new EmbeddingWorkerUnavailableError("Embedding worker busy.");
    if (!(timeoutMs > 0)) throw new EmbeddingWorkerUnavailableError("Embedding worker timed out.");
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new EmbeddingWorkerUnavailableError("Embedding worker timed out."));
      }, timeoutMs);
      timer.unref();
      this.pending.set(id, { count: input.length, timer, resolve, reject });
      try {
        worker.send(JSON.stringify({ id, input }), (error) => {
          if (error) this.disconnect(worker);
        });
      } catch {
        this.disconnect(worker);
      }
    });
  }
}

export const embeddingBridge = new EmbeddingBridge();
