-- 0011: core memory (improvement 5).
-- * life_core_memory is an append-only profile store: one row per write, the latest row of a
--   slot wins and an empty content means the slot was cleared. The runtime gets select + insert
--   only, so the full history of every slot stays in the database.
-- * life_project_snapshots (created by 0002, unused until now) holds the per-project part: the
--   latest row per project_key wins. Also append-only: select + insert, no update or delete.
-- * "Latest" is decided by `seq` (an identity column), not created_at: now() is the transaction
--   start time and two writes can share a timestamp, so created_at is for display only.
-- * Slots are validated by the server (identity, preferences, active_projects, notes); the
--   check constraint only keeps slot names short and machine-like.

create table if not exists public.life_core_memory (
  id text primary key,
  seq bigint generated always as identity,
  slot text not null check (slot ~ '^[a-z][a-z0-9_]{0,39}$'),
  content text not null check (char_length(content) <= 8000),
  created_by_profile text not null default 'remote_agent',
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

comment on table public.life_core_memory is
  'Append-only core memory profile. The latest row per slot wins; empty content = cleared slot.';
comment on column public.life_core_memory.created_by_profile is
  'Display label supplied by the writer (not authenticated); metadata.auth holds the authenticated principal.';

create index if not exists life_core_memory_slot_idx
  on public.life_core_memory (slot, seq desc);

-- Existing snapshot rows get seq values in physical order; new rows are numbered on insert.
alter table public.life_project_snapshots
  add column if not exists seq bigint generated always as identity;

create index if not exists life_project_snapshots_key_seq_idx
  on public.life_project_snapshots (project_key, seq desc);

revoke all privileges on table public.life_core_memory from public;
revoke all privileges on table public.life_project_snapshots from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all privileges on table public.life_core_memory from anon;
    revoke all privileges on table public.life_project_snapshots from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all privileges on table public.life_core_memory from authenticated;
    revoke all privileges on table public.life_project_snapshots from authenticated;
  end if;
end
$$;

grant select, insert on table public.life_core_memory to hermes_runtime;
grant select, insert on table public.life_project_snapshots to hermes_runtime;

alter table public.life_core_memory enable row level security;
alter table public.life_project_snapshots enable row level security;

drop policy if exists hermes_runtime_read_core_memory on public.life_core_memory;
create policy hermes_runtime_read_core_memory
  on public.life_core_memory for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_core_memory on public.life_core_memory;
create policy hermes_runtime_insert_core_memory
  on public.life_core_memory for insert
  to hermes_runtime
  with check (true);

drop policy if exists hermes_runtime_read_project_snapshots on public.life_project_snapshots;
create policy hermes_runtime_read_project_snapshots
  on public.life_project_snapshots for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_project_snapshots on public.life_project_snapshots;
create policy hermes_runtime_insert_project_snapshots
  on public.life_project_snapshots for insert
  to hermes_runtime
  with check (true);
