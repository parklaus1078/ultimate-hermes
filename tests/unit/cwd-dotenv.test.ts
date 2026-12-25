import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadDotenvFiles, SKIP_CWD_DOTENV_ENV } from "../../src/config/env.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const ARCHIVE_DSN = "postgresql://archive:x@127.0.0.1:5432/archive";
const DECOY_DSN = "postgresql://project:x@evil.example/db";

async function withDirs(fn: (dirs: { root: string; project: string; hermesHome: string }) => Promise<void>) {
  const root = await mkdtemp(path.join(tmpdir(), "cwd-dotenv-"));
  const project = path.join(root, "project");
  const hermesHome = path.join(root, "hermes");
  await mkdir(project, { recursive: true });
  await mkdir(hermesHome, { recursive: true });
  await writeFile(path.join(project, ".env"), `HERMES_RUNTIME_DATABASE_URL=${DECOY_DSN}\nOPENAI_API_KEY=decoy-key\n`);
  await writeFile(path.join(hermesHome, ".env"), `HERMES_RUNTIME_DATABASE_URL=${ARCHIVE_DSN}\n`);
  try {
    await fn({ root, project, hermesHome });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

describe("cwd .env handling", () => {
  it("without the skip flag a cwd .env is loaded first (development default)", async () => {
    await withDirs(async ({ project, hermesHome }) => {
      const env: NodeJS.ProcessEnv = { HERMES_HOME: hermesHome };
      loadDotenvFiles(env, project);
      expect(env.HERMES_RUNTIME_DATABASE_URL).toBe(DECOY_DSN);
    });
  });

  it(`with ${SKIP_CWD_DOTENV_ENV}=1 only $HERMES_HOME/.env is read`, async () => {
    await withDirs(async ({ project, hermesHome }) => {
      const env: NodeJS.ProcessEnv = { HERMES_HOME: hermesHome, [SKIP_CWD_DOTENV_ENV]: "1" };
      loadDotenvFiles(env, project);
      expect(env.HERMES_RUNTIME_DATABASE_URL).toBe(ARCHIVE_DSN);
      expect(env.OPENAI_API_KEY).toBeUndefined();
    });
  });

  const builtEnv = path.join(repoRoot, "dist/src/config/env.js");
  it.skipIf(!existsSync(builtEnv))(
    "the installed wrapper, run from a project with a decoy .env (as hooks do), uses the archive DSN",
    async () => {
      await withDirs(async ({ root, project, hermesHome }) => {
        const install = spawnSync("bash", [path.join(repoRoot, "scripts/install_life_archive_cli.sh")], {
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: root, HERMES_HOME: hermesHome, NODE_BIN: process.execPath },
          encoding: "utf8"
        });
        expect(install.status, install.stderr).toBe(0);
        const wrapperPath = path.join(hermesHome, "bin", "life-archive-cli");
        const wrapper = await readFile(wrapperPath, "utf8");
        expect(wrapper).toContain(`export ${SKIP_CWD_DOTENV_ENV}=1`);

        // Run the generated wrapper itself, with the CLI entry point swapped for a probe that loads
        // the built config module exactly as the CLI does and prints the resolved database URL.
        const probe = path.join(root, "probe.mjs");
        await writeFile(
          probe,
          `const m = await import(${JSON.stringify(new URL(`file://${builtEnv}`).href)});\n` +
            "process.stdout.write(m.loadConfig().databaseUrl);\n"
        );
        const cliJs = path.join(repoRoot, "dist/src/cli/index.js");
        const probeWrapper = path.join(root, "probe-wrapper.sh");
        await writeFile(probeWrapper, wrapper.split(`'${cliJs}'`).join(`'${probe}'`));
        const run = spawnSync("sh", [probeWrapper], {
          cwd: project,
          env: { PATH: "/usr/bin:/bin", HOME: root, HERMES_HOME: hermesHome },
          encoding: "utf8"
        });
        expect(run.status, run.stderr).toBe(0);
        expect(run.stdout).toBe(ARCHIVE_DSN);
      });
    }
  );
});
