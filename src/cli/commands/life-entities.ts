// `life entities`: operator commands for entities (improvement 7). The server's maintenance
// sweeper links project entities continuously; `backfill-projects` does it at once.
import type { Command } from "commander";
import { z } from "zod";
import { query, withTransaction } from "../../db/client.js";
import type { Queryable } from "../../remote/db-types.js";
import { EntityRepository, entityTypeValues } from "../../remote/entities.js";
import { printJson } from "../output.js";

const backfillOptionsSchema = z.object({
  limit: z.coerce.number().int().min(1).max(5_000).default(200)
});

const listOptionsSchema = z.object({
  type: z.preprocess((value) => (typeof value === "string" ? value.trim().toLowerCase() : value), z.enum(entityTypeValues).optional()),
  limit: z.coerce.number().int().min(1).max(1_000).default(100)
});

/** Safety stop for the backfill loop (rounds of `limit` events). */
export const BACKFILL_MAX_ROUNDS = 10_000;

export type ProjectBackfillSummary = { rounds: number; linked: number; remaining: number };

/**
 * Links project entities in rounds of `limit` events (one transaction each) until a round links
 * nothing. Progress goes to stderr; returns the totals and what is left.
 */
export async function backfillProjectEntities(
  input: { limit?: unknown } = {},
  repo: EntityRepository = new EntityRepository(),
  log: (line: string) => void = (line) => console.error(line)
): Promise<ProjectBackfillSummary> {
  const options = backfillOptionsSchema.parse(input);
  let linked = 0;
  let rounds = 0;
  while (rounds < BACKFILL_MAX_ROUNDS) {
    const result = await withTransaction((db) => repo.backfillProjects(db, { limit: options.limit }));
    rounds += 1;
    linked += result.linked;
    log(`round ${rounds}: linked ${result.linked} of ${result.scanned} events`);
    if (result.linked === 0) break;
  }
  const pool: Queryable = { query: (text, params) => query(text, params) };
  return { rounds, linked, remaining: await repo.unlinkedProjectEvents(pool) };
}

export async function listEntities(input: { type?: unknown; limit?: unknown } = {}, repo: EntityRepository = new EntityRepository()) {
  const options = listOptionsSchema.parse(input);
  const pool: Queryable = { query: (text, params) => query(text, params) };
  return repo.list(pool, { type: options.type ?? null, limit: options.limit });
}

export function registerLifeEntities(life: Command): void {
  const group = life.command("entities").description("Entities: list them, or link project entities for events that have none yet.");

  group
    .command("backfill-projects")
    .description("Link every event with metadata.project to its project entity (repeats until nothing is left). The server sweeper does this continuously.")
    .option("--limit <n>", "events per round (one transaction), 1-5000", "200")
    .action(async (options: { limit?: string }) => {
      printJson(await backfillProjectEntities(options));
    });

  group
    .command("list")
    .description("List canonical entities (merged duplicates left out) with their linked event counts.")
    .option("--type <type>", entityTypeValues.join(" | "))
    .option("--limit <n>", "maximum entities, 1-1000", "100")
    .action(async (options: { type?: string; limit?: string }) => {
      printJson(await listEntities(options));
    });
}
