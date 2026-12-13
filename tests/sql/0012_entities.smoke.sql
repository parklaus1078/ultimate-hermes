-- Smoke checks for 0012_entities.sql, run as hermes_runtime after all migrations.
-- Every probe records (step, outcome); the final DO block raises when an outcome does not
-- start with the expected OK / ERR prefix.

insert into public.life_events (id, type, title, summary)
values ('0012_evt_1', 'decision', '0012 entity smoke event', 'seeded by owner')
on conflict (id) do nothing;

create temp table smoke_0012 (step text, expected text, outcome text);
grant select, insert on smoke_0012 to hermes_runtime;

set role hermes_runtime;

do $$
declare
  probe record;
begin
  for probe in
    select * from (values
      ('create person entity', 'OK', 'insert into public.life_entities (id, type, name) values (''0012_ent_kay'', ''person'', '' Kay '') on conflict (type, name_key) do nothing returning id'),
      ('same name_key is a no-op', 'OK', 'insert into public.life_entities (id, type, name) values (''0012_ent_kay2'', ''person'', ''kay'') on conflict (type, name_key) do nothing returning id'),
      ('same name, other type allowed', 'OK', 'insert into public.life_entities (id, type, name) values (''0012_ent_kay_tool'', ''tool'', ''Kay'') on conflict (type, name_key) do nothing'),
      ('create merge target', 'OK', 'insert into public.life_entities (id, type, name) values (''0012_ent_kay_full'', ''person'', ''Kay Kim'') on conflict (type, name_key) do nothing'),
      ('capitalised type rejected', 'ERR new row for relation "life_entities" violates check constraint', 'insert into public.life_entities (id, type, name) values (''0012_ent_bad'', ''Person'', ''Bad'')'),
      ('unknown type rejected', 'ERR new row for relation "life_entities" violates check constraint', 'insert into public.life_entities (id, type, name) values (''0012_ent_bad2'', ''animal'', ''Cat'')'),
      ('insert alias', 'OK', 'insert into public.life_entity_aliases (id, entity_id, alias) values (''0012_alias_1'', ''0012_ent_kay'', ''K'') on conflict (entity_id, alias_key) do nothing'),
      ('duplicate alias is a no-op', 'OK', 'insert into public.life_entity_aliases (id, entity_id, alias) values (''0012_alias_2'', ''0012_ent_kay'', '' k '') on conflict (entity_id, alias_key) do nothing'),
      ('empty alias rejected', 'ERR new row for relation "life_entity_aliases" violates check constraint', 'insert into public.life_entity_aliases (id, entity_id, alias) values (''0012_alias_3'', ''0012_ent_kay'', '''')'),
      ('link event', 'OK', 'insert into public.life_event_entities (event_id, entity_id, relation) values (''0012_evt_1'', ''0012_ent_kay'', ''related'') on conflict do nothing'),
      ('duplicate link is a no-op', 'OK', 'insert into public.life_event_entities (event_id, entity_id, relation) values (''0012_evt_1'', ''0012_ent_kay'', ''related'') on conflict do nothing'),
      ('insert merge', 'OK', 'insert into public.life_entity_merges (from_entity_id, into_entity_id, created_by) values (''0012_ent_kay'', ''0012_ent_kay_full'', ''smoke'')'),
      ('self merge rejected', 'ERR new row for relation "life_entity_merges" violates check constraint', 'insert into public.life_entity_merges (from_entity_id, into_entity_id) values (''0012_ent_kay_tool'', ''0012_ent_kay_tool'')'),
      ('update entity name denied', 'ERR permission denied', 'update public.life_entities set name = name where id = ''0012_ent_kay'''),
      ('delete entity denied', 'ERR permission denied', 'delete from public.life_entities where id = ''0012_ent_kay'''),
      ('update link relation denied', 'ERR permission denied', 'update public.life_event_entities set relation = relation where event_id = ''0012_evt_1'''),
      ('delete link denied', 'ERR permission denied', 'delete from public.life_event_entities where event_id = ''0012_evt_1'''),
      ('update alias denied', 'ERR permission denied', 'update public.life_entity_aliases set alias = alias where id = ''0012_alias_1'''),
      ('delete alias denied', 'ERR permission denied', 'delete from public.life_entity_aliases where id = ''0012_alias_1'''),
      ('update merge target denied', 'ERR permission denied', 'update public.life_entity_merges set into_entity_id = into_entity_id where from_entity_id = ''0012_ent_kay'''),
      ('delete merge denied', 'ERR permission denied', 'delete from public.life_entity_merges where from_entity_id = ''0012_ent_kay''')
    ) as t(step, expected, statement)
  loop
    begin
      execute probe.statement;
      insert into smoke_0012 values (probe.step, probe.expected, 'OK');
    exception when others then
      insert into smoke_0012 values (probe.step, probe.expected, 'ERR ' || sqlerrm);
    end;
  end loop;
end
$$;

do $$
declare
  seen integer;
begin
  select count(*) into seen from public.life_entities where type = 'person' and name_key = 'kay';
  insert into smoke_0012 values ('one person row for Kay / kay', 'OK', case when seen = 1 then 'OK' else 'ERR seen=' || seen end);
  select count(*) into seen from public.life_entity_aliases where entity_id = '0012_ent_kay';
  insert into smoke_0012 values ('one alias row', 'OK', case when seen = 1 then 'OK' else 'ERR seen=' || seen end);
  select count(*) into seen from public.life_event_entities where event_id = '0012_evt_1';
  insert into smoke_0012 values ('one link row', 'OK', case when seen = 1 then 'OK' else 'ERR seen=' || seen end);
  select count(*) into seen from public.life_entity_merges where from_entity_id = '0012_ent_kay' and into_entity_id = '0012_ent_kay_full';
  insert into smoke_0012 values ('merge row readable', 'OK', case when seen = 1 then 'OK' else 'ERR seen=' || seen end);
end
$$;

do $$
declare
  bad text;
begin
  select string_agg(step || ' => ' || outcome, '; ') into bad
  from smoke_0012
  where outcome not like expected || '%';
  if bad is not null then
    raise exception '0012 smoke failures: %', bad;
  end if;
end
$$;

reset role;

select step, outcome from smoke_0012 order by step;
