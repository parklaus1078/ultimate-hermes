-- 0010: graph edges and version chains (improvements 2 and 3).
-- * life_edges is append-only: the runtime gets select + insert only. Removing an edge is
--   reserved for an audited `archived_at` update granted by a later migration.
-- * Direction convention: from_id is the newer / subject event, to_id is the target.
--   For relation 'supersedes', from_id is the new version and to_id the old version.
-- * One successor per node: at most one active 'supersedes' edge may point at an event, so a
--   second client superseding the same node gets a unique violation instead of creating two
--   "current" versions.
-- * Both foreign keys use `on delete restrict` on purpose: an event that takes part in an
--   edge cannot be deleted until its edges are removed first (purge order is documented with
--   the purge command).

create table if not exists public.life_edges (
  id text primary key,
  from_id text not null references public.life_events(id) on delete restrict,
  to_id text not null references public.life_events(id) on delete restrict,
  relation text not null check (relation ~ '^[a-z][a-z0-9_]{0,63}$'),
  created_at timestamptz not null default now(),
  metadata jsonb not null default '{}'::jsonb,
  created_by_profile text,
  created_by text,
  archived_at timestamptz,
  constraint life_edges_no_self_loop check (from_id <> to_id)
);

comment on table public.life_edges is
  'Append-only relations between life_events. from_id = newer/subject event, to_id = target; supersedes: from = new version, to = old version.';
comment on column public.life_edges.archived_at is
  'Reserved for audited removal of an edge; the runtime role has no update grant in 0010.';
comment on column public.life_edges.created_by_profile is
  'Display label supplied by the caller (not authenticated).';
comment on column public.life_edges.created_by is
  'Authenticated principal subject stamped by the server.';

create unique index if not exists life_edges_active_unique_idx
  on public.life_edges (from_id, to_id, relation)
  where archived_at is null;
create unique index if not exists life_edges_one_successor_idx
  on public.life_edges (to_id)
  where relation = 'supersedes' and archived_at is null;
create index if not exists life_edges_from_relation_idx
  on public.life_edges (from_id, relation);
create index if not exists life_edges_to_relation_idx
  on public.life_edges (to_id, relation);

-- Project lookups by the metadata key (lower-cased exact match).
create index if not exists life_events_project_key_idx
  on public.life_events (lower(metadata->>'project'));

revoke all privileges on table public.life_edges from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all privileges on table public.life_edges from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all privileges on table public.life_edges from authenticated;
  end if;
end
$$;

grant select, insert on table public.life_edges to hermes_runtime;

alter table public.life_edges enable row level security;

drop policy if exists hermes_runtime_read_edges on public.life_edges;
create policy hermes_runtime_read_edges
  on public.life_edges for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_edges on public.life_edges;
create policy hermes_runtime_insert_edges
  on public.life_edges for insert
  to hermes_runtime
  with check (true);
