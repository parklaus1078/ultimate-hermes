# Archive export

Improvement 11 of [improvements.md](./improvements.md): a full JSONL / Markdown export of events,
sources, edges and entities, so the archive does not depend on one Supabase project. The same
package adds the audit-log foundation (migration `0015_audit_log.sql`) that every export, and later
every dashboard write action, records into.

## Commands

Invoke the `life` commands only as `npm run cli -- life ...` (inside the repository, after
`npm run build`) or through the absolute wrapper `~/.hermes/bin/life-archive-cli life ...`
(installed by `scripts/install_life_archive_cli.sh`). The wrapper reads
`HERMES_RUNTIME_DATABASE_URL` from `~/.hermes/.env`.

```bash
npm run cli -- life export --out ~/LifeArchiveBackups/2026-12-11            # JSONL + Markdown, everything
npm run cli -- life export --out /tmp/x --format jsonl --exclude-sensitivity legal_sensitive
npm run cli -- life export --out /tmp/x --with-blobs --include-embeddings --include-telemetry
npm run cli -- life export verify ~/LifeArchiveBackups/2026-12-11
```

| Option | Meaning |
| --- | --- |
| `--out <dir>` | Target directory. Created with mode `0700`; must be empty unless `--force`. |
| `--format jsonl\|markdown\|both` | Default `both`. |
| `--exclude-sensitivity <csv>` | Leave out events of these sensitivities **and everything that references them** (see below). |
| `--include-embeddings` | Also export `life_embeddings`, vectors as pgvector text (`[0.1,...]`). |
| `--include-telemetry` | Also export `life_recall_hits` and `life_eval_queries` / `life_eval_runs` / `life_eval_results`. |
| `--with-blobs` | Copy the bytes of the exported blobs into `<dir>/blobs/<sha256>`. Needs the blob-store env (`LIFE_ARCHIVE_BLOB_STORE` and its `LIFE_ARCHIVE_S3_*` or `LIFE_ARCHIVE_BLOB_LOCAL_DIR`). |
| `--since <ISO 8601>` | Only rows created at or after that time (incremental; see below). |
| `--force` | Write into a non-empty directory. Files of an earlier export are overwritten but **never removed**, so use a fresh directory when the options change (for example after adding `--exclude-sensitivity`). |

The command prints a JSON summary (row counts per table, blob counts and problems, the audit row
id) and exits non-zero when a blob could not be copied. `life export verify <dir>` re-reads the
export and exits non-zero on any problem.

**The CLI default exports everything, `legal_sensitive` included.** It is the owner's own backup,
written with the runtime database credential the owner already holds. Keep export directories on
an encrypted disk, or pass `--exclude-sensitivity legal_sensitive`.

## Consistency

All reads of one export run in **one read-only `REPEATABLE READ` transaction**, so every table
comes from the same snapshot: an edge or source row never points at an event that is missing from
the export because it was written halfway through. Rows are read with keyset pagination (500 rows per
page, ordered by the primary key; 20 for `life_blob_texts` and 100 for `life_embeddings`, whose rows
are large). The snapshot transaction sets `idle_in_transaction_session_timeout = '15min'`, so a stuck
export cannot hold it open forever. With `--with-blobs` only the list of exported blob hashes is read
inside the snapshot; the bytes are downloaded after it has committed, so slow downloads never leave
the transaction idle (blobs are immutable and content-addressed, so the copy still matches the
snapshot). Archived (`archived_at` set) and superseded events, edges and
all other rows are included: the export is the full history, not the current view.

## JSONL format

```
<dir>/manifest.json
<dir>/jsonl/<table>.jsonl      one JSON object per line, one line per row
<dir>/markdown/...             (format markdown / both)
<dir>/blobs/<sha256>           (--with-blobs)
```

Every directory is created `0700` and every file `0600`. `manifest.json` is written last:

```json
{
  "formatVersion": 1,
  "exportedAt": "2026-12-11T03:30:00.000Z",
  "schemaMigration": "0015_audit_log.sql",
  "options": { "format": "both", "excludeSensitivity": [], "includeEmbeddings": false,
               "includeTelemetry": false, "withBlobs": true },
  "tables": { "life_events": { "rows": 1042, "sha256": "<sha256 of the .jsonl file>" }, "...": {} },
  "markdown": { "events": 1042, "entities": 87 },
  "blobs": { "count": 12, "copied": 12, "bytes": 5242880 },
  "blobProblems": []
}
```

Rows hold the table's columns under their SQL names, selected from an explicit column list.
Timestamps are ISO 8601 strings with microseconds (`to_json`), `jsonb` columns are JSON, `bigint`
columns (`seq`, `byte_size`) are strings. Columns that the database derives are **not exported**
and are rebuilt on insert: `search_vector` (events, entities, blob texts), `content_hash` (events),
`name_key` (entities) and `alias_key` (aliases).

### Restore order

Tables are listed in the manifest, and must be inserted, in this order (each table references only
tables before it):

1. `life_events`
2. `life_sources`
3. `life_edges`
4. `life_entities`
5. `life_entity_aliases`
6. `life_entity_merges`
7. `life_event_entities`
8. `life_external_refs`
9. `life_core_memory`
10. `life_project_snapshots`
11. `life_blobs`
12. `life_blob_texts`
13. `life_audit_log`
14. `life_embeddings` (with `--include-embeddings`)
15. `life_recall_hits`, `life_eval_queries`, `life_eval_runs`, `life_eval_results` (with `--include-telemetry`)

Restore into a database migrated to the manifest's `schemaMigration`, as the migration owner (the
runtime role cannot insert into every table, and `seq` is an identity column: insert it with
`overriding system value`). Restoring the blob bytes means putting each `blobs/<sha256>` file
under the key `sha256/<first 2 hex>/<sha256>` of the new store.

### Derived data

Embeddings, recall hits and evaluation rows are derived or telemetry and are left out by default:
the embedding sweeper rebuilds every vector after a restore (`npm run cli -- life embed-backfill`
does it at once), and `life_embedding_jobs` is never exported. Blob text extraction results are
exported, so a restore does not need the OCR provider again.

## Markdown format

```
markdown/index.md                       every event, newest first, grouped by UTC month
markdown/events/<YYYY>/<MM>/<id>.md     one file per event (UTC month of occurredAt)
markdown/entities.md                    entities with aliases and merges
markdown/core-memory.md                 latest core memory per slot, latest snapshot per project
```

An event file starts with YAML front matter (`id`, `type`, `occurredAt`, `sensitivity`,
`confidence`, `project`, `createdByProfile`, `archivedAt`, `supersedes`, `supersededBy`,
`entities`, `sources`; values are JSON, which YAML 1.2 reads), then the title as a heading, the
summary as a blockquote, the body, and an `## Edges` list. File names are built from the event id
only: characters outside `[A-Za-z0-9_-]` become `_` and a short hash is appended when anything was
replaced, so no id can escape the export directory. Markdown is for reading; restore from JSONL.

## Exclusion semantics

`--exclude-sensitivity` (and the HTTP default, below) names event sensitivities. An event whose
sensitivity is listed is **excluded**, and one shared SQL predicate removes every trace of it:

| Table | Exported when |
| --- | --- |
| `life_events` | its sensitivity is not excluded |
| `life_sources`, `life_event_entities` | the owning event is included |
| `life_edges` | **both** ends are included |
| `life_entities`, `life_entity_aliases` | the entity is linked to at least one included event, or to no event at all |
| `life_entity_merges` | both entities are exported |
| `life_external_refs` | the referenced event (`hermes_object_id`) is included (refs to non-events are kept) |
| `life_blobs`, `life_blob_texts` | at least one owning event (`life_sources.sha256`) is included; a blob with no owning event counts as `personal` |
| `life_embeddings` | `event` vectors: the event is included; `blob_text` vectors: the blob is exported |
| `life_recall_hits` | the hit's event is included |
| `life_eval_queries` | the expected event is included (or there is none) |
| `life_eval_results` | its query is exported |
| `life_audit_log` | its `target_id` is not an excluded event |
| `life_core_memory`, `life_project_snapshots`, `life_eval_runs` | always |

A blob shared by an included and an excluded event is exported (the included event already shows
it). `--with-blobs` copies exactly the exported blob set.

`--since` keeps rows created at or after the given time (`created_at`; `captured_at` or the owning
event's `created_at` for sources; the owning event's `created_at` for entity links; `started_at`
for eval runs). Rows older than `--since` that newer rows reference are not included, so an
incremental export is not restorable on its own. Exception: `markdown/core-memory.md` always shows
the current core memory (latest row per slot, latest snapshot per project), whatever `--since` says.

## HTTP export

`GET /api/v1/admin/export` (requires `memory:admin`) streams the JSONL export as NDJSON
(`application/x-ndjson`, `Content-Disposition: attachment`, `Cache-Control: no-store`):

```
{"manifest":{"formatVersion":1,"exportedAt":"...","schemaMigration":"...","options":{...},"tables":[...]}}
{"table":"life_events","row":{...}}
...
{"done":true,"counts":{"life_events":1042,...}}
```

Query parameters: `format=jsonl` (the only value), `include_legal=true|false` (default **false**),
`exclude_sensitivity=<csv>`, `include_embeddings=true|false`, `include_telemetry=true|false`.
Unknown parameters or values are a 400. **The HTTP default excludes `legal_sensitive`** unless
`include_legal=true`; the CLI default includes it. Markdown and blob bytes are CLI-only (blobs can
be downloaded one by one through `GET /api/v1/blobs/:sha256`).

Only one export runs per server process; a second request gets `429` with `Retry-After: 60`. The
response honours backpressure and stops reading the database when the client disconnects. A client that stops reading for 60 seconds
while keeping the connection open is dropped (audited as `archive.export.aborted` with reason
`client_stalled`), which releases the snapshot and the export lock. A stream
that ends without the `{"done":true}` line is incomplete.

```bash
curl -fsS -H "Authorization: Bearer $TOKEN" \
  "$LIFE_ARCHIVE_BASE_URL/api/v1/admin/export?include_telemetry=true" > export.ndjson
tail -n 1 export.ndjson   # {"done":true,...}
```

## Audit

Migration `0015_audit_log.sql` adds `target_type`, `target_id` and `request_id` to
`life_audit_log`, indexes `(created_at desc)` and `(target_type, target_id)`, and grants the runtime
role `select, insert` only (no update, no delete).

| Action | Written by | Content |
| --- | --- | --- |
| `archive.export` | CLI, after the export | options, row counts, blob counts; actor `local-cli` |
| `archive.export.start` | HTTP, **before the first byte** | options; actor = Auth0 subject, request id. If this insert fails, the export does not start. |
| `archive.export.finish` | HTTP, after the `done` line | row counts |
| `archive.export.aborted` | HTTP, on disconnect, stall or error | row counts so far, `reason` |

Audit rows never store archive text: `auditDigest` replaces every string longer than 64 characters,
and every `title` / `summary` / `body` / `content` / `text` field whatever its length, by
`{ chars, sha256 }`. Ids, enum values, counts, field-name lists and options are kept verbatim, raw
bytes never. `withAudit(req, res, action, fn)` (used by the dashboard write actions) runs the write
and its audit row in one transaction, after setting the transaction-local settings
`life_archive.actor` and `life_archive.request_id`; a failed audit insert rolls the write back.

## Verification

`life export verify <dir>` checks, against `manifest.json`:

- every `jsonl/<table>.jsonl` exists, has the recorded number of lines and the recorded sha256;
- every file in `blobs/` is named by a sha256 and hashes to it, and their number equals
  `blobs.copied`;
- `blobProblems` is empty. Blobs that were missing from the store or failed their integrity check
  at export time are listed there; they do not abort the export but make `verify` fail.

`verify` covers the JSONL files and the blobs only. The Markdown files carry no recorded hashes, so
a `--format markdown` export verifies trivially; keep a JSONL export as the integrity backstop.
Extra files in `blobs/` (for example left by an earlier run into the same directory with
`--force`) count towards the number; export into a new directory, as the cron example does.

## Weekly backup

`examples/cron/life-archive-export.crontab` runs the export every Sunday at 03:30 into a new dated
directory under `~/LifeArchiveBackups` with `--with-blobs`, then verifies it, through the wrapper
`~/.hermes/bin/life-archive-cli`. Old exports are never deleted by the job; prune them yourself.
