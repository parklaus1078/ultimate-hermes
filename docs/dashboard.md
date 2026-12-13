# Management dashboard

Improvement 12 of [improvements.md](./improvements.md): a web UI, served by the Life Archive service
itself at `/dashboard`, for reviewing the archive without going through an LLM client or SQL.
Read: browse, search and filter events, open an event with its full body, sources, edges, version
chain, entities and embedding state, look at a project as a graph, and check the archive's health
(counts, embeddings, evaluation history, recall volume). Write (release 0.5.0): edit an event as a
new version, confirm it, archive / restore it, add and remove edges, merge duplicate events and
duplicate entities, edit the core memory, upload files and run the embedding backfill. Every write
keeps the append-only rule and goes to `life_audit_log` (see [Write actions](#write-actions)).

Why not Supabase Studio: Studio connects with an owner or service role and bypasses the
append-only rules, the `hermes_runtime` role and the audit trail. The dashboard uses the same
runtime role, the same scope checks and the same read code as the MCP tools.

## What it shows

| View | Route | Data |
| --- | --- | --- |
| Events | `#/events` | Search box (fused recall, the same lists as `recall_events`) and filters: type, project, sensitivity, confidence, entity (name or alias), date range, archived (hide / include / only), older versions. "Load more" pages through the filter-only listing. |
| Event detail | `#/events/<id>` | Metadata, full body, summary, sources (links only for `http(s)://`; files: download, and an inline preview only for PNG / JPEG / WebP / GIF detected from the first bytes), extraction status, edges in and out, version chain, linked entities, embedding chunks and retry job, raw metadata JSON. Archived events are shown in full (admin). |
| Graph | `#/graph?project=<name>` | The project's newest current events plus their one-hop neighbourhood, with every version of each chain. Lanes: tickets, checkpoints, decisions, other. `supersedes` edges are dashed (newer to older); older versions and archived events are hollow. Click or press Enter on a node to open it. The same nodes and edges are listed as text below the picture. |
| Health | `#/health` | Counts (active, current versions, archived, sources, edges, entities, files, pending extractions, core-memory rows, duplicate groups), embedding coverage, failed and dead embedding jobs, events without embeddings, golden recall@5 / MRR chart and tables of the last 12 golden and graded real-query runs ([recall-evaluation.md](./recall-evaluation.md)), recall requests per day. With writes enabled: "Run embedding backfill" and "Retry dead jobs". |
| Duplicates | `#/duplicates` | Groups of current versions with identical content (content hash) and embedding near-duplicate pairs (similarity >= `HERMES_DEDUP_SIMILARITY`); pick the event to keep and merge the others into it. |
| Entities | `#/entities`, `#/entities/<id>` | Canonical entities (name / alias search, type filter), an entity's events and related entities, "merge into...". |
| Core memory | `#/core-memory`, `#/core-memory?project=<name>` | One textarea per profile slot and the project snapshots, each with its history and a Revert button. |
| Upload | `#/upload` | One file as a new document event or attached to an existing event; size and type are checked against the server limits first. |
| Audit log | `#/audit` | `life_audit_log`, newest first, filterable by action and target id. |

Dashboard searches use the recall session id `dashboard:<request id>` and are never written to
`life_recall_hits`, so browsing does not skew the recall evaluation or the recall-volume numbers.

## Auth0 setup (operator step)

1. Auth0 Dashboard -> Applications -> Create Application -> **Single Page Web Applications**
   (for example "Life Archive Dashboard").
2. Settings:
   - **Allowed Callback URLs**: `https://<your-service>/dashboard` (exactly the value of
     `HERMES_PUBLIC_BASE_URL` + `/dashboard`; on Render `https://<name>.onrender.com/dashboard`).
   - **Allowed Logout URLs**: the same URL.
   - **Allowed Web Origins**: `https://<your-service>` (needed for the token request from the
     browser).
   - **Refresh Token Rotation**: off, and no `offline_access`: the dashboard keeps no refresh
     token. A reload logs in again silently while the Auth0 session lasts.
   - Grant types: Authorization Code only (PKCE is used automatically for an SPA).
3. APIs -> the Life Archive API -> Machine to Machine / User Access: allow the new application.
   Keep the API's **Token Expiration (Seconds)** at 3600 or less (the server rejects longer
   lifetimes, `LIFE_ARCHIVE_AUTH0_MAX_ACCESS_TOKEN_LIFETIME_SECONDS`).
4. Give **only the owner** the permissions `memory:read`, `memory:admin` and (for the write
   actions) `memory:write`, through a role or directly on the user. Make sure the owner's
   `sub` is in `LIFE_ARCHIVE_AUTH0_ALLOWED_SUBJECTS`: the subject allowlist is what keeps the
   dashboard owner-only even if someone else can log in to the tenant.
5. Render -> Environment: set `LIFE_ARCHIVE_AUTH0_DASHBOARD_CLIENT_ID` to the application's
   Client ID (`render.yaml` declares it `sync: false`). Until it is set,
   `/dashboard/config.json` answers 503 and the page says the dashboard is not configured.
6. Open `https://<your-service>/dashboard` and log in.

The login asks Auth0 only for `memory:read memory:admin`. A token without `memory:admin` gets
"memory:admin is required" from every admin route.

## Security model

- **Static shell, no data in it.** `/dashboard`, `/dashboard/assets/*` and
  `/dashboard/config.json` need no login and contain no archive data. Every piece of archive data
  comes from `/api/v1/admin/*`, which runs the same guards as the other admin routes: Host and
  Origin allowlist, the auth-failure limiter, Auth0 bearer verification (issuer, audience, expiry,
  lifetime, subject allowlist), request audit, and `memory:admin`. Responses are
  `Cache-Control: no-store`.
- **Token handling.** Authorization Code + PKCE (S256) with a public client. The `state` and code
  verifier are kept in `sessionStorage` only for the redirect round trip; the access token is kept
  **in memory only** (never in `localStorage`, cookies or the URL) and is sent only as a bearer
  header to same-origin `/api/v1/*`. `code` and `state` are removed from the address bar
  (`history.replaceState`) before anything else runs. Logout clears the token and ends the Auth0
  session (`/v2/logout`).
- **Read token vs write token.** The read login never includes `memory:write`. The first write
  action performs a step-up: a full-page authorize with `config.writeScopes`
  (`memory:read memory:write memory:admin`, `prompt=none`, falling back to an interactive login),
  whose code and verifier wait in `sessionStorage` for the few seconds of a second, silent read
  login; both codes are then exchanged, so the tab ends with two tokens in memory. The write token
  lives in a separate in-memory slot, is sent only with non-GET `/api/v1/admin/*` calls, and is
  dropped after 10 minutes without use, on any 401 and on logout. The action that asked for it is
  remembered across the redirect only as an opaque id (for example `event-edit`, never form
  data); after the return the page says "Write access is ready" and the action is repeated (the
  Edit form of an event reopens by itself). No hidden iframe is used.
- **No typed text is lost to the step-up.** Because the step-up is a full-page redirect, write
  forms get write access before anything is typed: the Edit and Add-edge forms, the core-memory
  editor and the upload form show an "Enable write access (redirects to Auth0)" button instead of
  the form (core-memory fields stay read-only) until a write token is in memory. While such a form
  is open, every input refreshes the 10-minute idle timer. If the token still ran out (its absolute
  lifetime), Save asks first and warns that unsaved text will be lost, so it can be copied before
  the redirect; one-click actions (Confirm, Archive, Restore, merges, backfill) ask before
  redirecting, before their reason dialog.
- **CSP and Trusted Types.** Every `/dashboard` response has
  `Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self' <issuer origin>; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; require-trusted-types-for 'script'`,
  plus `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cache-Control: no-store`
  and `X-Frame-Options: DENY`. There are no inline scripts or styles and nothing is loaded from a
  CDN. All archive content is untrusted: it is rendered only as text (`textContent`, attributes
  through one checked helper); the code never parses HTML, and a test scans the static files for
  `innerHTML`, `outerHTML`, `insertAdjacentHTML` and `document.write`.
- **Files.** A source file is fetched with the bearer token and saved as
  `application/octet-stream`; it is never opened by the browser. The inline preview is only
  offered when the first bytes are PNG, JPEG, WebP or GIF, whatever the stored mime type (an
  uploaded SVG or HTML file is never rendered). Source URIs become links only for `http(s)://`,
  with `rel="noopener noreferrer"`.
- **Nothing sensitive in URLs.** Search text travels only in the body of
  `POST /api/v1/admin/events/search`; `GET /api/v1/admin/events?q=...` is refused with 400. The
  request audit logs paths without query strings. Event ids and project names do appear in the
  dashboard's own `#` route, which is never sent to the server.
- **Origin.** Browsers send `Origin` on same-origin POSTs, so the origin of
  `HERMES_PUBLIC_BASE_URL` is always added to the allowed origins. Open the dashboard through that
  exact origin (in local development `http://127.0.0.1:8787`, not `http://localhost:8787`, unless
  you add it to `HERMES_ALLOWED_ORIGINS`).
- **Rate limit.** A 401 clears the token and shows the login button; the dashboard never retries
  automatically, because the auth-failure limiter blocks the source address after 10 failures in
  5 minutes (`HERMES_AUTH_RATE_LIMIT_*`).

## Local development

Without `LIFE_ARCHIVE_AUTH0_ISSUER` / `LIFE_ARCHIVE_AUTH0_AUDIENCE`, outside production and on a
loopback host, `/dashboard/config.json` returns `{ "devBypass": true }` and the dashboard uses the
local development principal (all scopes), like every other local request:

```bash
export HERMES_DATABASE_URL='postgres://hermes:hermes@127.0.0.1:55432/hermes'
npm run dev
open http://127.0.0.1:8787/dashboard
```

The page shows a "local dev bypass" badge in that mode.

## Admin read API

All routes: `memory:admin`, `Cache-Control: no-store`, `{ "ok": true, ... }`; invalid input is 400.

| Method/Path | Input | Output |
| --- | --- | --- |
| `GET /api/v1/admin/events` | `type`, `project`, `sensitivity`, `confidence`, `entity`, `from`, `to` (`YYYY-MM-DD` or ISO timestamp; a date-only `to` covers that UTC day), `archived=exclude\|include\|only` (default exclude), `history=true` (older versions), `limit` 1..100 (default 50), `cursor`. `q` is refused. | `events` (summaries plus `isHead`, `archived`, `supersededBy`), `nextCursor` (keyset on occurred_at desc, id desc) |
| `POST /api/v1/admin/events/search` | JSON `{ q (1..1000), ...the same filters, limit 1..50 (default 25) }` | `results` (as `recall_events`), `semanticRecall` |
| `GET /api/v1/admin/events/:id` | | `get_event` with every include (body, sources with blob metadata, source text with extraction status, edges, history, entities) plus `embedding { model, chunks, contentHash, embeddedAt, job }`; archived events in full |
| `GET /api/v1/admin/facets` | | `types`, `sensitivities`, `confidences`, `projects`, `entityTypes` with counts |
| `GET /api/v1/admin/graph` | `project`, `limit` 1..300 (default 120) | `nodes [{ id, title, type, occurredAt, isHead, archived, kind, depth }]`, `edges [{ id, fromId, toId, relation }]`, `truncated` |
| `POST /api/v1/admin/entities/search` | JSON `{ q?, type?, limit 1..100, cursor? }` | `entities [{ id, type, name, aliases, events }]`, `nextCursor` |
| `GET /api/v1/admin/entities/:id` | | `entity` (merge redirects followed), `events`, `relatedEntities` |
| `GET /api/v1/admin/core-memory` | `project?` | the `core_memory` payload plus `allProjects` (every status), `history` (last 20 rows per slot) and, with `project`, `projectHistory` |
| `GET /api/v1/admin/health` | | `schemaMigration`, `writesEnabled`, `limits`, `counts`, `embeddings` (with the first 50 failed jobs), `eventsWithoutEmbeddings` (first 50), `evaluation { golden, real }` (last 12 runs each), `recall { hits7d, zeroResultQueries7d, daily }`, `duplicates { groups }` |

The two POST search routes only read; they are POST so that search text never appears in a URL.
Every other non-GET admin route is a write (see [Write actions](#write-actions)).

## Write actions

Every write keeps the append-only rule of the archive:

| Action | Route | What happens | Audit action |
| --- | --- | --- | --- |
| Edit | `POST /api/v1/admin/events/:id/edit` | A **new version** is captured with a `supersedes` edge to the old one ("creates version N+1, the original is kept"). The copy takes an explicit field list from the old row (type, sensitivity, title, summary, body, confidence, occurred_at, session_id, platform, source_kind, metadata + `editedFrom`), never its id, idempotency key or content hash; sources and entity links are inherited by the chain helper. Only an active current version can be edited (409 naming the head otherwise). If the new version is `legal_sensitive`, the old version's vectors are deleted. The new version is embedded after the commit. | `event.edit` (changed field names, digests) |
| Confirm | `POST /api/v1/admin/events/:id/confirm` | The same mechanism with confidence `human_confirmed`; `unchanged: true` when it already is. | `event.confirm` |
| Archive / Restore | `POST /api/v1/admin/events/:id/archive`, `.../restore` (`{ reason? }`) | Only `archived_at` changes. Archiving deletes the event's derived vectors and the `blob_text` vectors of files no active event owns any more; restoring lets the sweeper embed it again. Archiving the current version of a chain hides the whole chain (its older versions stay superseded); to fall back to the older version, remove the `supersedes` edge instead (or as well). An archived event cannot be superseded until it is restored. | `event.archive` / `event.restore` by the database trigger (with the reason) plus the request row |
| Add edge | `POST /api/v1/admin/edges` (`{ fromId, toId, relation, metadata? }`) | Insert-only, `created_by` = you. A `supersedes` edge inside one version chain is refused (cycle); so is one from a version that was already superseded (add it from the current head) or from a version that already has a predecessor; a second successor is 409. | `edge.add` |
| Remove edge | `POST /api/v1/admin/edges/:id/archive` | The edge's `archived_at` is set. Archiving a `supersedes` edge makes the older version a current version again. | `edge.archive` (trigger + request) |
| Merge events | `POST /api/v1/admin/events/merge` (`{ winnerId, loserIds: 1..10, reason? }`) | Per loser: `duplicate_of` edge to the winner, its sources (unless the winner has the same kind / URI / sha256) and entity links are copied, its other active edges are re-created against the winner (no self loops, no `supersedes`), then it is archived. | `event.merge` |
| Merge entities | `POST /api/v1/admin/entities/merge` (`{ intoId, fromIds: 1..10 }`) | An append-only `life_entity_merges` redirect to the canonical target; the merged name becomes an alias. Already merged entities and cycles are refused (409). | `entity.merge` |
| Core memory | `PUT /api/v1/admin/core-memory` (the `update_core_memory` body), `POST /api/v1/admin/core-memory/revert` (`{ slot \| project, toId }`) | Appends a row (sanitised, secret-checked). The dashboard is the profile editor, so `LIFE_ARCHIVE_CORE_MEMORY_MCP_WRITES` does not apply. Revert appends a copy of an older row. | `core_memory.update` / `core_memory.revert` (the slot name, or the snapshot id as target with the project as a digest; content as digests only) |
| Upload | `POST /api/v1/admin/uploads` | The `POST /api/v1/uploads` contract (octet-stream body, `X-Life-Archive-Upload-Meta`, limits, one upload at a time per process). The bytes are stored first; the blob, event and source rows are written in the audit transaction; extraction starts after the commit. | `file.upload` (sha256, size, mime, event id; never bytes) |
| Embedding backfill | `POST /api/v1/admin/embeddings/backfill` (`{ limit 1..500 = 100, retryDead = false }`) | Recorded, then `runEmbeddingSweep` runs after the commit; the counts are returned. | `embeddings.backfill` |

All write routes need `memory:admin` **and** `memory:write` and `HERMES_ALLOW_REMOTE_WRITES=true`
(otherwise 403; the write controls are hidden when health reports writes disabled). Each runs in
ONE transaction through `withAudit`: `life_archive.actor` (your Auth0 subject) and
`life_archive.request_id` are set, the action runs on the transaction client, and the audit row is
written on the same client before the commit - a failed audit insert rolls the write back.
Responses are `{ ok: true, ..., auditId }`; conflicts are 409 with the server's message, unknown ids
404. Destructive-looking actions ask for confirmation in a dialog first.

Read helpers of the write views: `GET /api/v1/admin/duplicates` (content-hash groups and embedding
near-duplicate pairs, at most 50 each), `GET /api/v1/admin/audit-log` (`limit` 1..200, `cursor`,
`action`, `target_id`; newest first) and `GET /api/v1/admin/core-memory?project=` (adds that
project's snapshot history).

### Append-only guarantees in the database

Migration `0016_dashboard_write.sql` grants the runtime role `update (archived_at)` on
`life_events` and `life_edges` - that column only. A runtime update of any other column (title,
body, metadata, confidence, relation, ...) fails with `permission denied`, and there is still no
delete grant. An `AFTER UPDATE OF archived_at` trigger writes a `life_audit_log` row for every
archive or restore, and refuses the change for `hermes_runtime` unless the transaction set
`life_archive.actor` - so no runtime path (MCP, the Python plugin, the CLI, the evaluation) can
archive anything without an audited actor. The owner role (maintenance) is recorded as
`owner:<role>` when it sets no actor.

Audit rows never contain archive text: titles, summaries, bodies and any string longer than 64
characters are stored as `{chars, sha256}` digests. An edit records the changed field names and a
digest of each new value (the enum fields type and sensitivity, and occurredAt, verbatim); an
added edge records its metadata keys and a digest of the metadata, never the values. The archive
trigger copies the request's reason into its row, so the reason gets the same rule before it
reaches the database: up to 64 characters (UTF-16 units, as for every audit string) verbatim,
longer ones and any reason containing NUL as `[digest chars=N sha256=...]`,
and a reason that looks like a credential is refused (400).

## Purging a secret

Archiving hides an event but keeps it. When something must really leave the database (a pasted
credential, material you are not allowed to keep), purge it locally with the **owner** credential:

1. Rotate the secret first. Purging does not undo a leak: the text may already be in exports,
   backups (Supabase PITR keeps them for the retention period), provider logs and LLM transcripts.
2. Find the event id (dashboard, `get_event`, or `npm run cli -- life ...`), and decide whether every
   version of it must go (`--whole-chain`, following `supersedes` edges whether archived or not).
   Without `--whole-chain`, a version in the middle of a chain (it has both an active predecessor
   and an active successor) is refused, because deleting its edges would leave two current heads.
   Purging the current head alone makes its predecessor the current version again (it reappears in
   recall, recent events, context packs and the timeline); use `--whole-chain` if that version
   holds the same secret.
3. Put the owner / migration DSN into `HERMES_MIGRATION_DATABASE_URL` (or another variable named by
   `--owner-dsn-env`) in the shell only, and run inside the repository after `npm run build`:

   ```bash
   HERMES_MIGRATION_DATABASE_URL='<owner DSN>' \
     npm run cli -- life purge <eventId> --confirm <eventId> --whole-chain
   ```

   or `~/.hermes/bin/life-archive-cli life purge ...`. The command refuses a mismatched `--confirm`,
   a missing owner DSN, a DSN equal to `HERMES_RUNTIME_DATABASE_URL` and any connection whose
   `current_user` is `hermes_runtime`.
4. In one transaction (actor `owner:purge`) it deletes the events' edges, entity links, vectors and
   retry jobs, external refs and sources, the text and blob rows of files no other event owns, then
   the events (recall hits cascade; evaluation queries lose their expected event), and writes one
   `event.purge` audit row with ids and sha256s only.
5. After the commit it deletes the orphaned file objects from the store (`deleteBlobObject`, a
   purge-only function outside the `BlobStore` interface). The JSON output lists each object as
   `deleted`, `missing` or `failed`; the command exits 1 when one failed - delete it by hand in
   Supabase Storage then.
6. Re-run `life export` if you keep exports, and delete older exports that contain the secret.

## Files

| Path | Role |
| --- | --- |
| `src/dashboard/serve.ts` | static serving, headers, `config.json` |
| `src/dashboard/static/` | `index.html`, `assets/styles.css`, `assets/app.js` (router), `assets/auth.js` (read login + write step-up), `assets/api.js`, `assets/views/*.js` (incl. `write.js`, `duplicates.js`, `entities.js`, `coreMemory.js`, `upload.js`, `auditLog.js`), `assets/lib/{dom,escape,pkce,graphLayout,sniff,values}.js` |
| `src/server/adminRoutes.ts` | the admin routes; every write through `adminWrite` |
| `src/remote/adminQueries.ts` | read SQL and input schemas |
| `src/remote/adminActions.ts` | write actions (on the audit transaction client) |
| `src/remote/purge.ts`, `src/cli/commands/life-purge.ts` | owner-only purge and `life purge` |
| `src/db/migrations/0016_dashboard_write.sql` | `archived_at` grants and the audit trigger |

The Docker image copies `src/dashboard/static` next to `dist` (`tsc` does not copy it).
