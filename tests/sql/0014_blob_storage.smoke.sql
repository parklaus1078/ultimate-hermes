-- Smoke checks for 0014_blob_storage.sql, run after all migrations.
-- Every probe records (step, outcome); the final DO block raises when an outcome does not
-- start with the expected OK / ERR prefix.

create temp table smoke_0014 (step text, expected text, outcome text);
grant select, insert on smoke_0014 to hermes_runtime;

-- A 400k-character high-cardinality Korean text (Hangul syllables, three per position): the
-- stored search_vector covers only the first 150000 characters and stays below the 1 MiB limit.
create temp table smoke_0014_text as
select string_agg(
         chr((44032 + (i * 7919 % 11000))::int) ||
         chr((44032 + ((i * 7919 + 1) % 11000))::int) ||
         chr((44032 + ((i * 7919 + 2) % 11000))::int) ||
         case when i % 5 = 0 then ' ' else '' end,
         ''
       ) as body
from generate_series(1::bigint, 135000::bigint) as g(i);
grant select on smoke_0014_text to hermes_runtime;

set role hermes_runtime;

do $$
declare
  probe record;
begin
  for probe in
    select * from (values
      ('insert blob', 'OK', 'insert into public.life_blobs (sha256, storage_key, byte_size, mime_type, original_filename) values (repeat(''a'', 64), ''sha256/aa/'' || repeat(''a'', 64), 12, ''text/plain'', ''0014.txt'')'),
      ('select blob', 'OK', 'select 1 / count(*) from public.life_blobs where sha256 = repeat(''a'', 64)'),
      ('bad sha256 rejected', 'ERR new row for relation "life_blobs" violates check constraint', 'insert into public.life_blobs (sha256, storage_key, byte_size, mime_type) values (''0014-not-a-sha'', ''k'', 1, ''text/plain'')'),
      ('upper-case sha256 rejected', 'ERR new row for relation "life_blobs" violates check constraint', 'insert into public.life_blobs (sha256, storage_key, byte_size, mime_type) values (repeat(''A'', 64), ''k'', 1, ''text/plain'')'),
      ('negative size rejected', 'ERR new row for relation "life_blobs" violates check constraint', 'insert into public.life_blobs (sha256, storage_key, byte_size, mime_type) values (repeat(''c'', 64), ''k'', -1, ''text/plain'')'),
      ('duplicate sha256 rejected', 'ERR duplicate key value violates unique constraint', 'insert into public.life_blobs (sha256, storage_key, byte_size, mime_type) values (repeat(''a'', 64), ''k2'', 12, ''text/plain'')'),
      ('duplicate sha256 on conflict do nothing', 'OK', 'insert into public.life_blobs (sha256, storage_key, byte_size, mime_type) values (repeat(''a'', 64), ''k2'', 12, ''text/plain'') on conflict (sha256) do nothing'),
      ('insert pending text', 'OK', 'insert into public.life_blob_texts (id, sha256, extractor, status) values (''0014_txt_1'', repeat(''a'', 64), ''pending'', ''pending'')'),
      ('insert ok text', 'OK', 'insert into public.life_blob_texts (id, sha256, extractor, status, text, char_count) values (''0014_txt_2'', repeat(''a'', 64), ''utf8'', ''ok'', ''hello 0014 blob'', 15)'),
      ('select text', 'OK', 'select 1 / count(*) from public.life_blob_texts where sha256 = repeat(''a'', 64) and search_vector @@ to_tsquery(''simple'', ''blob'')'),
      ('insert skipped legal text', 'OK', 'insert into public.life_blob_texts (id, sha256, extractor, status, skip_reason) values (''0014_txt_3'', repeat(''a'', 64), ''ocr'', ''skipped'', ''legal_sensitive'')'),
      ('bad status rejected', 'ERR new row for relation "life_blob_texts" violates check constraint', 'insert into public.life_blob_texts (id, sha256, extractor, status) values (''0014_txt_4'', repeat(''a'', 64), ''x'', ''done'')'),
      ('bad skip_reason rejected', 'ERR new row for relation "life_blob_texts" violates check constraint', 'insert into public.life_blob_texts (id, sha256, extractor, status, skip_reason) values (''0014_txt_5'', repeat(''a'', 64), ''x'', ''skipped'', ''because'')'),
      ('text of unknown blob rejected', 'ERR insert or update on table "life_blob_texts" violates foreign key constraint', 'insert into public.life_blob_texts (id, sha256, extractor, status) values (''0014_txt_6'', repeat(''b'', 64), ''x'', ''pending'')'),
      ('400k-char Korean text inserts', 'OK', 'insert into public.life_blob_texts (id, sha256, extractor, status, text, char_count) select ''0014_txt_big'', repeat(''a'', 64), ''utf8'', ''ok'', body, char_length(body) from smoke_0014_text'),
      ('explicit search_vector rejected', 'ERR cannot insert', 'insert into public.life_blob_texts (id, sha256, extractor, status, search_vector) values (''0014_txt_7'', repeat(''a'', 64), ''x'', ''ok'', to_tsvector(''x''))'),
      ('update blob mime_type denied', 'ERR permission denied', 'update public.life_blobs set mime_type = mime_type where sha256 = repeat(''a'', 64)'),
      ('update text status denied', 'ERR permission denied', 'update public.life_blob_texts set status = status where id = ''0014_txt_1'''),
      ('delete blob denied', 'ERR permission denied', 'delete from public.life_blobs where sha256 = repeat(''a'', 64)'),
      ('delete text denied', 'ERR permission denied', 'delete from public.life_blob_texts where id = ''0014_txt_1''')
    ) as t(step, expected, statement)
  loop
    begin
      execute probe.statement;
      insert into smoke_0014 values (probe.step, probe.expected, 'OK');
    exception when others then
      insert into smoke_0014 values (probe.step, probe.expected, 'ERR ' || sqlerrm);
    end;
  end loop;
end
$$;

do $$
declare
  chars integer;
begin
  select char_count into chars from public.life_blob_texts where id = '0014_txt_big';
  insert into smoke_0014 values ('big text stored with its char_count', 'OK',
    case when chars >= 400000 then 'OK' else 'ERR char_count=' || coalesce(chars::text, 'null') end);
end
$$;

do $$
declare
  bad text;
begin
  select string_agg(step || ' => ' || outcome, '; ') into bad
  from smoke_0014
  where outcome not like expected || '%';
  if bad is not null then
    raise exception '0014 smoke failures: %', bad;
  end if;
end
$$;

reset role;

select step, outcome from smoke_0014 order by step;
