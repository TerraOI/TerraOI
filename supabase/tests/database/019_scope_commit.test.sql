-- T-003 / F03: the tenant scope ends at COMMIT, the boundary a pooled connection really crosses.
-- 010 test 37 checks this after `rollback to savepoint`, which also reverts a session-level
-- set_config, so it cannot tell `is_local => true` from `false`. This file commits for real.
--
-- Two rules keep that safe for the files that run after it:
--   * The committed transactions write nothing: no table, temp table, function or extension. The
--     caller is the seeded company1 owner (supabase/seed.sql), so no fixture is created and there is
--     none to clean up. The setting itself lives in this file's own psql session.
--   * pgTAP keeps its plan and counters in transactional temp objects, so every pgTAP call is in the
--     one final transaction, which rolls back like every other file. The readings reach it in psql
--     variables (\gset), which no commit or rollback touches and which print nothing to the TAP stream.
-- \gset unsets a variable on null, hence the '<null>' marker.

-- Transaction 1: a request that sets its scope and commits.
begin;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.set_tenant_scope('11111111-1111-4111-8111-111111111111')::text as set_result \gset
select coalesce(public.current_organisation_id()::text, '<null>') as inside_id,
       pg_current_xact_id()::text as inside_xid \gset
commit;

-- Transaction 2: the next request on the same connection.
begin;
select coalesce(public.current_organisation_id()::text, '<null>') as after_id,
       coalesce(current_setting('app.organisation_id', true), '') as after_raw,
       pg_current_xact_id()::text as after_xid \gset
commit;

-- Control: the leak this file looks for, made on purpose, then removed.
begin;
select set_config('app.organisation_id', '11111111-1111-4111-8111-111111111111', false) as control_set \gset
commit;
begin;
select coalesce(public.current_organisation_id()::text, '<null>') as control_id,
       coalesce(current_setting('app.organisation_id', true), '') as control_raw \gset
commit;
reset app.organisation_id;
select coalesce(public.current_organisation_id()::text, '<null>') as reset_id,
       coalesce(current_setting('app.organisation_id', true), '') as reset_raw \gset

begin;
create extension if not exists pgtap with schema extensions;

select plan(8);

select is(:'set_result'::text, '11111111-1111-4111-8111-111111111111'::text,
  '1 an active member sets the company1 scope through set_tenant_scope');
select is(:'inside_id'::text, '11111111-1111-4111-8111-111111111111'::text,
  '2 the scope holds inside that transaction, so there was something to leak');
select isnt(:'after_xid'::text, :'inside_xid'::text,
  '3 the next reading comes from a different transaction, not a savepoint of the same one');
select is(:'after_id'::text, '<null>'::text,
  '4 after a real COMMIT the next transaction on this connection has no tenant scope');
select is(:'after_raw'::text, ''::text,
  '5 and the raw setting is empty');
select is(:'control_id'::text, '11111111-1111-4111-8111-111111111111'::text,
  '6 control: a session-level set_config does survive COMMIT, and this check sees it');
select is(:'control_raw'::text, '11111111-1111-4111-8111-111111111111'::text,
  '7 control: the raw setting shows it too');
select is(:'reset_id'::text || '/' || :'reset_raw'::text, '<null>/'::text,
  '8 the control was removed: the session ends with no scope');

select * from finish();
rollback;
