-- 0013: capture deduplication (improvement 8).
-- * life_event_content_hash(type, title, summary, body): md5 over the type and the
--   whitespace-collapsed title/summary/body. A dedupe key, NOT a security control. Node
--   (src/remote/lifeArchive.ts eventContentHash) and the Python plugin call or mirror it; the
--   parity test pins the normalisation.
-- * life_events.content_hash is a STORED generated column over that function, so every writer
--   (Node, Python plugin, imports) gets it without code changes; nobody can set it explicitly.
-- * life_events.idempotency_key (8..200 chars) with a partial unique index: a retried
--   capture_event with the same key returns the first row instead of inserting a second one.
-- * life_events_content_hash_idx (non-unique): the windowed content-hash lookup at capture time
--   and the duplicate-group report. Identical content outside the window stays a distinct
--   occurrence (recurring events), so the index cannot be unique.
-- No new table and no new grant on life_events: the runtime keeps select + insert only.

create or replace function public.life_event_content_hash(p_type text, p_title text, p_summary text, p_body text)
returns text
language sql
immutable
parallel safe
set search_path = pg_catalog
as $$
  select md5(
    coalesce(p_type, '') || E'\n' ||
    btrim(regexp_replace(
      coalesce(p_title, '') || E'\n' || coalesce(p_summary, '') || E'\n' || coalesce(p_body, ''),
      '[ \t\n\r\f\v]+', ' ', 'g'
    ))
  )
$$;

comment on function public.life_event_content_hash(text, text, text, text) is
  'Dedupe key of a Life Archive event: md5(type || newline || whitespace-collapsed title/summary/body). Not a security control.';

revoke execute on function public.life_event_content_hash(text, text, text, text) from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function public.life_event_content_hash(text, text, text, text) from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function public.life_event_content_hash(text, text, text, text) from authenticated;
  end if;
end
$$;

-- The generated column is evaluated with the inserting role's privileges.
grant execute on function public.life_event_content_hash(text, text, text, text) to hermes_runtime;

alter table public.life_events
  add column if not exists idempotency_key text
    check (idempotency_key is null or char_length(idempotency_key) between 8 and 200);

alter table public.life_events
  add column if not exists content_hash text
    generated always as (public.life_event_content_hash(type, title, summary, body)) stored;

comment on column public.life_events.idempotency_key is
  'Caller-supplied retry key of capture_event (unique when set).';
comment on column public.life_events.content_hash is
  'life_event_content_hash(type, title, summary, body); windowed capture dedupe and duplicate groups.';

create unique index if not exists life_events_idempotency_key_idx
  on public.life_events (idempotency_key)
  where idempotency_key is not null;

create index if not exists life_events_content_hash_idx
  on public.life_events (content_hash, created_at desc);
