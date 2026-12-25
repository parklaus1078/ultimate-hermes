-- 0012: entities (improvement 7).
-- * life_entities (created by 0002, unused until now) becomes a typed, deduplicated registry:
--   name_key = lower(btrim(name)) is a stored generated column with a unique index on
--   (type, name_key), so "get or create" is `insert ... on conflict (type, name_key) do nothing`.
--   The index creation fails loudly when duplicates already exist; no row is ever deleted here.
-- * The type check is added NOT VALID and then validated, so the migration fails when an existing
--   row has another type instead of silently keeping it.
-- * The legacy jsonb column life_entities.aliases stays but is unused: aliases live in the
--   append-only side table life_entity_aliases.
-- * life_entity_merges is an append-only redirect (from -> into), written by the dashboard (P12)
--   and followed by every read (canonical id resolution).
-- * The runtime gets select + insert on all four tables; no update, no delete.

alter table public.life_entities
  add column if not exists name_key text generated always as (lower(btrim(name))) stored;

create unique index if not exists life_entities_type_name_key_idx
  on public.life_entities (type, name_key);

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.life_entities'::regclass and conname = 'life_entities_type_check'
  ) then
    alter table public.life_entities
      add constraint life_entities_type_check
      check (type in ('person', 'project', 'organization', 'tool', 'concept')) not valid;
  end if;
end
$$;

alter table public.life_entities validate constraint life_entities_type_check;

comment on column public.life_entities.aliases is
  'Legacy, unused. Aliases are stored in life_entity_aliases.';
comment on column public.life_entities.name_key is
  'lower(btrim(name)); unique per type. Resolution matches on it.';

create table if not exists public.life_entity_aliases (
  id text primary key,
  entity_id text not null references public.life_entities(id) on delete cascade,
  alias text not null check (char_length(alias) between 1 and 200),
  alias_key text generated always as (lower(btrim(alias))) stored,
  created_at timestamptz not null default now()
);

comment on table public.life_entity_aliases is
  'Append-only alternative names of an entity; resolution matches alias_key like name_key.';

create unique index if not exists life_entity_aliases_entity_alias_idx
  on public.life_entity_aliases (entity_id, alias_key);
create index if not exists life_entity_aliases_alias_key_idx
  on public.life_entity_aliases (alias_key);

create table if not exists public.life_entity_merges (
  from_entity_id text primary key references public.life_entities(id) on delete cascade,
  into_entity_id text not null references public.life_entities(id) on delete cascade,
  created_by text,
  created_at timestamptz not null default now(),
  check (from_entity_id <> into_entity_id)
);

comment on table public.life_entity_merges is
  'Append-only merge redirects: from_entity_id is a duplicate of into_entity_id. Reads follow the chain.';

create index if not exists life_entity_merges_into_idx
  on public.life_entity_merges (into_entity_id);

create index if not exists life_event_entities_entity_idx
  on public.life_event_entities (entity_id, event_id);

revoke all privileges on table public.life_entity_aliases from public;
revoke all privileges on table public.life_entity_merges from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all privileges on table public.life_entity_aliases from anon;
    revoke all privileges on table public.life_entity_merges from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all privileges on table public.life_entity_aliases from authenticated;
    revoke all privileges on table public.life_entity_merges from authenticated;
  end if;
end
$$;

grant select, insert on table public.life_entities to hermes_runtime;
grant select, insert on table public.life_event_entities to hermes_runtime;
grant select, insert on table public.life_entity_aliases to hermes_runtime;
grant select, insert on table public.life_entity_merges to hermes_runtime;

alter table public.life_entities enable row level security;
alter table public.life_event_entities enable row level security;
alter table public.life_entity_aliases enable row level security;
alter table public.life_entity_merges enable row level security;

drop policy if exists hermes_runtime_read_entities on public.life_entities;
create policy hermes_runtime_read_entities
  on public.life_entities for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_entities on public.life_entities;
create policy hermes_runtime_insert_entities
  on public.life_entities for insert
  to hermes_runtime
  with check (true);

drop policy if exists hermes_runtime_read_event_entities on public.life_event_entities;
create policy hermes_runtime_read_event_entities
  on public.life_event_entities for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_event_entities on public.life_event_entities;
create policy hermes_runtime_insert_event_entities
  on public.life_event_entities for insert
  to hermes_runtime
  with check (true);

drop policy if exists hermes_runtime_read_entity_aliases on public.life_entity_aliases;
create policy hermes_runtime_read_entity_aliases
  on public.life_entity_aliases for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_entity_aliases on public.life_entity_aliases;
create policy hermes_runtime_insert_entity_aliases
  on public.life_entity_aliases for insert
  to hermes_runtime
  with check (true);

drop policy if exists hermes_runtime_read_entity_merges on public.life_entity_merges;
create policy hermes_runtime_read_entity_merges
  on public.life_entity_merges for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_entity_merges on public.life_entity_merges;
create policy hermes_runtime_insert_entity_merges
  on public.life_entity_merges for insert
  to hermes_runtime
  with check (true);
