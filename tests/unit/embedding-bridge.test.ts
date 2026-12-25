import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { EmbeddingBridge, EmbeddingWorkerUnavailableError } from "../../src/remote/embeddingBridge.js";

describe.sequential("Mac embedding worker bridge", () => {
  const token = randomBytes(32).toString("hex");
  const config = { tokenSha256: createHash("sha256").update(token).digest("hex"), model: "test-model", dimensions: 2 };
  let server: Server;
  let bridge: EmbeddingBridge;
  let url: string;

  async function connect(headers: Record<string, string> = {}, suffix = "", autoPong = true) {
    const socket = new WebSocket(url + suffix, {
      autoPong,
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Embedding-Model": config.model,
        "X-Embedding-Dimensions": String(config.dimensions),
        ...headers
      }
    });
    await once(socket, "open");
    return socket;
  }

  beforeEach(async () => {
    server = createServer();
    bridge = new EmbeddingBridge();
    bridge.attach(server, config);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/embedding-worker`;
  });

  afterEach(async () => {
    bridge.close();
    vi.useRealTimers();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("rejects untrusted upgrades before accepting a single matching worker", async () => {
    await expect(connect({}, "?unused=1")).rejects.toThrow(/404/);
    await expect(connect({ Authorization: "" })).rejects.toThrow(/401/);
    await expect(connect({ Authorization: "Bearer invalid" })).rejects.toThrow(/401/);
    await expect(connect({ "X-Embedding-Model": "wrong" })).rejects.toThrow(/409/);
    await expect(connect({ "X-Embedding-Dimensions": "3" })).rejects.toThrow(/409/);
    expect(bridge.connected()).toBe(false);
    await expect(bridge.embedMany(["test"], 1000)).rejects.toBeInstanceOf(EmbeddingWorkerUnavailableError);
    await connect();
    await expect(connect()).rejects.toThrow(/409/);
    expect(bridge.connected()).toBe(true);
  });

  it("splits large inputs into ordered batches of at most 16 strings and caps each text", async () => {
    const worker = await connect();
    const batches: number[] = [];
    worker.on("message", (data) => {
      const { id, input } = JSON.parse(data.toString()) as { id: string; input: string[] };
      batches.push(input.length);
      worker.send(JSON.stringify({ id, embeddings: input.map((text) => [Number(text), 1]) }));
    });
    await expect(bridge.embedMany([], 1000)).resolves.toEqual([]);
    await expect(bridge.embedMany(["x".repeat(8193)], 1000)).rejects.toThrow("Invalid embedding input");
    const input = Array.from({ length: 33 }, (_, i) => String(i));
    await expect(bridge.embedMany(input, 1000)).resolves.toEqual(input.map((text) => [Number(text), 1]));
    expect(batches).toEqual([16, 16, 1]);
  });

  it("rejects invalid vectors and worker failures without reflecting response text", async () => {
    const worker = await connect();
    const replies = [
      { embeddings: [] },
      { embeddings: [[1, 2, 3]] },
      { embeddings: [["echoed input", 2]] },
      { embeddings: [[null, 2]] },
      { error: "failed" }
    ];
    worker.on("message", (data) => {
      const { id } = JSON.parse(data.toString());
      worker.send(JSON.stringify({ id, ...replies.shift() }));
    });
    for (let i = 0; i < 4; i++) {
      await expect(bridge.embedMany(["x"], 1000)).rejects.toThrow(/^Embedding worker returned invalid vectors\.$/);
    }
    await expect(bridge.embedMany(["x"], 1000)).rejects.toThrow(/^Embedding worker failed\.$/);
  });

  it("ignores late replies and routes simultaneous jobs by id", async () => {
    const worker = await connect();
    const ids: string[] = [];
    worker.on("message", (data) => {
      ids.push(JSON.parse(data.toString()).id);
      if (ids.length === 3) {
        for (const index of [0, 2, 1]) worker.send(JSON.stringify({ id: ids[index], embeddings: [[index, 1]] }));
      }
    });
    await expect(bridge.embedMany(["old"], 20)).rejects.toBeInstanceOf(EmbeddingWorkerUnavailableError);
    const both = Promise.all([bridge.embedMany(["a"], 1000), bridge.embedMany(["b"], 1000)]);
    await expect(both).resolves.toEqual([[[1, 1]], [[2, 1]]]);
  });

  it("bounds pending work, cancels jobs on disconnect, and allows reconnection", async () => {
    const worker = await connect();
    const jobs = Promise.allSettled(Array.from({ length: 8 }, () => bridge.embedMany(["pending"], 1000)));
    await expect(bridge.embedMany(["overflow"], 1000)).rejects.toBeInstanceOf(EmbeddingWorkerUnavailableError);
    worker.close();
    for (const result of await jobs) {
      expect(result.status === "rejected" && result.reason).toBeInstanceOf(EmbeddingWorkerUnavailableError);
    }
    expect(bridge.connected()).toBe(false);
    await connect();
    const pending = bridge.embedMany(["pending"], 1000);
    bridge.close();
    await expect(pending).rejects.toBeInstanceOf(EmbeddingWorkerUnavailableError);
    expect(server.listenerCount("upgrade")).toBe(0);
  });

  it("drops unresponsive workers after a missed heartbeat", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const worker = await connect({}, "", false);
    const ping = once(worker, "ping");
    vi.advanceTimersByTime(20_000);
    await ping;
    expect(bridge.connected()).toBe(true);
    vi.advanceTimersByTime(20_000);
    expect(bridge.connected()).toBe(false);
  });
});
