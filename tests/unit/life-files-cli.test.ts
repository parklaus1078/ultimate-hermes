// `life upload --via-api`: the metadata header is checked locally before any request.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { uploadFile } from "../../src/cli/commands/life-files.js";

const originalEnv = { ...process.env };

describe.sequential("life upload --via-api", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "life-files-cli-"));
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
  });

  afterEach(async () => {
    process.env = { ...originalEnv };
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses metadata too long for the upload header with a clear message and sends nothing", async () => {
    const file = path.join(dir, "note.txt");
    await writeFile(file, "hello");
    const fetchImpl = vi.fn();
    await expect(
      uploadFile(
        file,
        { title: "Lease", summary: "가".repeat(1_200), viaApi: "https://archive.example", tokenEnv: "LIFE_TOKEN" },
        { fetchImpl: fetchImpl as unknown as typeof fetch, env: { LIFE_TOKEN: "t" } }
      )
    ).rejects.toThrow(/too long for --via-api/);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
