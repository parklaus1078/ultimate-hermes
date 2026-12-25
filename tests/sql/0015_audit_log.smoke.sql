-- Smoke checks for 0015_audit_log.sql, run after all migrations.
-- Every probe records (step, outcome); the final DO block raises when an outcome does not
-- start with the expected OK / ERR prefix.

create temp table smoke_0015 (step text, expected text, outcome text);
grant select, insert on smoke_0015 to hermes_runtime;

set role hermes_runtime;

do $$
declare
  probe record;
begin
  for probe in
    select * from (values
      ('insert audit row', 'OK', 'insert into public.life_audit_log (id, profile, action, target_type, target_id, request_id, input, output) values (''0015_audit_1'', ''local-cli'', ''archive.export'', ''archive'', null, ''0015-req'', ''{"format":"jsonl"}''::jsonb, ''{"rows":1}''::jsonb)'),
      ('insert legacy-shaped audit row', 'OK', 'insert into public.life_audit_log (id, profile, action) values (''0015_audit_2'', ''local-cli'', ''archive.export.start'')'),
      ('select audit row by target', 'OK', 'select 1 / count(*) from public.life_audit_log where id = ''0015_audit_1'' and target_type = ''archive'' and request_id = ''0015-req'''),
      ('select audit rows newest first', 'OK', 'select 1 / count(*) from (select id from public.life_audit_log order by created_at desc limit 5) as recent'),
      ('duplicate id rejected', 'ERR duplicate key value violates unique constraint', 'insert into public.life_audit_log (id, profile, action) values (''0015_audit_1'', ''x'', ''y'')'),
      ('update audit action denied', 'ERR permission denied', 'update public.life_audit_log set action = action where id = ''0015_audit_1'''),
      ('update audit output denied', 'ERR permission denied', 'update public.life_audit_log set output = output where id = ''0015_audit_1'''),
      ('delete audit row denied', 'ERR permission denied', 'delete from public.life_audit_log where id = ''0015_audit_1'''),
      ('truncate audit log denied', 'ERR permission denied', 'truncate public.life_audit_log')
    ) as t(step, expected, statement)
  loop
    begin
      execute probe.statement;
      insert into smoke_0015 values (probe.step, probe.expected, 'OK');
    exception when others then
      insert into smoke_0015 values (probe.step, probe.expected, 'ERR ' || sqlerrm);
    end;
  end loop;
end
$$;

do $$
declare
  bad text;
begin
  select string_agg(step || ' => ' || outcome, '; ') into bad
  from smoke_0015
  where outcome not like expected || '%';
  if bad is not null then
    raise exception '0015 smoke failures: %', bad;
  end if;
end
$$;

reset role;

select step, outcome from smoke_0015 order by step;
