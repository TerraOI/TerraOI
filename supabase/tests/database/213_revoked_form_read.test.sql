-- T-301: what a revoked form still shows. A submitted form is stored twice: as a document, and in its own row
-- in form_submissions. A revoke has to close both to everyone but the author.
--
-- Fixtures are supabase/seed.sql: ...a1 owner, ...a2 contributor (the author here), ...a4 member. The template
-- is the tenant-wide UAV pre-flight check, so a4 is in its audience.
begin;
create extension if not exists pgtap with schema extensions;
select plan(10);

create temporary table made (what text primary key, id uuid) on commit drop;
grant select, insert on made to authenticated;

create function pg_temp.sign_in(p_user text) returns void language sql as $fn$
  select set_config('request.jwt.claims', format('{"sub":"00000000-0000-4000-8000-0000000000%s","role":"authenticated"}', p_user), true);
$fn$;
create function pg_temp.made(p_what text) returns uuid language sql stable as $fn$
  select id from pg_temp.made where what = p_what;
$fn$;
create function pg_temp.values_read() returns text language sql volatile as $fn$
  select values_json ->> 'weather_notes'
    from public.get_form_submission_values_v1('11111111-1111-4111-8111-111111111111', pg_temp.made('form'));
$fn$;
create function pg_temp.draft(p_supersedes uuid) returns text language plpgsql volatile as $fn$
begin
  perform public.save_form_draft_v1('11111111-1111-4111-8111-111111111111', '80000000-0000-4000-8000-000000000001',
    'v1', '{"airframe_check": "synthetic", "battery_pct": 90, "weather_notes": "synthetic note"}', p_supersedes);
  return 'saved';
exception when others then
  return sqlstate;
end;
$fn$;

select pg_temp.sign_in('a2');
set local role authenticated;
insert into made select 'form', public.save_form_draft_v1('11111111-1111-4111-8111-111111111111',
  '80000000-0000-4000-8000-000000000001', 'v1',
  '{"airframe_check": "synthetic", "battery_pct": 90, "weather_notes": "synthetic note"}');
select public.submit_form_v1('11111111-1111-4111-8111-111111111111', pg_temp.made('form'));
insert into made select 'source', source_id from public.form_submissions where id = pg_temp.made('form');

-- ------------------------------------------------------------------------------------- before the revoke
select pg_temp.sign_in('a4');
select is(pg_temp.values_read(), 'synthetic note', '1 control: another member reads a submitted form');
select is((select count(*)::int from public.form_submissions where id = pg_temp.made('form')), 1,
  '2 control: and its row');
select is(pg_temp.draft(pg_temp.made('form')), 'saved', '3 control: and may start a correction of it');

-- -------------------------------------------------------------------------------------- after the revoke
select pg_temp.sign_in('a1');
select lives_ok(format('select public.revoke_source_v1(%L, %L, %L)', '11111111-1111-4111-8111-111111111111',
  pg_temp.made('source'), 'synthetic revoke'), '4 a reviewer revokes the form');

select pg_temp.sign_in('a4');
select is(pg_temp.values_read(), null, '5 another member no longer reads its values');
select is((select count(*)::int from public.form_submissions where id = pg_temp.made('form')), 0,
  '6 nor its row, which holds the same text');
select is(pg_temp.draft(pg_temp.made('form')), '42501', '7 nor may they start a correction of it');
select is(pg_temp.draft(gen_random_uuid()), '42501', '8 the refusal is the one for a form that does not exist');

select pg_temp.sign_in('a2');
select is(pg_temp.values_read(), 'synthetic note', '9 its author still reads what they wrote');
select is(pg_temp.draft(pg_temp.made('form')), 'saved', '10 and may correct it');

select * from finish();
rollback;
