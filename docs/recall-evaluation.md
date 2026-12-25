# Recall evaluation

Improvement 10 of [improvements.md](./improvements.md): measure whether retrieval changes help,
before and after every change, and weekly.

Two complementary measurements:

| Set | How it is built | What is measured |
| --- | --- | --- |
| **golden** | A model writes the question the owner would plausibly ask to find a sampled event. | Mechanical: is that event in the top k? recall@1/3/5/10 and MRR. |
| **real** | Distinct queries sampled from `life_recall_hits` (what clients really asked), re-run now. | A model grades each returned result 0/1/2; precision@5 and nDCG@5. |

Both sets are **refreshed, not regenerated**: old questions are kept and a few are added per week
(golden: events created after the newest golden question first; real: new logged queries up to a
cap of 100), so numbers stay comparable between runs.

## Data model (migration `0008_recall_evaluation.sql`)

- `life_recall_hits` (written on every recall by the MCP server and the Hermes plugin) now also
  records `rank` (1-based), `tool` (`recall_events`, `timeline`, `context_pack`,
  `project_status`; plugin: `prefetch`, `life_recall`, `life_timeline`, `life_project_status`),
  `fusion` (`max` before migration 0009 / P02, `rrf` since reciprocal rank fusion) and `filters`
  (`{type, sensitivity, project, entity}`; `entity` since P07; stored filters are passed again when a sampled real query is re-run). A recall with zero results is logged as one row with
  `event_id` null and `match_kind` `none`. A failed insert is logged as one JSON warn line
  (`recall_hit_insert_failed`) and never fails the read. Rows written before 0008 have a NULL
  tool and are ignored by sampling.
- `life_eval_queries` (golden/real questions), `life_eval_runs` (one row per finished run with
  `metrics` and `config`: git sha, transport, server version, URL host, semantic-recall status,
  k) and `life_eval_results` (per query: rank, top ids, grades). The runtime role may only select
  and insert; nothing is updated or deleted.

## Marker session ids

Evaluation traffic must not pollute `life_recall_hits`. Every recall whose session id starts with
`eval:` or `dashboard:` is not logged (`UNTRACKED_SESSION_PREFIXES` in
`src/remote/lifeArchive.ts`, mirrored in the Python plugin):

- golden runs use `eval:<runId>`,
- real-query re-runs use a fresh `eval:real:<uuid>` per call,
- the management dashboard (later) uses `dashboard:...`.

## Transports

Evaluation goes through the same MCP path real clients use (`recall_events`):

- **http** (default when `LIFE_ARCHIVE_EVAL_URL` is set): the deployed service, including
  Auth0, Render and the production embedding configuration. This is the number that matters.
  Authentication: `--auth client-credentials` (default) fetches a `memory:read` token for a
  dedicated Auth0 Machine-to-Machine application; `--auth token-env --token-env NAME` uses a
  bearer token from an environment variable instead.
- **stdio**: spawns this checkout's `dist/src/mcp/server.js` against the database configured in
  the environment. Use it to measure an unreleased local change before deploying it.

Runs are stored through `HERMES_RUNTIME_DATABASE_URL` in both cases, and a run is only compared
with the previous run of the same transport.

## Commands

All commands are in the `life eval` group of the repository CLI. Inside the repository (after
`npm run build`) run them as `npm run cli -- life eval ...`; from hooks and cron use the wrapper
`~/.hermes/bin/life-archive-cli life eval ...` (see "Local CLI" in the README). Output files are
written with mode 0600.

| Command | Purpose |
| --- | --- |
| `sample-events --n <number\|auto> [--include-legal] --out <file>` | Events that need a golden question. `auto` = 60 for the first set, then 8 per refresh. Excludes archived, `hermes_turn` and (by default) `legal_sensitive` events and events that already have one. |
| `import-golden --file <f> --source <text>` | Import `[{event_id, question}]` (raw JSON, a fenced block, or the `claude -p --output-format json` envelope). Unknown event ids and duplicates are skipped. |
| `run --kind golden [--k 10] [--label <l>] [--limit <n>] [transport options]` | Run every golden question through `recall_events`; prints recall@k, MRR and the delta to the previous golden run of the same transport. Scoring is chain-aware: recall returns only version-chain heads, so when the expected event was superseded the head of its chain also counts as a hit. |
| `sample-real [--n 20] [--max 100] [--k 5] [--include-legal] --out <file> [transport options]` | Register up to n new real queries (only `recall_events` / `life_recall`, 3-1000 characters, no marker sessions, no `legal_sensitive` filter) and write grading tasks `[{query_id, query, results:[{event_id, rank, title, summary}]}]` (`rank` = true position in the recall response). Results with `legal_sensitive` events are dropped unless `--include-legal`. |
| `import-grades --file <f> --tasks <tasks-file> [--label <l>]` | Import `[{query_id, grades:[{event_id, grade 0-2}]}]` and store a `real` run with precision@5 / nDCG@5. Grades are matched to the `sample-real` tasks by `event_id` and scored in the tasks' rank order: unknown ids are ignored, results the grader skipped score 0, a repeated `query_id` keeps its first occurrence, and stored `top_ids` come from the tasks. Results dropped as `legal_sensitive` are left out of the vector (their neighbours keep their true `rank`). precision@5 divides by the number of results when fewer than 5 came back. |
| `report [--last 10]` | Recent runs with their metrics. |

Recall results now carry summaries, not bodies. `sample-real` tasks therefore grade on the title
and the `summary` field as `recall_events` returns it: the stored summary, or the first 280 body
characters (with `...` when cut) for events that have none. Golden sampling reads the database
directly and is unchanged. Recall scoring compares ids only, so the summary change does not move
recall@k / MRR; the `context_pack` rewrite does not affect evaluation either (it is not an eval
transport, and only its relevant-records layer writes `life_recall_hits`, with tool `context_pack`).

Transport options: `--transport stdio|http`, `--url <mcp url>`, `--auth client-credentials|token-env`,
`--token-env <NAME>` (default `LIFE_ARCHIVE_EVAL_TOKEN`).

## Before/after procedure for a retrieval change

1. On the currently deployed version: `npm run cli -- life eval run --kind golden --label before-<change>`
   (http transport if configured; otherwise stdio against the same database).
2. Apply the change (for a migration: apply it first, see the deploy order in the README).
3. Run again with `--label after-<change>` on the same transport. The printed `delta` compares with
   the previous run of that transport; `report` lists both.
4. Record the baseline **before** deploying the embeddings package (P02), and again after.

### Results: embeddings package (P02)

P02 replaced max-score merging with reciprocal rank fusion, added the OR tsquery, index-friendly
trigram and escaped substring lists, chunked embeddings and the retry queue. The numbers below
must come from real runs against the live archive; none were recorded while implementing the
package (no database was reachable from the development environment).

| Run | Transport | k | recall@1 | recall@5 | MRR | semanticRecall |
| --- | --- | --- | --- | --- | --- | --- |
| before-p02 | _pending_ | | | | | |
| after-p02 (after the backfill finished) | _pending_ | | | | | |

Fill it from `npm run cli -- life eval report --last 10`.

## Weekly headless run

`scripts/life_archive_weekly_eval.sh` runs the whole loop:
sample-events --n auto -> agent writes questions -> import-golden -> run golden -> sample-real ->
agent grades -> import-grades -> report.

- The agent is `claude -p` (default) or `codex exec` (`AGENT=codex`) on your subscription plan.
  It runs in an empty temporary directory with the task on stdin, wrapped in `<archive-data>`
  markers that the prompts (`scripts/eval/prompts/`) declare as untrusted data.
- claude is invoked tool-less: `--tools ""`, `--strict-mcp-config` with an empty MCP config,
  `--setting-sources project` (only the empty temp directory, so no user hooks or plugins),
  `--disable-slash-commands`, `--no-session-persistence`, `--output-format json`. The script
  checks that the installed CLI supports every one of these flags and exits non-zero **before
  sending any data** if one is missing.
- codex cannot run tool-less: it keeps its shell tool, and `--sandbox read-only` blocks writes
  and network but can still read local files (for example `~/.hermes/.env` with the runtime DSN
  and the eval client secret, or `~/.ssh`). The archive data on stdin is untrusted, so a
  prompt-injected event could make codex read such a file and send it to the model. The script
  therefore **refuses `AGENT=codex`** ("codex cannot run tool-less; aborting before sending
  data") unless you opt in explicitly with `LIFE_ARCHIVE_EVAL_ALLOW_SANDBOXED_AGENT=1`. With the
  opt-in, codex runs as `codex exec --sandbox read-only --skip-git-repo-check
  --output-last-message <file> -` in the empty directory, with `HOME` set to an empty temporary
  directory (`CODEX_HOME` still points at your codex login) and the same fail-closed flag check.
  Absolute paths remain readable, so prefer claude.
- The agent never inherits the script's environment: it runs under `env -i` with only `PATH`,
  `HOME`, `LANG`, `TMPDIR`, `USER`, `LOGNAME`, `TERM` and the variables its CLI needs to
  authenticate (`ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CONFIG_DIR` for claude;
  `CODEX_HOME`, `OPENAI_API_KEY` for codex). `HERMES_HOME`, DSNs and eval secrets are not passed.
- The agent's output is only ever parsed by `import-golden` / `import-grades` (zod schemas).
- Work files go to `~/.hermes/eval/<date>/` (0700, files 0600), the log to
  `~/.hermes/logs/life-archive-eval.log`. Tokens are never echoed.
- Schedule it with `examples/cron/life-archive-eval.crontab` or the launchd agent
  `examples/cron/com.life-archive.eval.plist` (Mondays 09:00). Replace `__REPO__` and `__HOME__`
  with absolute paths and make sure the PATH in the entry contains the `claude` (or `codex`)
  binary.

## Data flow and privacy

The weekly run sends archive content to the agent's model provider (Anthropic for claude,
OpenAI for codex):

- golden sampling: event title, summary, type, date and the first 1,500 characters of the body;
- real grading: the logged query text and the title and summary of each returned result.

`legal_sensitive` events are excluded from golden sampling, real queries whose logged filter was
`legal_sensitive` are never sampled, and `legal_sensitive` results are removed from grading tasks
(all three can be overridden with `--include-legal`). Personal and confidential events are sent.
Acknowledge this before installing the cron entry.

## Operator steps

1. `npm run build && scripts/install_life_archive_cli.sh` (installs `~/.hermes/bin/life-archive-cli`).
2. Put `HERMES_RUNTIME_DATABASE_URL` (and, if used, the embedding settings) into `~/.hermes/.env`
   and `chmod 600 ~/.hermes/.env`.
3. Apply migration 0008 with the migration-only credential before deploying this release, then
   re-run `scripts/install_life_archive.sh` so the installed Hermes plugin logs `tool`, `rank` and
   `filters` on every `life_recall` (until then it writes legacy rows with `tool = NULL`, which
   `sample-real` skips).
4. Record a baseline: `npm run cli -- life eval sample-events --n auto --out /tmp/golden.json`,
   have a model write the questions (or run the weekly script once), `import-golden`, then
   `run --kind golden --label baseline`.
5. For the weekly run through the deployed service:
   - In Auth0, create a Machine-to-Machine application authorised for the Life Archive API with
     the scope `memory:read` only.
   - Add `<client_id>@clients` to `LIFE_ARCHIVE_AUTH0_ALLOWED_SUBJECTS` on Render.
   - Put `LIFE_ARCHIVE_EVAL_URL` (the `/mcp` URL), `LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_ID`,
     `LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_SECRET`, `LIFE_ARCHIVE_AUTH0_ISSUER` and
     `LIFE_ARCHIVE_AUTH0_AUDIENCE` into `~/.hermes/.env` (the id/secret may instead be stored in
     the secret store under service `life-archive-eval`, accounts `client_id` / `client_secret`).
   - Install the cron or launchd entry; make sure `claude` (or `codex`) is logged in.
   - If `LIFE_ARCHIVE_AUTH0_SESSION_STARTED_AT_CLAIM` is set on Render, the server rejects every
     token without that claim ("missing the configured Life Archive session start claim"). The
     Post-Login Action that adds it never runs for client-credentials grants, so the M2M token
     needs the claim from an Auth0 Credentials Exchange (M2M) Action; otherwise use
     `--auth token-env` or `--transport stdio` for the weekly run. The API's access-token lifetime
     must also stay within `LIFE_ARCHIVE_AUTH0_MAX_ACCESS_TOKEN_LIFETIME_SECONDS` for M2M tokens.
