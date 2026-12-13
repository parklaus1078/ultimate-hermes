-- Smoke checks for 0010_life_edges.sql, run as hermes_runtime after all migrations.
-- Every probe records (step, outcome); the final DO block raises when an outcome does not
-- start with the expected OK / ERR prefix.

insert into public.life_events (id, type, title)
values ('0010_evt_a', 'decision', '0010 smoke v1'),
       ('0010_evt_b', 'decision', '0010 smoke v2'),
       ('0010_evt_c', 'decision', '0010 smoke competing v2'),
       ('0010_evt_d', 'ticket', '0010 smoke ticket')
on conflict (id) do nothing;
insert into public.life_sources (id, event_id, kind, source_uri)
values ('0010_src_a', '0010_evt_a', 'url', 'https://example.com/0010')
on conflict (id) do nothing;

create temp table smoke_0010 (step text, expected text, outcome text);
grant select, insert on smoke_0010 to hermes_runtime;

set role hermes_runtime;

do $$
declare
  probe record;
begin
  for probe in
    select * from (values
      ('insert supersedes edge', 'OK', 'insert into public.life_edges (id, from_id, to_id, relation, created_by_profile, created_by) values (''0010_edge_1'', ''0010_evt_b'', ''0010_evt_a'', ''supersedes'', ''smoke'', ''smoke-sub'')'),
      ('insert relates_to edge', 'OK', 'insert into public.life_edges (id, from_id, to_id, relation) values (''0010_edge_2'', ''0010_evt_b'', ''0010_evt_d'', ''relates_to'')'),
      ('select edges', 'OK', 'select count(*) from public.life_edges where from_id = ''0010_evt_b'''),
      ('second successor rejected', 'ERR duplicate key value violates unique constraint "life_edges_one_successor_idx"', 'insert into public.life_edges (id, from_id, to_id, relation) values (''0010_edge_3'', ''0010_evt_c'', ''0010_evt_a'', ''supersedes'')'),
      ('duplicate active triple rejected', 'ERR duplicate key value violates unique constraint "life_edges_active_unique_idx"', 'insert into public.life_edges (id, from_id, to_id, relation) values (''0010_edge_4'', ''0010_evt_b'', ''0010_evt_d'', ''relates_to'')'),
      ('duplicate triple ignored with on conflict', 'OK', 'insert into public.life_edges (id, from_id, to_id, relation) values (''0010_edge_5'', ''0010_evt_b'', ''0010_evt_d'', ''relates_to'') on conflict (from_id, to_id, relation) where archived_at is null do nothing'),
      ('self loop rejected', 'ERR new row for relation "life_edges" violates check constraint "life_edges_no_self_loop"', 'insert into public.life_edges (id, from_id, to_id, relation) values (''0010_edge_6'', ''0010_evt_d'', ''0010_evt_d'', ''relates_to'')'),
      ('invalid relation rejected', 'ERR new row for relation "life_edges" violates check constraint', 'insert into public.life_edges (id, from_id, to_id, relation) values (''0010_edge_7'', ''0010_evt_c'', ''0010_evt_d'', ''Bad Relation'')'),
      ('unknown target rejected', 'ERR insert or update on table "life_edges" violates foreign key constraint', 'insert into public.life_edges (id, from_id, to_id, relation) values (''0010_edge_8'', ''0010_evt_c'', ''0010_evt_missing'', ''relates_to'')'),
      ('inherit sources insert-select', 'OK', 'insert into public.life_sources (id, event_id, kind, source_uri, external_id, sha256, captured_at, metadata) select ''life_src_'' || replace(gen_random_uuid()::text, ''-'', ''''), ''0010_evt_b'', kind, source_uri, external_id, sha256, captured_at, metadata || jsonb_build_object(''copiedFrom'', id) from public.life_sources where event_id = ''0010_evt_a'''),
      ('heads-only predicate', 'OK', 'select count(*) from public.life_events e where e.id like ''0010_%'' and not exists (select 1 from public.life_edges s where s.relation = ''supersedes'' and s.to_id = e.id and s.archived_at is null)'),
      ('update edge relation denied', 'ERR permission denied', 'update public.life_edges set relation = relation where id = ''0010_edge_1'''),
      ('delete edge denied', 'ERR permission denied', 'delete from public.life_edges where id = ''0010_edge_1'''),
      ('delete event denied', 'ERR permission denied', 'delete from public.life_events where id = ''0010_evt_d''')
    ) as t(step, expected, statement)
  loop
    begin
      execute probe.statement;
      insert into smoke_0010 values (probe.step, probe.expected, 'OK');
    exception when others then
      insert into smoke_0010 values (probe.step, probe.expected, 'ERR ' || sqlerrm);
    end;
  end loop;
end
$$;

do $$
declare
  copied integer;
  heads integer;
begin
  select count(*) into copied from public.life_sources
  where event_id = '0010_evt_b' and metadata->>'copiedFrom' = '0010_src_a';
  insert into smoke_0010 values ('copied source carries copiedFrom', 'OK', case when copied = 1 then 'OK' else 'ERR copied=' || copied end);
  select count(*) into heads from public.life_events e
  where e.id in ('0010_evt_a', '0010_evt_b')
    and not exists (select 1 from public.life_edges s where s.relation = 'supersedes' and s.to_id = e.id and s.archived_at is null);
  insert into smoke_0010 values ('superseded event hidden from heads', 'OK', case when heads = 1 then 'OK' else 'ERR heads=' || heads end);
end
$$;

do $$
declare
  bad text;
begin
  select string_agg(step || ' => ' || outcome, '; ') into bad
  from smoke_0010
  where outcome not like expected || '%';
  if bad is not null then
    raise exception '0010 smoke failures: %', bad;
  end if;
end
$$;

reset role;

select step, outcome from smoke_0010 order by step;
