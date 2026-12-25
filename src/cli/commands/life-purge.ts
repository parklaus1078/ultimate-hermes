// `life purge` (improvement 12): physically deletes an event (or its whole version chain) and the
// blobs only it owned. Owner-only and local: it connects with the OWNER database URL named by
// --owner-dsn-env (default HERMES_MIGRATION_DATABASE_URL) and refuses the runtime credential. The
// event id must be repeated with --confirm. See docs/dashboard.md "Purging a secret".
import type { Command } from "commander";
import { DEFAULT_OWNER_DSN_ENV, runPurge } from "../../remote/purge.js";
import { printJson } from "../output.js";

export type PurgeCliOptions = { confirm?: string; ownerDsnEnv?: string; wholeChain?: boolean };

export function registerLifePurge(life: Command): void {
  life
    .command("purge <eventId>")
    .description(
      "PHYSICALLY delete an event (and with --whole-chain every version of it), its sources, edges, entity links, vectors and the blobs no other event owns. Owner credential only; irreversible; audited as event.purge."
    )
    .option("--confirm <eventId>", "repeat the event id to confirm")
    .option("--owner-dsn-env <name>", "environment variable holding the owner / migration database URL", DEFAULT_OWNER_DSN_ENV)
    .option("--whole-chain", "purge every version of the event's supersedes chain")
    .action(async (eventId: string, options: PurgeCliOptions) => {
      const result = await runPurge({
        eventId,
        confirm: options.confirm ?? "",
        wholeChain: Boolean(options.wholeChain),
        ownerDsnEnv: options.ownerDsnEnv
      });
      printJson({ ok: result.storage.every((item) => item.outcome !== "failed"), ...result });
      if (result.storage.some((item) => item.outcome === "failed")) process.exitCode = 1;
    });
}
