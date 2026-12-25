# Unstructured data storage

Improvement 9 of [improvements.md](./improvements.md): images, PDFs and the raw source of a
context are stored inside the system, so a client can get not only the summarised event but the
detailed source on request, and the content is searchable and embeddable.

`life_sources` already held `source_uri` and `sha256`; this adds the byte store, an
authenticated upload path, text extraction and a Google Drive import.

## Architecture

```
file bytes --(1) prepareBlob--> blob store (sha256/<2 hex>/<sha256>, immutable)
           --(2) persistBlobRows (one DB transaction)--> life_blobs, life_events (new document event
                                                         or an existing one), life_sources,
                                                         life_blob_texts 'pending'
           --(3) processPendingExtractions (after commit)--> life_blob_texts 'ok' / 'empty' /
                                                         'failed' / 'skipped', blob_text embeddings
```

Tables (migration `0014_blob_storage.sql`; the runtime role has `select, insert` only, no update,
no delete):

| Table | Content |
| --- | --- |
| `life_blobs` | one row per content-addressed object: `sha256` (64 lower-case hex, primary key), `storage_key`, `byte_size`, `mime_type`, `original_filename`, `created_by` (Auth0 subject) |
| `life_blob_texts` | append-only extraction results: `extractor`, `status` (`pending`, `ok`, `empty`, `failed`, `skipped`), `skip_reason` (`legal_sensitive`, `ocr_disabled`, `too_large`, `unsupported`), `text`, `error`, `char_count`, generated `search_vector` over the first 150000 characters. The **latest row per sha256** is authoritative; a retry inserts a new row. |
| `life_sources` | the owning link (`sha256`, `source_uri` default `blob:sha256/<hex>`, `kind` default `file`, `metadata.{filename,mime,size}`); new index `(sha256, event_id)` |

### Phase 1: prepare (outside any transaction)

- size check (`HERMES_UPLOAD_MAX_BYTES`, default 20 MiB, at most 50 MiB) and the mime allow-list
  (`HERMES_UPLOAD_ALLOWED_MIME`, default `application/pdf, image/png, image/jpeg, image/webp,
  image/gif, text/plain, text/markdown, text/csv, application/json`);
- for binary formats the type sniffed from the magic bytes (pdf, png, jpeg, gif, webp) must equal
  the declared type, and a text type must not carry binary magic bytes;
- sha256 of the bytes; an `expected sha256` (upload metadata `sha256`) must match;
- `store.put` under `sha256/<first 2 hex>/<sha256>`. If the DB write later fails, the stored
  object is a harmless orphan: it is addressed by its content and never changes.

### Phase 2: persist (one transaction)

`insert into life_blobs ... on conflict (sha256) do nothing`; then either a new event through the
same capture path as `capture_event` (`type` `document`, `confidence` `imported`, `sourceKind`
`file`, never content-deduplicated) or a check that the given event exists and is not archived;
then the `life_sources` row and, if the blob has no text row yet, a `pending` row. If an owning
event is now `legal_sensitive` (and `HERMES_EMBED_LEGAL_SENSITIVE` is off), the blob's
`blob_text` embeddings are deleted in the same transaction.

### Phase 3: extract (after commit)

`processPendingExtractions` takes blobs whose latest text row is `pending` (with `life extract
--retry-failed` also `failed`, and images skipped as `ocr_disabled`; **never** `legal_sensitive`
skips). Per blob:

1. the sensitivity is derived (below);
2. the bytes are read with **hash verification** (`getVerified`): a mismatch is logged as an
   error and recorded as `failed` (`Blob integrity check failed.`);
3. text/* and JSON are decoded as UTF-8; PDFs go through `unpdf` (first
   `HERMES_EXTRACT_MAX_PAGES` = 50 pages) inside a **worker thread** with a heap limit
   (`HERMES_EXTRACT_WORKER_MEMORY_MB` = 256) and a hard timeout (`HERMES_EXTRACT_TIMEOUT_MS` =
   60 s) that terminates the worker (`failed`, `timeout` / `worker exited`); images go to OCR
   only when allowed (below);
4. the text is capped at `HERMES_EXTRACT_MAX_CHARS` (1,000,000) and inserted; if Postgres refuses
   it (SQLSTATE 54000, e.g. a tsvector over 1 MiB) a `failed` row `text too large to index` is
   written instead;
5. an `ok` text is embedded as object type `blob_text` (id = sha256, chunks of the same window
   rules as events, at most 64), unless the blob is legal_sensitive.

The upload route starts one pass right after its response; the server's maintenance sweeper runs
the `blob-extraction` step (2 blobs per tick) whenever a blob store is configured, and the
`embeddings` step also embeds blob texts that have none yet. Extraction is single-flight per
process.

**Scanned PDFs** have no text layer: they are stored and downloadable but their extraction is
`empty`. OCR is applied to images only.

## Sensitivity of a blob

A blob has no stored sensitivity. It is **derived at use time** from all events that own it
through `life_sources` - archived and superseded ones included - and the most restrictive wins
(public < personal < confidential < legal_sensitive). Callers can never pass a sensitivity for a
blob. Consequences:

- OCR is allowed only when `HERMES_OCR_PROVIDER=http` and the blob is not legal_sensitive (or
  `HERMES_EMBED_LEGAL_SENSITIVE=true`); otherwise images are `skipped` with `ocr_disabled` or
  `legal_sensitive`.
- `blob_text` embeddings are stored with the derived sensitivity and never for legal_sensitive
  blobs. Every path that gives a blob a legal_sensitive owner deletes them in the same
  transaction: an upload to a legal event, `link_source` with the blob's `sha256`, and a
  legal_sensitive supersede that inherits the predecessor's source rows (Node and the Python
  plugin alike). The delete and the vector write take the same per-blob advisory lock, and the
  writer re-derives the blob's sensitivity under it, so a legal link that commits while the text
  is being embedded never leaves vectors behind.

## Recall and reads

- Recall adds the candidate list **`source_text`**: events whose attached blob's latest text row
  is `ok` and matches the FTS OR-query or the escaped substring, ranked by `ts_rank_cd`, with the
  same event filters (project, type, sensitivity, entity, heads-only). After a supersede the head
  inherits the `life_sources` rows, so it is the one that matches. `matchedBy` may contain
  `source_text` (treated like `keyword`).
- The semantic list maps `blob_text` chunks to every owning event (best distance per event across
  both object types).
- `get_event`: `include: ["sources"]` adds `blob {mime, byteSize, filename, downloadPath}` to
  sources that point at a stored blob; `include: ["source_text"]` returns per blob `{sha256, mime,
  byteSize, filename, extraction {status, extractor, charCount, skipReason}, text (first
  maxChars characters, default 8000, 500..50000), truncated, downloadPath}`. Archived events stay
  metadata-only for non-admin callers.
- `link_source` validates `sha256` (64 hex characters, stored lower-case). With a `sha256` the target
  must be an active chain head (archived: not found; superseded: conflict), and a caller without
  `memory:admin` cannot link a stored blob whose only owners are archived: a link would make
  `GET /api/v1/blobs/:sha256` and `source_text` serve archived content again. The Hermes plugin
  applies the same rules.

## HTTP

### `POST /api/v1/uploads`

`memory:write`, `HERMES_ALLOW_REMOTE_WRITES=true`, a configured blob store. One upload at a time
per process (a second concurrent one gets `429` with `Retry-After: 5`). The body is the raw file
with `Content-Type: application/octet-stream`; **metadata only in the header**
`X-Life-Archive-Upload-Meta` = base64url(JSON), at most 4096 bytes, so nothing sensitive ends up
in a URL or an access log:

```json
{ "mime": "application/pdf", "filename": "lease.pdf",
  "title": "Apartment lease", "summary": "...", "project": "Home", "sensitivity": "confidential",
  "kind": "file", "sha256": "<optional expected hex digest>" }
```

Exactly one of `event_id` (attach to an existing event) or `title` (create a new `document`
event). Responses: `201 {ok, blob, source, event {id, created}, extraction {status: "pending"},
downloadPath}`; `400` missing/invalid header, both/neither target, empty body, type mismatch,
sha256 mismatch; `401`/`403` auth, read-only token or writes disabled; `404` unknown or archived
`event_id`; `413` over the limit; `415` not octet-stream or a type outside the allow-list; `429`
another upload in flight; `503` `Blob storage is not configured`.

```bash
META=$(printf '%s' '{"mime":"application/pdf","filename":"lease.pdf","title":"Apartment lease"}' | base64 | tr '+/' '-_' | tr -d '=\n')
curl -fsS -X POST "$LIFE_ARCHIVE_BASE_URL/api/v1/uploads" \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/octet-stream' \
  -H "X-Life-Archive-Upload-Meta: $META" --data-binary @lease.pdf
```

### `GET /api/v1/blobs/:sha256`

`memory:read`. `404` when the sha256 is unknown, or when no owning event is non-archived and the
caller lacks `memory:admin`. The bytes are hash-verified before they are sent (`502 {ok:false,
error:"Blob integrity check failed."}` on a mismatch). Headers: the stored mime type,
`Content-Disposition: attachment`, `X-Content-Type-Options: nosniff`, `Cache-Control: private,
no-store`, `Content-Security-Policy: default-src 'none'; sandbox`.

Chat clients do not pass binaries through MCP tool arguments; there is no upload tool. Files come
in through this endpoint, the CLI or the Drive import.

## Storage setup (Supabase Storage, S3 API)

1. Use a **dedicated Supabase project** for the blobs, or at least make sure this private bucket is
   the only bucket in the project. Supabase **S3 access keys are project-wide**: they bypass
   Storage RLS and can read, overwrite and delete every object in every bucket of the project.
2. Create a private bucket (e.g. `life-archive`).
3. Project Settings -> Storage -> S3 Connection: enable the S3 protocol, note the endpoint
   (`https://<project-ref>.supabase.co/storage/v1/s3`) and region, and create an access key pair.
4. On Render set `LIFE_ARCHIVE_S3_ENDPOINT`, `LIFE_ARCHIVE_S3_REGION`, `LIFE_ARCHIVE_S3_BUCKET`,
   `LIFE_ARCHIVE_S3_ACCESS_KEY_ID`, `LIFE_ARCHIVE_S3_SECRET_ACCESS_KEY` (`render.yaml` sets
   `LIFE_ARCHIVE_BLOB_STORE=s3`; the endpoint must be https in production). Until all five are
   set the service still boots and uploads answer 503 "Blob storage is not configured (... missing)",
   so set them before you rely on uploads.

Why S3 keys and still not `service_role`: `service_role` would also bypass RLS on the whole
**database** (every `life_*` table, `mcp_clients`, ...). S3 keys reach only Storage, and the
server only ever issues `PUT`, `GET` and `HEAD` with them.

Local development: `LIFE_ARCHIVE_BLOB_STORE=local` stores the objects under
`LIFE_ARCHIVE_BLOB_LOCAL_DIR` (default `<HERMES_DATA_DIR>/blobs`, files `0600`).

### Immutability measures

- the key is derived from the sha256 of the bytes; the code validates it as 64 lower-case hex
  before any path or URL is built;
- the `BlobStore` interface has **no delete**; the local store writes with `O_EXCL` (`wx`), the S3
  store sends `HEAD` first and then `PUT` with `If-None-Match: *` and the real
  `x-amz-content-sha256` (a backend that rejects the precondition gets one retry without it,
  logged once; the digest is still signed);
- every read (download, extraction) recomputes the sha256 and refuses a mismatch;
- the weekly `~/.hermes/bin/life-archive-cli life export --out <dir> --with-blobs` is the integrity backstop: it reads
  every blob through the same verification and keeps an independent copy.

What remains: anyone holding the S3 keys (or Supabase dashboard access) can still delete or
overwrite objects; the hash check detects an overwrite, the export restores it.

## OCR privacy

`HERMES_OCR_PROVIDER=http` sends **personal and confidential images** to an OpenAI-compatible
chat completion endpoint (`HERMES_OCR_URL`, default OpenAI, model `HERMES_OCR_MODEL`
`gpt-4o-mini`, key `HERMES_OCR_API_KEY`; the embedding key or `OPENAI_API_KEY` is reused only
when `HERMES_OCR_URL` is on the embedding URL's host (or `api.openai.com` for `OPENAI_API_KEY`), so a
third-party OCR host never receives them; timeout `HERMES_OCR_TIMEOUT_MS`
30 s) as a data URL with the prompt "Transcribe all visible text verbatim, then add one line
starting with 'Description:' describing the image." Images larger than 8 MiB are skipped
(`too_large`). legal_sensitive blobs are never sent unless `HERMES_EMBED_LEGAL_SENSITIVE=true`.
OCR is disabled by default.

## CLI

Inside the repository after `npm run build`, or through `~/.hermes/bin/life-archive-cli`:

```bash
# direct (database + blob-store env in ~/.hermes/.env), text is extracted right away
npm run cli -- life upload ./lease.pdf --title "Apartment lease" --project Home --sensitivity confidential
npm run cli -- life upload ./scan.png --event life_evt_...
# through the deployed service (token from an environment variable, never an argument)
npm run cli -- life upload ./lease.pdf --title "Apartment lease" --via-api https://HOST --token-env LIFE_ARCHIVE_TOKEN
# retry failed extractions and images skipped while OCR was disabled
npm run cli -- life extract --retry-failed --limit 20
```

## Google Drive import (local only)

Drive is an **import source, not the store**: Drive files can be edited or deleted, which breaks
hash provenance. The server never talks to Google; only the local CLI does.

1. Once: `npm run cli -- life drive-auth`. It starts a one-shot listener on `127.0.0.1` (random
   port; `--port`), prints and opens (unless `--no-open`) a consent URL that asks **only**
   `https://www.googleapis.com/auth/drive.readonly` (incremental consent; the Google OAuth client
   id/secret come from the secret store, as for the other Google adapters), checks the random
   `state` on the callback, exchanges the code and stores the token JSON plus `obtained_at` in the
   secret store (Keychain on macOS, env store otherwise) under service
   `HERMES_GOOGLE_TOKEN_KEYCHAIN_SERVICE` / account `drive-import`. The token is never printed or
   written to a plain file. Times out after 5 minutes. The redirect URI
   `http://127.0.0.1:<port>/callback` must be allowed for the OAuth client (a Desktop client
   allows any loopback port). Manual alternative: `--code <code> --redirect-uri <uri>`.
2. `npm run cli -- life drive-import <fileId> --title "..."` (or `--event <id>`): the file id must
   match `[A-Za-z0-9_-]{10,200}`; metadata is read first and a declared size over
   `HERMES_UPLOAD_MAX_BYTES` is refused before downloading; the download is streamed and aborted as
   soon as it passes the limit; Google Docs/Sheets/Slides are exported as PDF. The source row gets
   `kind google_drive`, the `webViewLink` as `source_uri`, the file id as `external_id` and
   `metadata.drive {modifiedTime, md5Checksum, name}`. The access token is refreshed with the
   stored refresh token when it has expired.

## Limits

| Setting | Default | Range |
| --- | --- | --- |
| `HERMES_UPLOAD_MAX_BYTES` | 20971520 (20 MiB) | 1024..52428800 |
| `HERMES_EXTRACT_MAX_PAGES` | 50 | 1..2000 |
| `HERMES_EXTRACT_MAX_CHARS` | 1000000 | 1000..10000000 |
| `HERMES_EXTRACT_TIMEOUT_MS` | 60000 | 1000..600000 |
| `HERMES_EXTRACT_WORKER_MEMORY_MB` | 256 | 32..4096 |
| `HERMES_OCR_TIMEOUT_MS` | 30000 | 1000..300000 |
| upload metadata header | 4096 bytes | |
| OCR image size | 8 MiB | |
| blob-text chunks | 64 | |

## Hermes plugin

The native Hermes plugin is unchanged for binary ingestion (that is a server / CLI concern);
`life_link_source` keeps working and can reference a stored blob by `sha256`.

## Operator steps

1. Set up the bucket and S3 keys (above) and the Render variables.
2. Apply `0014_blob_storage.sql` with `HERMES_MIGRATION_DATABASE_URL=<owner DSN> npm run db:migrate`
   before the commit reaches the Render auto-deploy branch.
3. Optional: `HERMES_OCR_PROVIDER=http` (and `HERMES_OCR_API_KEY`) after reading the OCR privacy
   note.
4. Drive import (local only): `npm run cli -- life drive-auth` once.
5. Schedule the weekly `~/.hermes/bin/life-archive-cli life export --out <dir> --with-blobs` backstop
   (see [export.md](export.md)).
