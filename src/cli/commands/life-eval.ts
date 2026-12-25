import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { z } from "zod";
import { loadConfig } from "../../config/env.js";
import { query } from "../../db/client.js";
import { EdgeRepository } from "../../remote/edges.js";
import { fetchClientCredentialsToken, resolveEvalClientCredentials } from "../../remote/evalAuth.js";
import { createEvalMcpClient, recallWithStatus, type EvalMcpClient, type EvalRecallFilters, type EvalTransport } from "../../remote/evalClient.js";
import { alignRealGrades, extractJsonPayload, ndcgAtK, precisionAtK, rankOf, round, summarizeGolden } from "../../remote/evalMetrics.js";
import { EvalRepository, newEvalId, resolveGoldenSampleSize, type EvalResultInput } from "../../remote/evaluation.js";
import { printJson } from "../output.js";

/** The expected id plus the head of its version chain (when it was superseded). */
export function expectedWithHead(expectedId: string, heads: ReadonlyMap<string, string>): string[] {
  const head = heads.get(expectedId);
  return head && head !== expectedId ? [expectedId, head] : [expectedId];
}

export const goldenImportSchema = z
  .array(z.object({ event_id: z.string().trim().min(1).max(200), question: z.string().trim().min(3).max(1000) }))
  .min(1)
  .max(500);

export const gradesImportSchema = z.array(
  z.object({
    query_id: z.string().min(1).max(200),
    grades: z.array(z.object({ event_id: z.string().min(1).max(200), grade: z.number().int().min(0).max(2) })).max(50)
  })
).max(1000);

export const realTasksSchema = z.array(
  z.object({
    query_id: z.string(),
    results: z.array(z.object({ event_id: z.string(), rank: z.number().int().min(1).optional() }))
  })
);

const transportOptionsSchema = z.object({
  transport: z.enum(["stdio", "http"]).optional(),
  url: z.string().url().optional(),
  auth: z.enum(["client-credentials", "token-env"]).optional(),
  tokenEnv: z.string().regex(/^[A-Z][A-Z0-9_]*$/).default("LIFE_ARCHIVE_EVAL_TOKEN")
});

type TransportOptions = z.input<typeof transportOptionsSchema>;

const intOption = (min: number, max: number) => z.coerce.number().int().min(min).max(max);

/** Writes an output file readable only by the owner (mode 0600, also when it already existed). */
async function writePrivateFile(file: string, value: unknown): Promise<string> {
  const target = path.resolve(file);
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await chmod(target, 0o600);
  return target;
}

async function readJsonFile(file: string): Promise<unknown> {
  return extractJsonPayload(await readFile(path.resolve(file), "utf8"));
}

function repoRoot(): string {
  // dist/src/cli/commands/life-eval.js -> repository root
  return fileURLToPath(new URL("../../../../", import.meta.url));
}

function gitSha(): string | null {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: repoRoot(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || null;
  } catch {
    return null;
  }
}

export function resolveTransport(options: TransportOptions): { transport: EvalTransport; url?: string; auth: "client-credentials" | "token-env"; tokenEnv: string } {
  const parsed = transportOptionsSchema.parse(options);
  const envUrl = process.env.LIFE_ARCHIVE_EVAL_URL?.trim() || undefined;
  const transport = parsed.transport ?? (envUrl ? "http" : "stdio");
  const url = parsed.url ?? envUrl;
  if (transport === "http" && !url) throw new Error("--transport http needs --url or LIFE_ARCHIVE_EVAL_URL.");
  return { transport, url, auth: parsed.auth ?? "client-credentials", tokenEnv: parsed.tokenEnv };
}

async function connect(options: TransportOptions): Promise<EvalMcpClient> {
  const resolved = resolveTransport(options);
  if (resolved.transport === "stdio") return createEvalMcpClient({ transport: "stdio" });
  let token: string;
  if (resolved.auth === "token-env") {
    const value = process.env[resolved.tokenEnv]?.trim();
    if (!value) throw new Error(`Environment variable ${resolved.tokenEnv} is empty.`);
    token = value;
  } else {
    const config = loadConfig();
    if (!config.auth0Issuer || !config.auth0Audience) {
      throw new Error("LIFE_ARCHIVE_AUTH0_ISSUER and LIFE_ARCHIVE_AUTH0_AUDIENCE are required for --auth client-credentials.");
    }
    const credentials = await resolveEvalClientCredentials();
    token = await fetchClientCredentialsToken({
      issuer: config.auth0Issuer,
      audience: config.auth0Audience,
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret
    });
  }
  return createEvalMcpClient({ transport: "http", url: resolved.url, token });
}

function urlHost(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host;
  } catch {
    return null;
  }
}

function storedFilters(metadata: Record<string, unknown>): EvalRecallFilters {
  const raw = metadata.filters;
  if (!raw || typeof raw !== "object") return {};
  const filters: EvalRecallFilters = {};
  for (const key of ["type", "sensitivity", "project", "entity"] as const) {
    const value = (raw as Record<string, unknown>)[key];
    if (typeof value === "string" && value) filters[key] = value;
  }
  return filters;
}

function metricDelta(current: Record<string, unknown>, previous: Record<string, unknown> | undefined) {
  if (!previous) return null;
  const delta: Record<string, number> = {};
  const flatten = (value: Record<string, unknown>) => {
    const out: Record<string, number> = {};
    for (const [key, item] of Object.entries(value)) {
      if (typeof item === "number") out[key] = item;
      else if (item && typeof item === "object") {
        for (const [inner, innerValue] of Object.entries(item as Record<string, unknown>)) {
          if (typeof innerValue === "number") out[`${key}.${inner}`] = innerValue;
        }
      }
    }
    return out;
  };
  const now = flatten(current);
  const before = flatten(previous);
  for (const [key, value] of Object.entries(now)) if (key in before) delta[key] = round(value - before[key]!);
  return delta;
}

function addTransportOptions(command: Command): Command {
  return command
    .option("--transport <transport>", "stdio | http (default: http when LIFE_ARCHIVE_EVAL_URL is set, else stdio)")
    .option("--url <url>", "MCP endpoint for --transport http (default: LIFE_ARCHIVE_EVAL_URL)")
    .option("--auth <mode>", "client-credentials | token-env (http only)", "client-credentials")
    .option("--token-env <name>", "environment variable holding a bearer token for --auth token-env", "LIFE_ARCHIVE_EVAL_TOKEN");
}

export function registerLifeEval(life: Command): void {
  const evalCommand = life.command("eval").description("Recall evaluation: golden questions, real-query grading, reports.");

  evalCommand
    .command("sample-events")
    .description("Sample events a model should write golden questions for (refresh: newest events first).")
    .requiredOption("--n <n>", "number of events, or 'auto' (60 for the first set, 8 per refresh)")
    .option("--include-legal", "include legal_sensitive events", false)
    .requiredOption("--out <file>", "output JSON file (mode 0600)")
    .action(async (options: { n: string; includeLegal: boolean; out: string }) => {
      const repo = new EvalRepository();
      const goldenCount = await repo.goldenCount();
      const n = resolveGoldenSampleSize(z.string().min(1).parse(options.n), goldenCount);
      const events = await repo.sampleEventsForGolden({ n, includeLegal: options.includeLegal === true });
      await writePrivateFile(
        options.out,
        events.map((event) => ({
          event_id: event.id,
          type: event.type,
          occurred_at: event.occurredAt instanceof Date ? event.occurredAt.toISOString() : event.occurredAt,
          title: event.title,
          summary: event.summary,
          body: event.body
        }))
      );
      printJson({ goldenCount, sampled: events.length });
    });

  evalCommand
    .command("import-golden")
    .description("Import model-written golden questions: [{event_id, question}].")
    .requiredOption("--file <file>", "JSON file (raw, fenced, or `claude -p --output-format json` envelope)")
    .requiredOption("--source <text>", "where the questions came from, e.g. claude-weekly")
    .action(async (options: { file: string; source: string }) => {
      const items = goldenImportSchema.parse(await readJsonFile(options.file));
      const source = z.string().trim().min(1).max(200).parse(options.source);
      printJson(await new EvalRepository().insertGoldenQueries(items, source));
    });

  addTransportOptions(
    evalCommand
      .command("run")
      .description("Run the golden set through recall_events and store recall@k / MRR.")
      .requiredOption("--kind <kind>", "golden")
      .option("--k <k>", "results per query", "10")
      .option("--label <label>", "free-form run label, e.g. before-p02")
      .option("--limit <n>", "evaluate at most n golden queries")
  ).action(async (options: TransportOptions & { kind: string; k: string; label?: string; limit?: string }) => {
    z.literal("golden").parse(options.kind);
    const k = intOption(1, 50).parse(options.k);
    const limit = options.limit === undefined ? 10_000 : intOption(1, 10_000).parse(options.limit);
    const label = options.label === undefined ? null : z.string().max(200).parse(options.label);
    const resolved = resolveTransport(options);
    const repo = new EvalRepository();
    const { queries, skippedArchived } = await repo.listGoldenForRun(limit);
    if (queries.length === 0) throw new Error("No golden queries yet. Run `life eval sample-events` and `life eval import-golden` first.");

    const runId = newEvalId("life_evalrun");
    const sessionId = `eval:${runId}`;
    const startedAt = new Date();
    const previous = await repo.latestRun("golden", resolved.transport);
    // Chain-aware scoring: recall returns chain heads, so a newer version of the expected event counts.
    const heads = await new EdgeRepository().headsOf({ query }, queries.map((item) => item.expectedEventId!));
    const mcp = await connect(options);
    const results: EvalResultInput[] = [];
    let semanticRecall: string | null = null;
    try {
      for (const [index, item] of queries.entries()) {
        const response = await recallWithStatus(mcp.client, item.query, k, sessionId);
        if (index === 0) semanticRecall = response.semanticRecall;
        const topIds = response.results.map((hit) => hit.id);
        results.push({ queryId: item.id, rank: rankOf(expectedWithHead(item.expectedEventId!, heads), topIds), topIds });
      }
    } finally {
      await mcp.close();
    }
    const metrics = summarizeGolden(results.map((item) => item.rank), [1, 3, 5, 10].filter((value) => value <= k));
    await repo.insertRun(
      {
        id: runId,
        kind: "golden",
        label,
        transport: resolved.transport,
        k,
        metrics,
        config: {
          gitSha: gitSha(),
          transport: resolved.transport,
          serverVersion: mcp.serverVersion,
          urlHost: urlHost(resolved.url),
          semanticRecall,
          k,
          skippedArchived
        },
        startedAt,
        finishedAt: new Date()
      },
      results
    );
    printJson({
      runId,
      transport: resolved.transport,
      metrics,
      previousRunId: previous?.id ?? null,
      delta: metricDelta(metrics, previous?.metrics)
    });
  });

  addTransportOptions(
    evalCommand
      .command("sample-real")
      .description("Sample logged real queries, re-run them and write grading tasks for a model.")
      .option("--n <n>", "new queries to add this time", "20")
      .option("--max <max>", "maximum registered real queries returned", "100")
      .option("--k <k>", "results per query", "5")
      .option("--include-legal", "keep legal_sensitive results in the tasks", false)
      .requiredOption("--out <file>", "output JSON file (mode 0600)")
  ).action(async (options: TransportOptions & { n: string; max: string; k: string; includeLegal: boolean; out: string }) => {
    const n = intOption(0, 500).parse(options.n);
    const max = intOption(1, 1_000).parse(options.max);
    const k = intOption(1, 50).parse(options.k);
    const queries = await new EvalRepository().sampleRealQueries({ n, max });
    const tasks: Array<{ query_id: string; query: string; results: Array<{ event_id: string; rank: number; title: string; summary: string | null }> }> = [];
    if (queries.length > 0) {
      const mcp = await connect(options);
      try {
        for (const item of queries) {
          // A fresh marker session per call: grading traffic never lands in life_recall_hits.
          const response = await recallWithStatus(mcp.client, item.query, k, `eval:real:${randomUUID()}`, storedFilters(item.metadata));
          tasks.push({
            query_id: item.id,
            query: item.query,
            // `rank` is the true 1-based position in the recall response, kept when legal results are dropped.
            results: response.results
              .map((hit, index) => ({ hit, rank: index + 1 }))
              .filter(({ hit }) => options.includeLegal === true || hit.sensitivity !== "legal_sensitive")
              .map(({ hit, rank }) => ({ event_id: hit.id, rank, title: hit.title, summary: hit.summary }))
          });
        }
      } finally {
        await mcp.close();
      }
    }
    await writePrivateFile(options.out, tasks);
    printJson({ queries: tasks.length, out: path.resolve(options.out) });
  });

  evalCommand
    .command("import-grades")
    .description("Import model relevance grades (0-2) against the sample-real tasks and store a 'real' run.")
    .requiredOption("--file <file>", "JSON file: [{query_id, grades:[{event_id, grade}]}]")
    .requiredOption("--tasks <file>", "the tasks file `sample-real --out` wrote; grades are matched to its results by event_id")
    .option("--label <label>", "free-form run label")
    .action(async (options: { file: string; tasks: string; label?: string }) => {
      const items = gradesImportSchema.parse(await readJsonFile(options.file));
      const tasks = realTasksSchema.parse(JSON.parse(await readFile(path.resolve(options.tasks), "utf8")));
      const label = options.label === undefined ? null : z.string().max(200).parse(options.label);
      const repo = new EvalRepository();
      const known = new Set(
        (await repo.getQueries(tasks.map((task) => task.query_id))).filter((item) => item.kind === "real").map((item) => item.id)
      );
      const alignment = alignRealGrades(
        tasks
          .filter((task) => known.has(task.query_id))
          .map((task) => ({
            queryId: task.query_id,
            results: task.results.map((result, index) => ({ eventId: result.event_id, rank: result.rank ?? index + 1 }))
          })),
        items
      );
      const accepted = alignment.aligned;
      if (accepted.length === 0) throw new Error("None of the graded query ids matches a registered real query in the tasks file.");
      const startedAt = new Date();
      const perQuery = accepted.map((item) => ({ item, precision: precisionAtK(item.vector, 5), ndcg: ndcgAtK(item.vector, 5) }));
      const metrics = {
        precisionAt5: round(perQuery.reduce((sum, row) => sum + row.precision, 0) / perQuery.length),
        ndcgAt5: round(perQuery.reduce((sum, row) => sum + row.ndcg, 0) / perQuery.length),
        n: perQuery.length
      };
      const quality = {
        skipped: alignment.unmatched,
        duplicates: alignment.duplicates,
        ungraded: alignment.ungraded,
        missingGrades: accepted.reduce((sum, item) => sum + item.missing, 0),
        unknownGrades: accepted.reduce((sum, item) => sum + item.unknown, 0)
      };
      const runId = newEvalId("life_evalrun");
      await repo.insertRun(
        { id: runId, kind: "real", label, transport: "graded-import", k: 5, metrics, config: { gitSha: gitSha(), ...quality }, startedAt, finishedAt: new Date() },
        accepted.map((item) => ({ queryId: item.queryId, rank: null, topIds: item.topIds, grades: item.grades }))
      );
      printJson({ runId, metrics, ...quality });
    });

  evalCommand
    .command("report")
    .description("Show the most recent evaluation runs.")
    .option("--last <n>", "number of runs", "10")
    .action(async (options: { last: string }) => {
      const runs = await new EvalRepository().listRuns(undefined, intOption(1, 500).parse(options.last));
      printJson(
        runs.map((run) => ({
          id: run.id,
          kind: run.kind,
          label: run.label,
          transport: run.transport,
          k: run.k,
          queries: run.queryCount,
          metrics: run.metrics,
          semanticRecall: run.config.semanticRecall ?? null,
          gitSha: run.config.gitSha ?? null,
          startedAt: run.startedAt
        }))
      );
    });
}
