-- Smoke checks for 0009_embedding_chunks.sql, run as hermes_runtime after all migrations.
-- Every probe records (step, outcome); the final DO block raises when an outcome does not
-- start with the expected OK / ERR prefix. The Korean trigram probes only RECORD which
-- operator matched (pg_trgm behaviour depends on lc_ctype); they always report OK.

insert into public.life_events (id, type, title)
values ('0009_evt_1', 'event', '0009 smoke event'),
       ('0009_evt_ko', 'project', '프로젝트 계획')
on conflict (id) do nothing;
insert into public.life_embedding_jobs (object_type, object_id, embedding_model, last_error)
values ('event', '0009_evt_seed', 'smoke-model', 'seed')
on conflict do nothing;

create temp table smoke_0009 (step text, expected text, outcome text);
grant select, insert on smoke_0009 to hermes_runtime;

set role hermes_runtime;

do $$
declare
  probe record;
  vec text := '[' || array_to_string(array_fill(0.01::numeric, array[1536]), ',') || ']';
begin
  for probe in
    select * from (values
      ('insert chunk 0', 'OK', format('insert into public.life_embeddings (id, hermes_object_type, hermes_object_id, embedding_model, embedding, content_hash, sensitivity, chunk_index, chunk_count) values (''0009_emb_0'', ''event'', ''0009_evt_1'', ''smoke-model'', %L::vector, ''hash-a'', ''personal'', 0, 2)', vec)),
      ('insert chunk 1 same hash', 'OK', format('insert into public.life_embeddings (id, hermes_object_type, hermes_object_id, embedding_model, embedding, content_hash, sensitivity, chunk_index, chunk_count) values (''0009_emb_1'', ''event'', ''0009_evt_1'', ''smoke-model'', %L::vector, ''hash-a'', ''personal'', 1, 2)', vec)),
      ('repeated chunk index rejected', 'ERR duplicate key', format('insert into public.life_embeddings (id, hermes_object_type, hermes_object_id, embedding_model, embedding, content_hash, sensitivity, chunk_index, chunk_count) values (''0009_emb_dup'', ''event'', ''0009_evt_1'', ''smoke-model'', %L::vector, ''hash-a'', ''personal'', 1, 2)', vec)),
      ('upsert on 5-column key', 'OK', format('insert into public.life_embeddings (id, hermes_object_type, hermes_object_id, embedding_model, embedding, content_hash, sensitivity, chunk_index, chunk_count) values (''0009_emb_up'', ''event'', ''0009_evt_1'', ''smoke-model'', %L::vector, ''hash-a'', ''personal'', 1, 2) on conflict (hermes_object_type, hermes_object_id, embedding_model, content_hash, chunk_index) do update set embedding = excluded.embedding, chunk_count = excluded.chunk_count, created_at = now()', vec)),
      ('legacy 4-column conflict target rejected', 'ERR', format('insert into public.life_embeddings (id, hermes_object_type, hermes_object_id, embedding_model, embedding, content_hash, sensitivity) values (''0009_emb_legacy'', ''event'', ''0009_evt_1'', ''smoke-model'', %L::vector, ''hash-a'', ''personal'') on conflict (hermes_object_type, hermes_object_id, embedding_model, content_hash) do nothing', vec)),
      ('delete stale chunks', 'OK', 'delete from public.life_embeddings where hermes_object_type = ''event'' and hermes_object_id = ''0009_evt_1'' and embedding_model = ''smoke-model'' and (content_hash <> ''hash-a'' or chunk_index >= 2)'),
      ('insert job', 'OK', 'insert into public.life_embedding_jobs (object_type, object_id, embedding_model, last_error, next_attempt_at) values (''event'', ''0009_evt_1'', ''smoke-model'', ''Embedding request failed: HTTP 429'', now() + interval ''2 minutes'')'),
      ('upsert job attempts', 'OK', 'insert into public.life_embedding_jobs (object_type, object_id, embedding_model, last_error) values (''event'', ''0009_evt_1'', ''smoke-model'', ''again'') on conflict (object_type, object_id, embedding_model) do update set attempts = life_embedding_jobs.attempts + 1, last_error = excluded.last_error, next_attempt_at = now() + make_interval(mins => 4), updated_at = now()'),
      ('update job status', 'OK', 'update public.life_embedding_jobs set status = ''dead'', updated_at = now() where object_id = ''0009_evt_1'''),
      ('invalid job status rejected', 'ERR', 'update public.life_embedding_jobs set status = ''running'' where object_id = ''0009_evt_1'''),
      ('update job object_id denied', 'ERR permission denied', 'update public.life_embedding_jobs set object_id = object_id where object_id = ''0009_evt_1'''),
      ('update job embedding_model denied', 'ERR permission denied', 'update public.life_embedding_jobs set embedding_model = embedding_model where object_id = ''0009_evt_1'''),
      ('select jobs', 'OK', 'select count(*) from public.life_embedding_jobs'),
      ('delete job', 'OK', 'delete from public.life_embedding_jobs where object_id = ''0009_evt_seed'''),
      ('trgm thresholds in a transaction', 'OK', 'select set_config(''pg_trgm.similarity_threshold'', ''0.12'', true), set_config(''pg_trgm.word_similarity_threshold'', ''0.5'', true)'),
      ('hnsw ef_search in a transaction', 'OK', 'select set_config(''hnsw.ef_search'', ''400'', true)'),
      ('body substring with escape', 'OK', 'select count(*) from public.life_events e where e.body ilike ''%50\%%'' escape ''\''')
    ) as t(step, expected, statement)
  loop
    begin
      execute probe.statement;
      insert into smoke_0009 values (probe.step, probe.expected, 'OK');
    exception when others then
      insert into smoke_0009 values (probe.step, probe.expected, 'ERR ' || sqlerrm);
    end;
  end loop;
end
$$;

-- Informational: which trigram operator matches a Korean inflection (recorded, not asserted).
do $$
declare
  matched boolean;
begin
  perform set_config('pg_trgm.similarity_threshold', '0.12', true);
  perform set_config('pg_trgm.word_similarity_threshold', '0.5', true);
  begin
    select exists (select 1 from public.life_events where id = '0009_evt_ko' and title % '프로젝트를') into matched;
    insert into smoke_0009 values ('info: title % ''프로젝트를''', 'OK', 'OK matched=' || matched);
  exception when others then
    insert into smoke_0009 values ('info: title % ''프로젝트를''', 'OK', 'OK error=' || sqlerrm);
  end;
  begin
    select exists (select 1 from public.life_events where id = '0009_evt_ko' and '프로젝트' <% title) into matched;
    insert into smoke_0009 values ('info: ''프로젝트'' <% title', 'OK', 'OK matched=' || matched);
  exception when others then
    insert into smoke_0009 values ('info: ''프로젝트'' <% title', 'OK', 'OK error=' || sqlerrm);
  end;
end
$$;

do $$
declare
  bad text;
begin
  select string_agg(step || ' => ' || outcome, '; ') into bad
  from smoke_0009
  where outcome not like expected || '%';
  if bad is not null then
    raise exception '0009 smoke failures: %', bad;
  end if;
end
$$;

reset role;

select step, outcome from smoke_0009 order by step;
