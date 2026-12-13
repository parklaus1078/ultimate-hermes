// Applies every src/db/migrations/*.sql file (in order, each in its own transaction,
// exactly like src/db/client.ts migrate()) to a fresh in-memory PGlite database with
// pgvector and pg_trgm, then runs optional extra SQL files (smoke checks) in order
// on the same database.
//
// Usage: node scripts/dev/migrate-check.mjs [repo-root] [extra.sql ...]
//   repo-root defaults to process.cwd(). Exit code 0 = all migrations and extra files applied cleanly.
// No network and no real database are touched: everything runs in-process.
import { PGlite } from "@electric-sql/pglite";
import { vector } from "@electric-sql/pglite-pgvector";
import { pg_trgm } from "@electric-sql/pglite/contrib/pg_trgm";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const args = process.argv.slice(2);
const repo = path.resolve(args[0] ?? process.cwd());
const extras = args
  .slice(1)
  .filter((file) => !file.includes("*")) // an unmatched shell glob stays literal; ignore it
  .sort((a, b) => path.basename(a).localeCompare(path.basename(b)));
const dir = path.join(repo, "src/db/migrations");
const db = await PGlite.create({ extensions: { vector, pg_trgm } });

// Supabase-like roles that the migrations may reference.
for (const role of ["anon", "authenticated", "service_role"]) {
  await db.exec(`do $$ begin if not exists (select 1 from pg_roles where rolname = '${role}') then create role ${role} nologin; end if; end $$;`);
}
await db.exec("create table if not exists schema_migrations (id text primary key, applied_at timestamptz not null default now())");

const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
let failed = false;
for (const file of files) {
  const sql = await readFile(path.join(dir, file), "utf8");
  try {
    await db.exec("begin");
    await db.exec(sql);
    await db.query("insert into schema_migrations (id) values ($1)", [file]);
    await db.exec("commit");
    console.log(`ok   ${file}`);
  } catch (error) {
    await db.exec("rollback").catch(() => {});
    console.log(`FAIL ${file}: ${error.message}`);
    failed = true;
    break;
  }
}
for (const extra of failed ? [] : extras) {
  try {
    const results = await db.exec(await readFile(path.resolve(extra), "utf8"));
    console.log(`ok   ${extra}`);
    const last = results.at(-1);
    if (last?.rows?.length) console.log(JSON.stringify(last.rows, null, 1).slice(0, 4000));
  } catch (error) {
    console.log(`FAIL ${extra}: ${error.message}`);
    failed = true;
  }
  // A failed smoke file may leave the role switched; reset so the next file starts as owner.
  await db.exec("reset role").catch(() => {});
}
await db.close();
process.exit(failed ? 1 : 0);
