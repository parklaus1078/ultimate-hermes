-- Smoke checks for 0016_dashboard_write.sql, run after all migrations.
-- Every probe records (step, outcome); the final DO block raises when an outcome does not
-- start with the expected OK / ERR prefix. Each probe first sets life_archive.actor (empty =
-- no actor) for the transaction.

insert into public.life_events (id, type, title, body, confidence)
values
  ('0016_evt_a', 'decision', '0016 smoke event a', 'body a', 'agent_inferred'),
  ('0016_evt_b', 'decision', '0016 smoke event b', 'body b', 'agent_inferred');
insert into public.life_edges (id, from_id, to_id, relation)
values ('0016_edge_1', '0016_evt_a', '0016_evt_b', 'relates_to');

create temp table smoke_0016 (step text, expected text, outcome text);
grant select, insert on smoke_0016 to hermes_runtime;

set role hermes_runtime;

do $$
declare
  probe record;
begin
  for probe in
    select * from (values
      (1, 'archive event without actor refused', '', 'ERR life_archive.actor must be set', 'update public.life_events set archived_at = now() where id = ''0016_evt_a'''),
      (2, 'no-op archived_at update without actor', '', 'OK', 'update public.life_events set archived_at = archived_at where id = ''0016_evt_a'''),
      (3, 'no audit row without actor', '', 'OK', 'select 1 / (count(*) = 0)::int from public.life_audit_log where target_id = ''0016_evt_a'''),
      (4, 'archive event with actor', 'smoke', 'OK', 'update public.life_events set archived_at = now() where id = ''0016_evt_a'''),
      (5, 'exactly one event.archive audit row', 'smoke', 'OK', 'select 1 / (count(*) = 1)::int from public.life_audit_log where action = ''event.archive'' and target_type = ''event'' and target_id = ''0016_evt_a'' and profile = ''smoke'''),
      (6, 'restore event with actor', 'smoke', 'OK', 'update public.life_events set archived_at = null where id = ''0016_evt_a'''),
      (7, 'exactly one event.restore audit row', 'smoke', 'OK', 'select 1 / (count(*) = 1)::int from public.life_audit_log where action = ''event.restore'' and target_id = ''0016_evt_a'''),
      (8, 'update event title denied', 'smoke', 'ERR permission denied', 'update public.life_events set title = title where id = ''0016_evt_b'''),
      (9, 'update event confidence denied', 'smoke', 'ERR permission denied', 'update public.life_events set confidence = confidence where id = ''0016_evt_b'''),
      (10, 'update event body denied', 'smoke', 'ERR permission denied', 'update public.life_events set body = body where id = ''0016_evt_b'''),
      (11, 'update event updated_at denied', 'smoke', 'ERR permission denied', 'update public.life_events set updated_at = updated_at where id = ''0016_evt_b'''),
      (12, 'update event metadata denied', 'smoke', 'ERR permission denied', 'update public.life_events set metadata = metadata where id = ''0016_evt_b'''),
      (13, 'delete event denied', 'smoke', 'ERR permission denied', 'delete from public.life_events where id = ''0016_evt_b'''),
      (14, 'archive edge without actor refused', '', 'ERR life_archive.actor must be set', 'update public.life_edges set archived_at = now() where id = ''0016_edge_1'''),
      (15, 'archive edge with actor', 'smoke', 'OK', 'update public.life_edges set archived_at = now() where id = ''0016_edge_1'''),
      (16, 'exactly one edge.archive audit row', 'smoke', 'OK', 'select 1 / (count(*) = 1)::int from public.life_audit_log where action = ''edge.archive'' and target_type = ''edge'' and target_id = ''0016_edge_1'''),
      (17, 'update edge relation denied', 'smoke', 'ERR permission denied', 'update public.life_edges set relation = relation where id = ''0016_edge_1'''),
      (18, 'update edge metadata denied', 'smoke', 'ERR permission denied', 'update public.life_edges set metadata = metadata where id = ''0016_edge_1'''),
      (19, 'delete edge denied', 'smoke', 'ERR permission denied', 'delete from public.life_edges where id = ''0016_edge_1'''),
      (20, 'audit rows stay append-only', 'smoke', 'ERR permission denied', 'delete from public.life_audit_log where target_id = ''0016_evt_a''')
    ) as t(n, step, actor, expected, statement)
    order by n
  loop
    perform set_config('life_archive.actor', probe.actor, true);
    begin
      execute probe.statement;
      insert into smoke_0016 values (probe.step, probe.expected, 'OK');
    exception when others then
      insert into smoke_0016 values (probe.step, probe.expected, 'ERR ' || sqlerrm);
    end;
  end loop;
  perform set_config('life_archive.actor', '', true);
end
$$;

do $$
declare
  bad text;
begin
  select string_agg(step || ' => ' || outcome, '; ') into bad
  from smoke_0016
  where outcome not like expected || '%';
  if bad is not null then
    raise exception '0016 smoke failures: %', bad;
  end if;
end
$$;

reset role;

-- The owner may still archive without an actor; the trigger records it as owner:<role>.
update public.life_events set archived_at = now() where id = '0016_evt_b';
do $$
begin
  if not exists (
    select 1 from public.life_audit_log
    where action = 'event.archive' and target_id = '0016_evt_b' and profile like 'owner:%'
  ) then
    raise exception '0016 smoke failure: owner archive was not audited as owner:<role>';
  end if;
end
$$;

select step, outcome from smoke_0016 order by step;
