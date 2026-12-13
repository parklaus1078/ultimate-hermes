-- Smoke checks for 0011_core_memory.sql, run as hermes_runtime after all migrations.
-- Every probe records (step, outcome); the final DO block raises when an outcome does not
-- start with the expected OK / ERR prefix.

insert into public.life_core_memory (id, slot, content, created_by_profile)
values ('0011_core_seed', 'notes', 'seeded by owner', 'smoke')
on conflict (id) do nothing;
insert into public.life_project_snapshots (id, project_key, title, summary)
values ('0011_snap_seed', '0011-project', '0011 Project', 'seeded by owner')
on conflict (id) do nothing;

create temp table smoke_0011 (step text, expected text, outcome text);
grant select, insert on smoke_0011 to hermes_runtime;

set role hermes_runtime;

do $$
declare
  probe record;
begin
  for probe in
    select * from (values
      ('insert core memory', 'OK', 'insert into public.life_core_memory (id, slot, content, created_by_profile, metadata) values (''0011_core_1'', ''identity'', ''I am the owner.'', ''smoke'', ''{"auth":{"sub":"smoke"}}'')'),
      ('insert cleared slot', 'OK', 'insert into public.life_core_memory (id, slot, content) values (''0011_core_2'', ''identity'', '''')'),
      ('select core memory', 'OK', 'select distinct on (slot) slot, content from public.life_core_memory order by slot, seq desc'),
      ('insert snapshot', 'OK', 'insert into public.life_project_snapshots (id, project_key, title, summary, status, metadata) values (''0011_snap_1'', ''0011-project'', ''0011 Project'', ''Now active.'', ''active'', ''{}'')'),
      ('select snapshots', 'OK', 'select distinct on (project_key) project_key, summary from public.life_project_snapshots order by project_key, seq desc'),
      ('content over 8000 rejected', 'ERR new row for relation "life_core_memory" violates check constraint', 'insert into public.life_core_memory (id, slot, content) values (''0011_core_3'', ''notes'', repeat(''x'', 8001))'),
      ('invalid slot rejected', 'ERR new row for relation "life_core_memory" violates check constraint', 'insert into public.life_core_memory (id, slot, content) values (''0011_core_4'', ''Bad Slot'', ''x'')'),
      ('update core content denied', 'ERR permission denied', 'update public.life_core_memory set content = content where id = ''0011_core_1'''),
      ('delete core memory denied', 'ERR permission denied', 'delete from public.life_core_memory where id = ''0011_core_1'''),
      ('update snapshot summary denied', 'ERR permission denied', 'update public.life_project_snapshots set summary = summary where id = ''0011_snap_1'''),
      ('delete snapshot denied', 'ERR permission denied', 'delete from public.life_project_snapshots where id = ''0011_snap_1''')
    ) as t(step, expected, statement)
  loop
    begin
      execute probe.statement;
      insert into smoke_0011 values (probe.step, probe.expected, 'OK');
    exception when others then
      insert into smoke_0011 values (probe.step, probe.expected, 'ERR ' || sqlerrm);
    end;
  end loop;
end
$$;

do $$
declare
  seen integer;
begin
  select count(*) into seen from public.life_core_memory where id like '0011_%';
  insert into smoke_0011 values ('runtime reads all core rows', 'OK', case when seen = 3 then 'OK' else 'ERR seen=' || seen end);
  select count(*) into seen from public.life_project_snapshots where id like '0011_%';
  insert into smoke_0011 values ('runtime reads all snapshot rows', 'OK', case when seen = 2 then 'OK' else 'ERR seen=' || seen end);
  -- The later (cleared) identity row wins by seq even when both rows share created_at.
  select count(*) into seen from (
    select content from public.life_core_memory where id like '0011_core_%' and slot = 'identity' order by seq desc limit 1
  ) latest where latest.content = '';
  insert into smoke_0011 values ('latest slot row wins by seq', 'OK', case when seen = 1 then 'OK' else 'ERR latest is not the cleared row' end);
end
$$;

do $$
declare
  bad text;
begin
  select string_agg(step || ' => ' || outcome, '; ') into bad
  from smoke_0011
  where outcome not like expected || '%';
  if bad is not null then
    raise exception '0011 smoke failures: %', bad;
  end if;
end
$$;

reset role;

select step, outcome from smoke_0011 order by step;
