-- T-302b with T-213 / #983: the reviewer policy on knowledge_submissions and the names read check each cited
-- source once per query. Who may read what is the same as before. Slot 174 (COORDINATION.md §6b).
--
-- `before` is the text these replaced: the policies as 20261224130000 left them, evaluated by the owner with the
-- caller's identity, and the names read of 20261223190000, run by the caller. `after` is what the caller really
-- gets. When the access rule changes on purpose, both sides change together, because both end in
-- source_version_is_readable, collection_is_readable and the same permission.
--
-- Seed people: a1 tenant admin (may review), in Site A. a2 not in Site A, made a reviewer here. a3 suspended, made
-- a reviewer here. a4 member in Site A who may not review; in company2, made a reviewer here. b1 company2 only, not a reviewer.
-- ff is nobody. Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(23);

create temporary table fx (name text primary key, id uuid not null) on commit drop;
create temporary table got (phase text, side text, person text, scope text, kind text, id uuid, value text) on commit drop;
grant select, insert on got to authenticated;

-- ---------------------------------------------------------------- fixtures
create function pg_temp.person(p_person text) returns uuid
language sql immutable as $$ select ('00000000-0000-4000-8000-0000000000' || p_person)::uuid $$;

create function pg_temp.document(p_name text, p_collection uuid, p_state text default 'published') returns void
language plpgsql as $fn$
declare
  v_col public.knowledge_collections;
  v_source uuid := gen_random_uuid();
  v_version uuid := gen_random_uuid();
begin
  select * into v_col from public.knowledge_collections where id = p_collection;
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind)
  values (v_source, v_col.organisation_id, p_collection, 'upload');
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                      data_class, content_hash, object_ref, state, published_at, parser_generation, payload)
  values (v_version, v_col.organisation_id, v_source, p_collection, 1,
          pg_temp.person(case left(v_col.organisation_id::text, 1) when '1' then 'a1' else 'b1' end), v_col.data_class,
          encode(extensions.digest('983 ' || p_name, 'sha256'), 'hex'), 'knowledge/983/' || v_source || '.pdf', p_state,
          case when p_state in ('published', 'superseded') then now() end, 'v1',
          jsonb_build_object('filename', p_name || '.pdf'));
  insert into pg_temp.fx values (p_name, v_version);
end;
$fn$;

-- A name in p_cites that is no document becomes a null in the stored list.
create function pg_temp.note(p_name text, p_collection uuid, p_author text, p_cites text[] default '{}',
                             p_state text default 'submitted') returns void
language plpgsql as $fn$
declare
  v_col public.knowledge_collections;
  v_id uuid := gen_random_uuid();
begin
  select * into v_col from public.knowledge_collections where id = p_collection;
  insert into public.knowledge_submissions (id, organisation_id, collection_id, project_id, author_user_id, kind, proposed_text,
                                            data_class, cited_source_version_ids, state, reviewed_at)
  values (v_id, v_col.organisation_id, p_collection, v_col.project_id, pg_temp.person(p_author), 'note',
          'Synthetic 983 ' || p_name || '.', v_col.data_class,
          array(select f.id from unnest(p_cites) with ordinality as c(name, ord)
                  left join pg_temp.fx f on f.name = c.name order by c.ord),
          p_state, case when p_state <> 'submitted' then now() end);
  insert into pg_temp.fx values (p_name, v_id);
end;
$fn$;

insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000000983', '11111111-1111-4111-8111-111111111111', 'reviewer-983', 'Knowledge reviewer 983'),
  ('32000000-0000-4000-8000-000000000983', '22222222-2222-4222-8222-222222222222', 'reviewer-983', 'Knowledge reviewer 983');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000000983', 'knowledge.review', 'write'),
  ('22222222-2222-4222-8222-222222222222', '32000000-0000-4000-8000-000000000983', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, r.id
  from (values ('a2', '1'), ('a3', '1'), ('a4', '2')) as x(person, tenant)
  join public.organisation_memberships m
    on m.user_id = pg_temp.person(x.person) and left(m.organisation_id::text, 1) = x.tenant
  join public.organisation_roles r on r.organisation_id = m.organisation_id and r.key = 'reviewer-983';
update public.profiles set display_name = '  Synthetic Author ' || right(id::text, 2) || ' '
 where id in (pg_temp.person('a1'), pg_temp.person('a4'), pg_temp.person('b1'));
update public.profiles set display_name = '  ' where id = pg_temp.person('a2');

do $$
declare
  c_open constant uuid := '51000000-0000-4000-8000-000000000001';
  c_site constant uuid := '51000000-0000-4000-8000-000000000002';
  c_two constant uuid := '52000000-0000-4000-8000-000000000001';
begin
  -- A document in every version state, and a note that cites it.
  perform pg_temp.document(s, c_open, s), pg_temp.note('cites ' || s, c_open, 'a4', array[s])
     from unnest(array['received', 'validating', 'extracting', 'indexing', 'awaiting_review', 'published', 'quarantined',
                       'failed', 'superseded', 'revoked', 'deleting', 'deleted']) as s;
  perform pg_temp.document('source revoked', c_open);
  update public.knowledge_sources set lifecycle_state = 'revoked'
   where id = (select v.source_id from public.source_versions v join fx f on f.id = v.id where f.name = 'source revoked');
  perform pg_temp.document('limited', c_open);
  insert into public.source_acl_bindings (organisation_id, source_id, project_id)
  select v.organisation_id, v.source_id, '41000000-0000-4000-8000-000000000001'
    from public.source_versions v join fx f on f.id = v.id where f.name = 'limited';
  perform pg_temp.document('site a', c_site);
  perform pg_temp.document('company2', c_two);

  perform pg_temp.note('plain', c_open, 'a4');
  perform pg_temp.note('cites source revoked', c_open, 'a4', '{source revoked}');
  perform pg_temp.note('cites limited', c_open, 'a4', '{limited}');
  perform pg_temp.note('cites site a', c_open, 'a4', '{site a}');
  perform pg_temp.note('cites company2', c_open, 'a4', '{company2}');
  perform pg_temp.note('cites nothing known', c_open, 'a4', '{published,no such document}');
  perform pg_temp.note('cites one bad of three', c_open, 'a4', '{published,superseded,revoked}');
  perform pg_temp.note('cites two twice', c_open, 'a4', '{superseded,published,superseded,published}');
  perform pg_temp.note('in site a', c_site, 'a4', '{site a,published}');
  perform pg_temp.note('in site a, cites nothing', c_site, 'a4');
  perform pg_temp.note('withdrawn', c_open, 'a4', '{published}', 'withdrawn');
  perform pg_temp.note('rejected', c_open, 'a4', '{published}', 'rejected');
  -- Written by reviewers: their own notes show in both reads, with sources they cannot read.
  perform pg_temp.note('own a1', c_open, 'a1', '{published,revoked}');
  perform pg_temp.note('own a2', c_open, 'a2', '{limited,published}');
  perform pg_temp.note('own a3', c_open, 'a3');
  perform pg_temp.note('two by a4', c_two, 'a4', '{company2}');
  perform pg_temp.note('two by b1', c_two, 'b1', '{company2}');
  perform pg_temp.note('two cites published', c_two, 'b1', '{published}');
end;
$$;

-- ---------------------------------------------------------------- the names read as it was (20261223190000)
create function pg_temp.names_before(p_organisation_id uuid, p_scope text)
returns table (submission_id uuid, author_name text, project_name text, cited_sources jsonb)
language plpgsql volatile security invoker set search_path = public, pg_temp as $fn$
#variable_conflict use_column
declare
  v_organisation uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  if auth.uid() is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if p_scope is null or p_scope not in ('own', 'review') then
    raise exception 'scope must be own or review' using errcode = '22023';
  end if;

  return query
    select l.id,
           case when p_scope = 'review' then public.submission_author_name(l.id) end,
           p.name,
           coalesce((
             select jsonb_agg(
                      case
                        when v.id is not null then
                          jsonb_build_object(
                            'source_version_id', cited.id,
                            'readable', true,
                            'source_title', left(case
                              when jsonb_typeof(v.payload -> 'filename') = 'string'
                                   and btrim(v.payload ->> 'filename') <> ''
                                then btrim(v.payload ->> 'filename')
                              when s.kind = 'form_submission'
                                   and jsonb_typeof(v.payload -> 'name') = 'string'
                                   and btrim(v.payload ->> 'name') <> ''
                                then btrim(v.payload ->> 'name')
                            end, 200),
                            'source_kind', s.kind,
                            'version_number', v.version_number
                          )
                        else
                          jsonb_build_object(
                            'source_version_id', cited.id,
                            'readable', false,
                            'source_title', null,
                            'source_kind', null,
                            'version_number', null
                          )
                      end
                      order by cited.ord)
               from (
                 select u.id, min(u.ord) as ord
                   from unnest(l.cited_source_version_ids) with ordinality as u(id, ord)
                  where u.id is not null
                  group by u.id
               ) as cited
               left join public.source_versions v
                 on v.id = cited.id
                and v.organisation_id = v_organisation
                and public.source_version_is_readable(v.id)
               left join public.knowledge_sources s
                 on s.id = v.source_id
                and s.organisation_id = v.organisation_id
           ), '[]'::jsonb)
      from public.list_knowledge_submissions_v1(p_organisation_id, p_scope) with ordinality as l
      left join public.projects p
        on p.id = l.project_id
       and p.organisation_id = v_organisation
     order by l.ordinality;
end;
$fn$;

-- ---------------------------------------------------------------- the comparison
create function pg_temp.compare(p_phase text) returns void
language plpgsql as $fn$
declare
  v_person text;
  v_scope text;
  v_list text;
begin
  foreach v_person in array array['a1', 'a2', 'a3', 'a4', 'b1', 'ff', ''] loop
    foreach v_scope in array array['', '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'] loop
      perform set_config('request.jwt.claim.sub',
        case v_person when '' then '' else pg_temp.person(v_person)::text end, true);
      -- Set directly: set_tenant_scope would refuse the pairs that must read nothing.
      perform set_config('app.organisation_id', v_scope, true);

      insert into pg_temp.got
      select p_phase, 'before', v_person, left(v_scope, 1), 'note', s.id, ''
        from public.knowledge_submissions s
       where s.organisation_id = public.current_organisation_id()
         and public.is_active_member(s.organisation_id)
         and (s.author_user_id = auth.uid()
              or (s.state = 'submitted'
                  and public.collection_is_readable(s.collection_id)
                  and exists (
                    select 1
                      from public.organisation_memberships m
                      join public.membership_roles mr on mr.membership_id = m.id
                      join public.role_permissions rp
                        on rp.role_id = mr.role_id
                       and rp.organisation_id = m.organisation_id
                       and (   (rp.area = 'knowledge.review' and rp.level in ('write', 'admin'))
                            or (rp.area = 'knowledge.admin' and rp.level = 'admin'))
                     where m.organisation_id = s.organisation_id
                       and m.user_id = auth.uid()
                       and m.status = 'active'
                  )
                  and public.cited_sources_are_readable(s.cited_source_version_ids)))
      union all
      select p_phase, 'before', v_person, left(v_scope, 1), 'author', s.id, public.submission_author_name(s.id)
        from public.knowledge_submissions s
       where public.submission_author_name(s.id) is not null;

      set local role authenticated;
      insert into pg_temp.got
      select p_phase, 'after', v_person, left(v_scope, 1), 'note', s.id, '' from public.knowledge_submissions s
      union all
      select p_phase, 'function', v_person, left(v_scope, 1), 'note', r.id, ''
        from public.reviewable_submission_ids() as r(id)
      union all
      select p_phase, 'after', v_person, left(v_scope, 1), 'author', a.submission_id, a.author_name
        from public.submission_author_names() as a
       where a.author_name is not null;

      -- Both names reads, in order, or the refusal of each.
      foreach v_list in array array['own', 'review'] loop
        begin
          insert into pg_temp.got
          select p_phase, 'before', v_person, left(v_scope, 1), 'names ' || v_list, n.submission_id, n.ordinality || ' ' || n::text
            from pg_temp.names_before(nullif(v_scope, '')::uuid, v_list) with ordinality as n;
        exception when others then
          insert into pg_temp.got values (p_phase, 'before', v_person, left(v_scope, 1), 'names ' || v_list, null, sqlstate || sqlerrm);
        end;
        begin
          insert into pg_temp.got
          select p_phase, 'after', v_person, left(v_scope, 1), 'names ' || v_list, n.submission_id, n.ordinality || ' ' || n::text
            from public.knowledge_submission_names_v1(nullif(v_scope, '')::uuid, v_list) with ordinality as n;
        exception when others then
          insert into pg_temp.got values (p_phase, 'after', v_person, left(v_scope, 1), 'names ' || v_list, null, sqlstate || sqlerrm);
        end;
      end loop;
      reset role;
    end loop;
  end loop;
end;
$fn$;

-- Rows on one side only, for example 'after a2/1'. Null when both sides are the same.
create function pg_temp.differences(p_phase text, p_kind text) returns text
language sql as $fn$
  select string_agg(d.line, ', ' order by d.line)
    from (select min(g.side) || ' ' || g.person || '/' || g.scope || ' ' || g.kind || ' ' || coalesce(f.name, '?') as line
            from pg_temp.got g left join pg_temp.fx f on f.id = g.id
           where g.phase = p_phase and g.kind like p_kind and g.side in ('before', 'after')
           group by g.person, g.scope, g.kind, g.id, f.name, g.value
          having count(*) <> 2) d;
$fn$;

-- The fixture notes a person gets, by name.
create function pg_temp.reads(p_phase text, p_kind text, p_person text, p_scope text) returns text
language sql as $fn$
  select coalesce(string_agg(f.name, ', ' order by f.name), '')
    from pg_temp.got g join pg_temp.fx f on f.id = g.id
   where g.phase = p_phase and g.side = 'after' and g.kind = p_kind and g.person = p_person and g.scope = p_scope;
$fn$;

do $$ begin perform pg_temp.compare('live'); end; $$;

select is(pg_temp.differences('live', 'note'), null,
  '1 every person reads the same notes as under the policy text this replaced');
select is(pg_temp.differences('live', 'names %'), null,
  '2 and gets the same names, in the same order, or the same refusal');
select is(pg_temp.differences('live', 'author'), null, '3 and the same authors are named');

-- Two empty sides would be equal too, so the rows themselves are named here.
select is(pg_temp.reads('live', 'names review', 'a1', '1'),
  'cites awaiting_review, cites extracting, cites failed, cites indexing, cites limited, cites published, cites quarantined, '
  'cites received, cites site a, cites superseded, cites two twice, cites validating, in site a, in site a, cites nothing, '
  'own a2, own a3, plain',
  '4 a reviewer in Site A gets the open notes of others whose sources they can all read');
select is(pg_temp.reads('live', 'names review', 'a2', '1'),
  'cites awaiting_review, cites extracting, cites failed, cites indexing, cites published, cites quarantined, '
  'cites received, cites superseded, cites two twice, cites validating, own a3, plain',
  '5 a reviewer outside Site A does not get the notes that are in it or cite it');
select is(pg_temp.reads('live', 'names own', 'a1', '1') || ' | ' || pg_temp.reads('live', 'names own', 'a2', '1'),
  'own a1 | own a2', '6 a reviewer still gets their own note when they cannot read a source of it');
select is(pg_temp.reads('live', 'names review', 'a4', '1') || '|' || pg_temp.reads('live', 'names review', 'a4', '2'),
  '|two by b1', '7 a member of two tenants reviews only where they are a reviewer');
select is((select string_agg(distinct g.person || '/' || g.scope, ',' order by g.person || '/' || g.scope)
             from got g where g.phase = 'live' and g.side in ('after', 'function') and g.id is not null),
  'a1/1,a2/1,a4/1,a4/2,b1/2',
  '8 nobody reads a row without a scope, in another tenant, suspended, unknown or signed out');
select is((select string_agg(distinct g.value, ',' order by g.value) from got g
            where g.phase = 'live' and g.side = 'after' and g.kind = 'author' and g.person = 'a1'),
  'Synthetic Author a4', '9 an author is named without the outer spaces, and a blank name or a suspended author is not named');

-- ---------------------------------------------------------------- 10-15 after a change of access
update public.source_versions set state = 'revoked' where id = (select id from fx where name = 'published');
do $$ begin perform pg_temp.compare('revoked'); end; $$;
select is(pg_temp.differences('revoked', '%'), null, '10 both sides still agree once a cited document is revoked');
select is(pg_temp.reads('revoked', 'names review', 'a2', '1'),
  'cites awaiting_review, cites extracting, cites failed, cites indexing, cites quarantined, cites received, '
  'cites superseded, cites validating, own a3, plain',
  '11 and every note that cites it is gone at once');
update public.projects set status = 'archived' where id = '41000000-0000-4000-8000-000000000001';
do $$ begin perform pg_temp.compare('archived'); end; $$;
select is(pg_temp.differences('archived', '%'), null, '12 both sides still agree once the project is archived');
select is(pg_temp.reads('archived', 'names review', 'a1', '1'), pg_temp.reads('archived', 'names review', 'a2', '1'),
  '13 and its member no longer gets the notes that need it');
delete from public.membership_roles where role_id = '31000000-0000-4000-8000-000000000983';
do $$ begin perform pg_temp.compare('role gone'); end; $$;
select is(pg_temp.differences('role gone', '%'), null, '14 both sides still agree once the reviewer role is taken away');
select is(pg_temp.reads('role gone', 'note', 'a2', '1'), 'own a2', '15 and that person reads only their own note');

-- ---------------------------------------------------------------- 16-18 the functions, called directly
select is((select count(*)::int
             from (select phase, person, scope, id from got where side = 'function'
                   except select phase, person, scope, id from got where side = 'before' and kind = 'note') extra),
  0, '16 called directly, the policy''s function names no note the caller could not already read');
select is((select string_agg(f.name || ' ' || r.role_name || '=' || has_function_privilege(r.role_name, f.name, 'execute'),
                             ', ' order by f.name, r.role_name)
             from unnest(array['public.reviewable_submission_ids()', 'public.submission_author_names()']) as f(name),
                  unnest(array['anon', 'authenticated', 'service_role']) as r(role_name)),
  'public.reviewable_submission_ids() anon=false, public.reviewable_submission_ids() authenticated=true, '
  'public.reviewable_submission_ids() service_role=false, public.submission_author_names() anon=false, '
  'public.submission_author_names() authenticated=true, public.submission_author_names() service_role=false',
  '17 only signed-in members can call the two new functions');
select is((select bool_and(p.prosecdef and p.provolatile = 's' and p.proconfig = array['search_path=public, pg_temp'])
             from pg_proc p where p.oid in ('public.reviewable_submission_ids()'::regprocedure,
                                            'public.submission_author_names()'::regprocedure)),
  true, '18 both are SECURITY DEFINER and stable, with a pinned search_path');

-- ---------------------------------------------------------------- 19-21 the work no longer grows with notes
-- Counts the calls of the access rule, not time: a wrapper with its name adds one to a sequence for each call.
create sequence public.rule_calls_983;
grant usage on sequence public.rule_calls_983 to authenticated;
alter function public.source_version_is_readable(uuid) rename to source_version_is_readable_983;
create function public.source_version_is_readable(p_source_version_id uuid) returns boolean
language sql stable security definer set search_path = public, pg_temp as $$
  select nextval('public.rule_calls_983') > 0 and public.source_version_is_readable_983(p_source_version_id);
$$;
grant execute on function public.source_version_is_readable(uuid) to authenticated;
create function pg_temp.rule_calls(p_read text) returns bigint
language plpgsql as $fn$
declare
  v_before bigint := nextval('public.rule_calls_983');
begin
  perform set_config('request.jwt.claim.sub', pg_temp.person('a4')::text, true);
  set local role authenticated;
  execute format('select count(*) from public.%I(%L, %L)', p_read, '22222222-2222-4222-8222-222222222222', 'review');
  reset role;
  return nextval('public.rule_calls_983') - v_before - 1;
end;
$fn$;

create temporary table calls on commit drop as
  select r as read_name, pg_temp.rule_calls(r) as few, 0::bigint as many
    from unnest(array['list_knowledge_submissions_v1', 'knowledge_submission_names_v1']) r;
do $$ begin
  perform pg_temp.note('two more ' || n, '52000000-0000-4000-8000-000000000001', 'b1', '{company2}') from generate_series(1, 60) n;
end; $$;
update calls set many = pg_temp.rule_calls(read_name);
select is((select many::text from calls where read_name like 'list%'), (select few::text from calls where read_name like 'list%'),
  '19 the list checks access as often with 60 more notes that cite the same source as without them');
select is((select many::text from calls where read_name like '%names%'), (select few::text from calls where read_name like '%names%'),
  '20 and so does the names read');
select is((select few::text from calls where read_name like 'list%'), '2',
  '21 the list checks each different source of the open notes once');

-- The collections of other tenants must be left out before the access rule is asked, not after (the finding on #918).
-- The wrapper counts only those. The whole table is read, so the result does not hang on the plan Postgres picks.
create sequence public.foreign_calls_983;
grant usage on sequence public.foreign_calls_983 to authenticated;
alter function public.collection_is_readable(uuid) rename to collection_is_readable_983;
create function public.collection_is_readable(p_collection_id uuid) returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $fn$
begin
  if exists (select 1 from public.knowledge_collections c
              where c.id = p_collection_id and c.organisation_id <> '22222222-2222-4222-8222-222222222222') then
    perform nextval('public.foreign_calls_983');
  end if;
  return public.collection_is_readable_983(p_collection_id);
end;
$fn$;
analyze public.knowledge_collections;
analyze public.knowledge_submissions;
set local enable_indexscan = off;
set local enable_bitmapscan = off;
set local enable_indexonlyscan = off;
select cmp_ok((select count(*) from public.knowledge_collections where organisation_id <> '22222222-2222-4222-8222-222222222222'),
  '>', 0::bigint, '22 there are collections of other tenants');
select pg_temp.rule_calls('list_knowledge_submissions_v1');
select ok((select not is_called from public.foreign_calls_983),
  '23 the list never asks the access rule about a collection of another tenant');

select * from finish();
rollback;
