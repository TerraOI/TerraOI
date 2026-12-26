-- T-114 / #919: a question about one model finds a passage that writes two models joined, such as
-- "Batteries for the M300/M350". `20261225170000_joined_identifier_search.sql` stores the parts of a
-- joined identifier beside the whole; the search function itself does not change.
--
-- 1-9 ask through `search_corpus_v1` as a signed-in member. 10-15 pin what is stored, and so what is
-- left alone. 16-18 pin the column, its index and the function behind it.
--
-- Fixtures are synthetic rows that this file adds and rolls back.

begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(18);

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000919', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-joined-models', '00000000-0000-4000-8000-0000000000a1');

insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number,
                                    uploaded_by, data_class, content_hash, object_ref, state,
                                    parser_generation, body_text, published_at) values
  ('71000000-0000-4000-8000-000000000919', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000919', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('919a', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000919/v1.pdf',
   'published', 'v1', 'Synthetic passages with joined models.', now());

insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  select ('81000000-0000-4000-8000-000000009' || p.n)::uuid, '11111111-1111-4111-8111-111111111111',
         '71000000-0000-4000-8000-000000000919', p.n, '{"page": 1}', p.body, 'public'
    from (values
      (101, 'Batteries for the M300/M350.'),
      (102, 'Chargers for the M410.M420 and the M430/M440/M450.'),
      (103, 'Provisions SQ-618/SQ-619 cover the winch.'),
      (104, 'Propellers for the M510/M520-RTK.'),
      (105, 'Firmware FW7.10/FW8.20 is current.'),
      (106, 'The M610 /M620 share a case.')
    ) as p(n, body);

-- The passages of this file that one question finds, in rank order.
create function pg_temp.ask(p_query_text text) returns text
language sql security invoker as $fn$
  select coalesce(string_agg(right(o_chunk_id::text, 3), ',' order by o_rank), 'none')
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
                                 p_query_text, null, null, null, null, 25)
   where o_source_version_id = '71000000-0000-4000-8000-000000000919';
$fn$;

create temp table t_ask (question text primary key, found text);
grant all on t_ask to authenticated;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_ask
  select q, pg_temp.ask(q)
    from unnest(array['M350 battery', 'M300 battery', 'M300/M350 battery', 'M35 battery', 'M30 battery', 'M3500 battery',
                      'M410', 'M420', 'M410.M420', 'M430', 'M440', 'M450',
                      'SQ-618', 'SQ-619', 'SQ-61', 'SQ-620', 'M520-RTK', 'M520', 'M520-PPK',
                      'FW8.20', 'FW8', 'FW8.2', 'M610', 'M620']) as q;
reset role;

create function pg_temp.found(variadic p_questions text[]) returns text language sql as $fn$
  select string_agg(a.found, ' ' order by q.ord)
    from unnest(p_questions) with ordinality as q(question, ord) join t_ask a using (question);
$fn$;

select is(pg_temp.found('M350 battery', 'M300 battery'), '101 101',
  '1 each model of M300/M350 finds the passage');
select is(pg_temp.found('M300/M350 battery'), '101', '2 the whole form still finds it');
select is(pg_temp.found('M35 battery', 'M30 battery', 'M3500 battery'), 'none none none',
  '3 a shorter or longer model does not');
select is(pg_temp.found('M410', 'M420', 'M410.M420'), '102 102 102', '4 the same for models joined by a dot');
select is(pg_temp.found('M430', 'M440', 'M450'), '102 102 102', '5 and for three models joined');
select is(pg_temp.found('SQ-618', 'SQ-619', 'SQ-61', 'SQ-620'), '103 103 none none',
  '6 a part with a hyphen is still matched as a whole');
select is(pg_temp.found('M520-RTK', 'M520', 'M520-PPK'), '104 104 none', '7 so is a part with a suffix');
select is(pg_temp.found('FW8.20', 'FW8', 'FW8.2'), '105 none none', '8 a decimal point stays inside its part');
select is(pg_temp.found('M610', 'M620'), '106 106', '9 a slash after a space does not hide the model either');

-- What is stored. `added` is what the passage has beyond the plain analyzer's entries.
create function pg_temp.added(p_text text) returns text language sql as $fn$
  select coalesce(string_agg(w, ' ' order by w), '-')
    from (select unnest(tsvector_to_array(public.knowledge_chunk_search_vector(p_text)))
          except select unnest(tsvector_to_array(to_tsvector('simple', p_text)))) as x(w);
$fn$;

select is(public.knowledge_chunk_search_vector('Batteries for the M300/M350 only')::text,
  '''batteries'':1 ''for'':2 ''m300'':6 ''m300/m350'':4 ''m350'':7 ''only'':5 ''the'':3',
  '10 the parts are added after the last word, so every existing entry keeps its position');

select is((select string_agg(t.body, ' | ' order by t.ord)
             from unnest(array['3.5', '3.5/4.5', '1.2.3', 'v1.2.3', 'FW2.10', '1.2.3-rc1', '12/05/2026', '192.168.1.10/24',
                               'and/or', 'roof/wall.', 'https://example.com/m350/b2?x=c3', 'example.com/m350', 's3.example.com',
                               'www.m350.example.com', 'a1.b2@example.com', 'M300-M350', 'M300_M350', 'M300,M350', 'M300 / M350',
                               'A sentence about SQ-118, M350 and 75 mm. Another one.', '...///', ' '])
                  with ordinality as t(body, ord)
            where public.knowledge_chunk_search_vector(t.body)::text <> to_tsvector('simple', t.body)::text),
  null,
  '11 text without a joined identifier is stored exactly as before: decimals, versions, dates, joined words, web addresses, host names, e-mail addresses');

select is(pg_temp.added('5G/LTE') || ', ' || pg_temp.added('M300/350') || ', ' || pg_temp.added('v1.2.3/v1.3.0'),
  '5g, m300, v1.2.3 v1.3.0',
  '12 only a part with both a letter and a digit is added, and a version is never cut into digits');

select is(pg_temp.added('docs/v2/spec.pdf'), 'v2',
  '13 a file path cannot be told from joined models, so a folder named like a model is added');

select is((select count(*)::int from public.knowledge_chunks c
            where c.search_vector::text <> public.knowledge_chunk_search_vector(c.body_text)::text), 0,
  '14 every stored passage was rewritten');

-- The largest passages the table takes, 100,000 characters: joined identifiers throughout, and four-byte
-- letters, the largest vector the plain analyzer makes (about 790 kB), with a joined pair last.
create temp table t_big as
  select 1 as n, left(string_agg('a' || n || 'b-c' || n || case when n % 100 = 0 then ' ' else '/' end, '' order by n), 99990) || ' M710/M720' as body
    from generate_series(1, 9000) n
  union all
  select 2, left(string_agg(repeat(chr(131072 + n), 100) || n || case when n % 4 = 0 then ' ' else '-' end, '' order by n), 99990) || ' M710/M720'
    from generate_series(1, 1100) n;
select is((select string_agg(char_length(body) || '/' || (public.knowledge_chunk_search_vector(body) @@ 'm720'), ' ' order by n) from t_big),
  '100000/true 100000/true',
  '15 the parts never take a passage past the 1 MB limit of a tsvector: the largest passages are still stored, and M720 finds them');

select is((select a.attgenerated::text || '/' || i.indisvalid || '/' ||
                  has_column_privilege('authenticated', 'public.knowledge_chunks', 'search_vector', 'select') || '/' ||
                  has_column_privilege('anon', 'public.knowledge_chunks', 'search_vector', 'select')
             from pg_attribute a
             join pg_index i on i.indexrelid = 'public.knowledge_chunks_search_idx'::regclass and i.indrelid = a.attrelid
            where a.attrelid = 'public.knowledge_chunks'::regclass and a.attname = 'search_vector'),
  's/true/true/false', '16 the column is still generated, indexed and readable by members only');

select is((select p.provolatile::text || '/' || p.prosecdef || '/' || array_to_string(p.proconfig, ',')
             from pg_proc p where p.oid = 'public.knowledge_chunk_search_vector(text)'::regprocedure),
  'i/false/search_path=pg_catalog, pg_temp',
  '17 the function is immutable, runs as its caller and has a fixed search_path, so a restore can compute the column');

select is(has_function_privilege('anon', 'public.knowledge_chunk_search_vector(text)', 'execute')
       or has_function_privilege('authenticated', 'public.knowledge_chunk_search_vector(text)', 'execute'), false,
  '18 no request role can call it');

select * from finish();
rollback;
