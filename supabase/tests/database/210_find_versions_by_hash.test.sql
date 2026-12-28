-- T-315 (ADR-0018 section 6, point 3): the eval draft loader finds a published version by its file's hash.
-- Migration: 20261228120000_find_versions_by_hash.sql.
-- Seed: 71…001 is company1's public, tenant-wide version; 71…002 is Site A's client_confidential one. a1 is in Site A
-- with evals.review admin; a2 is a reviewer outside Site A; a3 is suspended; a4 has no evals.review; b1 is company2's
-- reviewer.
begin;
create extension if not exists pgtap with schema extensions;

select plan(17);

create function pg_temp.as_user(p_sub text) returns void language plpgsql as $$
begin
  perform set_config('role', 'authenticated', true);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_sub, true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
end;
$$;
-- The seeded hashes, read as the owner.
create function pg_temp.h(p_n text) returns text language sql security definer as $$
  select v.content_hash from public.source_versions v where v.id = ('71000000-0000-4000-8000-000000000' || p_n)::uuid;
$$;
create function pg_temp.found(p_hashes text[], p_org uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $$
begin
  perform set_config('app.organisation_id', '', true);
  return (select coalesce(string_agg(right(f.source_version_id::text, 3), ',' order by f.source_version_id), 'none')
            from public.find_published_versions_by_hash_v1(p_org, p_hashes) as f);
exception when others then
  return sqlstate;
end;
$$;
create function pg_temp.both() returns text[] language sql as $$
  select array[pg_temp.h('001'), pg_temp.h('002')];
$$;

select ok(has_function_privilege('authenticated', 'public.find_published_versions_by_hash_v1(uuid, text[])', 'execute'),
  '1 a signed-in user may call it');
select ok(not has_function_privilege('anon', 'public.find_published_versions_by_hash_v1(uuid, text[])', 'execute')
      and not has_function_privilege('service_role', 'public.find_published_versions_by_hash_v1(uuid, text[])', 'execute'),
  '2 anon and service_role may not');
select ok(not (select p.prosecdef from pg_proc p where p.oid = 'public.find_published_versions_by_hash_v1(uuid, text[])'::regprocedure),
  '3 it reads with the caller''s own rights');
select isnt(pg_temp.h('001'), pg_temp.h('002'), '4 the two seeded versions have different hashes');

select pg_temp.as_user('a1');
select is(pg_temp.found(pg_temp.both()), '001,002', '5 a reviewer in Site A finds both versions');
select is(pg_temp.found(array[pg_temp.h('002')]), '002', '6 only the hash that was asked for');
select is((select f.content_hash from public.find_published_versions_by_hash_v1('11111111-1111-4111-8111-111111111111', pg_temp.both()) f
            where f.source_version_id = '71000000-0000-4000-8000-000000000002'), pg_temp.h('002'), '7 each row names its own hash');
select is(pg_temp.found(array[repeat('0', 64)]), 'none', '8 an unknown hash finds nothing');
select is(pg_temp.found('{}'), 'none', '9 no hash finds nothing');
select is(pg_temp.found(null), '22023', '10 a missing list is refused');
select is(pg_temp.found(array_fill(pg_temp.h('001'), array[201])), '22023', '11 more than 200 hashes are refused');

select pg_temp.as_user('a2');
select is(pg_temp.found(pg_temp.both()), '001', '12 a reviewer outside Site A does not learn that Site A''s file exists');
select pg_temp.as_user('a4');
select is(pg_temp.found(pg_temp.both()), '42501', '13 a member who may not draft cases is refused');
select pg_temp.as_user('a3');
select is(pg_temp.found(pg_temp.both()), '28000', '14 a suspended member is refused');
select pg_temp.as_user('b1');
select is(pg_temp.found(pg_temp.both()), '28000', '15 another tenant''s reviewer is refused');
select is(pg_temp.found(pg_temp.both(), '22222222-2222-4222-8222-222222222222'), 'none',
  '16 and finds nothing of company1 in their own workspace');

reset role;
update public.source_versions set state = 'superseded' where id = '71000000-0000-4000-8000-000000000001';
select pg_temp.as_user('a1');
select is(pg_temp.found(pg_temp.both()), '002', '17 a replaced version is not offered');

select * from finish();
rollback;
