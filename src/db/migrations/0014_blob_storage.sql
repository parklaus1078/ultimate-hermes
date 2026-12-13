-- 0014: unstructured data storage (improvement 9).
-- * life_blobs: one row per content-addressed byte object (sha256 of the bytes). The bytes live in
--   an S3-compatible object store (Supabase Storage through its S3 API) or a local directory under
--   the key sha256/<first 2 hex>/<sha256>; this table never references the storage schema.
-- * life_blob_texts: append-only extraction results. The LATEST row per sha256 is authoritative;
--   a retry inserts a new row instead of updating the old one. search_vector indexes at most the
--   first 150000 characters (a 1 MiB tsvector limit applies; 400k-char texts stay well below it).
-- * life_sources_sha256_event_idx: owning events of a blob (blob sensitivity, downloads, recall).
-- The runtime gets select + insert on both tables; no update, no delete. Blob sensitivity is never
-- stored: it is derived at use time from the owning events (most restrictive wins).

create table if not exists public.life_blobs (
  sha256 text primary key check (sha256 ~ '^[0-9a-f]{64}$'),
  storage_key text not null,
  byte_size bigint not null check (byte_size >= 0),
  mime_type text not null,
  original_filename text,
  created_by text,
  created_at timestamptz not null default now()
);

comment on table public.life_blobs is
  'Content-addressed blobs (sha256 of the bytes). Bytes are immutable and live in the blob store under storage_key.';

create table if not exists public.life_blob_texts (
  id text primary key,
  sha256 text not null references public.life_blobs(sha256) on delete cascade,
  extractor text not null,
  status text not null check (status in ('pending', 'ok', 'empty', 'failed', 'skipped')),
  skip_reason text check (skip_reason is null or skip_reason in ('legal_sensitive', 'ocr_disabled', 'too_large', 'unsupported')),
  text text,
  error text,
  char_count integer not null default 0,
  search_vector tsvector generated always as (to_tsvector('simple', coalesce(left(text, 150000), ''))) stored,
  created_at timestamptz not null default now()
);

comment on table public.life_blob_texts is
  'Append-only text extraction results of life_blobs; the latest row per sha256 is authoritative.';

create index if not exists life_blob_texts_sha256_created_idx
  on public.life_blob_texts (sha256, created_at desc);
create index if not exists life_blob_texts_search_idx
  on public.life_blob_texts using gin (search_vector);
create index if not exists life_blob_texts_text_trgm_idx
  on public.life_blob_texts using gin (text gin_trgm_ops);

create index if not exists life_sources_sha256_event_idx
  on public.life_sources (sha256, event_id)
  where sha256 is not null;

revoke all privileges on table public.life_blobs from public;
revoke all privileges on table public.life_blob_texts from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all privileges on table public.life_blobs from anon;
    revoke all privileges on table public.life_blob_texts from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all privileges on table public.life_blobs from authenticated;
    revoke all privileges on table public.life_blob_texts from authenticated;
  end if;
end
$$;

grant select, insert on table public.life_blobs to hermes_runtime;
grant select, insert on table public.life_blob_texts to hermes_runtime;

alter table public.life_blobs enable row level security;
alter table public.life_blob_texts enable row level security;

drop policy if exists hermes_runtime_read_blobs on public.life_blobs;
create policy hermes_runtime_read_blobs
  on public.life_blobs for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_blobs on public.life_blobs;
create policy hermes_runtime_insert_blobs
  on public.life_blobs for insert
  to hermes_runtime
  with check (true);

drop policy if exists hermes_runtime_read_blob_texts on public.life_blob_texts;
create policy hermes_runtime_read_blob_texts
  on public.life_blob_texts for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_blob_texts on public.life_blob_texts;
create policy hermes_runtime_insert_blob_texts
  on public.life_blob_texts for insert
  to hermes_runtime
  with check (true);
