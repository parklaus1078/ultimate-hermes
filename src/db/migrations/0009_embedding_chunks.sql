-- 0009: embedding chunks, embedding retry queue and an index-friendly body trigram index
-- (improvement 1).
-- * life_embeddings stores one row per chunk: chunk_index / chunk_count; the unique key becomes
--   (hermes_object_type, hermes_object_id, embedding_model, content_hash, chunk_index).
-- * life_embedding_jobs is a derived-state retry queue for failed embeddings (not archive data):
--   the runtime may insert, update the bookkeeping columns and delete rows.
-- * life_events.body gets a pg_trgm GIN index so the escaped substring list (ilike) can use it.
--
-- OPERATOR NOTE: after this migration the pre-P02 Python Hermes plugin and the pre-P02
-- scripts/backfill_life_embeddings.py use
--   ON CONFLICT (hermes_object_type, hermes_object_id, embedding_model, content_hash)
-- which no longer matches any unique index (the 4-column constraint is dropped) and fails.
-- Re-run scripts/install_life_archive.sh IMMEDIATELY after applying 0009 so the installed plugin
-- uses the 5-column target, and never run an old copy of the backfill script afterwards.

alter table public.life_embeddings add column if not exists chunk_index integer not null default 0;
alter table public.life_embeddings add column if not exists chunk_count integer not null default 1;

-- Drop the original 4-column unique constraint (its generated name is not guaranteed).
do $$
declare
  constraint_name text;
begin
  for constraint_name in
    select c.conname
    from pg_constraint c
    where c.conrelid = 'public.life_embeddings'::regclass
      and c.contype = 'u'
      and (
        select array_agg(a.attname::text order by a.attname)
        from unnest(c.conkey) as k(attnum)
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
      ) = array['content_hash', 'embedding_model', 'hermes_object_id', 'hermes_object_type']
  loop
    execute format('alter table public.life_embeddings drop constraint %I', constraint_name);
  end loop;
end
$$;

create unique index if not exists life_embeddings_object_chunk_key
  on public.life_embeddings (hermes_object_type, hermes_object_id, embedding_model, content_hash, chunk_index);

create index if not exists life_events_body_trgm_idx
  on public.life_events using gin (body gin_trgm_ops);

create table if not exists public.life_embedding_jobs (
  object_type text not null,
  object_id text not null,
  embedding_model text not null,
  status text not null default 'failed' check (status in ('failed', 'dead')),
  attempts integer not null default 1,
  last_error text,
  next_attempt_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (object_type, object_id, embedding_model)
);

create index if not exists life_embedding_jobs_status_next_idx
  on public.life_embedding_jobs (status, next_attempt_at);

revoke all privileges on table public.life_embedding_jobs from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all privileges on table public.life_embedding_jobs from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all privileges on table public.life_embedding_jobs from authenticated;
  end if;
end
$$;

grant select, insert, delete on table public.life_embedding_jobs to hermes_runtime;
grant update (status, attempts, last_error, next_attempt_at, updated_at)
  on table public.life_embedding_jobs to hermes_runtime;

alter table public.life_embedding_jobs enable row level security;

drop policy if exists hermes_runtime_read_embedding_jobs on public.life_embedding_jobs;
create policy hermes_runtime_read_embedding_jobs
  on public.life_embedding_jobs for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_embedding_jobs on public.life_embedding_jobs;
create policy hermes_runtime_insert_embedding_jobs
  on public.life_embedding_jobs for insert
  to hermes_runtime
  with check (true);

drop policy if exists hermes_runtime_update_embedding_jobs on public.life_embedding_jobs;
create policy hermes_runtime_update_embedding_jobs
  on public.life_embedding_jobs for update
  to hermes_runtime
  using (true)
  with check (true);

drop policy if exists hermes_runtime_delete_embedding_jobs on public.life_embedding_jobs;
create policy hermes_runtime_delete_embedding_jobs
  on public.life_embedding_jobs for delete
  to hermes_runtime
  using (true);
