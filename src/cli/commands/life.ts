import type { Command } from "commander";
import { registerLifeCheckpoint } from "./life-checkpoint.js";
import { registerLifeCoreMemory } from "./life-core-memory.js";
import { registerLifeEmbeddings } from "./life-embeddings.js";
import { registerLifeEntities } from "./life-entities.js";
import { registerLifeEval } from "./life-eval.js";
import { registerLifeExport } from "./life-export.js";
import { registerLifeFiles } from "./life-files.js";
import { registerLifePurge } from "./life-purge.js";

/**
 * `life` command group: operator commands for the live Life Archive (life_* tables). They use
 * LifeArchiveRepository / src/remote modules, never the legacy createCliContext() repositories.
 * Invoke as `npm run cli -- life ...` or `~/.hermes/bin/life-archive-cli life ...`.
 */
export function registerLife(program: Command): Command {
  const life = program.command("life").description("Life Archive operator commands (evaluation, embeddings, checkpoints, core memory, entities, files, export, purge, maintenance).");
  registerLifeEval(life);
  registerLifeEmbeddings(life);
  registerLifeCheckpoint(life);
  registerLifeCoreMemory(life);
  registerLifeEntities(life);
  registerLifeFiles(life);
  registerLifeExport(life);
  registerLifePurge(life);
  return life;
}
