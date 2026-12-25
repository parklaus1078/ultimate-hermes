-- 0016: dashboard write actions (improvement 12, write part) and the database-enforced archive audit.
-- * The runtime may change exactly one column of life_events and of life_edges: archived_at
--   (column-scoped grant + one update policy each). Title, body, metadata, confidence and every
--   other column stay immutable for hermes_runtime (an update of another column fails with
--   42501); there is still no delete grant on either table. Editing an event writes a new version
--   with a supersedes edge instead.
-- * Every change of archived_at (archive or restore of an event or an edge) is audited by the
--   database itself: an AFTER UPDATE OF archived_at trigger inserts a life_audit_log row. For the
--   runtime role the trigger refuses the change unless the transaction declared an actor with
--   set_config('life_archive.actor', <actor>, true) - so no runtime session (MCP, Python plugin,
--   CLI, eval) can archive anything silently. The owner role (maintenance, purge) is recorded as
--   'owner:<role>' when it sets no actor. life_archive.request_id and life_archive.reason are
--   copied into the audit row when set.

-- 1. Column-scoped archived_at updates for the runtime.
grant update (archived_at) on table public.life_events to hermes_runtime;
grant update (archived_at) on table public.life_edges to hermes_runtime;

drop policy if exists hermes_runtime_archive_events on public.life_events;
create policy hermes_runtime_archive_events
  on public.life_events for update
  to hermes_runtime
  using (true)
  with check (true);

drop policy if exists hermes_runtime_archive_edges on public.life_edges;
create policy hermes_runtime_archive_edges
  on public.life_edges for update
  to hermes_runtime
  using (true)
  with check (true);

comment on column public.life_events.archived_at is
  'Set or cleared only through an audited update (trigger life_events_archive_audit; the runtime must set life_archive.actor).';
comment on column public.life_edges.archived_at is
  'Set or cleared only through an audited update (trigger life_edges_archive_audit; the runtime must set life_archive.actor).';

-- 2. The audit trigger function (security invoker: it runs with the updating role's privileges,
--    and the runtime role may insert into life_audit_log since 0015).
create or replace function public.life_archive_audit_archived_at()
returns trigger
language plpgsql
security invoker
set search_path = pg_catalog, public
as $$
declare
  actor text;
begin
  if new.archived_at is not distinct from old.archived_at then
    return null;
  end if;
  actor := nullif(current_setting('life_archive.actor', true), '');
  if actor is null then
    if current_user = 'hermes_runtime' then
      raise exception 'life_archive.actor must be set to change archived_at' using errcode = '42501';
    end if;
    actor := 'owner:' || current_user;
  end if;
  insert into public.life_audit_log (id, profile, action, target_type, target_id, request_id, input, output)
  values (
    'life_audit_' || replace(gen_random_uuid()::text, '-', ''),
    left(actor, 200),
    tg_argv[0] || case when new.archived_at is null then '.restore' else '.archive' end,
    tg_argv[0],
    new.id,
    nullif(current_setting('life_archive.request_id', true), ''),
    jsonb_build_object('reason', nullif(current_setting('life_archive.reason', true), '')),
    jsonb_build_object('archivedAt', new.archived_at)
  );
  return null;
end
$$;

comment on function public.life_archive_audit_archived_at() is
  'AFTER UPDATE OF archived_at trigger of life_events / life_edges: refuses runtime changes without life_archive.actor and writes a life_audit_log row.';

revoke execute on function public.life_archive_audit_archived_at() from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke execute on function public.life_archive_audit_archived_at() from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke execute on function public.life_archive_audit_archived_at() from authenticated;
  end if;
end
$$;

-- Trigger functions run when the trigger fires; the runtime needs execute on it.
grant execute on function public.life_archive_audit_archived_at() to hermes_runtime;

drop trigger if exists life_events_archive_audit on public.life_events;
create trigger life_events_archive_audit
  after update of archived_at on public.life_events
  for each row
  execute function public.life_archive_audit_archived_at('event');

drop trigger if exists life_edges_archive_audit on public.life_edges;
create trigger life_edges_archive_audit
  after update of archived_at on public.life_edges
  for each row
  execute function public.life_archive_audit_archived_at('edge');
