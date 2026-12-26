-- T-114 / #918: the read policies on knowledge_chunks and chunk_embeddings work out the caller's readable
-- versions once per query. Who may read what is the same as before. Slot 155 (COORDINATION.md §6b).
--
-- `before` below is the text of the two policies as 20261224030000 wrote them, evaluated by the owner with the
-- caller's identity. `after` is what the caller really gets from the tables. When the access rule changes on
-- purpose, both sides change together, because both end in source_version_content_is_readable.
--
-- Seed people: a1 knowledge.admin (a reviewer), in Site A. a2 contributor, not in Site A. a3 suspended. a4 member
-- in Site A and of company2. b1 company2's admin. ff is nobody. Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(20);
create or replace function public.readable_content_version_ids()
returns setof uuid language sql stable security definer set search_path = public, pg_temp as $$
  select v.id
    from public.source_versions v
   where v.organisation_id = public.current_organisation_id()
     and public.source_version_content_is_readable(v.id);
$$;


create temporary table fx (name text primary key, organisation_id uuid, source_id uuid, version_id uuid) on commit drop;
create temporary table got (phase text, side text, person text, scope text, kind text, id uuid) on commit drop;
grant select, insert on got to authenticated;

-- ---------------------------------------------------------------- fixtures
-- One version with two passages, each with a vector. `p_cites` makes it an approved note that cites those rows.
create function pg_temp.document(p_name text, p_collection uuid, p_state text default 'published',
                                 p_class text default null, p_cites text[] default null) returns void
language plpgsql as $fn$
declare
  v_col public.knowledge_collections;
  v_source uuid := gen_random_uuid();
  v_version uuid := gen_random_uuid();
  v_submission uuid := gen_random_uuid();
  v_class text;
  v_admin uuid;
begin
  select * into v_col from public.knowledge_collections where id = p_collection;
  v_class := coalesce(p_class, v_col.data_class);
  v_admin := case v_col.organisation_id when '11111111-1111-4111-8111-111111111111'
               then '00000000-0000-4000-8000-0000000000a1' else '00000000-0000-4000-8000-0000000000b1' end::uuid;
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id)
  values (v_source, v_col.organisation_id, p_collection, case when p_cites is null then 'upload' else 'note' end,
          case when p_cites is null then null else 'knowledge_submission/' || v_submission end);
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                      data_class, content_hash, object_ref, state, published_at, parser_generation)
  values (v_version, v_col.organisation_id, v_source, p_collection, 1, v_admin, v_class,
          encode(extensions.digest(p_name, 'sha256'), 'hex'), 'knowledge/918/' || v_source || '.pdf', p_state,
          case when p_state in ('published', 'superseded') then now() end, 'v1');
  if p_cites is not null then
    insert into public.knowledge_submissions (id, organisation_id, collection_id, author_user_id, reviewer_user_id, kind,
                                              proposed_text, data_class, cited_source_version_ids, state, reviewed_at,
                                              source_id, source_version_id)
    values (v_submission, v_col.organisation_id, p_collection, '00000000-0000-4000-8000-0000000000a4', v_admin, 'note',
            'Synthetic 918 note.', v_class,
            (select coalesce(array_agg(f.version_id), '{}') from pg_temp.fx f where f.name = any (p_cites)),
            'approved', now(), v_source, v_version);
  end if;
  insert into pg_temp.fx values (p_name, v_col.organisation_id, v_source, v_version);
  perform pg_temp.passages(p_name, 0, 1);
end;
$fn$;

create function pg_temp.passages(p_name text, p_from integer, p_to integer) returns void
language sql as $fn$
  with added as (
    insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
    select v.organisation_id, v.id, i, '{"page": 1}', 'Synthetic 918 passage.', v.data_class
      from pg_temp.fx f join public.source_versions v on v.id = f.version_id, generate_series(p_from, p_to) i
     where f.name = p_name
    returning id, organisation_id
  )
  insert into public.chunk_embeddings (organisation_id, chunk_id, index_id, index_generation, embedding)
  select a.organisation_id, a.id, x.id, x.generation,
         ('[' || repeat('0.1,', x.dimensions - 1) || '0.1]')::extensions.vector
    from added a join public.embedding_indexes x on x.organisation_id = a.organisation_id and x.status = 'active';
$fn$;

do $$
declare
  c_open constant uuid := '51000000-0000-4000-8000-000000000001';
begin
  -- Every version state, in every seeded collection of both tenants.
  perform pg_temp.document(s.state || ' ' || right(c.id::text, 1) || left(c.id::text, 2), c.id, s.state)
     from public.knowledge_collections c,
          unnest(array['received', 'validating', 'extracting', 'indexing', 'awaiting_review', 'published', 'quarantined',
                       'failed', 'superseded', 'revoked', 'deleting', 'deleted']) as s(state);
  -- A published version whose whole source is revoked, and one limited to Site A.
  perform pg_temp.document('source revoked', c_open);
  update public.knowledge_sources set lifecycle_state = 'revoked' where id = (select source_id from fx where name = 'source revoked');
  perform pg_temp.document('limited', c_open);
  insert into public.source_acl_bindings (organisation_id, source_id, project_id)
  select organisation_id, source_id, '41000000-0000-4000-8000-000000000001' from fx where name = 'limited';
  -- Approved notes (#938): each is read only while its sources are, and while its class is no lower.
  perform pg_temp.document('raised', c_open, 'published', 'internal');
  perform pg_temp.document('note plain', c_open, p_cites => '{}');
  perform pg_temp.document('note cites published', c_open, p_cites => '{published 151}');
  perform pg_temp.document('note cites limited', c_open, p_cites => '{limited}');
  perform pg_temp.document('note cites revoked version', c_open, p_cites => '{published 151,revoked 151}');
  perform pg_temp.document('note cites revoked source', c_open, p_cites => '{source revoked}');
  perform pg_temp.document('note cites raised', c_open, p_cites => '{raised}');
  perform pg_temp.document('note cites hidden note', c_open, p_cites => '{note cites revoked version}');
end;
$$;

-- ---------------------------------------------------------------- the comparison
create function pg_temp.compare(p_phase text) returns void
language plpgsql as $fn$
declare
  v_person text;
  v_scope text;
begin
  foreach v_person in array array['a1', 'a2', 'a3', 'a4', 'b1', 'ff', ''] loop
    foreach v_scope in array array['', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'] loop
      perform set_config('request.jwt.claim.sub',
        case v_person when '' then '' else '00000000-0000-4000-8000-0000000000' || v_person end, true);
      -- Set directly: set_tenant_scope would refuse the pairs that must read nothing.
      perform set_config('app.organisation_id', v_scope, true);

      insert into pg_temp.got
      select p_phase, 'before', v_person, left(v_scope, 1), 'passage', c.id
        from public.knowledge_chunks c
       where public.is_active_member(c.organisation_id) and public.chunk_content_is_readable(c.id)
      union all
      select p_phase, 'before', v_person, left(v_scope, 1), 'vector', e.id
        from public.chunk_embeddings e
       where public.is_active_member(e.organisation_id)
         and e.organisation_id = public.current_organisation_id()
         and public.chunk_content_is_readable(e.chunk_id);

      set local role authenticated;
      insert into pg_temp.got
      select p_phase, 'after', v_person, left(v_scope, 1), 'passage', c.id from public.knowledge_chunks c
      union all
      select p_phase, 'after', v_person, left(v_scope, 1), 'vector', e.id from public.chunk_embeddings e
      union all
      select p_phase, 'function', v_person, left(v_scope, 1), 'version', r.id
        from public.readable_content_version_ids() as r(id);
      reset role;
    end loop;
  end loop;
end;
$fn$;

-- Rows on one side only, for example 'after a2/1'. Null when both sides are the same.
create function pg_temp.differences(p_phase text, p_kind text) returns text
language sql as $fn$
  select string_agg(d.line, ', ' order by d.line)
    from (select min(g.side) || ' ' || g.person || '/' || g.scope || ' ' || g.id as line
            from pg_temp.got g
           where g.phase = p_phase and g.kind = p_kind and g.side in ('before', 'after')
           group by g.person, g.scope, g.id
          having count(*) <> 2) d;
$fn$;

-- Fixture versions with a passage the person reads, by name.
create function pg_temp.reads(p_phase text, p_person text, p_scope text) returns text[]
language sql as $fn$
  select coalesce(array_agg(distinct f.name order by f.name), '{}')
    from pg_temp.got g
    join public.knowledge_chunks c on c.id = g.id
    join pg_temp.fx f on f.version_id = c.source_version_id
   where g.phase = p_phase and g.side = 'after' and g.kind = 'passage' and g.person = p_person and g.scope = p_scope;
$fn$;

do $$ begin perform pg_temp.compare('live'); end; $$;

select is(pg_temp.differences('live', 'passage'), null,
  '1 every person reads the same passages as under the policy text this replaced');
select is(pg_temp.differences('live', 'vector'), null, '2 and the same vectors');

-- Two empty sides would be equal too, so the rows themselves are named here.
select is(pg_temp.reads('live', 'a2', '1'),
  array['note cites published', 'note plain', 'published 151', 'raised', 'superseded 151'],
  '3 a member outside Site A reads published and superseded knowledge, and the notes whose sources they can read');
select is(pg_temp.reads('live', 'a4', '1'),
  array['limited', 'note cites limited', 'note cites published', 'note plain', 'published 151', 'published 251', 'raised',
        'superseded 151', 'superseded 251'],
  '4 a member of Site A also reads that project, and the source and the note limited to it');
select is((select array_agg(distinct split_part(n, ' ', 1)) from unnest(pg_temp.reads('live', 'a1', '1')) n
            where n like '% 151'),
  array['awaiting_review', 'extracting', 'failed', 'indexing', 'published', 'quarantined', 'received', 'superseded', 'validating'],
  '5 a reviewer also reads what is not published, but nothing revoked or deleted');
select is((select array_agg(distinct g.person || '/' || g.scope order by g.person || '/' || g.scope)
             from got g where g.phase = 'live' and g.side = 'after'),
  array['a1/1', 'a2/1', 'a4/1', 'a4/2', 'b1/2'],
  '6 nobody reads a row without a scope, in another tenant, suspended, unknown or signed out');
select is((select count(*)::int
             from got g left join public.knowledge_chunks c on c.id = g.id
             left join public.chunk_embeddings e on e.id = g.id
            where g.phase = 'live' and g.side = 'after'
              and left(coalesce(c.organisation_id, e.organisation_id)::text, 1) is distinct from g.scope),
  0, '7 and every row read belongs to the tenant of the scope');

-- ---------------------------------------------------------------- 8-11 after a change of access
update public.source_versions set state = 'revoked' where id = (select version_id from fx where name = 'published 151');
do $$ begin perform pg_temp.compare('revoked'); end; $$;
select is(coalesce(pg_temp.differences('revoked', 'passage'), pg_temp.differences('revoked', 'vector')), null,
  '8 both sides still agree once a cited document is revoked');
select is(pg_temp.reads('revoked', 'a2', '1'), array['note plain', 'raised', 'superseded 151'],
  '9 and the document and the note that cites it are gone at once');
update public.projects set status = 'archived' where id = '41000000-0000-4000-8000-000000000001';
do $$ begin perform pg_temp.compare('archived'); end; $$;
select is(coalesce(pg_temp.differences('archived', 'passage'), pg_temp.differences('archived', 'vector')), null,
  '10 both sides still agree once the project is archived');
select is(pg_temp.reads('archived', 'a4', '1'), array['note plain', 'raised', 'superseded 151'],
  '11 and its member no longer reads its knowledge');

-- ---------------------------------------------------------------- 12-14 the function the policies call
select is((select count(*)::int
             from (select phase, person, scope, id from got where side = 'function'
                   except
                   select g.phase, g.person, g.scope, c.source_version_id
                     from got g join public.knowledge_chunks c on c.id = g.id
                    where g.side = 'before' and g.kind = 'passage') extra),
  0, '12 called directly, the function names no version whose passages the caller could not already read');
select is((select string_agg(r.role_name || '=' || has_function_privilege(r.role_name, 'public.readable_content_version_ids()', 'execute'),
                             ',' order by r.role_name)
             from unnest(array['anon', 'authenticated', 'service_role']) as r(role_name)),
  'anon=false,authenticated=true,service_role=false', '13 only signed-in members can call it, because the policies run as the caller');
select is((select p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=public, pg_temp']
             from pg_proc p where p.oid = 'public.readable_content_version_ids()'::regprocedure),
  true, '14 it is SECURITY DEFINER and stable, with a pinned search_path');

-- ---------------------------------------------------------------- 15-17 the work no longer grows with passages
-- Counts the calls of the access rule, not time: a wrapper with its name adds one to a sequence for each call.
create sequence public.rule_calls_918;
alter function public.source_version_content_is_readable(uuid) rename to source_version_content_is_readable_918;
create function public.source_version_content_is_readable(p_source_version_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select nextval('public.rule_calls_918') > 0 and public.source_version_content_is_readable_918(p_source_version_id);
$$;
create function pg_temp.rule_calls(p_table text) returns bigint
language plpgsql as $fn$
declare
  v_before bigint := nextval('public.rule_calls_918');
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a2', true);
  perform set_config('app.organisation_id', '11111111-1111-4111-8111-111111111111', true);
  set local role authenticated;
  execute format('select count(*) from public.%I', p_table);
  reset role;
  return nextval('public.rule_calls_918') - v_before - 1;
end;
$fn$;
create temporary table calls on commit drop as
  select t as table_name, pg_temp.rule_calls(t) as few, 0::bigint as many from unnest(array['knowledge_chunks', 'chunk_embeddings']) t;
do $$ begin perform pg_temp.passages('raised', 2, 301); end; $$;
update calls set many = pg_temp.rule_calls(table_name);
select is((select many from calls where table_name = 'knowledge_chunks'), (select few from calls where table_name = 'knowledge_chunks'),
  '15 reading passages checks access as often with 300 more passages in a document as without them');
select is((select many from calls where table_name = 'chunk_embeddings'), (select few from calls where table_name = 'chunk_embeddings'),
  '16 and so does reading vectors');
select is((select bool_and(few = (select count(*) from public.source_versions
                                   where organisation_id = '11111111-1111-4111-8111-111111111111')) from calls),
  true, '17 that is once for each version of the tenant');

-- With statistics Postgres may read the whole table instead of using the index on the organisation. The other
-- tenants' versions must be left out before the access rule is asked, not after.
analyze public.source_versions;
create temporary table analyzed_calls on commit drop as
  select t as table_name, pg_temp.rule_calls(t) as n from unnest(array['knowledge_chunks', 'chunk_embeddings']) t;
select cmp_ok((select count(*) from public.source_versions where organisation_id <> '11111111-1111-4111-8111-111111111111'),
  '>', 0::bigint, '18 there are versions of other tenants');
select is((select string_agg(distinct n::text, ' ') from analyzed_calls),
  (select count(*)::text from public.source_versions where organisation_id = '11111111-1111-4111-8111-111111111111'),
  '19 it is still once for each version of the tenant after ANALYZE');
-- The same with the whole table read, so the result does not hang on which plan Postgres happens to pick.
set local enable_indexscan = off;
set local enable_bitmapscan = off;
set local enable_indexonlyscan = off;
truncate analyzed_calls;
insert into analyzed_calls select t, pg_temp.rule_calls(t) from unnest(array['knowledge_chunks', 'chunk_embeddings']) t;
select is((select string_agg(distinct n::text, ' ') from analyzed_calls),
  (select count(*)::text from public.source_versions where organisation_id = '11111111-1111-4111-8111-111111111111'),
  '20 and when Postgres reads the whole table');

select * from finish();
rollback;
