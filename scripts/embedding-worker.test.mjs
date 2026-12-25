// node --test scripts/embedding-worker.test.mjs
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmod, mkdtemp, rmdir, symlink, unlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { readToken, runSession, workerUrl } from "./embedding-worker.mjs";

const endpoint = workerUrl("wss://example.test/api/v1/embedding-worker");
const token = "test".repeat(10);
const model = "qwen3-embedding:4b";
const vector = Array(1536).fill(0.025);
const result = (n = 1) => Response.json({ model, embeddings: Array(n).fill(vector) });

test("requires a private token file and an exact wss endpoint", async t => {
  for (const url of ["ws://example.test/api/v1/embedding-worker", endpoint + "?token=test",
    "wss://example.test/other", "wss://user@example.test/api/v1/embedding-worker"]) {
    assert.throws(() => workerUrl(url));
  }
  const dir = await mkdtemp(resolve(".worker-test-"));
  const file = resolve(dir, "token");
  const link = resolve(dir, "link");
  t.after(async () => {
    await unlink(link).catch(() => {});
    await unlink(file).catch(() => {});
    await rmdir(dir);
  });
  await writeFile(file, token + "\n", { mode: 0o600 });
  assert.equal(await readToken(file), token);
  await symlink(file, link);
  await assert.rejects(readToken(link));
  await chmod(file, 0o644);
  await assert.rejects(readToken(file));
});

test("invalid warmup output never opens a socket", async () => {
  let attempts = 0;
  class NoSocket { constructor() { attempts++; } }
  for (const embeddings of [[], [[1]], [Array(1536).fill(0)], [vector, vector]]) {
    await assert.rejects(runSession(NoSocket, endpoint, token, async () => Response.json({ model, embeddings })));
  }
  assert.equal(attempts, 0);
});

async function start(t, request) {
  let socket;
  class Socket extends EventEmitter {
    static OPEN = 1;
    readyState = 1;
    replies = [];
    constructor(url, opts) {
      super();
      assert.equal(url, endpoint);
      this.opts = opts;
      socket = this;
    }
    send(data) { this.replies.push(JSON.parse(data)); }
    job(id, input) { this.emit("message", Buffer.from(JSON.stringify({ id, input })), false); }
    close() {
      if (this.readyState === 1) {
        this.readyState = 3;
        this.emit("close");
      }
    }
    terminate() { this.close(); }
  }
  const done = runSession(Socket, endpoint, token, request);
  await tick();
  t.after(async () => { socket?.close(); await done; });
  return socket;
}

test("uses fixed Ollama request and authenticates only the outbound socket", async t => {
  const calls = [];
  const socket = await start(t, async (url, opts) => {
    calls.push({ url, ...opts });
    return result(JSON.parse(opts.body).input.length);
  });
  assert.equal(socket.opts.followRedirects, false);
  assert.equal(socket.opts.rejectUnauthorized, true);
  assert.deepEqual(socket.opts.headers, {
    Authorization: "Bearer " + token, "X-Embedding-Model": model, "X-Embedding-Dimensions": "1536"
  });
  socket.job("a", ["첫 번째", "second"]);
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].url, "http://127.0.0.1:11434/api/embed");
  assert.equal(calls[1].redirect, "error");
  assert.deepEqual(calls[1].headers, { "Content-Type": "application/json" });
  assert.deepEqual(JSON.parse(calls[1].body), {
    model, dimensions: 1536, input: ["첫 번째", "second"], truncate: false, keep_alive: "30m"
  });
  assert.deepEqual(socket.replies, [{ id: "a", embeddings: [vector, vector] }]);
});

test("bounds input, concurrent requests and pending jobs", async t => {
  const release = [];
  const socket = await start(t, async (_, { body }) => {
    if (JSON.parse(body).input[0] !== "ready") await new Promise(resolve => release.push(resolve));
    return result();
  });
  for (const [i, input] of [[], ["a".repeat(8193)], Array(17).fill("x"), [1]].entries()) {
    socket.job("bad" + i, input);
  }
  for (let i = 0; i < 9; i++) socket.job(String(i), ["x"]);
  assert.equal(release.length, 2);
  assert.equal(socket.replies.length, 5);
  assert.ok(socket.replies.every(r => r.error === "failed"));
  for (let i = 0; i < 4; i++) {
    release.splice(0).forEach(resolve => resolve());
    await tick();
  }
  assert.equal(socket.replies.filter(r => r.embeddings).length, 8);
});

test("outage fails the request without exposing error details and closes the worker", async t => {
  let first = true;
  const socket = await start(t, async () => {
    if (!first) throw new Error("private body");
    first = false;
    return result();
  });
  socket.job("lost", ["private query"]);
  await tick();
  assert.deepEqual(socket.replies, [{ id: "lost", error: "failed" }]);
  assert.equal(socket.readyState, 3);
});
