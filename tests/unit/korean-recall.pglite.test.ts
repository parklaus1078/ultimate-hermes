// Korean particles in recall queries: the stem of '마이그레이션은' must find an event whose body
// says '마이그레이션을' with embeddings disabled (lexical lists only), as hermes_runtime on PGlite.
import { readdir, readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));

vi.mock("../../src/db/client.js", () => {
  const run = async (target: { query: PGlite["query"] }, text: string, params: unknown[] = []) => {
    const result = await target.query<Row>(text, params);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  };
  return {
    query: (text: string, params?: unknown[]) => run(holder.db, text, params),
    withTransaction: (fn: (client: { query: (text: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) =>
      holder.db.transaction((tx) => fn({ query: (text: string, params?: unknown[]) => run(tx, text, params) }))
  };
});

import { particleStems } from "../../src/remote/koreanParticles.js";
import { resetLifeEmbeddingProvider } from "../../src/remote/embeddingPipeline.js";
import { resetRecallCaches } from "../../src/remote/lifeArchive.js";
import { remoteTools } from "../../src/remote/tools.js";

const originalEnv = { ...process.env };

describe("particleStems", () => {
  it("strips trailing particles and keeps stems of at least two characters", () => {
    expect(particleStems("데이터베이스를")).toEqual(["데이터베이스"]);
    expect(particleStems("김지훈에게 인증서는, 게이트웨이의 판교로")).toEqual(["김지훈", "인증서", "게이트웨이", "판교"]);
    expect(particleStems("마이그레이션 database 이를")).toEqual([]);
  });
});

describe.sequential("Korean particle recall on PGlite (embeddings disabled)", () => {
  beforeAll(async () => {
    process.env.HERMES_EMBEDDING_PROVIDER = "disabled";
    process.env.HERMES_ALLOW_REMOTE_WRITES = "true";
    delete process.env.OPENAI_API_KEY;
    delete process.env.HERMES_EMBEDDING_API_KEY;
    resetLifeEmbeddingProvider();
    resetRecallCaches();
    const db = await PGlite.create({ extensions: { vector, pg_trgm } });
    holder.db = db;
    for (const role of ["anon", "authenticated", "service_role"]) await db.exec(`create role ${role} nologin`);
    await db.exec("create table schema_migrations (id text primary key, applied_at timestamptz not null default now())");
    const dir = new URL("../../src/db/migrations/", import.meta.url);
    for (const file of (await readdir(dir)).filter((name) => name.endsWith(".sql")).sort()) {
      await db.exec(await readFile(new URL(file, dir), "utf8"));
    }
    await db.exec(`
      insert into life_events (id, type, title, summary, body) values
        ('ko1', 'project', '다음 주 작업', null, '다음 주에 데이터베이스 마이그레이션을 진행한다.'),
        ('ko2', 'meeting', '회의', null, '김지훈 팀장과 일정 조율');
      set role hermes_runtime;
    `);
  });

  afterAll(async () => {
    process.env = { ...originalEnv };
    resetLifeEmbeddingProvider();
    await holder.db.close();
  });

  for (const [query, id] of [["데이터베이스를", "ko1"], ["마이그레이션은", "ko1"], ["김지훈에게", "ko2"]] as const) {
    it(`finds the body-only stem for '${query}'`, async () => {
      const response = (await remoteTools.recall_events({ query })) as {
        semanticRecall: string;
        results: Array<{ event: { id: string }; matchedBy: string[] }>;
      };
      expect(response.semanticRecall).toBe("disabled");
      expect(response.results.map((item) => item.event.id)).toContain(id);
      expect(response.results.find((item) => item.event.id === id)?.matchedBy).toContain("substring");
    });
  }
});
