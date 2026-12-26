-- TEMPORARY, #983: times the review queue before and after. Removed before review.
begin;
create extension if not exists pgtap with schema extensions;
select plan(1);
do $$ begin raise warning 'BENCH %', version(); end $$;
set local statement_timeout = '300s';
insert into public.knowledge_sources (id, organisation_id, collection_id, kind)
select ('98300000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload'
  from generate_series(1, 6400) as n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, published_at, parser_generation, body_text)
select ('98310000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, '11111111-1111-4111-8111-111111111111', ('98300000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
       '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a1', 'public',
       encode(extensions.digest('983-' || n, 'sha256'), 'hex'), 'knowledge/983/' || n || '.pdf', 'published', now(), 'v1', 'Synthetic 983 document.'
  from generate_series(1, 6400) as n;
create function pg_temp.fill(p_notes int, p_cited int, p_documents int) returns void language plpgsql as $fn$
begin
  delete from public.knowledge_submissions where proposed_text = 'Synthetic 983 bench.';
  insert into public.knowledge_submissions (organisation_id, collection_id, author_user_id, kind, proposed_text, data_class,
                                            cited_source_version_ids, state, created_at)
  select '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'note', 'Synthetic 983 bench.', 'public',
         array(select ('98310000-0000-4000-8000-' || lpad((1 + (n * 64 + c) % p_documents)::text, 12, '0'))::uuid from generate_series(1, p_cited) as c),
         'submitted', now() - make_interval(mins => n)
    from generate_series(1, p_notes) as n;
end;
$fn$;
create function pg_temp.timed(p_label text, p_sql text, p_times int) returns void language plpgsql as $fn$
declare v_start timestamptz; v_rows bigint; v_out text := '';
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform set_config('app.organisation_id', '11111111-1111-4111-8111-111111111111', true);
  set local role authenticated;
  for i in 1..p_times loop
    v_start := clock_timestamp();
    execute p_sql into v_rows;
    v_out := v_out || ' ' || round(extract(epoch from clock_timestamp() - v_start) * 1000);
  end loop;
  reset role;
  raise warning 'BENCH % | rows % | ms%', p_label, v_rows, v_out;
end;
$fn$;
analyze public.knowledge_sources; analyze public.source_versions; analyze public.knowledge_collections;
do $$ begin perform pg_temp.fill(75, 64, 2000); end $$;
analyze public.knowledge_submissions;
do $$ begin perform pg_temp.timed('AFTER list 75 notes, 2000 documents', $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 3); end $$;
do $$ begin perform pg_temp.timed('AFTER names 75 notes, 2000 documents', $q$select count(*) from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 3); end $$;
do $$ begin perform pg_temp.fill(150, 64, 2000); end $$;
analyze public.knowledge_submissions;
do $$ begin perform pg_temp.timed('AFTER list 150 notes, 2000 documents', $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 3); end $$;
do $$ begin perform pg_temp.timed('AFTER names 150 notes, 2000 documents', $q$select count(*) from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 3); end $$;
do $$ begin perform pg_temp.fill(300, 64, 2000); end $$;
analyze public.knowledge_submissions;
do $$ begin perform pg_temp.timed('AFTER list 300 notes, 2000 documents', $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 3); end $$;
do $$ begin perform pg_temp.timed('AFTER names 300 notes, 2000 documents', $q$select count(*) from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 3); end $$;
do $$ begin perform pg_temp.fill(600, 64, 2000); end $$;
analyze public.knowledge_submissions;
do $$ begin perform pg_temp.timed('AFTER list 600 notes, 2000 documents', $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 3); end $$;
do $$ begin perform pg_temp.timed('AFTER names 600 notes, 2000 documents', $q$select count(*) from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 3); end $$;
do $$ begin perform pg_temp.timed('AFTER   reviewable ids alone 600/2000', $q$select count(*) from public.reviewable_submission_ids()$q$, 2); end $$;
do $$ begin perform pg_temp.timed('AFTER   authors alone 600/2000', $q$select count(*) from public.submission_author_names()$q$, 2); end $$;
do $$ begin perform pg_temp.fill(100, 64, 6400); end $$;
analyze public.knowledge_submissions;
do $$ begin perform pg_temp.timed('AFTER list 100 notes, 6400 documents', $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 3); end $$;
do $$ begin perform pg_temp.timed('AFTER names 100 notes, 6400 documents', $q$select count(*) from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 3); end $$;
do $$ begin perform pg_temp.timed('AFTER   reviewable ids alone 100/6400', $q$select count(*) from public.reviewable_submission_ids()$q$, 2); end $$;
do $$ begin perform pg_temp.timed('AFTER   authors alone 100/6400', $q$select count(*) from public.submission_author_names()$q$, 2); end $$;
alter policy knowledge_submissions_reviewer_read on public.knowledge_submissions
  using (organisation_id = public.current_organisation_id() and public.is_active_member(organisation_id)
    and state = 'submitted' and public.collection_is_readable(collection_id)
    and exists (select 1 from public.organisation_memberships m join public.membership_roles mr on mr.membership_id = m.id
        join public.role_permissions rp on rp.role_id = mr.role_id and rp.organisation_id = m.organisation_id
         and ((rp.area = 'knowledge.review' and rp.level in ('write', 'admin')) or (rp.area = 'knowledge.admin' and rp.level = 'admin'))
       where m.organisation_id = knowledge_submissions.organisation_id and m.user_id = auth.uid() and m.status = 'active')
    and public.cited_sources_are_readable(cited_source_version_ids));
create or replace function public.knowledge_submission_names_v1(
  p_organisation_id uuid,
  p_scope text
) returns table (
  submission_id uuid,
  author_name text,
  project_name text,
  cited_sources jsonb
)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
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
$$;

do $$ begin perform pg_temp.fill(75, 64, 2000); end $$;
analyze public.knowledge_submissions;
do $$ begin perform pg_temp.timed('BEFORE list 75 notes, 2000 documents', $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 2); end $$;
do $$ begin perform pg_temp.timed('BEFORE names 75 notes, 2000 documents', $q$select count(*) from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 1); end $$;
do $$ begin perform pg_temp.fill(300, 64, 2000); end $$;
analyze public.knowledge_submissions;
do $$ begin perform pg_temp.timed('BEFORE list 300 notes, 2000 documents', $q$select count(*) from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review')$q$, 1); end $$;
select ok(true, '1 measured');
select * from finish();
rollback;
