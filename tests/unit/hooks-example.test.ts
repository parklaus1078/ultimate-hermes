import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const read = (relative: string) => readFile(new URL(`../../${relative}`, import.meta.url), "utf8");

type HookGroup = { matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> };

describe("capture-trigger hook examples", () => {
  it("the Claude Code example calls the CLI wrapper placeholder on PreCompact and SessionEnd", async () => {
    const text = await read("examples/hooks/claude-code/settings.json");
    const settings = JSON.parse(text) as { hooks: Record<string, HookGroup[]> };
    expect(text).toContain("__LIFE_ARCHIVE_CLI__");
    expect(text).not.toMatch(/\bhermes\s+life\b/);
    for (const event of ["PreCompact", "SessionEnd"]) {
      const hooks = settings.hooks[event]!.flatMap((group) => group.hooks);
      expect(hooks).toEqual([{ type: "command", command: "__LIFE_ARCHIVE_CLI__ life checkpoint --from-hook", timeout: 30 }]);
    }
    const start = settings.hooks.SessionStart!.flatMap((group) => group.hooks);
    expect(start).toHaveLength(1);
    // Claude Code adds SessionStart stdout to the context: the core memory (already framed as
    // stored notes by the renderer) is injected directly, then the context_pack reminder.
    expect(start[0]!.command).toMatch(/^__LIFE_ARCHIVE_CLI__ life core-memory show --markdown --max-chars \d+ 2>\/dev\/null; echo /);
    expect(start[0]!.command).toContain("context_pack");
    expect(start[0]!.timeout).toBeGreaterThan(0);
  });

  it("docs and the codex example never use a bare `hermes life` command", async () => {
    for (const file of ["docs/capture-triggers.md", "examples/hooks/codex/README.md", "scripts/install_life_archive_hooks.sh"]) {
      const text = await read(file);
      expect(text, file).not.toMatch(/\bhermes\s+life\b/);
    }
    expect(await read("examples/hooks/codex/README.md")).toContain("/.hermes/bin/life-archive-cli");
  });

  it("the installer prints the snippet with the absolute wrapper and merges it idempotently", async () => {
    const script = fileURLToPath(new URL("../../scripts/install_life_archive_hooks.sh", import.meta.url));
    expect((await stat(script)).mode & 0o111).not.toBe(0);
    const root = await mkdtemp(path.join(tmpdir(), "life-hooks-"));
    try {
      const hermesHome = path.join(root, "hermes home");
      const wrapper = path.join(hermesHome, "bin", "life-archive-cli");
      await mkdir(path.dirname(wrapper), { recursive: true });
      await writeFile(wrapper, "#!/bin/sh\n");
      await chmod(wrapper, 0o755);
      const env = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, HERMES_HOME: hermesHome };

      const printed = spawnSync("bash", [script], { env, encoding: "utf8" });
      expect(printed.status).toBe(0);
      const snippet = JSON.parse(printed.stdout) as { hooks: Record<string, HookGroup[]> };
      expect(snippet.hooks.PreCompact![0]!.hooks[0]!.command).toBe(`'${wrapper}' life checkpoint --from-hook`);
      expect(printed.stdout).not.toContain("__LIFE_ARCHIVE_CLI__");

      const target = path.join(root, "claude", "settings.json");
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, JSON.stringify({ model: "x", hooks: { SessionEnd: [{ hooks: [{ type: "command", command: "other" }] }] } }));
      for (let run = 0; run < 2; run += 1) {
        const merged = spawnSync("bash", [script, "--write", target], { env, encoding: "utf8" });
        expect(merged.status, merged.stderr).toBe(0);
      }
      const settings = JSON.parse(await readFile(target, "utf8")) as { model: string; hooks: Record<string, HookGroup[]> };
      expect(settings.model).toBe("x");
      expect(settings.hooks.SessionEnd!.flatMap((group) => group.hooks.map((hook) => hook.command))).toEqual([
        "other",
        `'${wrapper}' life checkpoint --from-hook`
      ]);
      expect(settings.hooks.PreCompact).toHaveLength(1);
      expect(settings.hooks.SessionStart).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
