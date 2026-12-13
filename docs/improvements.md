## Description
This document describes the features and points that need to be improved.

Goal: the best ontology system, which can load the contexts I ask for into different MCP clients (LLMs)
as much as possible, so that I don't need to be afraid of losing my contexts upon switching models and
sessions.

State of the live archive when this was written (2026-12-01): 1,054 events, 273 sources,
205 external refs, 0 embeddings, pgvector 0.8.2.

## Summary

| # | Improvement | Why | Order |
| --- | --- | --- | --- |
| 1 | Vector embeddings (enable + fix) | Recall quality, especially Korean | 1 |
| 2 | Graph edges (`life_edges`) | Connect events; basis for handoff and versioning | 2 |
| 3 | Version chains (`supersedes`) | Stale memories must not rank equal to current ones | 2 |
| 4 | Checkpoint nodes + capture triggers | Unwritten session state cannot be recalled | 3 |
| 5 | Core memory | Same baseline context in every client | 3 |
| 6 | Summary-first recall, fetch by id, budgeted `context_pack` | Simplified context first, detail on request | 4 |
| 7 | Entities | Turn the event log into an ontology | 5 |
| 8 | Capture deduplication | Several clients write the same fact | 5 |
| 9 | Unstructured data storage | Images, PDFs, raw sources | 6 |
| 10 | Recall evaluation | Know whether retrieval changes helped | with 1, then weekly |
| 11 | Export | The archive must not depend on one Supabase project | 7 |
| 12 | Management dashboard | Review and correct the data without going through an LLM | read-only after 2-3, write actions after 7 |

## Features

### 1. Vector embeddings

Current version queries the relevant rows through FTS and fuzzy text search.

The pipeline is already built but switched off: `life_embeddings`, the HNSW index, capture-time
embedding, query embedding, and `scripts/backfill_life_embeddings.py` all exist, while `render.yaml`
sets `HERMES_EMBEDDING_PROVIDER=disabled`.

The real problem at the current size is recall quality, not speed. `plainto_tsquery('simple')` requires
every term to match and has no Korean morphology, so `프로젝트를` does not match `프로젝트`.

- Enable the `http` provider on Render and backfill the existing events.
- Replace score merging. `mergeRecall` takes the max of FTS rank, trigram similarity and cosine score,
  which are not comparable. Use reciprocal rank fusion.
- Chunk long events. Each event is embedded as one vector, and a 20k-character body can exceed the
  model's input limit.
- Stop swallowing failures. The `catch` in `captureEvent` returns `"failed"` with no retry; add a retry
  queue or a periodic backfill of events without embeddings.
- For later scale: `body ilike '%q%'` has no trigram index, and `similarity() > 0.12` cannot use the
  existing trigram indexes (the `%` operator can).

### 2. Graph edges

Events have no relations to each other today, and "project" is an `ilike` on a metadata string.

- Add one append-only table: `life_edges (id, from_id, to_id, relation, created_at, metadata)`.
- Add a `relates_to` argument to `capture_event` (target id + relation), so edges are created at capture
  time. Without this nothing creates the edges and the graph stays empty.
- Resuming work becomes a traversal: start at the project's latest ticket and walk the edges. This is
  done inside `context_pack`; no separate `resume` tool.

### 3. Version chains

The archive stays append-only. This is intended.

- A new row points at the old row with a `supersedes` edge in `life_edges`. The old row is never
  modified.
- Default recall returns chain heads only. Older versions are reachable by walking the chain or with an
  `include_history` flag.
- One successor per node: a unique index on the superseded id. If two clients supersede the same node,
  the second gets a conflict instead of creating two "current" versions.

### 4. Checkpoint nodes and capture triggers

The graph fixes the reading half of a session handoff. It cannot recall what was never written: what
was tried and rejected, a half-made decision, the next step. Remote clients only write when the model
happens to call `capture_event`, and the Hermes plugin's auto-capture is a keyword regex on user turns.

- Add a `session` (or `checkpoint`) event type holding goal, state, decisions, open questions and next
  steps, linked by edges to the project and the tickets it touched.
- Add server `instructions` to the MCP server telling the model when to recall and when to capture.
- Use session-end or pre-compaction hooks to write the checkpoint where the client supports them.

### 5. Core memory

- A small always-loaded profile: who I am, preferences, active projects.
- Returned at the start of every session, in every client.
- `life_project_snapshots` exists for the per-project part but nothing uses it.

### 6. Summary-first recall

`recall_events` and `context_pack` return the full body of every hit, and there is no fetch-by-id tool.

- Recall returns summaries and ids.
- Add a tool to fetch the full body or the raw source of one event by id.
- `context_pack` takes a token budget and layers core memory, project state, relevant decisions, then
  recent events, with ids for drill-down. Remove the hardcoded boilerplate.

### 7. Entities

`life_entities` and `life_event_entities` are in the schema, but no code reads or writes them.

- Typed entities (person, project, organization, tool, concept) with aliases.
- Supplied at capture time through an `entities` argument, with name and alias resolution on the server.
- Entity-centric recall: everything connected to X.

### 8. Capture deduplication

- Idempotency key on `capture_event`.
- Near-duplicate check by content hash, and by embedding once item 1 is on.

### 9. Unstructured data storage

Unstructured data like images, PDFs and the raw source of a context need to be stored within the
system, so that it provides not only the simplified context but also the detailed context on request.

`life_sources` already holds `source_uri` and `sha256`, so the pointer model exists. Missing are the
byte store, text extraction, and a way to get files in.

- Store bytes in Supabase Storage, content-addressed by sha256.
- Use Google Drive as an import source, not the store. Drive files can be edited or deleted, which
  breaks hash provenance, and it adds a second OAuth dependency on the server.
  `src/adapters/google/drive.ts` is currently a health-check stub.
- Ingestion needs a non-MCP path (signed upload URL or CLI). Chat clients cannot reliably pass binaries
  through tool arguments.
- Extract text from PDFs and images so the content is searchable and embeddable.

### 10. Recall evaluation

`life_recall_hits` is written on every recall but never read.

- Golden set: sample 50-100 events once and have a model write the question I would plausibly ask to
  find each one. The check is mechanical: is that event in the top k (recall@k, MRR).
- Real queries: sample from `life_recall_hits` and have a model grade relevance.
- Refresh, don't regenerate: add a few queries per week for new events and keep the old ones, so
  results stay comparable between runs.
- Schedule: weekly, headless, with a frontier model on a subscription plan (`claude -p` or `codex exec`
  from a local cron), through the same MCP path real clients use.
- Also run on demand before and after every retrieval change, starting with item 1.
- Tag evaluation traffic with a marker session id so it does not pollute `life_recall_hits`.

### 11. Export

- A full JSONL/Markdown export of events, sources, edges and entities.

### 12. Management dashboard

The data can only be seen and changed through an LLM client or SQL today. I need a dashboard to manage
it directly.

- A web UI served by the same Life Archive service, behind the existing Auth0 login, requiring
  `memory:admin`. Not Supabase Studio: it bypasses the append-only rules and the runtime role.
- Read-only first:
  - Browse, search and filter events (type, project, sensitivity, confidence, date).
  - Event detail: full body, sources, edges, and the version chain.
  - Graph view of a project: tickets, checkpoints and related events.
  - Health: counts, events without embeddings, failed embeddings, weekly evaluation results (item 10).
- Write actions keep the append-only rule:
  - Editing an event creates a new version with a `supersedes` edge (item 3). It never updates the row.
  - Removing an event sets `archived_at`. No physical delete.
  - Add or remove edges, merge duplicate events (item 8) and duplicate entities (item 7).
  - Confirm an `agent_inferred` event as `human_confirmed`.
  - Edit the core memory (item 5).
  - Upload files (item 9).
- Every write action goes to `life_audit_log`.

## Implementation status

All twelve improvements are implemented (release 0.5.0, branch `feat/archive-improvements`), in
twelve packages applied in dependency order. Node migrations are canonical; the Python Hermes
plugin feature-detects the new tables and columns (its `schema.sql` stays at the 0002 baseline).

| # | Improvement | Package | Migration | Documentation |
| --- | --- | --- | --- | --- |
| 1 | Vector embeddings | P02 | `0009_embedding_chunks.sql` | [README: Embeddings](../README.md#embeddings) |
| 2 | Graph edges | P03 (traversal in `context_pack`: P06) | `0010_life_edges.sql` | [README: Edges and version chains](../README.md#edges-and-version-chains) |
| 3 | Version chains | P03 | `0010_life_edges.sql` | [README: Edges and version chains](../README.md#edges-and-version-chains) |
| 4 | Checkpoint nodes and capture triggers | P04 | none | [capture-triggers.md](./capture-triggers.md) |
| 5 | Core memory | P05 | `0011_core_memory.sql` | [README: Core memory](../README.md#core-memory) |
| 6 | Summary-first recall, `get_event`, budgeted `context_pack` | P06 | none | [README: Summary-first recall](../README.md#summary-first-recall-get_event-context_pack) |
| 7 | Entities | P07 | `0012_entities.sql` | [README: Entities](../README.md#entities) |
| 8 | Capture deduplication | P08 | `0013_capture_dedup.sql` | [README: Deduplication](../README.md#deduplication) |
| 9 | Unstructured data storage | P09 | `0014_blob_storage.sql` | [unstructured-storage.md](./unstructured-storage.md) |
| 10 | Recall evaluation | P01 | `0008_recall_evaluation.sql` | [recall-evaluation.md](./recall-evaluation.md) |
| 11 | Export (and the audit-log foundation) | P10 | `0015_audit_log.sql` | [export.md](./export.md) |
| 12 | Management dashboard: read-only (P11), write actions, DB-enforced archive audit, purge (P12) | P11, P12 | `0016_dashboard_write.sql` | [dashboard.md](./dashboard.md) |

### Manual operator steps

These cannot be done inside the repository:

1. **Deploy order (every release with a migration).** Run
   `HERMES_MIGRATION_DATABASE_URL=<owner DSN> npm run db:migrate` against production BEFORE the
   commit reaches the Render auto-deploy branch; the web process refuses to boot until the newest
   migration (`0016_dashboard_write.sql`) is applied.
2. **Local CLI.** `npm run build && scripts/install_life_archive_cli.sh`; put
   `HERMES_RUNTIME_DATABASE_URL` (and, if used, `HERMES_EMBEDDING_PROVIDER` /
   `HERMES_EMBEDDING_API_KEY`, `LIFE_ARCHIVE_EVAL_*`) into `~/.hermes/.env` (chmod 600).
3. **Embeddings.** Set `HERMES_EMBEDDING_API_KEY` in the Render dashboard (`render.yaml` declares it
   `sync: false` and sets the provider to http explicitly). The sweeper then backfills the existing
   events; optionally `npm run cli -- life embed-backfill`. Immediately after applying 0009 re-run
   `scripts/install_life_archive.sh` so the installed Hermes plugin stops using the dropped
   4-column `ON CONFLICT` target, and never run an old copy of
   `scripts/backfill_life_embeddings.py` afterwards. On production run
   `select show_trgm('프로젝트')` once to confirm pg_trgm handles Korean under the live `lc_ctype`.
4. **Evaluation.** Record the baseline `npm run cli -- life eval run --kind golden` before deploying
   the embedding changes and again after. For the weekly run through the deployed service: create
   an Auth0 Machine-to-Machine application authorised for the Life Archive API with scope
   `memory:read` only, add `<client_id>@clients` to `LIFE_ARCHIVE_AUTH0_ALLOWED_SUBJECTS` on Render,
   put `LIFE_ARCHIVE_EVAL_URL`, `LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_ID` and
   `LIFE_ARCHIVE_EVAL_AUTH0_CLIENT_SECRET` into `~/.hermes/.env`, and install the cron / launchd
   entry from `examples/cron` (needs a logged-in `claude` or `codex` CLI).
5. **Capture triggers.** Re-run `scripts/install_life_archive.sh`; run
   `scripts/install_life_archive_hooks.sh` to print / install the Claude Code hook snippet.
6. **Core memory.** Write the initial profile with
   `npm run cli -- life core-memory set --slot identity --file <f>` or in the dashboard
   (`#/core-memory`); MCP clients can only write project snapshots unless
   `LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES=all`.
7. **Entities.** Optional one-off `npm run cli -- life entities backfill-projects` (the sweeper does
   it continuously anyway).
8. **Storage.** Create a dedicated Supabase project, or at least confirm the private bucket is the
   only bucket (S3 access keys are project-wide and bypass storage RLS); generate S3 access keys;
   set `LIFE_ARCHIVE_S3_*` (and optionally `HERMES_OCR_*`) on Render. Drive import (local only):
   `npm run cli -- life drive-auth` once (consent for `drive.readonly`; the token is stored in the
   secret store).
9. **Dashboard.** Create an Auth0 Single Page Application (callback URL `<base>/dashboard`, allowed
   web origin `<base>`, refresh-token rotation off, API access-token lifetime <= 3600 s), grant the
   owner `memory:read`, `memory:write` and `memory:admin`, set
   `LIFE_ARCHIVE_AUTH0_DASHBOARD_CLIENT_ID` on Render. Write actions also need
   `HERMES_ALLOW_REMOTE_WRITES=true`.
10. **Privacy decisions to acknowledge.** (a) The http embedding / OCR providers receive personal
    and confidential text (`legal_sensitive` stays excluded unless
    `HERMES_EMBED_LEGAL_SENSITIVE=true`); (b) the weekly evaluation sends event titles, summaries,
    body excerpts and recall results (`legal_sensitive` excluded by default) to the `claude` /
    `codex` CLI model; (c) hook checkpoints store redacted transcript excerpts as `confidential`.
11. **Weekly integrity backstop.** Schedule
    `~/.hermes/bin/life-archive-cli life export --out <dir> --with-blobs` (`examples/cron`).
12. **Purging a secret** (only when needed): rotate the secret, then
    `HERMES_MIGRATION_DATABASE_URL=<owner DSN> npm run cli -- life purge <id> --confirm <id>`
    ([dashboard.md](./dashboard.md#purging-a-secret)).
