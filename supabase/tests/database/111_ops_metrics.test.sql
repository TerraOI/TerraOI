-- T-405 (plan §17.1): the server-only ops metric read path. Slot 111 (COORDINATION §6b).
-- Ruling S6 (2026-11-18) and the 2026-12-06 packet ruling: the dashboard product's own NOLOGIN role
-- reads aggregate, content-free rows; anon, authenticated and service_role get 42501 on every object.
-- Written first: red until 20261217224000_ops_metrics.sql lands. 56-60 and the three run-audit
-- functions are 20261223121000_ops_metrics_run_audit.sql; 61-63 are 20261224170000_misconfigured_call_count.sql.
--
-- All fixtures are synthetic. now() is fixed for the transaction, so ages are exact. Every content
-- field a metric could leak carries the marker `opsleak`, which tests 50 and 51 look for.
begin;
create extension if not exists pgtap with schema extensions;

select plan(74);

-- ---------------------------------------------------------------- helpers
-- Lets this suite SET ROLE to the reader (the 105 idiom). Rolled back with the file.
grant toi_ops_metrics to postgres;

-- Runs one statement that returns one text value, as the role named. An error comes back as its
-- SQLSTATE, so a refusal and a wrong value can never look alike.
create function pg_temp.read_as(p_role text, p_sql text) returns text
language plpgsql as $fn$
declare
  v_out text;
begin
  execute format('set local role %I', p_role);
  execute p_sql into v_out;
  reset role;
  return coalesce(v_out, '(null)');
exception when others then
  reset role;
  return sqlstate;
end;
$fn$;

-- Every object of the read path, with a call that reads it. Listed by hand: 4 and 5 compare the
-- catalogue with exact sets, so an object missing from this list fails there.
create temporary table t_object (name text primary key, call text not null) on commit drop;
insert into t_object
  select v, 'ops_metrics.' || v
    from unnest(array[
      'ingestion_queue_depth', 'ingestion_queue_oldest_age', 'ingestion_lease_expired_count',
      'ingestion_failed_not_replayed', 'ingestion_failed_other', 'extract_stage_age_local_box',
      'extract_stage_age_cloud_worker', 'index_generation_publish_lag', 'published_generation_pinned',
      'quarantined_sources_count', 'review_backlog_age', 'outbox_unprocessed_depth',
      'outbox_oldest_lag', 'local_box_uptime', 'eval_score_by_tier', 'cost_per_answered_question',
      'expert_usefulness', 'switch_state_age', 'embedding_budget_wait']) as v;
insert into t_object values
  ('ingestion_attempt_pressure', 'ops_metrics.ingestion_attempt_pressure()'),
  ('reconciler_findings', 'ops_metrics.reconciler_findings()'),
  ('interactive_latency_p95', 'ops_metrics.interactive_latency_p95(interval ''30 days'')'),
  ('budget_reservation_failure', 'ops_metrics.budget_reservation_failure(interval ''30 days'')'),
  ('provider_availability', 'ops_metrics.provider_availability(interval ''30 days'')'),
  ('free_allowance_burn', 'ops_metrics.free_allowance_burn(''workers_ai'', 1000)'),
  ('paid_tier_share', 'ops_metrics.paid_tier_share(array[''workers_ai''])'),
  ('fallback_rate', 'ops_metrics.fallback_rate(interval ''30 days'')'),
  ('budget_refused_runs', 'ops_metrics.budget_refused_runs(interval ''30 days'')'),
  ('authz_anomaly_count', 'ops_metrics.authz_anomaly_count(interval ''30 days'')'),
  ('misconfigured_call_count', 'ops_metrics.misconfigured_call_count(interval ''30 days'')');

-- ---------------------------------------------------------------- 1-7 shape
select has_schema('ops_metrics', '1 the ops_metrics schema exists');
select is(
  (select rolcanlogin::text || '/' || rolsuper::text || '/' || rolbypassrls::text || '/'
          || rolcreaterole::text || '/' || rolcreatedb::text
     from pg_roles where rolname = 'toi_ops_metrics'),
  'false/false/false/false/false',
  '2 toi_ops_metrics is NOLOGIN and holds no role attribute; its login is the owner''s step (T-004)');
select is(
  (select count(*)::int from pg_auth_members where member = 'toi_ops_metrics'::regrole), 0,
  '3 toi_ops_metrics is a member of no other role, so it inherits nothing');

-- The explicit column list per object. Six of the 37 metrics in scripts/ops-metrics.mjs have no
-- table or no column on main, and per_tenant_fairness has no object yet, so none of those seven may
-- appear here: adding one means adding its row to 4 or 5 and its fixture below.
select set_eq($have$
  select c.relname::text || ': ' || string_agg(a.attname::text, ', ' order by a.attnum)
    from pg_class c
    join pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped
   where c.relnamespace = 'ops_metrics'::regnamespace
   group by c.relname
$have$, $want$
  values ('ingestion_queue_depth: organisation_id, stage, executor, waiting_count'::text),
         ('ingestion_queue_oldest_age: organisation_id, stage, oldest_wait_seconds'),
         ('ingestion_lease_expired_count: organisation_id, stage, expired_lease_count'),
         ('ingestion_failed_not_replayed: organisation_id, stage, dead_letter_count, oldest_dead_letter_seconds'),
         ('ingestion_failed_other: organisation_id, stage, other_failed_count'),
         ('extract_stage_age_local_box: organisation_id, oldest_extract_seconds, waiting_count'),
         ('extract_stage_age_cloud_worker: organisation_id, oldest_extract_seconds, waiting_count'),
         ('index_generation_publish_lag: organisation_id, generation, build_age_seconds'),
         ('published_generation_pinned: organisation_id, index_key, pinned_generation, active_generation_count'),
         ('quarantined_sources_count: organisation_id, quarantined_count'),
         ('review_backlog_age: organisation_id, collection_id, oldest_pending_seconds, pending_count'),
         ('outbox_unprocessed_depth: organisation_id, aggregate_type, unprocessed_count'),
         ('outbox_oldest_lag: organisation_id, oldest_event_seconds'),
         ('local_box_uptime: provider_key, offline_seconds'),
         ('eval_score_by_tier: organisation_id, compose_chain, eval_run_id, mean_score, case_count'),
         ('cost_per_answered_question: organisation_id, units_per_answer, answered_count'),
         ('expert_usefulness: organisation_id, expert_key, mean_score, failed_case_count, case_count'),
         ('switch_state_age: scope_kind, scope_key, state, state_age_seconds'),
         ('embedding_budget_wait: organisation_id, waiting_count, oldest_wait_seconds')
$want$, '4 the relations in ops_metrics are exactly these 19 views, with exactly these columns');
select set_eq($have$
  select p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || '): '
         || pg_get_function_result(p.oid)
    from pg_proc p
   where p.pronamespace = 'ops_metrics'::regnamespace
$have$, $want$
  values ('ingestion_attempt_pressure(): TABLE(organisation_id uuid, stage text, high_attempt_count bigint, max_attempt integer)'::text),
         ('reconciler_findings(): TABLE(organisation_id uuid, finding text, stage text, finding_count bigint)'),
         ('interactive_latency_p95(p_window interval): TABLE(organisation_id uuid, expert_key text, p95_seconds double precision, run_count bigint)'),
         ('budget_reservation_failure(p_window interval): TABLE(organisation_id uuid, ambiguous_count bigint)'),
         ('provider_availability(p_window interval): TABLE(provider_key text, availability_ratio numeric, check_count bigint)'),
         ('free_allowance_burn(p_provider_key text, p_allowance_units bigint): TABLE(provider_key text, period text, burn_ratio numeric, allowance_basis bigint)'),
         ('paid_tier_share(p_paid_provider_keys text[]): TABLE(organisation_id uuid, paid_share_ratio numeric, run_count bigint)'),
         ('fallback_rate(p_window interval): TABLE(organisation_id uuid, outcome text, outcome_ratio numeric, outcome_count bigint, attempt_count bigint)'),
         ('budget_refused_runs(p_window interval): TABLE(organisation_id uuid, refused_count bigint)'),
         ('authz_anomaly_count(p_window interval): TABLE(organisation_id uuid, anomaly_class text, anomaly_count bigint)'),
         ('misconfigured_call_count(p_window interval): TABLE(organisation_id uuid, misconfigured_count bigint)')
$want$, '5 the functions in ops_metrics are exactly these 11: every owner-set value is a required argument');
select is(
  (select count(*)::int from pg_proc p
    where p.pronamespace = 'ops_metrics'::regnamespace
      and p.prosecdef
      and p.proconfig = array['search_path=pg_catalog, pg_temp']), 11,
  '6 all 11 functions are SECURITY DEFINER with a pinned search_path (000 checks only public)');
select is(
  (select count(*)::int from pg_class c
    where c.relnamespace = 'ops_metrics'::regnamespace
      and pg_get_userbyid(c.relowner) = 'postgres'
      and coalesce(c.reloptions::text, '') not like '%security_invoker%'), 19,
  '7 every view reads as its owner, so the reader role needs no grant on a base table');

-- ---------------------------------------------------------------- 8-17 who can reach it
select is(
  (select string_agg(r || '=' || has_schema_privilege(r, 'ops_metrics', 'usage')::text, ' ' order by r)
     from unnest(array['anon', 'authenticated', 'service_role', 'toi_ops_metrics']) as r),
  'anon=false authenticated=false service_role=false toi_ops_metrics=true',
  '8 only the reader role has USAGE on the schema');
select is_empty($$
  select r || ' ' || c.relname || ' ' || pr
    from unnest(array['anon', 'authenticated', 'service_role']) as r
   cross join pg_class c
   cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as pr
   where c.relnamespace = 'ops_metrics'::regnamespace
     and has_table_privilege(r, c.oid, pr)
$$, '9 no request role, and so not PUBLIC either, holds any privilege on a view');
select is_empty($$
  select r || ' ' || p.proname
    from unnest(array['anon', 'authenticated', 'service_role']) as r
   cross join pg_proc p
   where p.pronamespace = 'ops_metrics'::regnamespace
     and has_function_privilege(r, p.oid, 'EXECUTE')
$$, '10 no request role can execute a function (PUBLIC''s default EXECUTE is revoked)');
select is(
  (select count(*) filter (where pg_temp.read_as('anon', 'select count(*)::text from ' || call) = '42501')
          || '/' || count(*) from t_object), '30/30',
  '11 anon gets 42501 on every view and function');
select is(
  (select count(*) filter (where pg_temp.read_as('authenticated', 'select count(*)::text from ' || call) = '42501')
          || '/' || count(*) from t_object), '30/30',
  '12 authenticated gets 42501 on every view and function');
select is(
  (select count(*) filter (where pg_temp.read_as('service_role', 'select count(*)::text from ' || call) = '42501')
          || '/' || count(*) from t_object), '30/30',
  '13 service_role gets 42501 on every view and function');
select is(
  (select string_agg(name || '=' || got, ' ' order by name)
     from (select name, pg_temp.read_as('toi_ops_metrics', 'select (count(*) >= 0)::text from ' || call) as got
             from t_object) r
    where got <> 'true'), null,
  '14 the reader role reads every view and function, so 11-13 are refusals and not broken calls');
select set_eq($have$
  select n.nspname::text || '.' || c.relname::text || ' ' || pr
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as pr
   where n.nspname in ('public', 'job_api', 'toi_identity', 'toi_control', 'intake', 'budget_ledger',
                       'gateway_config', 'ops_metrics')
     and c.relkind in ('r', 'p', 'v', 'm', 'f')
     and has_table_privilege('toi_ops_metrics', c.oid, pr)
$have$, $want$
  select 'ops_metrics.' || name || ' SELECT' from t_object where call not like '%(%'
$want$, '15 the reader role''s whole relation surface is SELECT on the 19 views: no base table, no write');
select is_empty($$
  select n.nspname || '.' || p.proname
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where n.nspname in ('public', 'job_api', 'toi_identity', 'toi_control', 'intake', 'budget_ledger',
                       'gateway_config', 'run_audit')
     and has_function_privilege('toi_ops_metrics', p.oid, 'EXECUTE')
$$, '16 the reader role executes no function outside ops_metrics');
select is(
  (select string_agg(pg_temp.read_as('toi_ops_metrics', 'select count(*)::text from ' || rel), ' ')
     from unnest(array['public.ingestion_jobs', 'public.agent_runs', 'public.source_versions',
                       'public.budget_reservations', 'public.eval_cases',
                       'job_api.reconciler_findings', 'toi_control.lifecycle_switches',
                       'public.run_audit_attempts', 'public.run_audit_commits']) as rel),
  '42501 42501 42501 42501 42501 42501 42501 42501 42501',
  '17 the reader role gets 42501 on the sources themselves, so it can read aggregates and no row');

-- ---------------------------------------------------------------- fixtures: two synthetic tenants
insert into public.organisations (id, slug, display_name, status) values
  ('a1110000-0000-4000-8000-000000000001', 'ops-a', 'Opsleak Tenant A', 'active'),
  ('b1110000-0000-4000-8000-000000000001', 'ops-b', 'Opsleak Tenant B', 'active');
insert into public.knowledge_collections (id, organisation_id, key, service_key, name, data_class) values
  ('a1110000-0000-4000-8000-000000000002', 'a1110000-0000-4000-8000-000000000001', 'ops-a', 'gpr', 'Opsleak collection A', 'public'),
  ('b1110000-0000-4000-8000-000000000002', 'b1110000-0000-4000-8000-000000000001', 'ops-b', 'gpr', 'Opsleak collection B', 'public');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id) values
  ('a1110000-0000-4000-8000-000000000003', 'a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-000000000002', 'upload', 'opsleak-a'),
  ('b1110000-0000-4000-8000-000000000003', 'b1110000-0000-4000-8000-000000000001', 'b1110000-0000-4000-8000-000000000002', 'upload', 'opsleak-b');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, body_text, published_at, updated_at)
select v.id::uuid, (v.t || '1110000-0000-4000-8000-000000000001')::uuid,
       (v.t || '1110000-0000-4000-8000-000000000003')::uuid, (v.t || '1110000-0000-4000-8000-000000000002')::uuid,
       v.n, '00000000-0000-4000-8000-0000000000a1', 'public', md5(v.id) || md5(v.id || 'x'),
       'knowledge/opsleak/' || v.t || '/v' || v.n || '.pdf', v.state, 'Opsleak document text.',
       case when v.state = 'published' then now() end, now() - make_interval(secs => v.age)
  from (values
    ('a', 'a1110000-0000-4000-8000-000000000011', 1, 'awaiting_review', 100),
    ('a', 'a1110000-0000-4000-8000-000000000012', 2, 'awaiting_review', 300),
    ('a', 'a1110000-0000-4000-8000-000000000013', 3, 'quarantined', 50),
    ('a', 'a1110000-0000-4000-8000-000000000014', 4, 'published', 900),
    ('a', 'a1110000-0000-4000-8000-000000000015', 5, 'extracting', 20),
    ('b', 'b1110000-0000-4000-8000-000000000011', 1, 'published', 900)
  ) as v(t, id, n, state, age);

-- Jobs. parser_generation varies only to keep the stage key unique.
insert into public.ingestion_jobs (organisation_id, source_version_id, stage, executor, status, data_class,
                                   parser_generation, index_generation, attempt, lease_token, lease_expires_at,
                                   last_error, created_at, updated_at)
select (j.t || '1110000-0000-4000-8000-000000000001')::uuid, j.v::uuid, j.stage, j.executor, j.status, 'public',
       j.gen, 1, j.attempt,
       case when j.lease is not null then 'opsleak-lease-token' end, now() + make_interval(secs => j.lease),
       j.err, now() - make_interval(secs => j.created), now() - make_interval(secs => j.updated)
  from (values
    ('a', 'a1110000-0000-4000-8000-000000000014', 'extract', 'local_box', 'queued', 'g1', 1, null::int, null::text, 7200, 600),
    ('a', 'a1110000-0000-4000-8000-000000000014', 'extract', 'local_box', 'leased', 'g2', 4, -10, null, 900, 900),
    ('a', 'a1110000-0000-4000-8000-000000000014', 'extract', 'cloud_worker', 'queued', 'g3', 5, null, null, 50, 50),
    ('a', 'a1110000-0000-4000-8000-000000000014', 'extract', 'cloud_worker', 'failed', 'g4', 6, null, 'retries_exhausted', 1300, 1200),
    ('a', 'a1110000-0000-4000-8000-000000000014', 'extract', 'cloud_worker', 'failed', 'g5', 1, null, 'Opsleak: page four would not parse', 60, 60),
    ('a', 'a1110000-0000-4000-8000-000000000014', 'index', 'cloud_worker', 'succeeded', 'g1', 5, null, null, 40, 40),
    ('a', 'a1110000-0000-4000-8000-000000000014', 'index', 'cloud_worker', 'running', 'g2', 1, 600, null, 30, 30),
    ('b', 'b1110000-0000-4000-8000-000000000011', 'extract', 'local_box', 'queued', 'g1', 1, null, null, 30, 30)
  ) as j(t, v, stage, executor, status, gen, attempt, lease, err, created, updated);

insert into public.embedding_indexes (organisation_id, index_key, provider_key, model, dimensions, metric,
                                      generation, status, created_at) values
  ('a1110000-0000-4000-8000-000000000001', 'corpus', 'workers_ai', 'opsleak-model', 8, 'cosine', 1, 'active', now() - interval '9000 seconds'),
  ('a1110000-0000-4000-8000-000000000001', 'corpus', 'workers_ai', 'opsleak-model', 8, 'cosine', 2, 'building', now() - interval '5000 seconds'),
  ('a1110000-0000-4000-8000-000000000001', 'spare', 'workers_ai', 'opsleak-model', 8, 'cosine', 1, 'retired', now() - interval '9000 seconds');

-- The capture trigger wrote one `received` event per version above. They are uploads', for which
-- nothing waits, so they are in no metric (#898). A form's is counted: 160 (#535). A also has an old `published` one and two that wait for dispatch.
insert into public.outbox_events (organisation_id, event_type, aggregate_type, aggregate_id, payload, created_at) values
  ('a1110000-0000-4000-8000-000000000001', 'knowledge.ingestion_job.extract_succeeded', 'ingestion_job', gen_random_uuid(), '{"note": "opsleak"}', now() - interval '400 seconds'),
  ('a1110000-0000-4000-8000-000000000001', 'knowledge.ingestion_job.index_succeeded', 'ingestion_job', gen_random_uuid(), '{"note": "opsleak"}', now() - interval '40 seconds'),
  ('a1110000-0000-4000-8000-000000000001', 'knowledge.source_version.published', 'source_version', gen_random_uuid(), '{"note": "opsleak"}', now() - interval '90000 seconds');

-- Runs: A has a 2 s and a 4 s answer, one still running, and a 100 s refusal ten days ago.
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('a1110000-0000-4000-8000-000000000020', 'a1110000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'gpr-expert'),
  ('b1110000-0000-4000-8000-000000000020', 'b1110000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000b1', 'gpr-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key,
                               status, data_class, policy_revision, answer_json, started_at, completed_at)
select r.id::uuid, (r.t || '1110000-0000-4000-8000-000000000001')::uuid, (r.t || '1110000-0000-4000-8000-000000000020')::uuid,
       '00000000-0000-4000-8000-0000000000a1', 'ops-' || r.id, 'gpr-expert', r.status, 'public', 1,
       case when r.took is not null then '{"text": "Opsleak answer text"}'::jsonb end,
       now() - r.ago, now() - r.ago + make_interval(secs => r.took)
  from (values
    ('a', 'a1110000-0000-4000-8000-000000000021', 'answered', interval '1 hour', 2),
    ('a', 'a1110000-0000-4000-8000-000000000022', 'answered', interval '2 hours', 4),
    ('a', 'a1110000-0000-4000-8000-000000000023', 'running', interval '1 minute', null),
    ('a', 'a1110000-0000-4000-8000-000000000024', 'refused', interval '10 days', 100),
    ('b', 'b1110000-0000-4000-8000-000000000021', 'answered', interval '1 hour', 1)
  ) as r(t, id, status, ago, took);

insert into public.budget_reservations (organisation_id, run_id, attempt_id, task, provider_key, max_units, state,
                                        day_key, month_key, created_at, reconciled_at, used_units)
select (b.t || '1110000-0000-4000-8000-000000000001')::uuid, b.run::uuid, 'ops-' || b.n, b.task, b.provider, 1000,
       b.state, current_date, b.month, now() - b.ago, case when b.state <> 'reserved' then now() end, b.used
  from (values
    (1, 'a', 'a1110000-0000-4000-8000-000000000021', 'compose', 'local_box', 'settled', '2026-12', interval '1 hour', 30),
    (2, 'a', 'a1110000-0000-4000-8000-000000000021', 'verify', 'workers_ai', 'settled', '2026-12', interval '1 hour', 10),
    (3, 'a', 'a1110000-0000-4000-8000-000000000022', 'compose', 'workers_ai', 'settled', '2026-12', interval '1 hour', 60),
    (4, 'a', 'a1110000-0000-4000-8000-000000000023', 'compose', 'workers_ai', 'reserved', '2026-12', interval '1 hour', null),
    (5, 'a', 'a1110000-0000-4000-8000-000000000024', 'compose', 'local_box', 'settled', '2026-12', interval '1 hour', 500),
    (6, 'a', 'a1110000-0000-4000-8000-000000000022', 'condense', 'workers_ai', 'ambiguous', '2026-12', interval '1 hour', 5),
    (7, 'a', 'a1110000-0000-4000-8000-000000000024', 'condense', 'workers_ai', 'ambiguous', '2026-11', interval '10 days', 7),
    (8, 'b', 'b1110000-0000-4000-8000-000000000021', 'compose', 'local_box', 'settled', '2026-12', interval '1 hour', 8),
    (9, 'b', 'b1110000-0000-4000-8000-000000000021', 'verify', 'workers_ai', 'settled', '2026-12', interval '1 hour', 25)
  ) as b(n, t, run, task, provider, state, month, ago, used);

-- The run audit (T-313). A's attempts in the last day: 2 answered, 1 timeout, 1 skipped_circuit; one
-- more timeout ten days ago. A's commits: one answered, one budget refusal an hour ago and one ten days
-- ago, one permission refusal an hour ago. B: one answered attempt and its commit.
insert into public.run_audit_attempts (organisation_id, run_id, attempt_id, provider_key, chain_position,
                                       capability_tier, outcome, model, matrix_revision, reserved_input_units,
                                       reserved_output_units, recorded_at, created_at)
select (a.t || '1110000-0000-4000-8000-000000000001')::uuid, a.run::uuid, 'opsleak-attempt-' || a.n, a.provider,
       a.pos, 'medium', a.outcome, 'opsleak-model', 'opsleak-rev', 0, 0, now() - a.ago, now() - a.ago
  from (values
    (1, 'a', 'a1110000-0000-4000-8000-000000000021', 'local_box', 0, 'timeout', interval '1 hour'),
    (2, 'a', 'a1110000-0000-4000-8000-000000000021', 'workers_ai', 1, 'answered', interval '1 hour'),
    (3, 'a', 'a1110000-0000-4000-8000-000000000022', 'local_box', 0, 'skipped_circuit', interval '1 hour'),
    (4, 'a', 'a1110000-0000-4000-8000-000000000022', 'workers_ai', 1, 'answered', interval '1 hour'),
    (5, 'a', 'a1110000-0000-4000-8000-000000000024', 'local_box', 0, 'timeout', interval '10 days'),
    (6, 'b', 'b1110000-0000-4000-8000-000000000021', 'local_box', 0, 'answered', interval '1 hour')
  ) as a(n, t, run, provider, pos, outcome, ago);
insert into public.run_audit_commits (organisation_id, run_id, expert_key, expert_versions, corpus_generations,
                                      policy_revision_started, policy_revision_delivered, data_class,
                                      answer_status, answer_fingerprint, attempt_count, refusal_marker, committed_at)
select (c.t || '1110000-0000-4000-8000-000000000001')::uuid, c.run::uuid, 'gpr-expert', array['opsleak-version'],
       array[1], 1, 1, 'public', c.status, 'opsleak-fingerprint-' || c.n, c.attempts, c.marker, now() - c.ago
  from (values
    (1, 'a', 'a1110000-0000-4000-8000-000000000021', 'answered', 2, null::text, interval '1 hour'),
    (2, 'a', 'a1110000-0000-4000-8000-000000000022', 'refused', 2, 'budget_exhausted', interval '1 hour'),
    (3, 'a', 'a1110000-0000-4000-8000-000000000023', 'refused', 0, 'permission_denied', interval '1 hour'),
    (4, 'a', 'a1110000-0000-4000-8000-000000000024', 'refused', 1, 'budget_exhausted', interval '10 days'),
    (5, 'b', 'b1110000-0000-4000-8000-000000000021', 'answered', 1, null, interval '1 hour')
  ) as c(n, t, run, status, attempts, marker, ago);

insert into public.model_providers (provider_key, capability_tier, cost_rank, max_cleared_class, clearance_revision) values
  ('local_box', 'medium', 1, 'client_confidential', 1),
  ('workers_ai', 'large', 2, 'internal', 1);
insert into public.provider_health (provider_key, checked_at, status, observed_by) values
  ('workers_ai', now() - interval '10 days', 'healthy', 'scheduled'),
  ('workers_ai', now() - interval '180 seconds', 'healthy', 'scheduled'),
  ('workers_ai', now() - interval '120 seconds', 'down', 'scheduled'),
  ('workers_ai', now() - interval '60 seconds', 'healthy', 'scheduled'),
  ('local_box', now() - interval '900 seconds', 'healthy', 'scheduled'),
  ('local_box', now() - interval '300 seconds', 'unreachable', 'scheduled');

-- Evals: one run on a registered chain, one whose reviewer-supplied chain holds prose, one failed run.
insert into public.eval_cases (id, organisation_id, case_key, expert_key, origin, case_type, question, data_class,
                               created_by, drafted_by, drafted_on) values
  ('a1110000-0000-4000-8000-000000000031', 'a1110000-0000-4000-8000-000000000001', 'OPS-1', 'gpr-expert', 'agent_drafted', 'answerable', 'Opsleak question one?', 'internal', '00000000-0000-4000-8000-0000000000a1', 'ops', '2026-12-01'),
  ('a1110000-0000-4000-8000-000000000032', 'a1110000-0000-4000-8000-000000000001', 'OPS-2', 'gpr-expert', 'agent_drafted', 'answerable', 'Opsleak question two?', 'internal', '00000000-0000-4000-8000-0000000000a1', 'ops', '2026-12-01');
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, chain_config, corpus_generation, status) values
  ('a1110000-0000-4000-8000-000000000041', 'a1110000-0000-4000-8000-000000000001', 'gpr-expert', '1', '{"compose": ["local_box"]}', 'g1', 'completed'),
  ('a1110000-0000-4000-8000-000000000042', 'a1110000-0000-4000-8000-000000000001', 'gpr-expert', '1', '{"compose": ["local_box", "opsleak typed by a reviewer"]}', 'g1', 'completed'),
  ('a1110000-0000-4000-8000-000000000043', 'a1110000-0000-4000-8000-000000000001', 'gpr-expert', '1', '{"compose": ["local_box"]}', 'g1', 'failed');
insert into public.eval_results (organisation_id, run_id, case_id, score, failure_class, evidence) values
  ('a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-000000000041', 'a1110000-0000-4000-8000-000000000031', 1, null, '["opsleak"]'),
  ('a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-000000000041', 'a1110000-0000-4000-8000-000000000032', 0.5, 'opsleak_class', '[]'),
  ('a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-000000000042', 'a1110000-0000-4000-8000-000000000031', 0, null, '[]'),
  ('a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-000000000043', 'a1110000-0000-4000-8000-000000000031', 0, 'opsleak_class', '[]');

insert into toi_control.lifecycle_switches (scope_kind, scope_key, state, reason, actor_role, requested_by, flipped_at) values
  ('provider', 'workers_ai', 'off', 'Opsleak reason', 'opsleak_login', 'Opsleak Person', now() - interval '3600 seconds'),
  ('expert', 'ops-expert', 'on', 'Opsleak reason', 'opsleak_login', 'Opsleak Person', now() - interval '60 seconds');

-- One tenant's rows of a per-tenant object, read as the reader role: the values of each row in column
-- order without organisation_id, `-` for null, rows separated by `; `.
create function pg_temp.rows_of(p_call text, p_tenant text) returns text
language sql as $fn$
  select pg_temp.read_as('toi_ops_metrics', format(
    'select string_agg(line, %L order by line) from (select array_to_string(array('
    || 'select coalesce(e.value, %L) from json_each_text(row_to_json(x)) with ordinality as e(key, value, n) '
    || 'where e.key <> %L order by e.n), %L) as line from %s x where x.organisation_id = %L) s',
    '; ', '-', 'organisation_id', ' ', p_call, p_tenant || '1110000-0000-4000-8000-000000000001'));
$fn$;

-- ---------------------------------------------------------------- 18-34 ingestion, index, review, outbox
-- A null age means the source was read and nothing is waiting. It is never reported as an age of 0.
select is(pg_temp.rows_of('ops_metrics.ingestion_queue_depth', 'a'),
  'extract cloud_worker 1; extract local_box 2; index cloud_worker 1',
  '18 queue depth counts queued, leased and running jobs by stage and executor');
select is(pg_temp.rows_of('ops_metrics.ingestion_queue_depth', 'b'), 'extract local_box 1',
  '19 the other tenant''s queue is its own row: no row mixes two tenants');
select is(pg_temp.rows_of('(select organisation_id, stage, round(oldest_wait_seconds) as s from ops_metrics.ingestion_queue_oldest_age)', 'a'),
  'extract 600; index -',
  '20 oldest wait reads queued jobs only, and a stage with none waiting is null, not 0');
select is(pg_temp.rows_of('ops_metrics.ingestion_lease_expired_count', 'a'), 'extract 1; index 0',
  '21 an expired lease is counted, and a stage with only a live lease is a real 0');
select is(pg_temp.rows_of('(select organisation_id, stage, dead_letter_count, round(oldest_dead_letter_seconds) as s from ops_metrics.ingestion_failed_not_replayed)', 'a'),
  'extract 1 1200; index 0 -',
  '22 a dead letter is failed + retries_exhausted (#99), with the age of the oldest');
select is(pg_temp.rows_of('ops_metrics.ingestion_failed_other', 'a'), 'extract 1; index 0',
  '23 any other failure is counted apart, and its free-text last_error stays out of the row');
select is(pg_temp.rows_of('ops_metrics.ingestion_attempt_pressure()', 'a'), 'extract 2 5; index 0 1',
  '24 attempt pressure counts waiting jobs at job_api.max_attempts() - 1 or more, and shows the highest');
select is(pg_temp.rows_of('ops_metrics.reconciler_findings()', 'a'),
  'missing_job - 3; recent_failure extract 2; stuck_job extract 1',
  '25 the reconciler''s three findings are counted by finding and stage');
select is(pg_temp.rows_of('(select organisation_id, round(oldest_extract_seconds) as s, waiting_count from ops_metrics.extract_stage_age_local_box)', 'a'),
  '900 2', '26 local-box extract age covers queued and leased jobs on the box only');
select is(pg_temp.rows_of('(select organisation_id, round(oldest_extract_seconds) as s, waiting_count from ops_metrics.extract_stage_age_cloud_worker)', 'a'),
  '50 1', '27 Worker extract age is a separate number, and failed jobs are not waiting');
select is(pg_temp.rows_of('ops_metrics.extract_stage_age_cloud_worker', 'b'), '(null)',
  '28 a tenant that never used the cloud Worker has no row rather than a 0');
select is(pg_temp.rows_of('(select organisation_id, generation, round(build_age_seconds) as s from ops_metrics.index_generation_publish_lag)', 'a'),
  '1 -; 2 5000', '29 build age covers the building generation only');
select is(pg_temp.rows_of('ops_metrics.published_generation_pinned', 'a'), 'corpus 1 1; spare - 0',
  '30 the pinned generation is the active one; an index with none active shows a count of 0');
select is(pg_temp.rows_of('ops_metrics.quarantined_sources_count', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.quarantined_sources_count', 'b'), '1 / 0',
  '31 quarantined versions are counted per tenant, and B''s 0 is a real 0');
select is(pg_temp.rows_of('(select organisation_id, right(collection_id::text, 2) as c, round(oldest_pending_seconds) as s, pending_count from ops_metrics.review_backlog_age)', 'a'),
  '02 300 2', '32 review backlog is the oldest awaiting_review version and the count, per collection');
select is(pg_temp.rows_of('ops_metrics.outbox_unprocessed_depth', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.outbox_unprocessed_depth', 'b'),
  'ingestion_job 2 / (null)', '33 only events the dispatcher takes are counted: open upload captures and publish events ask for no job, and a tenant with nothing else has no row');
select is(pg_temp.rows_of('(select organisation_id, round(oldest_event_seconds) as s from ops_metrics.outbox_oldest_lag)', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.outbox_oldest_lag', 'b'),
  '400 / (null)', '34 outbox lag is the oldest event that waits for the dispatcher, not an older record');

-- ---------------------------------------------------------------- 35-48 runs, budget, providers, evals, switches
select is(pg_temp.rows_of('(select organisation_id, expert_key, round(p95_seconds::numeric, 1) as s, run_count from ops_metrics.interactive_latency_p95(interval ''1 day''))', 'a'),
  'gpr-expert 3.9 2', '35 p95 over finished runs started in the window; the running one is left out');
select is(pg_temp.rows_of('(select organisation_id, expert_key, round(p95_seconds::numeric, 1) as s, run_count from ops_metrics.interactive_latency_p95(interval ''30 days''))', 'a'),
  'gpr-expert 90.4 3', '36 the caller''s window decides what is read; no window is built in');
select is(pg_temp.rows_of('ops_metrics.budget_reservation_failure(interval ''1 day'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.budget_reservation_failure(interval ''30 days'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.budget_reservation_failure(interval ''1 day'')', 'b'),
  '1 / 2 / 0', '37 ambiguous reservations inside the window are counted per tenant');
select is(pg_temp.rows_of('(select organisation_id, round(units_per_answer, 2) as u, answered_count from ops_metrics.cost_per_answered_question)', 'a') || ' / '
          || pg_temp.rows_of('(select organisation_id, round(units_per_answer, 2) as u, answered_count from ops_metrics.cost_per_answered_question)', 'b'),
  '50.00 2 / 33.00 1', '38 settled units over answered runs: the refused run and the ambiguous units are left out');
select is(pg_temp.rows_of('(select organisation_id, round(paid_share_ratio, 3) as s, run_count from ops_metrics.paid_tier_share(array[''workers_ai'']))', 'a') || ' / '
          || pg_temp.rows_of('(select organisation_id, round(paid_share_ratio, 3) as s, run_count from ops_metrics.paid_tier_share(array[''workers_ai'']))', 'b'),
  '0.333 3 / 0.000 1', '39 paid share counts settled compose runs on the keys the caller names as paid');
select is(pg_temp.read_as('toi_ops_metrics',
  $$ select string_agg(period || ' ' || round(burn_ratio, 3) || ' ' || allowance_basis, '; ' order by period)
       from ops_metrics.free_allowance_burn('workers_ai', 1000) $$),
  '2026-11 0.007 1000; 2026-12 0.100 1000',
  '40 allowance burn sums both tenants'' settled and ambiguous units per month over the caller''s allowance');
select is(pg_temp.read_as('toi_ops_metrics',
  $$ select string_agg(provider_key || ' ' || round(availability_ratio, 3) || ' ' || check_count, '; ' order by provider_key)
       from ops_metrics.provider_availability(interval '1 day') $$),
  'local_box 0.500 2; workers_ai 0.667 3', '41 availability is healthy checks over all checks in the window');
select is(pg_temp.read_as('toi_ops_metrics', 'select round(offline_seconds)::text from ops_metrics.local_box_uptime'),
  '900', '42 a box whose newest check is not healthy is offline since its last healthy check');
insert into public.provider_health (provider_key, checked_at, status, observed_by)
  values ('local_box', now() - interval '5 seconds', 'healthy', 'scheduled');
select is(pg_temp.read_as('toi_ops_metrics', 'select round(offline_seconds)::text from ops_metrics.local_box_uptime'),
  '0', '43 a box whose newest check is healthy reads 0');
delete from public.provider_health where provider_key = 'local_box' and status = 'healthy';
select is(pg_temp.read_as('toi_ops_metrics', 'select count(*) || '' '' || count(offline_seconds) from ops_metrics.local_box_uptime'),
  '1 0', '44 a box that was never healthy has an unknown offline age, which is null and not 0');
select is(pg_temp.rows_of('(select organisation_id, right(eval_run_id::text, 2) as r, compose_chain::text as c, round(mean_score, 2) as m, case_count from ops_metrics.eval_score_by_tier)', 'a'),
  '41 ["local_box"] 0.75 2; 42 - 0.00 1',
  '45 eval score per completed run; a chain entry outside the provider registry is withheld, not shown');
select is(pg_temp.rows_of('(select organisation_id, expert_key, round(mean_score, 2) as m, failed_case_count, case_count from ops_metrics.expert_usefulness)', 'a'),
  'gpr-expert 0.50 1 3', '46 expert usefulness averages completed eval runs only');
select is(pg_temp.read_as('toi_ops_metrics',
  $$ select string_agg(scope_kind || ' ' || scope_key || ' ' || state || ' ' || round(state_age_seconds), '; ' order by scope_kind)
       from ops_metrics.switch_state_age where scope_key in ('workers_ai', 'ops-expert') $$),
  'expert ops-expert on 60; provider workers_ai off 3600', '47 each switch shows its state and how long it has held it');
select is(
  (select string_agg(pg_temp.read_as('toi_ops_metrics', 'select count(*)::text from ops_metrics.' || c), ' ')
     from unnest(array[
       'interactive_latency_p95(null)', 'interactive_latency_p95(interval ''0'')',
       'budget_reservation_failure(null)', 'provider_availability(null)',
       'free_allowance_burn(null, 1000)', 'free_allowance_burn(''workers_ai'', null)',
       'free_allowance_burn(''workers_ai'', 0)', 'paid_tier_share(null)', 'paid_tier_share(array[null]::text[])',
       'fallback_rate(null)', 'budget_refused_runs(interval ''0'')', 'authz_anomaly_count(null)',
       'misconfigured_call_count(null)', 'misconfigured_call_count(interval ''0'')']) as c),
  '22023 22023 22023 22023 22023 22023 22023 22023 22023 22023 22023 22023 22023 22023',
  '48 a missing owner-set value is refused, never read as an empty or zero answer');

-- ---------------------------------------------------------------- 49-52 content
select is_empty($$
  select o.name || '.' || o.field
    from (select c.relname::text as name, a.attname::text as field
            from pg_class c
            join pg_attribute a on a.attrelid = c.oid and a.attnum > 0
           where c.relnamespace = 'ops_metrics'::regnamespace
          union all
          select p.proname::text, f.field
            from pg_proc p
           cross join lateral unnest(p.proargnames) as f(field)
           where p.pronamespace = 'ops_metrics'::regnamespace) o
   where o.field ~* '(prompt|_text|body|question|query|url|object|hash|token|provider_(name|slug|display|label)|model|email|address|phone|user|requested_by|reason|last_error|display_name|title)'
$$, '49 no output column has the shape of content, a credential, a person or a provider''s display name');
-- The whole output of all 30 objects, as the reader sees it.
create temporary table t_dump on commit drop as
  select name, pg_temp.read_as('toi_ops_metrics', 'select string_agg(row_to_json(x)::text, '' '') from ' || call || ' x') as body
    from t_object;
select is((select string_agg(name, ' ' order by name) from t_dump where body ~* 'opsleak|@'), null,
  '50 no row of any object carries the marker planted in names, text, questions, errors, reasons, tokens and audit ids');
select is((select count(*)::int from t_dump where length(body) > 20), 30,
  '51 all 30 objects returned rows for 50 to search, so 50 is not vacuous');
select is(
  (select string_agg(r || '=' || has_table_privilege(r, rel, 'SELECT')::text, ' ' order by rel, r)
     from unnest(array['anon', 'authenticated', 'service_role']) as r
    cross join unnest(array['public.budget_reservations', 'job_api.reconciler_findings']) as rel),
  'anon=false authenticated=false service_role=false anon=false authenticated=false service_role=false',
  '52 the sources closed to request roles before this migration are still closed');

-- ---------------------------------------------------------------- 53-55 swept chat runs (#562, T-104)
-- A run closed by chat_maintenance.close_stale_chat_runs() is `unavailable` with a null answer_status.
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key,
                               status, data_class, policy_revision, started_at) values
  ('a1110000-0000-4000-8000-000000000025', 'a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-000000000020',
   '00000000-0000-4000-8000-0000000000a1', 'ops-swept', 'gpr-expert', 'running', 'public', 1, now() - interval '2 hours');
select is(chat_maintenance.close_stale_chat_runs(), 1,
  '53 the sweep closes the 2-hour-old run, so 54 reads a swept run and not a running one');
select is(pg_temp.rows_of('(select organisation_id, expert_key, round(p95_seconds::numeric, 1) as s, run_count from ops_metrics.interactive_latency_p95(interval ''1 day''))', 'a'),
  'gpr-expert 3.9 2', '54 a swept run does not change the latency metric: the reading is 35''s');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key,
                               status, data_class, policy_revision, answer_json, answer_status, started_at, completed_at) values
  ('a1110000-0000-4000-8000-000000000026', 'a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-000000000020',
   '00000000-0000-4000-8000-0000000000a1', 'ops-unavailable', 'gpr-expert', 'unavailable', 'public', 1,
   '{"text": "Synthetic"}', 'unavailable', now() - interval '1 hour', now() - interval '1 hour' + interval '3 seconds');
select is(pg_temp.rows_of('(select organisation_id, expert_key, round(p95_seconds::numeric, 1) as s, run_count from ops_metrics.interactive_latency_p95(interval ''1 day''))', 'a'),
  'gpr-expert 3.9 3', '55 a delivered `unavailable` answer is still counted: only swept runs are left out');

-- ---------------------------------------------------------------- 56-60 the run audit (T-313's store)
select is(pg_temp.rows_of('(select organisation_id, outcome, round(outcome_ratio, 3) as r, outcome_count, attempt_count from ops_metrics.fallback_rate(interval ''1 day''))', 'a'),
  'answered 0.500 2 4; skipped_circuit 0.250 1 4; timeout 0.250 1 4',
  '56 each attempt outcome in the window is a share of the tenant''s attempts: the fallback rate is every row but answered');
select is(pg_temp.rows_of('(select organisation_id, outcome, round(outcome_ratio, 3) as r, outcome_count, attempt_count from ops_metrics.fallback_rate(interval ''30 days''))', 'a') || ' / '
          || pg_temp.rows_of('(select organisation_id, outcome, round(outcome_ratio, 3) as r, outcome_count, attempt_count from ops_metrics.fallback_rate(interval ''1 day''))', 'b'),
  'answered 0.400 2 5; skipped_circuit 0.200 1 5; timeout 0.400 2 5 / answered 1.000 1 1',
  '57 the caller''s window decides what is read, and a tenant that never fell back reads answered at 1, a real 0');
select is(pg_temp.rows_of('ops_metrics.fallback_rate(interval ''30 minutes'')', 'a'), '(null)',
  '58 a tenant with no attempt in the window has no row rather than a 0');
select is(pg_temp.rows_of('ops_metrics.budget_refused_runs(interval ''1 day'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.budget_refused_runs(interval ''30 days'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.budget_refused_runs(interval ''1 day'')', 'b'),
  '1 / 2 / 0', '59 budget refusals committed inside the window are counted per tenant, and B''s 0 is a real 0');
select is(pg_temp.rows_of('ops_metrics.authz_anomaly_count(interval ''1 day'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.authz_anomaly_count(interval ''30 minutes'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.authz_anomaly_count(interval ''1 day'')', 'b'),
  'permission_denied 1 / permission_denied 0 / permission_denied 0',
  '60 permission refusals are counted inside the window: a budget refusal is not an authorization anomaly');
-- A partial answer whose verifier was refused for budget, two days ago (#922).
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key,
                               status, data_class, policy_revision, answer_json, started_at, completed_at) values
  ('a1110000-0000-4000-8000-0000000000f9', 'a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-000000000020',
   '00000000-0000-4000-8000-0000000000a1', 'ops-partial-budget', 'gpr-expert', 'partial', 'public', 1,
   '{"text": "Opsleak answer text"}', now() - interval '2 days', now() - interval '2 days');
insert into public.run_audit_commits (organisation_id, run_id, expert_key, expert_versions, corpus_generations,
                                      policy_revision_started, policy_revision_delivered, data_class,
                                      answer_status, answer_fingerprint, attempt_count, refusal_marker, committed_at) values
  ('a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-0000000000f9', 'gpr-expert', array['opsleak-version'],
   array[1], 1, 1, 'public', 'partial', 'opsleak-fingerprint-6', 1, 'budget_exhausted', now() - interval '2 days');
select is(pg_temp.rows_of('ops_metrics.budget_refused_runs(interval ''3 days'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.budget_refused_runs(interval ''1 day'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.budget_refused_runs(interval ''3 days'')', 'b'),
  '2 / 1 / 0', '61 a partial run refused budget is counted once, only for its own tenant and only inside the window');

-- ---------------------------------------------------------------- 62-64 a call built wrong (#636)
select is(pg_temp.rows_of('ops_metrics.misconfigured_call_count(interval ''1 day'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.misconfigured_call_count(interval ''1 day'')', 'b'),
  '0 / 0', '62 a timeout or a skipped provider is not a misconfigured call: both tenants read a real 0');
-- Through the writer chat uses, on the run that is still open.
select lives_ok($$
  select run_audit.append_attempt_v1('a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-000000000026',
    'opsleak-misconfigured', 'local_box', 0, 'medium', 'invalid_request', 'opsleak-model', 'opsleak-rev', 0, 0, 'released', now())
$$, '63 the run audit records a request a provider refused as malformed under its own outcome');
-- And an older one, so that 64 fails if the window is dropped: the alert would then never clear.
insert into public.run_audit_attempts (organisation_id, run_id, attempt_id, provider_key, chain_position,
                                       capability_tier, outcome, model, matrix_revision, reserved_input_units,
                                       reserved_output_units, recorded_at, created_at) values
  ('a1110000-0000-4000-8000-000000000001', 'a1110000-0000-4000-8000-000000000024', 'opsleak-misconfigured-old',
   'local_box', 1, 'medium', 'invalid_request', 'opsleak-model', 'opsleak-rev', 0, 0,
   now() - interval '10 days', now() - interval '10 days');
select is(pg_temp.rows_of('ops_metrics.misconfigured_call_count(interval ''1 day'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.misconfigured_call_count(interval ''30 days'')', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.misconfigured_call_count(interval ''1 day'')', 'b'),
  '1 / 2 / 0', '64 one such attempt is counted, for its own tenant only and only inside the window');

-- ---------------------------------------------------------------- 65-67 a drained outbox (#898)
update public.outbox_events set processed_at = now()
 where organisation_id = 'a1110000-0000-4000-8000-000000000001'
   and event_type = 'knowledge.ingestion_job.extract_succeeded';
select is(pg_temp.rows_of('ops_metrics.outbox_unprocessed_depth', 'a') || ' / '
          || pg_temp.rows_of('(select organisation_id, round(oldest_event_seconds) as s from ops_metrics.outbox_oldest_lag)', 'a'),
  'ingestion_job 1 / 40', '65 a processed event leaves both metrics, and the next oldest one sets the lag');
update public.outbox_events set processed_at = now()
 where organisation_id = 'a1110000-0000-4000-8000-000000000001'
   and event_type = 'knowledge.ingestion_job.index_succeeded';
select is(pg_temp.rows_of('ops_metrics.outbox_unprocessed_depth', 'a') || ' / '
          || pg_temp.rows_of('ops_metrics.outbox_oldest_lag', 'a'),
  'ingestion_job 0 / -', '66 a drained outbox reads a real 0 and no age, whatever records are still open');
-- The dispatcher and the metrics read one list. An event type added to it must reach both.
select is(
  (select count(*)::int from unnest(array[
     pg_get_functiondef('job_api.dispatch_outbox_v1(text, integer)'::regprocedure),
     pg_get_viewdef('ops_metrics.outbox_unprocessed_depth'::regclass),
     pg_get_viewdef('ops_metrics.outbox_oldest_lag'::regclass)]) as d(body)
    where position('job_api.dispatched_events' in body) > 0
      and position('_succeeded' in body) = 0), 3,
  '67 the dispatcher and both metrics take the event types from job_api.dispatched_events and name none themselves');

-- ---------------------------------------------------------------- 68-71 documents the budget refuses (#819)
select is(pg_temp.rows_of('ops_metrics.embedding_budget_wait', 'a'), '0 -',
  '68 with no refusal the count is a real 0 and there is no age');
insert into public.ingestion_jobs (organisation_id, source_version_id, stage, executor, status, data_class,
                                   parser_generation, index_generation, attempt, lease_token, lease_expires_at,
                                   last_error, budget_refused_since, updated_at)
select (j.t || '1110000-0000-4000-8000-000000000001')::uuid, j.v::uuid, 'index', 'cloud_worker', j.status, 'public',
       j.gen, 1, 1, 'opsleak-lease-token', now() + interval '1 hour', j.err, now() - make_interval(secs => j.since), now()
  from (values
    ('a', 'a1110000-0000-4000-8000-000000000014', 'queued', 'w1', 'embedding_budget_refused', 90000),
    ('a', 'a1110000-0000-4000-8000-000000000014', 'leased', 'w2', 'embedding_budget_refused', 700),
    ('a', 'a1110000-0000-4000-8000-000000000014', 'queued', 'w3', 'embedding_route_unavailable', 200000),
    ('a', 'a1110000-0000-4000-8000-000000000014', 'succeeded', 'w4', 'embedding_budget_refused', 300000),
    ('b', 'b1110000-0000-4000-8000-000000000011', 'queued', 'w1', 'embedding_budget_refused', 60)
  ) as j(t, v, status, gen, err, since);
create function pg_temp.budget_wait(p_tenant text) returns text language sql as $fn$
  select pg_temp.rows_of('(select organisation_id, waiting_count, round(oldest_wait_seconds) as s from ops_metrics.embedding_budget_wait)', p_tenant);
$fn$;
select is(pg_temp.budget_wait('a'), '2 90000',
  '69 only waiting jobs with the budget reason count, and the age is from the first refusal, not the last try');
select is(pg_temp.budget_wait('b'), '1 60', '70 the other tenant has its own row');
update public.ingestion_jobs set status = 'succeeded', lease_token = null, lease_expires_at = null
 where organisation_id = 'a1110000-0000-4000-8000-000000000001' and last_error = 'embedding_budget_refused';
select is(pg_temp.budget_wait('a'), '0 -', '71 once they are indexed the wait is gone');

-- ---------------------------------------------------------------- 72-74 a client_confidential corpus
-- The tenants above hold public and internal rows. Tenant C holds client_confidential ones only, with the marker
-- in every field that can carry a client's words.
insert into public.organisations (id, slug, display_name, status) values
  ('c1110000-0000-4000-8000-000000000001', 'ops-c', 'Opsleak Tenant C', 'active');
insert into public.projects (id, organisation_id, key, name, visibility) values
  ('c1110000-0000-4000-8000-000000000005', 'c1110000-0000-4000-8000-000000000001', 'ops-c', 'Opsleak project', 'project');
insert into public.knowledge_collections (id, organisation_id, project_id, key, service_key, name, data_class) values
  ('c1110000-0000-4000-8000-000000000002', 'c1110000-0000-4000-8000-000000000001', 'c1110000-0000-4000-8000-000000000005',
   'ops-c', 'gpr', 'Opsleak collection C', 'client_confidential');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id) values
  ('c1110000-0000-4000-8000-000000000003', 'c1110000-0000-4000-8000-000000000001', 'c1110000-0000-4000-8000-000000000002', 'upload', 'opsleak-c');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, body_text, updated_at)
select ('c1110000-0000-4000-8000-00000000001' || n)::uuid, 'c1110000-0000-4000-8000-000000000001', 'c1110000-0000-4000-8000-000000000003',
       'c1110000-0000-4000-8000-000000000002', n, '00000000-0000-4000-8000-0000000000a1', 'client_confidential',
       md5('c' || n) || md5('cx' || n), 'knowledge/opsleak/c/v' || n || '.pdf',
       case n when 1 then 'awaiting_review' else 'quarantined' end, 'Opsleak confidential text.', now() - interval '100 seconds'
  from generate_series(1, 2) n;
insert into public.ingestion_jobs (organisation_id, source_version_id, stage, executor, status, data_class,
                                   parser_generation, index_generation, attempt, last_error, updated_at) values
  ('c1110000-0000-4000-8000-000000000001', 'c1110000-0000-4000-8000-000000000011', 'extract', 'local_box', 'failed', 'client_confidential', 'g1', 1, 1, 'Opsleak: page four would not parse', now()),
  ('c1110000-0000-4000-8000-000000000001', 'c1110000-0000-4000-8000-000000000011', 'extract', 'local_box', 'queued', 'client_confidential', 'g2', 1, 1, null, now());
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('c1110000-0000-4000-8000-000000000020', 'c1110000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'gpr-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key, status,
                               data_class, policy_revision, answer_json, started_at, completed_at) values
  ('c1110000-0000-4000-8000-000000000021', 'c1110000-0000-4000-8000-000000000001', 'c1110000-0000-4000-8000-000000000020',
   '00000000-0000-4000-8000-0000000000a1', 'ops-c', 'gpr-expert', 'answered', 'client_confidential', 1,
   '{"text": "Opsleak confidential answer"}', now() - interval '1 hour', now() - interval '1 hour' + interval '3 seconds');

create temporary table t_dump_c on commit drop as
  select name, pg_temp.read_as('toi_ops_metrics', 'select string_agg(row_to_json(x)::text, '' '') from ' || call || ' x') as body
    from t_object;
select is(pg_temp.rows_of('ops_metrics.ingestion_queue_depth', 'c') || ' / '
          || pg_temp.rows_of('ops_metrics.ingestion_failed_other', 'c') || ' / '
          || pg_temp.rows_of('ops_metrics.quarantined_sources_count', 'c') || ' / '
          || pg_temp.rows_of('(select organisation_id, pending_count from ops_metrics.review_backlog_age)', 'c') || ' / '
          || pg_temp.rows_of('(select organisation_id, expert_key, p95_seconds, run_count from ops_metrics.interactive_latency_p95(interval ''1 day''))', 'c'),
  'extract local_box 1 / extract 1 / 1 / 1 / gpr-expert 3 1',
  '72 confidential documents, jobs and answers are counted like any other');
select is((select string_agg(name, ' ' order by name) from t_dump_c where body ~* 'opsleak|@'), null,
  '73 and no row of any object carries a word of them');
select ok((select count(*) from t_dump_c where body like '%c1110000-0000-4000-8000-000000000001%') >= 5
          and (select count(*) from t_dump_c where length(body) > 20) = 30,
  '74 the rows that 73 searched include the confidential tenant''s, and every object was read');

select * from finish();
rollback;
