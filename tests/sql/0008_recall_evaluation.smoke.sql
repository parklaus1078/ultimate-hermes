-- Smoke checks for 0008_recall_evaluation.sql, run as hermes_runtime after all migrations.
-- Every probe records (step, outcome); the final DO block raises when an outcome does not
-- start with the expected OK / ERR prefix.

insert into public.life_events (id, type, title)
values ('0008_evt_1', 'event', '0008 smoke event')
on conflict (id) do nothing;
insert into public.life_recall_hits (id, query, event_id, match_kind, score, session_id)
values ('0008_hit_seed', 'seed query', '0008_evt_1', 'keyword', 1, 'seed')
on conflict (id) do nothing;

create temp table smoke_0008 (step text, expected text, outcome text);
grant select, insert on smoke_0008 to hermes_runtime;

set role hermes_runtime;

do $$
declare
  probe record;
  long_query text := repeat('q', 1012);
begin
  for probe in
    select * from (values
      ('select recall hits', 'OK', 'select count(*) from public.life_recall_hits'),
      ('insert zero-result hit', 'OK', 'insert into public.life_recall_hits (id, query, event_id, match_kind, score, session_id, rank, tool, fusion, filters) values (''0008_hit_none'', ''nothing'', null, ''none'', 0, ''s1'', null, ''recall_events'', ''max'', ''{"type":null}''::jsonb)'),
      ('insert ranked hit', 'OK', 'insert into public.life_recall_hits (id, query, event_id, match_kind, score, session_id, rank, tool, fusion, filters) values (''0008_hit_rank'', ''q'', ''0008_evt_1'', ''keyword'', 0.5, ''s1'', 1, ''recall_events'', ''max'', ''{}''::jsonb)'),
      ('insert 1012-char hit query', 'OK', format('insert into public.life_recall_hits (id, query, event_id, match_kind, score) values (''0008_hit_long'', %L, null, ''none'', 0)', long_query)),
      ('update recall hit query denied', 'ERR permission denied', 'update public.life_recall_hits set query = query where id = ''0008_hit_seed'''),
      ('delete recall hit denied', 'ERR permission denied', 'delete from public.life_recall_hits where id = ''0008_hit_seed'''),
      ('insert golden query', 'OK', 'insert into public.life_eval_queries (id, kind, query, expected_event_id, source) values (''0008_q_1'', ''golden'', ''where is the smoke event'', ''0008_evt_1'', ''smoke'')'),
      ('insert 1012-char eval query', 'OK', format('insert into public.life_eval_queries (id, kind, query, source) values (''0008_q_long'', ''real'', %L, ''smoke'')', long_query)),
      ('duplicate golden query ignored', 'OK', 'insert into public.life_eval_queries (id, kind, query, expected_event_id) values (''0008_q_dup'', ''golden'', ''where is the smoke event'', ''0008_evt_1'') on conflict do nothing'),
      ('invalid kind rejected', 'ERR', 'insert into public.life_eval_queries (id, kind, query) values (''0008_q_bad'', ''other'', ''x'')'),
      ('select eval queries', 'OK', 'select count(*) from public.life_eval_queries'),
      ('insert eval run', 'OK', 'insert into public.life_eval_runs (id, kind, label, transport, k, query_count, metrics, config, finished_at) values (''0008_run_1'', ''golden'', ''smoke'', ''stdio'', 10, 1, ''{"mrr":1}''::jsonb, ''{}''::jsonb, now())'),
      ('select eval runs', 'OK', 'select count(*) from public.life_eval_runs'),
      ('insert eval result', 'OK', 'insert into public.life_eval_results (id, run_id, query_id, rank, top_ids) values (''0008_res_1'', ''0008_run_1'', ''0008_q_1'', 1, ''["0008_evt_1"]''::jsonb)'),
      ('select eval results', 'OK', 'select count(*) from public.life_eval_results'),
      ('update eval query denied', 'ERR permission denied', 'update public.life_eval_queries set query = query where id = ''0008_q_1'''),
      ('delete eval query denied', 'ERR permission denied', 'delete from public.life_eval_queries where id = ''0008_q_1'''),
      ('update eval run denied', 'ERR permission denied', 'update public.life_eval_runs set label = label where id = ''0008_run_1'''),
      ('delete eval run denied', 'ERR permission denied', 'delete from public.life_eval_runs where id = ''0008_run_1'''),
      ('update eval result denied', 'ERR permission denied', 'update public.life_eval_results set rank = rank where id = ''0008_res_1'''),
      ('delete eval result denied', 'ERR permission denied', 'delete from public.life_eval_results where id = ''0008_res_1''')
    ) as t(step, expected, statement)
  loop
    begin
      execute probe.statement;
      insert into smoke_0008 values (probe.step, probe.expected, 'OK');
    exception when others then
      insert into smoke_0008 values (probe.step, probe.expected, 'ERR ' || sqlerrm);
    end;
  end loop;
end
$$;

do $$
declare
  bad text;
begin
  select string_agg(step || ' => ' || outcome, '; ') into bad
  from smoke_0008
  where outcome not like expected || '%';
  if bad is not null then
    raise exception '0008 smoke failures: %', bad;
  end if;
end
$$;

reset role;

select step, outcome from smoke_0008 order by step;
