-- #1029: how often the read policies ask their access checks, counted per call. MEASUREMENT ONLY, not for merge.
begin;
create extension if not exists pgtap with schema extensions;
select plan(4);

-- 20 rows for company1 and 50 for company2 in each of the seven tables, each with its own document.
create temp table doc on commit drop as
select n, case when n <= 20 then '11111111-1111-4111-8111-111111111111' else '22222222-2222-4222-8222-222222222222' end::uuid as org,
       case when n <= 20 then '00000000-0000-4000-8000-0000000000a1' else '00000000-0000-4000-8000-0000000000b1' end::uuid as admin,
       gen_random_uuid() as source_id, gen_random_uuid() as version_id, gen_random_uuid() as case_id, gen_random_uuid() as run_id
  from generate_series(1, 70) n;
alter table doc add column collection_id uuid;
update doc set collection_id = (select c.id from public.knowledge_collections c where c.organisation_id = doc.org and c.project_id is null order by c.id limit 1);
insert into public.knowledge_sources (id, organisation_id, collection_id, kind) select source_id, org, collection_id, 'upload' from doc;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash, object_ref, state, published_at, parser_generation)
select d.version_id, d.org, d.source_id, d.collection_id, 1, d.admin, c.data_class, encode(extensions.digest('1029' || d.n, 'sha256'), 'hex'),
       'knowledge/1029/' || d.n || '.pdf', 'published', now(), 'v1' from doc d join public.knowledge_collections c on c.id = d.collection_id;
insert into public.ingestion_jobs (organisation_id, source_version_id, stage, executor, status, data_class, index_generation)
select d.org, d.version_id, 'extract', 'cloud_worker', 'succeeded', v.data_class, 1 from doc d join public.source_versions v on v.id = d.version_id;
insert into public.extraction_artifacts (organisation_id, source_version_id, stage, parser_generation, index_generation, artifact_index, body_text, producer, data_class, fence)
select d.org, d.version_id, 'extract', 'v1', 1, 0, 'Synthetic 1029 page.', 'cloud_worker', v.data_class, 1 from doc d join public.source_versions v on v.id = d.version_id;
insert into public.knowledge_review_decisions (organisation_id, source_version_id, decision, reviewer_user_id)
select org, version_id, 'approve', admin from doc;
insert into public.knowledge_reclass_audits (organisation_id, collection_id, reviewer_user_id, old_data_class, new_data_class, versions_raised, chunks_raised, artifacts_raised, embeddings_removed)
select org, collection_id, admin, 'public', 'internal', 0, 0, 0, 0 from doc;
insert into public.eval_cases (id, organisation_id, case_key, expert_key, origin, case_type, question, data_class, created_by, drafted_by, drafted_on)
select case_id, org, 'E-1029-' || n, 'uav-doc-expert', 'expert_written', 'must_refuse', 'Synthetic 1029 question', 'public', admin, 'synthetic', current_date from doc;
insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision) select org, case_id, admin, 'edit' from doc;
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation)
select distinct on (org) run_id, org, 'uav-doc-expert', '1.0.0', 'synthetic-1029' from doc order by org, n;
insert into public.eval_results (organisation_id, run_id, case_id, score)
select d.org, r.id, d.case_id, 1 from doc d join public.eval_runs r on r.organisation_id = d.org and r.corpus_generation = 'synthetic-1029';

-- Members have no grant on extraction_artifacts, so its policy is only measured with one lent here.
grant select on public.extraction_artifacts to authenticated;

-- A policy names a function by its oid, so the original moves to a new name and a counting wrapper takes its place.
do $$
declare
  v_name text;
  v_def text;
  v_args text;
begin
  foreach v_name in array array['is_active_member', 'member_has_evals_review', 'source_version_status_is_readable', 'source_version_is_readable',
                                'source_version_content_is_readable', 'collection_is_readable', 'eval_case_source_state'] loop
    select pg_get_functiondef(p.oid), (select string_agg('$' || i, ', ') from generate_series(1, p.pronargs) i) into strict v_def, v_args
      from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname = v_name;
    execute format('create sequence public.calls_%s', v_name);
    execute replace(v_def, 'FUNCTION public.' || v_name || '(', 'FUNCTION public.' || v_name || '_1029(');
    execute left(v_def, position('AS $' in v_def) - 1)
      || format('AS $w$ select case when nextval(''public.calls_%s'') > 0 then public.%s_1029(%s) end $w$', v_name, v_name, coalesce(v_args, ''));
  end loop;
end;
$$;

create temp table counted (policy text, member text, phase text, tbl text, n int, checks text, plan text) on commit drop;
create function pg_temp.measure(p_policy text, p_member text, p_phase text) returns void language plpgsql as $fn$
declare
  v_table text;
  v_n int;
  v_line text;
  v_plan text;
  v_name text;
  v_checks text;
  c_names constant text[] := array['is_active_member', 'member_has_evals_review', 'source_version_status_is_readable', 'source_version_is_readable',
                                   'source_version_content_is_readable', 'collection_is_readable', 'eval_case_source_state'];
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform set_config('app.organisation_id', '11111111-1111-4111-8111-111111111111', true);
  foreach v_table in array array['ingestion_jobs', 'extraction_artifacts', 'knowledge_review_decisions', 'knowledge_reclass_audits', 'eval_cases', 'eval_reviews', 'eval_results'] loop
    foreach v_name in array c_names loop
      execute format('select setval(''public.calls_%s'', 1)', v_name);
    end loop;
    set local role authenticated;
    execute format('select count(*) from public.%I', v_table) into v_n;
    reset role;
    v_checks := '';
    foreach v_name in array c_names loop
      -- nextval gives calls + 2: one for the start value, one for this read.
      execute format('select nullif(nextval(''public.calls_%s'') - 2, 0)', v_name) into v_line;
      if v_line is not null then v_checks := v_checks || v_name || '=' || v_line || ' '; end if;
    end loop;
    v_plan := '';
    set local role authenticated;
    for v_line in execute format('explain (costs off) select count(*) from public.%I', v_table) loop
      v_plan := v_plan || case when v_line ~ '(Scan|Filter|Cond)' then btrim(v_line) || ' | ' else '' end;
    end loop;
    reset role;
    insert into pg_temp.counted values (p_policy, p_member, p_phase, v_table, v_n, v_checks, v_plan);
  end loop;
end;
$fn$;
create function pg_temp.phases(p_policy text, p_member text) returns void language plpgsql as $fn$
begin
  if p_policy = 'now' and p_member = 'one tenant' then perform pg_temp.measure(p_policy, p_member, 'no stats'); end if;
  analyze public.ingestion_jobs, public.extraction_artifacts, public.knowledge_review_decisions, public.knowledge_reclass_audits, public.eval_cases, public.eval_reviews, public.eval_results;
  perform pg_temp.measure(p_policy, p_member, 'stats');
  set local enable_indexscan = off; set local enable_bitmapscan = off; set local enable_indexonlyscan = off;
  perform pg_temp.measure(p_policy, p_member, 'no index');
  set local enable_indexscan = on; set local enable_bitmapscan = on; set local enable_indexonlyscan = on;
end;
$fn$;

do $$ begin perform pg_temp.phases('now', 'one tenant'); end; $$;
insert into public.organisation_memberships (organisation_id, user_id, status, joined_at)
values ('22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000a1', 'active', now());
insert into public.membership_roles (organisation_id, membership_id, role_id)
select distinct m.organisation_id, m.id, r.role_id from public.organisation_memberships m join public.role_permissions r on r.organisation_id = m.organisation_id
 where m.organisation_id = '22222222-2222-4222-8222-222222222222' and m.user_id = '00000000-0000-4000-8000-0000000000a1';
do $$ begin perform pg_temp.phases('now', 'two tenants'); end; $$;

-- The candidate: the same policies with the organisation worked out once.
do $$
declare
  v record;
begin
  for v in select schemaname, tablename, policyname, qual from pg_policies
            where policyname in ('ingestion_jobs_scoped_read', 'extraction_artifacts_scoped_read', 'knowledge_review_decisions_scoped_read',
                                 'knowledge_reclass_audits_scoped_read', 'eval_cases_member_read', 'eval_reviews_member_read', 'eval_results_member_read') loop
    execute format('alter policy %I on public.%I using (%s)', v.policyname, v.tablename,
      regexp_replace(v.qual, '= (public\.)?current_organisation_id\(\)', '= (select public.current_organisation_id())'));
  end loop;
end;
$$;
do $$ begin perform pg_temp.phases('candidate', 'two tenants'); end; $$;

select is((select count(*)::int from counted), 49, '1 every table was measured in every phase');
select is((select count(distinct (tbl, n))::int from counted), 7, '2 and every read returned the same number of rows');
-- These two fail on purpose: the output of a failed test is how CI shows the numbers.
select is((select string_agg(format(E'\n%s / %s / %s / %s: rows %s, %s', policy, member, phase, tbl, n, checks), '' order by policy desc, member, phase, tbl) from counted), '', '3 counts');
select is((select string_agg(distinct format(E'\n%s / %s: %s', policy, tbl, plan), '') from counted), '', '4 plans');
select * from finish();
rollback;
