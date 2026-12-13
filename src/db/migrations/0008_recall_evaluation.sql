-- 0008: recall evaluation (improvement 10).
-- * life_recall_hits becomes readable by the runtime (evaluation samples real queries) and
--   records rank, tool, fusion and filters; a zero-result recall is stored as one row with
--   event_id null.
-- * Append-only evaluation tables: golden/real queries, runs and per-query results.
-- The runtime gets select + insert only (runs are inserted complete; nothing is updated).

alter table public.life_recall_hits add column if not exists rank integer;
alter table public.life_recall_hits add column if not exists tool text;
alter table public.life_recall_hits add column if not exists fusion text;
alter table public.life_recall_hits add column if not exists filters jsonb;
alter table public.life_recall_hits alter column event_id drop not null;

create index if not exists life_recall_hits_session_idx
  on public.life_recall_hits (session_id);
create index if not exists life_recall_hits_event_idx
  on public.life_recall_hits (event_id);

grant select on table public.life_recall_hits to hermes_runtime;

drop policy if exists hermes_runtime_read_recall_hits on public.life_recall_hits;
create policy hermes_runtime_read_recall_hits
  on public.life_recall_hits for select
  to hermes_runtime
  using (true);

create table if not exists public.life_eval_queries (
  id text primary key,
  kind text not null check (kind in ('golden', 'real')),
  query text not null check (char_length(query) between 1 and 1100),
  expected_event_id text references public.life_events(id) on delete set null,
  source text not null default 'manual',
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create unique index if not exists life_eval_queries_unique_idx
  on public.life_eval_queries (kind, md5(query), coalesce(expected_event_id, ''));
create index if not exists life_eval_queries_kind_created_idx
  on public.life_eval_queries (kind, created_at desc);
create index if not exists life_eval_queries_expected_event_idx
  on public.life_eval_queries (expected_event_id);

create table if not exists public.life_eval_runs (
  id text primary key,
  kind text not null check (kind in ('golden', 'real')),
  label text,
  transport text not null,
  k integer not null,
  query_count integer not null default 0,
  metrics jsonb not null default '{}'::jsonb,
  config jsonb not null default '{}'::jsonb,
  started_at timestamptz not null default now(),
  finished_at timestamptz
);

create index if not exists life_eval_runs_kind_started_idx
  on public.life_eval_runs (kind, started_at desc);

create table if not exists public.life_eval_results (
  id text primary key,
  run_id text not null references public.life_eval_runs(id) on delete cascade,
  query_id text not null references public.life_eval_queries(id) on delete cascade,
  rank integer,
  top_ids jsonb not null default '[]'::jsonb,
  grades jsonb,
  created_at timestamptz not null default now()
);

create index if not exists life_eval_results_run_idx
  on public.life_eval_results (run_id);
create index if not exists life_eval_results_query_idx
  on public.life_eval_results (query_id);

revoke all privileges on table
  public.life_eval_queries,
  public.life_eval_runs,
  public.life_eval_results
from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all privileges on table public.life_eval_queries, public.life_eval_runs, public.life_eval_results from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all privileges on table public.life_eval_queries, public.life_eval_runs, public.life_eval_results from authenticated;
  end if;
end
$$;

grant select, insert on table
  public.life_eval_queries,
  public.life_eval_runs,
  public.life_eval_results
to hermes_runtime;

alter table public.life_eval_queries enable row level security;
alter table public.life_eval_runs enable row level security;
alter table public.life_eval_results enable row level security;

drop policy if exists hermes_runtime_read_eval_queries on public.life_eval_queries;
create policy hermes_runtime_read_eval_queries
  on public.life_eval_queries for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_eval_queries on public.life_eval_queries;
create policy hermes_runtime_insert_eval_queries
  on public.life_eval_queries for insert
  to hermes_runtime
  with check (true);

drop policy if exists hermes_runtime_read_eval_runs on public.life_eval_runs;
create policy hermes_runtime_read_eval_runs
  on public.life_eval_runs for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_eval_runs on public.life_eval_runs;
create policy hermes_runtime_insert_eval_runs
  on public.life_eval_runs for insert
  to hermes_runtime
  with check (true);

drop policy if exists hermes_runtime_read_eval_results on public.life_eval_results;
create policy hermes_runtime_read_eval_results
  on public.life_eval_results for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_eval_results on public.life_eval_results;
create policy hermes_runtime_insert_eval_results
  on public.life_eval_results for insert
  to hermes_runtime
  with check (true);
