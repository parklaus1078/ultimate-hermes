-- Smoke checks for 0013_capture_dedup.sql, run after all migrations.
-- Every probe records (step, outcome); the final DO block raises when an outcome does not
-- start with the expected OK / ERR prefix.

create temp table smoke_0013 (step text, expected text, outcome text);
grant select, insert on smoke_0013 to hermes_runtime;

-- Owner: the normalisation (tests/unit/capture-dedup.test.ts pins the same literal in Node).
insert into smoke_0013
select 'hash normalisation (owner)', 'OK',
       case when public.life_event_content_hash('event', 'Hello  World', null, E'a\n\n b ') = md5(E'event\nHello World a b')
            then 'OK' else 'ERR got ' || public.life_event_content_hash('event', 'Hello  World', null, E'a\n\n b ') end;

insert into smoke_0013
select 'null and empty hash alike (owner)', 'OK',
       case when public.life_event_content_hash('event', 'T', null, null) = public.life_event_content_hash('event', 'T', '', '')
            then 'OK' else 'ERR differs' end;

set role hermes_runtime;

do $$
declare
  probe record;
begin
  for probe in
    select * from (values
      ('function executable by runtime', 'OK', 'select public.life_event_content_hash(''decision'', ''a'', ''b'', ''c'')'),
      ('insert without content_hash', 'OK', 'insert into public.life_events (id, type, title, summary) values (''0013_evt_1'', ''decision'', ''0013  dedup smoke'', ''same text'')'),
      ('insert with idempotency key', 'OK', 'insert into public.life_events (id, type, title, idempotency_key) values (''0013_evt_key_1'', ''event'', ''0013 keyed'', ''0013-smoke-key'') on conflict (idempotency_key) where idempotency_key is not null do nothing'),
      ('same idempotency key is a no-op', 'OK', 'insert into public.life_events (id, type, title, idempotency_key) values (''0013_evt_key_2'', ''event'', ''0013 keyed again'', ''0013-smoke-key'') on conflict (idempotency_key) where idempotency_key is not null do nothing'),
      ('same idempotency key without on conflict rejected', 'ERR duplicate key value violates unique constraint', 'insert into public.life_events (id, type, title, idempotency_key) values (''0013_evt_key_3'', ''event'', ''0013 keyed third'', ''0013-smoke-key'')'),
      ('short idempotency key rejected', 'ERR new row for relation "life_events" violates check constraint', 'insert into public.life_events (id, type, title, idempotency_key) values (''0013_evt_key_4'', ''event'', ''0013 short key'', ''short'')'),
      ('explicit content_hash rejected', 'ERR cannot insert', 'insert into public.life_events (id, type, title, content_hash) values (''0013_evt_2'', ''event'', ''0013 explicit hash'', ''abc'')'),
      ('update title denied', 'ERR permission denied', 'update public.life_events set title = title where id = ''0013_evt_1'''),
      ('update idempotency_key denied', 'ERR permission denied', 'update public.life_events set idempotency_key = idempotency_key where id = ''0013_evt_key_1''')
    ) as t(step, expected, statement)
  loop
    begin
      execute probe.statement;
      insert into smoke_0013 values (probe.step, probe.expected, 'OK');
    exception when others then
      insert into smoke_0013 values (probe.step, probe.expected, 'ERR ' || sqlerrm);
    end;
  end loop;
end
$$;

do $$
declare
  seen integer;
  stored text;
begin
  select content_hash into stored from public.life_events where id = '0013_evt_1';
  insert into smoke_0013 values ('content_hash populated on insert', 'OK',
    case when stored = md5(E'decision\n0013 dedup smoke same text') then 'OK' else 'ERR got ' || coalesce(stored, 'null') end);
  select count(*) into seen from public.life_events where idempotency_key = '0013-smoke-key';
  insert into smoke_0013 values ('one row per idempotency key', 'OK', case when seen = 1 then 'OK' else 'ERR seen=' || seen end);
end
$$;

do $$
declare
  bad text;
begin
  select string_agg(step || ' => ' || outcome, '; ') into bad
  from smoke_0013
  where outcome not like expected || '%';
  if bad is not null then
    raise exception '0013 smoke failures: %', bad;
  end if;
end
$$;

reset role;

select step, outcome from smoke_0013 order by step;
