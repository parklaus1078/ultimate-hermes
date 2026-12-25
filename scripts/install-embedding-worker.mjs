#!/usr/bin/env node
// node scripts/install-embedding-worker.mjs wss://host/api/v1/embedding-worker
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readToken, workerUrl } from "./embedding-worker.mjs";

const run = promisify(execFile);
const label = "com.lifearchive.embedding-worker";
const launchctl = (...args) => run("/bin/launchctl", args);
const xml = value => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

async function install() {
  if (process.platform !== "darwin" || !process.getuid() || process.argv.length !== 3) {
    throw new Error("Run as the logged-in Mac user with one wss://host/api/v1/embedding-worker URL.");
  }
  const endpoint = workerUrl(process.argv[2]).href;
  const uid = process.getuid();
  const domain = `gui/${uid}`;
  const library = join(homedir(), "Library");
  const home = join(library, "Application Support", "Life Archive", "embedding-worker");
  const worker = join(home, "embedding-worker.mjs");
  const tokenPath = join(home, "token");
  const agents = join(library, "LaunchAgents");
  const plist = join(agents, `${label}.plist`);
  process.umask(0o077);
  for (const dir of [home, agents]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stat = lstatSync(dir);
    if (realpathSync(dir) !== dir || stat.uid !== uid || (stat.mode & (dir === home ? 0o077 : 0o022))) {
      throw new Error(`Unsafe installation directory: ${dir}`);
    }
  }

  // Pin the destination before loading a token. Node's absolute path may change on NVM upgrades.
  const args = [worker, endpoint, tokenPath].map(value => `<string>${xml(value)}</string>`).join("\n");
  const prior = lstatSync(plist, { throwIfNoEntry: false });
  if (prior) {
    if (!prior.isFile() || prior.uid !== uid || (prior.mode & 0o022)) throw new Error("Unsafe LaunchAgent.");
    const installed = readFileSync(plist, "utf8");
    if (!installed.includes(`<key>Label</key><string>${label}</string>`) || !installed.includes(`\n${args}\n</array>`)) {
      throw new Error("Different LaunchAgent or endpoint. Refusing to reuse the token.");
    }
  }
  const old = lstatSync(tokenPath, { throwIfNoEntry: false });
  if (old && (!prior || !old.isFile() || old.nlink !== 1 || old.size !== 64)) throw new Error("Unsafe or unbound token.");
  const token = old ? await readToken(tokenPath) : randomBytes(32).toString("hex");
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error("Invalid worker token.");

  const loaded = await launchctl("print", `${domain}/${label}`).catch(() => null);
  if (loaded && (!prior || !loaded.stdout.includes(plist))) throw new Error("Another LaunchAgent owns this label.");
  cpSync(join(import.meta.dirname, "../node_modules/ws"), join(home, "node_modules/ws"), { recursive: true });
  cpSync(join(import.meta.dirname, "embedding-worker.mjs"), worker);
  const temp = prior ? `${plist}.${process.pid}.tmp` : plist;
  writeFileSync(temp, `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array>
<string>${xml(process.execPath)}</string>
${args}
</array>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>15</integer>
</dict></plist>
`, { flag: "wx", mode: 0o600 });
  if (loaded) await launchctl("bootout", domain, plist);
  if (prior) renameSync(temp, plist);
  if (!old) writeFileSync(tokenPath, token, { flag: "wx", mode: 0o600 });
  await launchctl("bootstrap", domain, plist);
  console.log(createHash("sha256").update(token).digest("hex"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  install().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
