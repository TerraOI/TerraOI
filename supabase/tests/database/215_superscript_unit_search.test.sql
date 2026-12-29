-- #1120: superscripts are stored in Unicode, and the word search still finds them by what people type.
-- Migration: supabase/migrations/20261228190000_superscript_unit_search.sql. Joined identifiers: 162.
-- Fixtures are synthetic rows that this file adds and rolls back.
begin;
create extension if not exists pgtap with schema extensions;
set local search_path = public, extensions;

select plan(10);

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000001120', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-superscripts', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number,
                                    uploaded_by, data_class, content_hash, object_ref, state,
                                    parser_generation, body_text, published_at) values
  ('71000000-0000-4000-8000-000000001120', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000001120', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('1120', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000001120/v1.docx',
   'published', 'v1', 'Synthetic passages with superscripts.', now());
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  select ('81000000-0000-4000-8000-000000112' || p.n)::uuid, '11111111-1111-4111-8111-111111111111',
         '71000000-0000-4000-8000-000000001120', p.n, '{"section": "1"}', p.body, 'public'
    from (values
      (101, 'The pad covers an area of twenty m².'),
      (102, 'Resistance must exceed 10⁶ ohm.'),
      (103, 'Soil density is given in kg/m³ here.'),
      (104, 'The sampling rate is in s⁻¹ throughout.')
    ) as p(n, body);

create function pg_temp.ask(p_query_text text) returns text
language sql security invoker as $fn$
  select coalesce(string_agg(right(o_chunk_id::text, 3), ',' order by o_rank), 'none')
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
                                 p_query_text, null, null, null, null, 25)
   where o_source_version_id = '71000000-0000-4000-8000-000000001120';
$fn$;

create temp table t_ask (question text primary key, found text);
grant all on t_ask to authenticated;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_ask select q, pg_temp.ask(q)
  from unnest(array['m2', 'm²', '10^6', '10⁶', '106', 'kg/m3', 'm3', 's-1', 'm4']) as q;
reset role;

select is((select found from t_ask where question = 'm2'), '101', '1 m2 finds m²');
select is((select found from t_ask where question = 'm²'), '101', '2 so does m² itself');
select is((select string_agg(question, ' ' order by question collate "C") from t_ask where question in ('10^6', '10⁶') and found = '102'), '10^6 10⁶',
  '3 10^6 and 10⁶ find 10⁶');
select is((select found from t_ask where question = '106'), 'none', '4 106 does not: it is another number');
select is((select string_agg(question, ' ' order by question) from t_ask where question in ('kg/m3', 'm3') and found = '103'), 'kg/m3 m3',
  '5 kg/m3 and m3 find kg/m³');
select is((select found from t_ask where question = 's-1'), '104', '6 s-1 finds s⁻¹');
select is((select found from t_ask where question = 'm4'), 'none', '7 m4 finds none of them');

select is(public.knowledge_chunk_search_vector('20 m² at M300/M350')::text,
  '''20'':1 ''at'':3 ''m'':2 ''m2'':7 ''m300'':5 ''m300/m350'':4 ''m350'':6',
  '8 the plain form comes last, so every other entry keeps its position');

-- 100,000 characters of units, all different, of two-byte letters: the most this can add.
select is((select char_length(b.body) <= 100000 and public.knowledge_chunk_search_vector(b.body) @@ 'zz2'::tsquery
             from (select left(string_agg(translate(to_hex(n), '0123456789abcdef', 'µμabcdefghijklmn') || '-' ||
                                          translate(to_hex(n * 7), '0123456789abcdef', 'opqrsµμuvwxyzabc') || '²', '' order by n), 99990) || ' zz²' as body
                     from generate_series(1, 9500) n) b), true,
  '9 the plain forms never take a passage past the 1 MB limit of a tsvector');
select is((select count(*)::int from public.knowledge_chunks c
            where c.search_vector::text <> public.knowledge_chunk_search_vector(c.body_text)::text), 0,
  '10 every stored passage was rewritten');

select * from finish();
rollback;
