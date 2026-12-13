import { createReadStream } from "node:fs";
import { appendFile, mkdir, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import type { Command } from "commander";
import { z } from "zod";
import { saveCheckpoint, type SaveCheckpointResult } from "../../remote/checkpoints.js";
import { localContext } from "../../remote/context.js";
import { embedEvent, type EmbedEventStatus } from "../../remote/embeddingPipeline.js";
import { LifeArchiveRepository } from "../../remote/lifeArchive.js";
import { redactSecrets } from "../../remote/redact.js";
import { parseSaveCheckpointArgs, sensitivityValues, type Sensitivity } from "../../remote/schemas.js";
import { printJson } from "../output.js";

/** Overall budget of `life checkpoint --from-hook` (the hook itself is configured with 30 s). */
export const HOOK_TIMEOUT_MS = 20_000;
export const TRANSCRIPT_MAX_BYTES = 50 * 1024 * 1024;
export const TRANSCRIPT_HEAD_LINES = 200;
export const TRANSCRIPT_TAIL_LINES = 400;
const STDIN_MAX_BYTES = 1024 * 1024;
const GOAL_MAX = 500;
const STATE_MAX = 3_000;
const NEXT_STEPS_MAX = 10;

/**
 * A line of the final assistant message that names a next step. No \b: in JavaScript `다음`
 * never has a word boundary after it (Hangul is not \w), and the Python port must behave alike.
 */
export const NEXT_STEP_LINE = /^[ \t]*(?:[-*][ \t]*|\d+[.)][ \t]*)?\**(?:(?:next|todo)(?![A-Za-z0-9_])|다음)/i;

/** A bullet or numbered list item; group 1 is the item text without its marker. */
const LIST_ITEM_LINE = /^[ \t]*(?:[-*•][ \t]+|\d+[.)][ \t]+)(.*\S)/;

/**
 * Next steps of the final assistant message: lines that start with next / todo / 다음. A matching
 * line that is only a header ('다음 단계:', '**Next steps:**') is replaced by the list items that
 * follow it (up to a blank or non-list line). Mirrored by extractors.py _extract_next_steps.
 */
export function extractNextSteps(text: string, max = NEXT_STEPS_MAX): string[] {
  const lines = text.split(/\r?\n/);
  const steps: string[] = [];
  for (let index = 0; index < lines.length && steps.length < max; index += 1) {
    const line = lines[index]!;
    if (!NEXT_STEP_LINE.test(line)) continue;
    const header = line.trim().replace(/\*+$/, "").trimEnd();
    if (header.endsWith(":") || header.endsWith("：")) {
      while (index + 1 < lines.length && steps.length < max) {
        const item = LIST_ITEM_LINE.exec(lines[index + 1]!);
        if (!item) break;
        steps.push(item[1]!.trim().slice(0, 1_000));
        index += 1;
      }
      continue;
    }
    steps.push(line.trim().slice(0, 1_000));
  }
  return steps;
}

/** Injected wrappers that are not the user's own words. */
const NON_USER_TEXT_PREFIXES = ["<command-", "<local-command-", "<environment_context", "<user_instructions", "<system-reminder", "Caveat:"];

export type HookInput = { session_id?: string; transcript_path?: string; cwd?: string; hook_event_name?: string };

/** `redacted` = redactSecrets replaced something in the goal, state or next steps. */
export type TranscriptCheckpoint = { goal: string; state: string; nextSteps: string[]; redacted: boolean };

type TranscriptMessage = { role: "user" | "assistant"; text: string };

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const record = block as { type?: unknown; text?: unknown };
      return ["text", "input_text", "output_text"].includes(String(record.type)) && typeof record.text === "string" ? record.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

/** One transcript line (Claude Code `{type, message}` or Codex `{payload: {role, content}}`) to a message, or null. */
function transcriptMessage(line: string): TranscriptMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as { isMeta?: unknown; message?: unknown; payload?: unknown; role?: unknown; content?: unknown; type?: unknown };
  if (record.isMeta === true) return null;
  const inner = (record.message && typeof record.message === "object" ? record.message : record.payload && typeof record.payload === "object" ? record.payload : record) as {
    role?: unknown;
    content?: unknown;
  };
  const role = inner.role ?? record.type;
  if (role !== "user" && role !== "assistant") return null;
  const text = blockText(inner.content).trim();
  if (!text) return null;
  if (role === "user" && NON_USER_TEXT_PREFIXES.some((prefix) => text.startsWith(prefix))) return null;
  return { role, text };
}

/**
 * Mechanical checkpoint from transcript JSONL lines (pure): goal = first user text (<= 500),
 * state = last assistant text (<= 3000), nextSteps = lines of the last assistant text that start
 * with next / todo / 다음, or the list under such a header line (max 10, extractNextSteps). Both texts pass through redactSecrets before they are cut.
 */
export function checkpointFromTranscript(lines: readonly string[]): TranscriptCheckpoint {
  let goal = "";
  let lastAssistant = "";
  for (const line of lines) {
    if (!line.trim()) continue;
    const message = transcriptMessage(line);
    if (!message) continue;
    if (message.role === "user" && !goal) goal = message.text;
    if (message.role === "assistant") lastAssistant = message.text;
  }
  // Redact the whole texts before cutting them: a secret that crosses a cut (e.g. a PEM block
  // whose END line falls past STATE_MAX) would no longer be recognised afterwards.
  const cleanGoal = redactSecrets(goal);
  const cleanState = redactSecrets(lastAssistant);
  const nextSteps = extractNextSteps(cleanState.text);
  return {
    goal: cleanGoal.text.slice(0, GOAL_MAX),
    state: cleanState.text.slice(0, STATE_MAX),
    nextSteps,
    redacted: cleanGoal.redacted || cleanState.redacted
  };
}

/**
 * The transcript is read only when it resolves (realpath) to a regular .jsonl file under the home
 * directory and is at most 50 MB. Returns the resolved path, or the reason it was skipped.
 */
export async function resolveTranscriptPath(input: unknown, home = os.homedir()): Promise<{ path: string } | { skipped: string }> {
  if (typeof input !== "string" || !input.trim()) return { skipped: "no_transcript_path" };
  let resolved: string;
  let homeDir: string;
  try {
    resolved = await realpath(input);
    homeDir = await realpath(home);
  } catch {
    return { skipped: "transcript_not_found" };
  }
  if (!resolved.startsWith(`${homeDir}${path.sep}`)) return { skipped: "transcript_outside_home" };
  if (path.extname(resolved) !== ".jsonl") return { skipped: "transcript_not_jsonl" };
  const info = await stat(resolved);
  if (!info.isFile()) return { skipped: "transcript_not_a_file" };
  if (info.size > TRANSCRIPT_MAX_BYTES) return { skipped: "transcript_too_large" };
  return { path: resolved };
}

/** Reads only the first `head` and the last `tail` lines of a file. */
export async function readTranscriptLines(
  file: string,
  options: { head?: number; tail?: number; signal?: AbortSignal } = {}
): Promise<string[]> {
  const head = options.head ?? TRANSCRIPT_HEAD_LINES;
  const tail = options.tail ?? TRANSCRIPT_TAIL_LINES;
  const first: string[] = [];
  const last: string[] = [];
  const reader = createInterface({ input: createReadStream(file, { encoding: "utf8", signal: options.signal }), crlfDelay: Infinity });
  for await (const line of reader) {
    if (first.length < head) {
      first.push(line);
      continue;
    }
    last.push(line);
    if (last.length > tail) last.shift();
  }
  return [...first, ...last];
}

export function hookLogPath(): string {
  return path.join(process.env.HERMES_HOME ?? path.join(os.homedir(), ".hermes"), "logs", "life-archive-hook.log");
}

/** Appends one JSON line to $HERMES_HOME/logs/life-archive-hook.log; never throws. */
export async function appendHookLog(entry: Record<string, unknown>): Promise<void> {
  try {
    const file = hookLogPath();
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await appendFile(file, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`, { mode: 0o600 });
  } catch {
    // A hook must never fail the client because its log is not writable.
  }
}

/** Error text for the hook log: name + message, redacted and truncated (no stack, no input). */
export function hookErrorText(error: unknown): string {
  if (!(error instanceof Error)) return "unknown error";
  return redactSecrets(`${error.name}: ${error.message}`).text.slice(0, 300);
}

async function readStdin(signal?: AbortSignal): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    if (signal?.aborted) break;
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    size += buffer.length;
    if (size > STDIN_MAX_BYTES) throw new Error("hook input exceeds 1 MiB");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type HookOutcome =
  | { status: "saved"; result: SaveCheckpointResult; embedding: EmbedEventStatus }
  | { status: "skipped"; reason: string };

export type HookDeps = {
  /** Home directory the transcript must live under (default os.homedir()). */
  home?: string;
  signal?: AbortSignal;
  sensitivity?: Sensitivity;
  log?: (entry: Record<string, unknown>) => Promise<void>;
};

/** `life checkpoint --from-hook` without process handling: parse hook JSON, read the transcript, save. */
export async function runCheckpointHook(stdinText: string, deps: HookDeps = {}): Promise<HookOutcome> {
  const log = deps.log ?? appendHookLog;
  let hook: HookInput;
  try {
    const parsed = JSON.parse(stdinText || "{}") as unknown;
    hook = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as HookInput) : {};
  } catch {
    await log({ event: "hook_input_invalid", reason: "invalid_hook_json" });
    return { status: "skipped", reason: "invalid_hook_json" };
  }
  const cwd = typeof hook.cwd === "string" && hook.cwd.trim() ? hook.cwd : process.cwd();
  const project = path.basename(cwd).slice(0, 200) || "unknown";
  const trigger = typeof hook.hook_event_name === "string" && hook.hook_event_name ? hook.hook_event_name.slice(0, 100) : "hook";

  const transcript = await resolveTranscriptPath(hook.transcript_path, deps.home);
  if ("skipped" in transcript) {
    await log({ event: "transcript_skipped", reason: transcript.skipped, trigger });
    return { status: "skipped", reason: transcript.skipped };
  }
  const extracted = checkpointFromTranscript(await readTranscriptLines(transcript.path, { signal: deps.signal }));
  if (!extracted.goal && !extracted.state) {
    await log({ event: "transcript_empty", trigger });
    return { status: "skipped", reason: "transcript_empty" };
  }
  const input = parseSaveCheckpointArgs({
    project,
    goal: extracted.goal || "(no user message found in the transcript)",
    state: extracted.state || "(no assistant reply found in the transcript)",
    nextSteps: extracted.nextSteps.length > 0 ? extracted.nextSteps : undefined,
    sessionId: typeof hook.session_id === "string" && hook.session_id ? hook.session_id.slice(0, 500) : undefined,
    sensitivity: deps.sensitivity ?? "confidential",
    platform: "hook",
    createdByProfile: "life-archive-hook"
  });
  const result = await saveCheckpoint(input, localContext(), { redact: true, redactedUpstream: extracted.redacted, trigger });
  const embedding = await embedEvent(new LifeArchiveRepository(), result.event, undefined, { interactive: true });
  await log({ event: "checkpoint_saved", id: result.event.id, trigger, superseded: result.supersededCheckpointId, embedding });
  return { status: "saved", result, embedding };
}

function collect(value: string, previous: string[]): string[] {
  return [...previous, value];
}

type CheckpointOptions = {
  project?: string;
  goal?: string;
  state?: string;
  next: string[];
  decision: string[];
  session?: string;
  sensitivity?: string;
  fromHook?: boolean;
};

/** --from-hook: always exits 0, 20 s overall budget, errors go to the hook log (never stdout/stderr). */
async function runFromHook(options: CheckpointOptions): Promise<void> {
  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      resolve("timeout");
    }, HOOK_TIMEOUT_MS);
  });
  const work = (async () => {
    const requested = z.enum(sensitivityValues).safeParse(options.sensitivity?.trim().toLowerCase());
    const sensitivity = requested.success ? requested.data : undefined;
    const stdinText = await readStdin(controller.signal);
    return runCheckpointHook(stdinText, { signal: controller.signal, sensitivity });
  })();
  work.catch(() => undefined);
  try {
    const outcome = await Promise.race([work, timedOut]);
    if (outcome === "timeout") {
      await appendHookLog({ event: "hook_timeout", timeoutMs: HOOK_TIMEOUT_MS });
      // Pending database work cannot be cancelled; leave without waiting for it.
      process.exit(0);
    }
  } catch (error) {
    await appendHookLog({ event: "hook_failed", error: hookErrorText(error) });
  } finally {
    clearTimeout(timer);
    process.exitCode = 0;
  }
}

export function registerLifeCheckpoint(life: Command): void {
  life
    .command("checkpoint")
    .description("Save a session checkpoint (goal, state, decisions, next steps) to the Life Archive.")
    .option("--project <name>", "project / workstream")
    .option("--goal <text>", "what the session is trying to achieve")
    .option("--state <text>", "where the work stands now")
    .option("--next <text>", "a next step (repeatable)", collect, [])
    .option("--decision <text>", "a decision made (repeatable)", collect, [])
    .option("--session <id>", "session id; a later checkpoint of the same session and project supersedes this one")
    .option("--sensitivity <level>", "public | personal | confidential | legal_sensitive (hook default: confidential)")
    .option("--from-hook", "read Claude Code hook JSON from stdin and build the checkpoint from the transcript")
    .action(async (options: CheckpointOptions) => {
      if (options.fromHook) {
        await runFromHook(options);
        return;
      }
      const input = parseSaveCheckpointArgs({
        project: options.project,
        goal: options.goal,
        state: options.state,
        nextSteps: options.next.length > 0 ? options.next : undefined,
        decisions: options.decision.length > 0 ? options.decision : undefined,
        sessionId: options.session,
        sensitivity: options.sensitivity,
        platform: "cli",
        createdByProfile: "life-archive-cli"
      });
      const result = await saveCheckpoint(input, localContext(), { trigger: "cli", redact: true });
      const embedding = await embedEvent(new LifeArchiveRepository(), result.event, undefined, { interactive: true });
      printJson({ ...result, embedding });
    });
}
