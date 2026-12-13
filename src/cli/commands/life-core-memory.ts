// `life core-memory`: the local operator path for core memory (improvement 5). Not subject to
// LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES (the operator owns the database credential), but every
// write is still sanitised and secret-checked, and stamped with the local-cli principal.
import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import { z } from "zod";
import { withTransaction } from "../../db/client.js";
import { authStamp, localContext } from "../../remote/context.js";
import {
  CORE_SLOT_MAX_CHARS,
  CoreMemoryRepository,
  coreSlots,
  loadCoreMemoryState,
  snapshotStatusValues
} from "../../remote/coreMemory.js";
import { printJson } from "../output.js";

const CLI_PROFILE = "life-archive-cli";

const setSlotOptionsSchema = z
  .object({
    slot: z.enum(coreSlots),
    file: z.string().min(1).optional(),
    content: z.string().max(CORE_SLOT_MAX_CHARS).optional()
  })
  .refine((value) => (value.file === undefined) !== (value.content === undefined), {
    message: "Pass exactly one of --file or --content."
  });

const setProjectOptionsSchema = z.object({
  project: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(CORE_SLOT_MAX_CHARS),
  title: z.string().trim().max(300).optional(),
  status: z.enum(snapshotStatusValues).optional()
});

/** Reads the slot text from --content or --file (at most CORE_SLOT_MAX_CHARS characters). */
export async function slotContentFromOptions(options: { file?: string; content?: string }): Promise<string> {
  if (options.content !== undefined) return options.content;
  const text = await readFile(options.file!, "utf8");
  if (text.length > CORE_SLOT_MAX_CHARS * 2) throw new Error(`File is too large for a core memory slot (max ${CORE_SLOT_MAX_CHARS} characters).`);
  return text;
}

export async function setCoreSlot(input: { slot?: string; file?: string; content?: string }) {
  const options = setSlotOptionsSchema.parse(input);
  const content = await slotContentFromOptions(options);
  const repo = new CoreMemoryRepository();
  const auth = authStamp(localContext());
  const entry = await withTransaction((db) => repo.setSlot(db, options.slot, content, { createdByProfile: CLI_PROFILE, auth }));
  return { written: entry, ...(await loadCoreMemoryState(repo)) };
}

export async function setCoreProject(input: { project?: string; summary?: string; title?: string; status?: string }) {
  const options = setProjectOptionsSchema.parse({ ...input, status: input.status?.trim().toLowerCase() });
  const repo = new CoreMemoryRepository();
  const auth = authStamp(localContext());
  const snapshot = await withTransaction((db) =>
    repo.saveSnapshot(db, {
      project: options.project,
      summary: options.summary,
      title: options.title,
      status: options.status,
      createdByProfile: CLI_PROFILE,
      auth
    })
  );
  return { written: snapshot, ...(await loadCoreMemoryState(repo, options.project)) };
}

export function registerLifeCoreMemory(life: Command): void {
  const group = life.command("core-memory").description("Show or edit the always-loaded core memory (profile slots and project snapshots).");

  group
    .command("show")
    .description("Print the core memory (profile, active project snapshots, rendered Markdown).")
    .option("--project <name>", "also show this project's latest snapshot")
    .option("--markdown", "print only the rendered Markdown (framed as stored notes, as context_pack shows it)")
    .option("--max-chars <n>", "with --markdown: cut the Markdown to n characters (200..20000) with a truncation note")
    .option("--history <slot>", "print the stored versions of one slot instead")
    .action(async (options: { project?: string; markdown?: boolean; maxChars?: string; history?: string }) => {
      const repo = new CoreMemoryRepository();
      if (options.history) {
        printJson(await repo.slotHistory(options.history, 50));
        return;
      }
      const maxChars = options.maxChars === undefined ? undefined : z.coerce.number().int().min(200).max(20_000).parse(options.maxChars);
      const state = await loadCoreMemoryState(repo, options.project, maxChars === undefined ? {} : { maxChars });
      if (options.markdown) {
        console.log(state.markdown);
        return;
      }
      printJson(state);
    });

  group
    .command("set")
    .description(`Replace one profile slot (${coreSlots.join(", ")}); empty content clears it. History is kept.`)
    .requiredOption("--slot <slot>", coreSlots.join(" | "))
    .option("--file <path>", "read the slot text from a file")
    .option("--content <text>", "the slot text")
    .action(async (options: { slot?: string; file?: string; content?: string }) => {
      printJson(await setCoreSlot(options));
    });

  group
    .command("set-project")
    .description("Append a project snapshot (current state of one project).")
    .requiredOption("--project <name>", "project name")
    .requiredOption("--summary <text>", "current state of the project")
    .option("--title <text>", "snapshot title (default: previous title, then the project name)")
    .option("--status <status>", snapshotStatusValues.join(" | "))
    .action(async (options: { project?: string; summary?: string; title?: string; status?: string }) => {
      printJson(await setCoreProject(options));
    });
}
