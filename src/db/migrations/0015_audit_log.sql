-- 0015: audit-log foundation (improvement 11, reused by the dashboard write actions in 0016).
-- * life_audit_log (created in 0002 with id, profile, action, input, output, created_at) gains
--   target_type / target_id / request_id, so audit rows can be listed per target and per request.
-- * Audit rows never store archive text: src/remote/audit.ts digests every long string and every
--   title/summary/body/content/text field into {chars, sha256} before the insert.
-- * The runtime may read and append audit rows; it can never update or delete them.

alter table public.life_audit_log add column if not exists target_type text;
alter table public.life_audit_log add column if not exists target_id text;
alter table public.life_audit_log add column if not exists request_id text;

create index if not exists life_audit_log_created_idx
  on public.life_audit_log (created_at desc);
create index if not exists life_audit_log_target_idx
  on public.life_audit_log (target_type, target_id);

-- 0003 already revoked anon / authenticated; repeated here so this file stands on its own.
revoke all privileges on table public.life_audit_log from public;

do $$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    revoke all privileges on table public.life_audit_log from anon;
  end if;
  if exists (select 1 from pg_roles where rolname = 'authenticated') then
    revoke all privileges on table public.life_audit_log from authenticated;
  end if;
end
$$;

revoke all privileges on table public.life_audit_log from hermes_runtime;
grant select, insert on table public.life_audit_log to hermes_runtime;

alter table public.life_audit_log enable row level security;

drop policy if exists hermes_runtime_read_audit_log on public.life_audit_log;
create policy hermes_runtime_read_audit_log
  on public.life_audit_log for select
  to hermes_runtime
  using (true);

drop policy if exists hermes_runtime_insert_audit_log on public.life_audit_log;
create policy hermes_runtime_insert_audit_log
  on public.life_audit_log for insert
  to hermes_runtime
  with check (true);
