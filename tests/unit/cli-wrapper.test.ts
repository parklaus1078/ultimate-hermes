import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (relative: string) => readFile(new URL(`../../${relative}`, import.meta.url), "utf8");

describe("Life Archive CLI wrapper and weekly evaluation scripts", () => {
  it("cron and launchd examples call the weekly script by its placeholder path and use the wrapper", async () => {
    for (const file of ["examples/cron/life-archive-eval.crontab", "examples/cron/com.life-archive.eval.plist"]) {
      const text = await read(file);
      expect(text, file).toContain("__REPO__/scripts/life_archive_weekly_eval.sh");
      expect(text, file).toContain("/.hermes/bin/life-archive-cli");
      expect(text, file).not.toMatch(/\bhermes\s+life\b/);
    }
    const crontab = await read("examples/cron/life-archive-eval.crontab");
    expect(crontab).toMatch(/^0 9 \* \* 1 __REPO__\/scripts\/life_archive_weekly_eval\.sh$/m);
  });

  it("the weekly script uses the absolute wrapper, fails closed and never uses bare `hermes life`", async () => {
    const script = await read("scripts/life_archive_weekly_eval.sh");
    expect(script).toContain('CLI="${LIFE_ARCHIVE_CLI:-$HOME/.hermes/bin/life-archive-cli}"');
    expect(script).toContain("set -euo pipefail");
    expect(script).toContain("umask 077");
    expect(script).toContain("<archive-data>");
    expect(script).toMatch(/--tools ""/);
    expect(script).toContain("--strict-mcp-config");
    expect(script).toContain("Aborting before sending data");
    expect(script).not.toMatch(/\bhermes\s+life\b/);
    // build_agent_command (the fail-closed check) runs before any archive data is read.
    expect(script.indexOf("\nbuild_agent_command\n")).toBeLessThan(script.indexOf("life eval sample-events"));
    expect((await stat(new URL("../../scripts/life_archive_weekly_eval.sh", import.meta.url))).mode & 0o111).not.toBe(0);
  });

  it("refuses AGENT=codex without the explicit opt-in and gives the agent a minimal environment", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "life-eval-script-"));
    try {
      const bin = path.join(root, "bin");
      const hermesHome = path.join(root, "hermes");
      await mkdir(bin, { recursive: true });
      const stub = async (name: string, body: string) => {
        await writeFile(path.join(bin, name), `#!/usr/bin/env bash\n${body}\n`);
        await chmod(path.join(bin, name), 0o755);
      };
      // Fake wrapper: records calls, writes one sampled event for --out.
      await stub("cli", [
        'echo "$*" >> "$CALLS_FILE"',
        'prev=""; for a in "$@"; do if [[ "$prev" == "--out" ]]; then echo \'[{"event_id":"e1"}]\' > "$a"; fi; prev="$a"; done'
      ].join("\n"));
      await stub("codex", [
        'if [[ "${2:-}" == "--help" ]]; then echo "--sandbox --skip-git-repo-check --output-last-message"; exit 0; fi',
        'while [[ $# -gt 0 ]]; do [[ "$1" == "--output-last-message" ]] && out="$2"; shift; done',
        'cat > /dev/null; env | sort > "$out"'
      ].join("\n"));
      await stub("claude", [
        'if [[ "${1:-}" == "--help" ]]; then echo "--print --output-format --tools --strict-mcp-config --mcp-config --setting-sources --disable-slash-commands --no-session-persistence"; exit 0; fi',
        "cat > /dev/null; env | sort"
      ].join("\n"));
      const script = fileURLToPath(new URL("../../scripts/life_archive_weekly_eval.sh", import.meta.url));
      const callsFile = path.join(root, "calls.txt");
      const run = (extra: Record<string, string>) => spawnSync("bash", [script], {
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: root,
          HERMES_HOME: hermesHome,
          LIFE_ARCHIVE_CLI: path.join(bin, "cli"),
          CALLS_FILE: callsFile,
          LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_SECRET: "super-secret",
          ...extra
        },
        encoding: "utf8"
      });
      const agentOutput = async () => {
        const [day = ""] = await readdir(path.join(hermesHome, "eval"));
        return readFile(path.join(hermesHome, "eval", day, "golden-questions.agent.json"), "utf8");
      };

      const refused = run({ AGENT: "codex" });
      expect(refused.status).not.toBe(0);
      const log = await readFile(path.join(hermesHome, "logs", "life-archive-eval.log"), "utf8");
      expect(log).toContain("codex cannot run tool-less; aborting before sending data");
      await expect(readFile(callsFile, "utf8")).rejects.toThrow(); // no data was sampled

      const optedIn = run({ AGENT: "codex", LIFE_ARCHIVE_EVAL_ALLOW_SANDBOXED_AGENT: "1" });
      expect(optedIn.status).toBe(0);
      const codexEnv = await agentOutput();
      expect(codexEnv).not.toContain("super-secret");
      expect(codexEnv).not.toContain("HERMES_HOME");
      expect(codexEnv).not.toMatch(new RegExp(`^HOME=${root}$`, "m"));
      expect(codexEnv).toMatch(/^HOME=.*life-archive-eval\.[^/]+\/home$/m);
      await rm(path.join(hermesHome, "eval"), { recursive: true });

      const claude = run({ AGENT: "claude" });
      expect(claude.status).toBe(0);
      const claudeEnv = await agentOutput();
      expect(claudeEnv).not.toContain("super-secret");
      expect(claudeEnv).not.toContain("HERMES_HOME");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("the installer writes an absolute exec wrapper and refuses to run without a build", async () => {
    const installer = await read("scripts/install_life_archive_cli.sh");
    expect(installer).toContain("set -euo pipefail");
    expect(installer).toContain("dist/src/cli/index.js");
    expect(installer).toContain("npm run build");
    expect(installer).toContain('export HERMES_HOME="\\${HERMES_HOME:-\\$HOME/.hermes}"');
    expect(installer).toContain("chmod 0755");
    expect(installer).not.toMatch(/\bhermes\s+life\b/);
  });

  it("documentation invokes life commands only through npm run cli or the wrapper", async () => {
    for (const file of ["README.md", "docs/recall-evaluation.md"]) {
      expect(await read(file), file).not.toMatch(/(^|[^-\w/])hermes\s+life\b/m);
    }
  });
});
