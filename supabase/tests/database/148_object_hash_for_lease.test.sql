-- T-212, #613: job_api.object_ref_for_lease_v2 and the abort reason content_hash_mismatch
-- (supabase/migrations/20261224230000_object_hash_for_lease.sql).
-- Every refusal is asked of v1 and v2 with the same arguments, so v2 cannot refuse less than v1 does.
-- Synthetic fixtures only.

begin;
create extension if not exists pgtap with schema extensions;

select plan(24);

create function pg_temp.syn_hash(p_seed text) returns text
language sql immutable as $fn$
  select md5('t212-object-hash-' || p_seed) || md5('t212-object-hash-' || p_seed || '-tail');
$fn$;

insert into job_api.worker_credentials (label, token_hash, executor, organisations, revoked_at) values
  ('syn-t212-hash-c1', pg_temp.syn_hash('c1'), 'cloud_worker',
   array['11111111-1111-4111-8111-111111111111']::uuid[], null),
  ('syn-t212-hash-box1', pg_temp.syn_hash('box1'), 'local_box',
   array['11111111-1111-4111-8111-111111111111']::uuid[], null),
  ('syn-t212-hash-c2', pg_temp.syn_hash('c2'), 'cloud_worker',
   array['22222222-2222-4222-8222-222222222222']::uuid[], null);

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000014801', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'syn-t212-hash-s14801',
   '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation, body_text
) values (
  '71000000-0000-4000-8000-000000014801', '11111111-1111-4111-8111-111111111111',
  '61000000-0000-4000-8000-000000014801', '51000000-0000-4000-8000-000000000001', 1,
  '00000000-0000-4000-8000-0000000000a1', 'internal', pg_temp.syn_hash('file'),
  'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000014801/v1.pdf',
  'extracting', 'v1', null
);
insert into public.ingestion_jobs (
  id, organisation_id, source_version_id, stage, executor, status, data_class,
  parser_generation, index_generation, attempt, lease_fence, lease_token, lease_expires_at
) values (
  '95000000-0000-4000-8000-000000014801', '11111111-1111-4111-8111-111111111111',
  '71000000-0000-4000-8000-000000014801', 'extract', 'cloud_worker', 'leased', 'internal',
  'v1', 1, 1, 7, 'syn-hash-lease-14801', now() + interval '5 minutes'
);

-- Both versions' whole answer for one set of arguments.
create function pg_temp.ask(p_hash text, p_token text, p_fence bigint) returns text
language sql as $fn$
  select 'v1 ' || (select row(o.*)::text from job_api.object_ref_for_lease_v1(
           p_hash, '95000000-0000-4000-8000-000000014801', p_token, p_fence) o)
      || ' v2 ' || (select row(o.*)::text from job_api.object_ref_for_lease_v2(
           p_hash, '95000000-0000-4000-8000-000000014801', p_token, p_fence) o);
$fn$;
create function pg_temp.ask_live() returns text
language sql as $fn$ select pg_temp.ask(pg_temp.syn_hash('c1'), 'syn-hash-lease-14801', 7); $fn$;
-- The live lease's answer after a change that is then undone. A SAVEPOINT around a test would undo
-- pgTAP's own count as well.
create function pg_temp.ask_live_after(p_change text) returns text
language plpgsql as $fn$
declare
  v_answer text;
begin
  begin
    execute p_change;
    v_answer := pg_temp.ask_live();
    raise exception 'undo' using errcode = 'P0U13';
  exception when sqlstate 'P0U13' then
    return v_answer;
  end;
end;
$fn$;

-- ── who may call it, and as what ───────────────────────────────────────────────────────────────
select ok(
  has_function_privilege('toi_job_api', 'job_api.object_ref_for_lease_v2(text,uuid,text,bigint)', 'execute'),
  '1 toi_job_api holds EXECUTE on v2');
select is(
  (select count(*)::int from unnest(array['anon', 'authenticated', 'service_role']) r
    where has_function_privilege(r, 'job_api.object_ref_for_lease_v2(text,uuid,text,bigint)', 'execute')),
  0, '2 no request role holds EXECUTE on v2');
select is(
  (select row(p.proowner, p.prosecdef, p.proconfig, p.provolatile, p.proacl::text)::text from pg_proc p
    where p.oid = 'job_api.object_ref_for_lease_v2(text,uuid,text,bigint)'::regprocedure),
  (select row(p.proowner, p.prosecdef, p.proconfig, p.provolatile, p.proacl::text)::text from pg_proc p
    where p.oid = 'job_api.object_ref_for_lease_v1(text,uuid,text,bigint)'::regprocedure),
  '3 v2 has v1''s owner, security definer, search_path, volatility and grants');

-- ── the hash follows the lease ─────────────────────────────────────────────────────────────────
select results_eq(
  $$ select o_found, o_object_ref, o_data_class, o_executor, o_content_hash
       from job_api.object_ref_for_lease_v2(pg_temp.syn_hash('c1'),
            '95000000-0000-4000-8000-000000014801', 'syn-hash-lease-14801', 7) $$,
  $$ select true, v.object_ref, 'internal'::text, 'cloud_worker'::text, v.content_hash
       from public.source_versions v where v.id = '71000000-0000-4000-8000-000000014801' $$,
  '4 a live lease reads the recorded hash of its own version, with the key');
select ok(
  (select o_found from job_api.object_ref_for_lease_v1(pg_temp.syn_hash('c1'),
     '95000000-0000-4000-8000-000000014801', 'syn-hash-lease-14801', 7)),
  '5 v1 still answers the same lease, for workers not deployed yet');

select is(pg_temp.ask(pg_temp.syn_hash('c2'), 'syn-hash-lease-14801', 7), 'v1 (f,,,) v2 (f,,,,)',
  '6 another tenant''s credential gets no hash');
select is(pg_temp.ask(pg_temp.syn_hash('c1'), 'syn-hash-lease-14801', 6), 'v1 (f,,,) v2 (f,,,,)',
  '7 a stale fence gets no hash');
select is(pg_temp.ask(pg_temp.syn_hash('c1'), 'syn-other-lease', 7), 'v1 (f,,,) v2 (f,,,,)',
  '8 a wrong lease token gets no hash');
select is(pg_temp.ask(pg_temp.syn_hash('box1'), 'syn-hash-lease-14801', 7), 'v1 (f,,,) v2 (f,,,,)',
  '9 the other executor''s credential gets no hash');
select throws_ok(
  $$ select * from job_api.object_ref_for_lease_v2('not-a-digest',
       '95000000-0000-4000-8000-000000014801', 'syn-hash-lease-14801', 7) $$, '22023', null,
  '10 a credential that is not a digest is refused');

select is(pg_temp.ask_live_after($$
    update public.ingestion_jobs set lease_expires_at = now() - interval '1 second'
     where id = '95000000-0000-4000-8000-000000014801' $$),
  'v1 (f,,,) v2 (f,,,,)', '11 an expired lease gets no hash');
select is(pg_temp.ask_live_after($$
    update job_api.worker_credentials set revoked_at = now() where token_hash = pg_temp.syn_hash('c1') $$),
  'v1 (f,,,) v2 (f,,,,)', '12 a revoked credential gets no hash');
select is(pg_temp.ask_live_after($$
    update public.source_versions set state = 'revoked'
     where id = '71000000-0000-4000-8000-000000014801' $$),
  'v1 (f,,,) v2 (f,,,,)', '13 a revoked version gives no hash');
select is(pg_temp.ask_live_after($$
    create or replace function job_api.executor_clears_class(p_executor text, p_class text)
    returns boolean language sql immutable set search_path = job_api, public, pg_temp
    as 'select false' $$),
  'v1 (f,,,) v2 (f,,,,)', '14 a class the executor does not clear gives no hash');
select is(pg_temp.ask_live_after($$
    update public.ingestion_jobs set status = 'cancelled'
     where id = '95000000-0000-4000-8000-000000014801' $$),
  'v1 (f,,,) v2 (f,,,,)', '15 a job that is not running gives no hash, whatever else matches');

select isnt(pg_temp.ask_live(), 'v1 (f,,,) v2 (f,,,,)',
  '16 control: after each case is undone, the same lease reads again');

-- ── the abort reason ───────────────────────────────────────────────────────────────────────────
select set_eq(
  $$ select unnest(job_api.abort_reasons()) $$,
  array['abandoned_by_worker', 'source_revoked', 'unsupported_document', 'object_missing',
        'quality_failed', 'operator_cancel', 'clearance_refused', 'embedding_route_unavailable',
        'content_hash_mismatch'],
  '17 the abort reasons are the eight there were and content_hash_mismatch');
select is(
  (select count(*)::int from unnest(array['anon', 'authenticated', 'service_role', 'toi_job_api']) r
    where has_function_privilege(r, 'job_api.abort_reasons()', 'execute')),
  0, '18 the list itself stays closed to every role');

create function pg_temp.abort_as(p_hash text, p_fence bigint) returns text
language sql as $fn$
  select o_outcome from job_api.abort_parse_job_v1(p_hash, '95000000-0000-4000-8000-000000014801',
    'syn-hash-lease-14801', p_fence, 'content_hash_mismatch');
$fn$;
select is(pg_temp.abort_as(pg_temp.syn_hash('c2'), 7), 'refused', '19 another tenant cannot abort with it');
select is(pg_temp.abort_as(pg_temp.syn_hash('c1'), 6), 'refused', '20 nor can a stale fence');
select is(pg_temp.abort_as(pg_temp.syn_hash('c1'), 7), 'aborted', '21 the lease holder can');
select is(
  (select status || '/' || last_error || '/' || attempt from public.ingestion_jobs
    where id = '95000000-0000-4000-8000-000000014801'),
  'cancelled/content_hash_mismatch/1', '22 the job is final, and the reason is recorded');
select is(pg_temp.ask_live(), 'v1 (f,,,) v2 (f,,,,)', '23 the ended job gives no hash');
select is(
  (select count(*)::int
     from generate_series(1, 20) n
     cross join lateral job_api.lease_parse_job_v1(
       pg_temp.syn_hash(case when n % 2 = 0 then 'c1' else 'box1' end), 'extract', 300) l
    where l.o_job_id = '95000000-0000-4000-8000-000000014801'),
  0, '24 no later lease takes it again: a mismatch is not retried');

select * from finish();
rollback;
