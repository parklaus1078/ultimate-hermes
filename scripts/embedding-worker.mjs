#!/usr/bin/env node
// node embedding-worker.mjs wss://host/api/v1/embedding-worker /absolute/path/to/token
import { constants, open } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const MODEL = "qwen3-embedding:4b";
const DIMENSIONS = 1536;
const OLLAMA = "http://127.0.0.1:11434/api/embed";
const MAX_JOBS = 8;
const PARALLEL = 2;

export function workerUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "wss:" || url.username || url.password || url.search || url.hash ||
      url.pathname !== "/api/v1/embedding-worker") throw new Error("Invalid worker endpoint");
  return url;
}

export async function readToken(path) {
  if (!isAbsolute(path)) throw new Error("Absolute token path required");
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size > 1024) {
      throw new Error("Expected an owner-only token file with mode 0600");
    }
    const token = (await file.readFile("utf8")).trim();
    if (!/^[A-Za-z0-9._~+/-]{32,512}={0,2}$/.test(token)) throw new Error("Invalid token format");
    return token;
  } finally {
    await file.close();
  }
}

// One bad input should not take the worker offline. Other failures force a fresh readiness probe.
class InvalidInput extends Error {}

async function embed(input, signal, request) {
  const res = await request(OLLAMA, {
    method: "POST", redirect: "error", signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: MODEL, input, dimensions: DIMENSIONS, keep_alive: "30m", truncate: false })
  });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 400 || res.status === 413) throw new InvalidInput();
    throw new Error("Ollama unavailable");
  }
  const { model, embeddings } = await res.json();
  if (model !== MODEL || !Array.isArray(embeddings) || embeddings.length !== input.length ||
      !embeddings.every(v => Array.isArray(v) && v.length === DIMENSIONS &&
        v.every(Number.isFinite) && v.some(x => x !== 0))) throw new Error("Invalid embedding response");
  return embeddings;
}

export async function runSession(WebSocket, url, token, request = fetch) {
  const probe = () => embed(["ready"], AbortSignal.timeout(90_000), request);
  await probe();
  const socket = new WebSocket(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      "X-Embedding-Model": MODEL,
      "X-Embedding-Dimensions": String(DIMENSIONS)
    },
    followRedirects: false, rejectUnauthorized: true, perMessageDeflate: false,
    handshakeTimeout: 15_000, maxPayload: 1024 * 1024
  });
  const session = new AbortController();
  const waiting = [];
  const ids = new Set();
  let running = 0;
  let opened = 0;
  const watchdog = setTimeout(() => socket.terminate(), 55_000);
  socket.on("ping", () => watchdog.refresh()); // ws automatically sends the pong.
  socket.on("error", () => socket.terminate());
  socket.once("open", () => {
    opened = Date.now();
    console.error("Embedding worker connected.");
  });
  // Keep the model warm during idle periods. A failed probe also detects a stopped Ollama.
  const refresh = setInterval(() => {
    if (ids.size === 0) void probe().catch(() => socket.terminate());
  }, 10 * 60_000);

  function reply(message) {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  async function processJob({ id, input }) {
    try {
      const signal = AbortSignal.any([session.signal, AbortSignal.timeout(30_000)]);
      const embeddings = await embed(input, signal, request);
      reply({ id, embeddings });
    } catch (error) {
      reply({ id, error: "failed" });
      if (!(error instanceof InvalidInput)) socket.close(1011);
    } finally {
      ids.delete(id);
      running--;
      drain();
    }
  }

  function drain() {
    while (socket.readyState === WebSocket.OPEN && running < PARALLEL && waiting.length) {
      running++;
      void processJob(waiting.shift());
    }
  }

  socket.on("message", (data, binary) => {
    if (binary) return socket.close(1003);
    let job;
    try { job = JSON.parse(data.toString()); } catch { return socket.close(1007); }
    const { id, input } = job ?? {};
    if (typeof id !== "string" || !id || id.length > 128 || ids.has(id)) return socket.close(1008);
    if (!Array.isArray(input) || input.length < 1 || input.length > 16 ||
        !input.every(s => typeof s === "string" && s.length <= 8192) || ids.size >= MAX_JOBS) {
      return reply({ id, error: "failed" });
    }
    ids.add(id);
    waiting.push({ id, input });
    drain();
  });
  await new Promise(resolve => socket.once("close", resolve));
  clearTimeout(watchdog);
  clearInterval(refresh);
  session.abort();
  return opened ? Date.now() - opened : 0;
}

async function main() {
  const url = workerUrl(process.argv[2]);
  const path = process.argv[3];
  const { default: WebSocket } = await import("ws");
  let delay = 1000;
  for (;;) {
    const token = await readToken(path);
    const uptime = await runSession(WebSocket, url, token).catch(() => 0);
    if (uptime >= 60_000) delay = 1000;
    console.error("Embedding worker disconnected. Retrying.");
    await sleep(delay * (0.8 + Math.random() * 0.4));
    delay = Math.min(60_000, 2 * delay);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    console.error("Check the worker endpoint, private token file and ws installation.");
    process.exitCode = 1;
  });
}
