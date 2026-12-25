-- T-201 (PR-1) · slot 012 · the sign-in methods' SQL invariants.
--
-- This file pins the half of the packet's negative acceptance items the merged schema can already
-- answer: **a `suspended` or `removed` membership cannot scope to the tenant (28000) even with a valid
-- session and the right organization id**, **a link or invite replayed against company2 creates
-- nothing**, and **an invitation bound to one address (`field2@company1.test`) cannot be claimed by
-- another** — including by an active member of the same tenant who can legitimately scope it.
--
-- The first is a cross-product no earlier suite reaches. 010_tenancy proves a suspended membership
-- cannot scope (its assertion 25) and 011_identity proves `invited` and `removed` cannot either — both
-- with no session in sight. 014_identity_session proves a revoked or foreign-host session does not
-- authenticate, with no membership question at all. Here a *live, correctly-hosted, unrevoked* session
-- row exists for each deactivated member and authenticates, and the tenant answer is still 28000: the
-- session proves who signed in, never whether they may be here (ADR-0003 §7, F02).
--
-- How to read those assertions honestly: `set_tenant_scope` consults `auth.uid()` and
-- `is_active_member` and never reads `toi_identity.sessions` (20261105060000_tenancy_core.sql:203-220),
-- and that separation is the claim, not an accident. So the session rows are what assertions 1 and 6
-- establish — a live, unrevoked, right-host session for each deactivated member, which is the state the
-- Worker's own session check accepts — and 3, 5, 7 and 8 then say the tenant answer does not change.
-- Delete the session fixtures and 1 and 6 fail; that is the pair's job.
--
-- Which assertions are new, and which are deliberate re-pins: 1, 6 (the session half) and 9 (the
-- profiles primary key — the first PK assertion in `supabase/tests/`) are new. 3, 4, 5, 7, 8, 11 and
-- 14 re-pin 010/011/017 rules *in the shape this packet's sign-in paths produce*, with a live session in
-- the picture; they are regression cover, not new mechanism. 10, 13, 15 and 19 are count-and-status
-- controls whose whole purpose is to say "nothing moved". 16 is a non-vacuity control for 17-19.
--
-- The second half is the data-level fact a claim RPC must preserve. 011 pins the *grants* (no
-- INSERT/UPDATE/DELETE for `authenticated` on organisation_memberships); what is pinned here is that
-- nothing in the data moved after a replay — the count that PR-2's `redeem_invitation_v1` will be held
-- to. The write attempts are captured, and the assertion is about their effect ("no write succeeded"),
-- not about which mechanism stopped them, so the check does not depend on whether the grant or the
-- policy answered first.
--
-- 20–42 are the invite claim itself, `redeem_invitation_v1` (`20261209210000_identity_methods.sql`,
-- #179 B5, #186 note items 1–5): a verified invitee redeems once into one profile, one active
-- membership and the invited role; another address, an unverified address, an expired or revoked
-- invitation and a company1 invitation replayed with company2's id all write nothing; a suspended or
-- removed member is never resurrected; anon is refused 42501 and a missing auth.uid() 28000. Its
-- grant to `authenticated` is on 001's allow-list (FAQ-0010).
--
-- 43–57 are the reset revocation, `toi_identity.revoke_user_sessions_v1`
-- (`20261217200000_reset_session_revocation.sql`): organisation-wide across company1's two hosts and
-- nothing in company2 (#182), true even for zero rows (#183), refused hosts raise rather than answer,
-- and only `toi_session_worker` may execute it (#184).
--
-- 58–72 are the Entra issuer read, `entra_allowed_issuers_v1` (`20261217223000_entra_issuers.sql`,
-- #185, ADR-0003 §3b): keyed on the routed host and on nothing else, the same empty answer for an
-- unknown host, an inactive one, a suspended organisation and a tenant with no issuers, `authenticated`
-- only, and a table no request role can reach.
--
-- 73–82 are the yes/no read behind the Microsoft button, `entra_sign_in_available_v1`
-- (`20261223030000_entra_sign_in_available.sql`, #557, ADR-0003 §3b): asked by `anon` before sign-in,
-- keyed on the routed host, the same `false` for the four cases above, and never an issuer id.
--
-- 83–88 are the claim by an identity that already has a profile and works in another tenant: the profile
-- is reused as it stands, and only the inviting tenant gains a membership. 20–27 redeem for an identity
-- with no profile, and 37–39 are refusals, so neither covers it.
--
-- 89–93 are T-102's acceptance box 5, first clause: an invitation bound to `user@example.test` offered
-- to an identity whose verified address differs only in case. Plan §4.2 binds an invite to a
-- *normalized* email, and `src/platform/identity/email.ts` states the rule: the two spellings "have to
-- be the same claim or neither is one". 21–22 already make that claim (the new hire's `auth.users`
-- address is mixed-case); 89 pins the fixture so that stays true, 90 that an invitation cannot itself
-- hold a mixed-case address, and 91–93 are the teeth: with the one normalization line taken out of
-- `redeem_invitation_v1` inside this transaction the same claim finds nothing, and with the function
-- restored it redeems into a canonical profile. So case is settled by that line and by nothing else:
-- there is no raw comparison for a spelling to slip past.
--
-- pgTAP cannot run on a builder machine (FAQ-0009): CI's `database` job is the venue for every number
-- below, and the plan count here is a claim CI checks, not local evidence. Fixtures are synthetic and
-- live inside this transaction, which rolls back; `supabase/seed.sql` is untouched (AGENTS.md §4.7).
-- Seeded ids: company1 = 1111…1111 (host company1.terraoi.app), its owner …0a1, its suspended former
-- member …0a3; company2 = 2222…2222 and its owner …0b1.
begin;
create extension if not exists pgtap with schema extensions;

select plan(93);

-- #558: redeeming needs the invitation's one-time token (133). Every invitation this file
-- writes carries the same one, so 20-42 and 83-93 keep testing the address, the tenant and the status.
alter table public.tenant_invitations
  alter column token_hash set default encode(sha256(convert_to('fixture-token', 'UTF8')), 'hex');

-- ---------------------------------------------------------------- fixtures, in this transaction only
-- `removed` is a status the merged check constraint allows and no seeded row holds, so it is created
-- here rather than imagined by the code.
insert into public.organisation_memberships (organisation_id, user_id, status, joined_at)
values ('11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000b1', 'removed', now())
on conflict (organisation_id, user_id) do nothing;

-- company1's owner is only *invited* in company2: the row an invite replay would try to claim.
insert into public.organisation_memberships (organisation_id, user_id, status, joined_at)
values ('22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000a1', 'invited', null)
on conflict (organisation_id, user_id) do nothing;

-- An invitation **bound to field2@company1.test** (seeded …0a2): the row the packet's box names. It is
-- company2's to claim, and the person who tries below is `multi@example.test` (…0a4) — seeded as an
-- *active* company2 member, so the refusal is about the row and not about tenancy.
insert into public.organisation_memberships (organisation_id, user_id, status, joined_at)
values ('22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000a2', 'invited', null)
on conflict (organisation_id, user_id) do nothing;

-- Live session rows for the two deactivated members, issued on the host they will try to use. Key and
-- ciphertext shapes are what the columns require; 014 assertions 40–41 already proved the envelope
-- CHECK has teeth, so the pair here is envelope-shaped on purpose.
insert into toi_identity.sessions
  (session_key, user_id, host, created_at, expires_at, key_version,
   access_token_ciphertext, refresh_token_ciphertext, token_expires_at)
values
  ('t201susp' || repeat('A', 35), '00000000-0000-4000-8000-0000000000a3', 'company1.terraoi.app',
   timestamptz '2026-11-14 11:00:00+00', timestamptz '2026-11-14 19:00:00+00', 'v1',
   'v1.AAAAAAAAAAAAAAAA.BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
   'v1.CCCCCCCCCCCCCCCC.DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
   timestamptz '2026-11-14 12:00:00+00'),
  ('t201rm' || repeat('A', 37), '00000000-0000-4000-8000-0000000000b1', 'company1.terraoi.app',
   timestamptz '2026-11-14 11:00:00+00', timestamptz '2026-11-14 19:00:00+00', 'v1',
   'v1.AAAAAAAAAAAAAAAA.EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE',
   'v1.CCCCCCCCCCCCCCCC.FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF',
   timestamptz '2026-11-14 12:00:00+00');

-- ---------------------------------------------------------------- helpers (the 010/017 pattern)
-- A refusal is reported as its SQLSTATE instead of aborting the test transaction, and every helper runs
-- with the privileges of the role under test (SECURITY INVOKER) with every relation named in full.
create function pg_temp.try_scope(p_organisation_id uuid) returns text
language plpgsql security invoker set search_path = pg_temp as $fn$
begin
  begin
    perform public.set_tenant_scope(p_organisation_id);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.is_member(p_organisation_id uuid) returns text
language sql security invoker set search_path = pg_temp as $fn$
  select coalesce(public.is_active_member(p_organisation_id)::text, 'null');
$fn$;

-- The scope is read in the same transaction as the attempt and while still under the role under test:
-- `set_config(..., is_local => true)` ends with the transaction, which is the point of FAQ-0011.
create function pg_temp.scope_now() returns text
language sql security invoker set search_path = pg_temp as $fn$
  select coalesce(public.current_organisation_id()::text, 'none');
$fn$;

create function pg_temp.auth_count(p_session_key text, p_host text, p_now timestamptz) returns integer
language plpgsql security invoker set search_path = pg_temp as $fn$
declare v integer;
begin
  select count(*)::int into v from toi_identity.authenticate_session_v1(p_session_key, p_host, p_now);
  return v;
end;
$fn$;

-- What a claim replay would try, written the way the PR-2 RPC will have to write it: promote the row
-- this user already holds in that tenant, or add one. Reported as a refusal, or as the rows written.
create function pg_temp.try_promote(p_organisation_id uuid, p_user_id uuid) returns text
language plpgsql security invoker set search_path = pg_temp as $fn$
begin
  begin
    update public.organisation_memberships
       set status = 'active', joined_at = now()
     where organisation_id = p_organisation_id and user_id = p_user_id;
    return 'wrote:' || sql_rowcount::text;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_add(p_organisation_id uuid, p_user_id uuid) returns text
language plpgsql security invoker set search_path = pg_temp as $fn$
begin
  begin
    insert into public.organisation_memberships (organisation_id, user_id, status)
    values (p_organisation_id, p_user_id, 'active');
    return 'wrote:' || sql_rowcount::text;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- Counts are taken by the migration owner, because RLS bounds what a member can count; the attempts
-- themselves run as the role under test.
create temp table t_counts (phase text, what text, n integer);
insert into t_counts
  select 'before', 'memberships_c2', count(*)::int from public.organisation_memberships
   where organisation_id = '22222222-2222-4222-8222-222222222222';
insert into t_counts
  select 'before', 'profiles', count(*)::int from public.profiles;

-- ----------------------------------- 1–5: a live session and a suspended membership in company1
select is(
  pg_temp.auth_count('t201susp' || repeat('A', 35), 'company1.terraoi.app', timestamptz '2026-11-14 11:30:00+00'),
  1::int,
  '1 the suspended member''s session row authenticates on its own host: the session half of the case holds');

select is(
  (select count(*)::int from toi_identity.sessions
    where session_key = 't201susp' || repeat('A', 35) and revoked_at is null),
  1::int,
  '2 and that session is not revoked, so the refusals below are about membership and not about a dead row');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
create temp table t_a3 (case_name text, result text);
insert into t_a3 values
  ('scope_c1', pg_temp.try_scope('11111111-1111-4111-8111-111111111111')),
  ('scope_after', pg_temp.scope_now()),
  ('is_member', pg_temp.is_member('11111111-1111-4111-8111-111111111111'));
reset role;

select is((select result from t_a3 where case_name = 'scope_c1'), '28000',
  '3 a valid session and the right organization id still cannot scope for a suspended membership (§4.2)');
select is((select result from t_a3 where case_name = 'scope_after'), 'none',
  '4 the refused attempt set no scope, so nothing later in the transaction can read it as authorization');
select is((select result from t_a3 where case_name = 'is_member'), 'false',
  '5 the policy predicate agrees: a suspended membership is not an active member, so RLS says the same');

-- ----------------------------------- 6–8: a live session and a removed membership in company1
select is(
  pg_temp.auth_count('t201rm' || repeat('A', 37), 'company1.terraoi.app', timestamptz '2026-11-14 11:30:00+00'),
  1::int,
  '6 the removed member''s session is live too: removing a membership does not delete the session it minted');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
create temp table t_b1 (case_name text, result text);
insert into t_b1 values
  ('scope_c1', pg_temp.try_scope('11111111-1111-4111-8111-111111111111')),
  ('is_member', pg_temp.is_member('11111111-1111-4111-8111-111111111111'));
reset role;

select is((select result from t_b1 where case_name = 'scope_c1'), '28000',
  '7 a removed membership cannot scope either, live session and correct organization id in hand');
select is((select result from t_b1 where case_name = 'is_member'), 'false',
  '8 `removed` is not active in the policy predicate, so the scope rule and RLS refuse the same people');

-- ----------------------------------- 9: one profile per identity, whatever the provider says
-- A verified Entra identity links to an existing profile; it cannot mint a second one for the same
-- identity, because the profile row's whole key *is* the identity id. Read from the catalog rather than
-- through a pgTAP constraint helper, so the check cannot pass by the constraint having gone missing.
select is(
  (select string_agg(a.attname, ',' order by a.attnum)
     from pg_index i
     join pg_class c on c.oid = i.indrelid
     join pg_namespace n on n.oid = c.relnamespace
     join pg_attribute a on a.attrelid = c.oid and a.attnum = any (i.indkey)
    where n.nspname = 'public' and c.relname = 'profiles' and i.indisprimary),
  'id',
  '9 public.profiles'' primary key is exactly the identity id: one identity, one profile row (§4.2)');

-- ----------------------------------- 10–15: a claim replayed against company2 creates nothing
-- The fixture first: without an invited row in company2 to replay against, the count checks below would
-- pass because there was nothing to replay.
select is(
  (select count(*)::int from public.organisation_memberships
    where organisation_id = '22222222-2222-4222-8222-222222222222'
      and user_id = '00000000-0000-4000-8000-0000000000a1'
      and status = 'invited'),
  1::int,
  '10 (fixture) company1''s owner really does hold an invited row in company2 to replay against');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
create temp table t_replay (case_name text, result text);
insert into t_replay values
  ('scope_c2', pg_temp.try_scope('22222222-2222-4222-8222-222222222222')),
  ('promote_own', pg_temp.try_promote('22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000a1')),
  ('add_self', pg_temp.try_add('22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000a1')),
  ('add_other', pg_temp.try_add('22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000a3'));
reset role;

insert into t_counts
  select 'after', 'memberships_c2', count(*)::int from public.organisation_memberships
   where organisation_id = '22222222-2222-4222-8222-222222222222';
insert into t_counts
  select 'after', 'profiles', count(*)::int from public.profiles;

select is((select result from t_replay where case_name = 'scope_c2'), '28000',
  '11 the replay could not even take a scope in company2: invited is not active, in that tenant or any other');

-- Pinned to the SQLSTATE, not merely to "nothing was written": a broken helper, a missing table and a
-- refused privilege would all leave `wrote:%` absent. 011 assertion 13 carries the teeth that prove the
-- grant is the guard (grant UPDATE, the same write succeeds, savepoint rolled back), so that is not
-- restated here.
select is(
  (select string_agg(result, ',' order by case_name) from t_replay
    where case_name in ('promote_own', 'add_self', 'add_other')),
  '42501,42501,42501',
  '12 each write a claim replay attempts is refused with 42501: `authenticated` holds no INSERT or UPDATE grant on organisation_memberships (§4.2)');

select is(
  (select n from t_counts where phase = 'after' and what = 'memberships_c2'),
  (select n from t_counts where phase = 'before' and what = 'memberships_c2'),
  '13 company2 has exactly the membership rows it had: the replay created nothing');

select is(
  (select status from public.organisation_memberships
    where organisation_id = '22222222-2222-4222-8222-222222222222'
      and user_id = '00000000-0000-4000-8000-0000000000a1'),
  'invited',
  '14 and the row it tried to promote is still invited: a replay cannot claim an invitation');

select is(
  (select n from t_counts where phase = 'after' and what = 'profiles'),
  (select n from t_counts where phase = 'before' and what = 'profiles'),
  '15 and no profile row appeared either: a replayed link cannot mint an identity record (§4.2)');

-- ----------------------------------- 16–19: an invite bound to one address cannot be claimed by another
-- The attacker here is not an outsider: `multi@example.test` is an active member of company2 and can
-- take its scope. So the refusal below is about *whose* invitation it is, which is exactly the rule
-- PR-2's claim RPC has to preserve by keying on `auth.uid()` rather than on an address it is handed.
-- The two write attempts first, and the successful scope **last**: `set_tenant_scope` sets
-- `app.organisation_id` transaction-locally, so a scope that succeeds is left standing for the rest of
-- the transaction. Putting it last means nothing else in this file runs under a scope this file created
-- (010's discipline for a *refused* attempt was "the refusal set no scope"; here the point is the
-- opposite — the attempt is allowed to scope, and that is exactly why it must come after).
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
create temp table t_other (case_name text, result text);
insert into t_other values
  ('promote_field2', pg_temp.try_promote('22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000a2')),
  ('add_for_field2', pg_temp.try_add('22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000a2')),
  ('scope_c2', pg_temp.try_scope('22222222-2222-4222-8222-222222222222'));
reset role;

insert into t_counts
  select 'after_other', 'memberships_c2', count(*)::int from public.organisation_memberships
   where organisation_id = '22222222-2222-4222-8222-222222222222';

select is((select result from t_other where case_name = 'scope_c2'), 'ok',
  '16 (non-vacuity) the person attempting the claim is an active company2 member and can scope it: the refusals below are not about tenancy');
select is(
  (select string_agg(result, ',' order by case_name) from t_other
    where case_name in ('promote_field2', 'add_for_field2')),
  '42501,42501',
  '17 a different address in the same tenant cannot activate or duplicate the invitation bound to field2@company1.test, and it is the missing grant that says so (42501) (§4.2)');
select is(
  (select status from public.organisation_memberships
    where organisation_id = '22222222-2222-4222-8222-222222222222'
      and user_id = '00000000-0000-4000-8000-0000000000a2'),
  'invited',
  '18 field2''s invitation is still invited after someone else tried to claim it: only the invited identity may redeem it, and only through PR-2''s RPC');
select is(
  (select n from t_counts where phase = 'after_other' and what = 'memberships_c2'),
  (select n from t_counts where phase = 'before' and what = 'memberships_c2'),
  '19 and company2 still has exactly the membership rows it started with: a claim attempt by another address creates nothing');

-- ================================================================ 20–42: redeem_invitation_v1 (PR-2)
-- The claim the 10–19 replays were holding a place for (#179 B5, #186 note items 1–5). Every fixture is
-- transaction-local and goes in as the test owner: new `auth.users` rows with `email_confirmed_at` set
-- or null, and `tenant_invitations` rows inserted directly (invite_member_v1 is 013's subject). None of
-- the new identities has a `profiles` row, because under B5 an invitee may never have signed in.
-- Ids …e1–…e6 are this file's own. Roles: company1 `contributor` (…004) for the main invitation, so the
-- copied role is not the default one; company2 `member` (32…001).
insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  created_at, updated_at, raw_app_meta_data, raw_user_meta_data
) values
  ('00000000-0000-4000-8000-0000000000e1', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'NewHire@Company1.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic New Hire"}'::jsonb),
  ('00000000-0000-4000-8000-0000000000e2', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'intruder@example.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Other Address"}'::jsonb),
  ('00000000-0000-4000-8000-0000000000e3', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'unverified@company1.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), null, now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Unverified"}'::jsonb),
  ('00000000-0000-4000-8000-0000000000e4', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'late@company1.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Expired Invitee"}'::jsonb),
  ('00000000-0000-4000-8000-0000000000e5', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'revoked@company1.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Revoked Invitee"}'::jsonb),
  ('00000000-0000-4000-8000-0000000000e6', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'replay@company1.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Replayed Invitee"}'::jsonb);

insert into public.tenant_invitations (id, organisation_id, email, role_id, status, invited_by, expires_at) values
  -- (a)/(b) the happy path, company1, the contributor role
  ('e0000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'newhire@company1.test',
   '31000000-0000-4000-8000-000000000004', 'pending', '00000000-0000-4000-8000-0000000000a1', now() + interval '7 days'),
  -- (c) bound to field2@company1.test in company2, where field2 holds no membership
  ('e0000000-0000-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'field2@company1.test',
   '32000000-0000-4000-8000-000000000001', 'pending', '00000000-0000-4000-8000-0000000000b1', now() + interval '7 days'),
  -- (d) the unverified caller's own address
  ('e0000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'unverified@company1.test',
   '31000000-0000-4000-8000-000000000001', 'pending', '00000000-0000-4000-8000-0000000000a1', now() + interval '7 days'),
  -- (e) still `pending`, but past expires_at; and a revoked one
  ('e0000000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111', 'late@company1.test',
   '31000000-0000-4000-8000-000000000001', 'pending', '00000000-0000-4000-8000-0000000000a1', now() - interval '1 day'),
  ('e0000000-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111111', 'revoked@company1.test',
   '31000000-0000-4000-8000-000000000001', 'revoked', '00000000-0000-4000-8000-0000000000a1', now() + interval '7 days'),
  -- (f) company1's invitation, to be replayed on company2's host
  ('e0000000-0000-4000-8000-000000000006', '11111111-1111-4111-8111-111111111111', 'replay@company1.test',
   '31000000-0000-4000-8000-000000000001', 'pending', '00000000-0000-4000-8000-0000000000a1', now() + interval '7 days'),
  -- (g) the suspended (…a3, seeded) and the removed (…b1, fixture at the top) company1 members
  ('e0000000-0000-4000-8000-000000000007', '11111111-1111-4111-8111-111111111111', 'left@company1.test',
   '31000000-0000-4000-8000-000000000001', 'pending', '00000000-0000-4000-8000-0000000000a1', now() + interval '7 days'),
  ('e0000000-0000-4000-8000-000000000008', '11111111-1111-4111-8111-111111111111', 'owner2@company2.test',
   '31000000-0000-4000-8000-000000000001', 'pending', '00000000-0000-4000-8000-0000000000a1', now() + interval '7 days');

-- The claim, reported as its answer or its SQLSTATE, under the role under test.
create function pg_temp.try_redeem(p_organisation_id uuid) returns text
language plpgsql security invoker set search_path = pg_temp as $fn$
begin
  begin
    return public.redeem_invitation_v1(p_organisation_id, 'fixture-token');
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- The same claim through dynamic SQL, so the EXECUTE privilege is checked as the current role. In
-- try_redeem, `return public.redeem_invitation_v1(...)` is a plpgsql simple expression: its state, and
-- the privilege check made when that state is built, is cached for the whole transaction. A call under
-- anon after calls under authenticated would reuse it and never be checked against anon.
create function pg_temp.try_redeem_uncached(p_organisation_id uuid) returns text
language plpgsql security invoker set search_path = pg_temp as $fn$
declare
  r text;
begin
  begin
    execute 'select public.redeem_invitation_v1($1, $2)' into r using p_organisation_id, 'fixture-token'::text;
    return r;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- What one identity holds after a claim, read by the owner: profiles / memberships (any tenant) /
-- membership_roles (any tenant). '0/0/0' is "nothing was written for this identity".
create function pg_temp.footprint(p_user_id uuid) returns text
language sql security invoker set search_path = pg_temp as $fn$
  select (select count(*) from public.profiles where id = p_user_id)::text || '/'
      || (select count(*) from public.organisation_memberships where user_id = p_user_id)::text || '/'
      || (select count(*) from public.membership_roles mr
            join public.organisation_memberships m on m.id = mr.membership_id
           where m.user_id = p_user_id)::text;
$fn$;

create function pg_temp.invite_status(p_id uuid) returns text
language sql security invoker set search_path = pg_temp as $fn$
  select coalesce((select status from public.tenant_invitations where id = p_id), 'missing');
$fn$;

create temp table t_claim (case_name text primary key, result text);
grant insert on t_claim to authenticated, anon;

select is(pg_temp.footprint('00000000-0000-4000-8000-0000000000e1'), '0/0/0',
  '20 (fixture) the new hire has no profile, membership or role yet: they have never signed in (#179 B5)');

-- ----------------------------------- 21–27: (a) a verified invitee redeems, once
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e1';
insert into t_claim values ('a_first', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111'));
reset role;

select is((select result from t_claim where case_name = 'a_first'), 'redeemed',
  '21 a verified caller with a pending, unexpired company1 invitation for their address redeems it');
select is(
  (select string_agg(email, ',') from public.profiles where id = '00000000-0000-4000-8000-0000000000e1'),
  'newhire@company1.test',
  '22 exactly one profile row exists for them, holding the canonical form of their verified address');
select is(
  (select string_agg(organisation_id::text || ':' || status || ':' || (joined_at is not null)::text, ',')
     from public.organisation_memberships where user_id = '00000000-0000-4000-8000-0000000000e1'),
  '11111111-1111-4111-8111-111111111111:active:true',
  '23 exactly one membership, active and joined, in company1 and nowhere else');
select is(
  (select string_agg(mr.role_id::text || '@' || mr.organisation_id::text, ',')
     from public.membership_roles mr
     join public.organisation_memberships m on m.id = mr.membership_id
    where m.user_id = '00000000-0000-4000-8000-0000000000e1'),
  '31000000-0000-4000-8000-000000000004@11111111-1111-4111-8111-111111111111',
  '24 exactly one membership role, and it is the invited role_id (contributor), not a default');
select is(pg_temp.invite_status('e0000000-0000-4000-8000-000000000001'), 'accepted',
  '25 the invitation is marked accepted in the same transaction');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e1';
insert into t_claim values ('b_again', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111'));
reset role;

select is((select result from t_claim where case_name = 'b_again'), 'not_found',
  '26 (b) claiming again answers not_found: an accepted invitation is not claimable twice');
select is(pg_temp.footprint('00000000-0000-4000-8000-0000000000e1') || ' ' || pg_temp.invite_status('e0000000-0000-4000-8000-000000000001'),
  '1/1/1 accepted',
  '27 and nothing moved: still one profile, one membership, one role, one accepted invitation');

-- ----------------------------------- 28–29: (c) an invite bound to field2@company1.test, another address claims
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e2';
insert into t_claim values ('c_other', pg_temp.try_redeem('22222222-2222-4222-8222-222222222222'));
reset role;

select is((select result from t_claim where case_name = 'c_other'), 'not_found',
  '28 an invitation bound to field2@company1.test cannot be claimed by another verified address (§4.2)');
select is(pg_temp.invite_status('e0000000-0000-4000-8000-000000000002') || ' ' || pg_temp.footprint('00000000-0000-4000-8000-0000000000e2'),
  'pending 0/0/0',
  '29 field2''s invitation stays pending and the other caller got no profile, membership or role');

-- ----------------------------------- 30–31: (d) an unverified address never links
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e3';
insert into t_claim values ('d_unverified', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111'));
reset role;

select is((select result from t_claim where case_name = 'd_unverified'), 'email_mismatch',
  '30 a caller whose address matches but is not provider-verified gets email_mismatch (plan §4.2)');
select is(pg_temp.invite_status('e0000000-0000-4000-8000-000000000003') || ' ' || pg_temp.footprint('00000000-0000-4000-8000-0000000000e3'),
  'pending 0/0/0',
  '31 and nothing is written: the invitation stays pending, no profile, membership or role');

-- ----------------------------------- 32–34: (e) expired and revoked invitations
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e4';
insert into t_claim values ('e_expired', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e5';
insert into t_claim values ('e_revoked', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111'));
reset role;

select is((select result from t_claim where case_name = 'e_expired'), 'not_found',
  '32 a pending invitation past expires_at answers not_found');
select is((select result from t_claim where case_name = 'e_revoked'), 'not_found',
  '33 a revoked invitation answers not_found');
select is(
  pg_temp.invite_status('e0000000-0000-4000-8000-000000000004') || ' ' || pg_temp.footprint('00000000-0000-4000-8000-0000000000e4')
  || ' | ' || pg_temp.invite_status('e0000000-0000-4000-8000-000000000005') || ' ' || pg_temp.footprint('00000000-0000-4000-8000-0000000000e5'),
  'pending 0/0/0 | revoked 0/0/0',
  '34 neither wrote anything, and the expired row is not moved to expired (that write is not ruled)');

-- ----------------------------------- 35–36: (f) company1's invitation replayed on company2's host
insert into t_counts
  select 'before_replay', 'memberships_all', count(*)::int from public.organisation_memberships
   where organisation_id in ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e6';
insert into t_claim values ('f_replay', pg_temp.try_redeem('22222222-2222-4222-8222-222222222222'));
reset role;

select is((select result from t_claim where case_name = 'f_replay'), 'not_found',
  '35 a company1 invitation claimed with company2''s organization id answers not_found');
select is(
  pg_temp.invite_status('e0000000-0000-4000-8000-000000000006') || ' ' || pg_temp.footprint('00000000-0000-4000-8000-0000000000e6')
  || ' ' || ((select count(*)::int from public.organisation_memberships
               where organisation_id in ('11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'))
             = (select n from t_counts where phase = 'before_replay' and what = 'memberships_all'))::text,
  'pending 0/0/0 true',
  '36 and it created nothing in either tenant: the invitation is still pending and no row appeared');

-- ----------------------------------- 37–39: (g) suspended and removed members are never resurrected
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_claim values ('g_suspended', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_claim values ('g_removed', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111'));
reset role;

select is((select result from t_claim where case_name = 'g_suspended'), 'not_found',
  '37 a suspended member holding a pending invitation to the same tenant gets not_found (#186 note item 3)');
select is((select result from t_claim where case_name = 'g_removed'), 'not_found',
  '38 a removed member holding a pending invitation to the same tenant gets not_found');
select is(
  (select status from public.organisation_memberships
    where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-4000-8000-0000000000a3')
  || '/' || pg_temp.invite_status('e0000000-0000-4000-8000-000000000007') || ' '
  || (select status from public.organisation_memberships
    where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-4000-8000-0000000000b1')
  || '/' || pg_temp.invite_status('e0000000-0000-4000-8000-000000000008'),
  'suspended/pending removed/pending',
  '39 both keep their status and both invitations stay pending: a claim never resurrects a membership');

-- ----------------------------------- 40–42: who may call it at all
set local request.jwt.claim.sub = '';
set local role anon;
insert into t_claim values ('h_anon', pg_temp.try_redeem_uncached('11111111-1111-4111-8111-111111111111'));
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '';
insert into t_claim values ('h_no_uid', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e3';
insert into t_claim values ('h_no_org', pg_temp.try_redeem(null));
reset role;

select is((select result from t_claim where case_name = 'h_anon'), '42501',
  '40 anon cannot execute redeem_invitation_v1 at all (FAQ-0010)');
select is((select result from t_claim where case_name = 'h_no_uid'), '28000',
  '41 an authenticated request with no auth.uid() is refused with 28000');
select is((select result from t_claim where case_name = 'h_no_org'), '22023',
  '42 a null organization id is refused with 22023');

-- ----------------------------------- 43–57: the reset revocation, revoke_user_sessions_v1 (#182–#184)
-- `multi@example.test` (…0a4) is an active member of both tenants, so one user holds live sessions on
-- company1's two hosts (seed.sql:49-50, one organisation) and on company2's. The call names company1's
-- tenant host; #182 says every company1 host goes and company2's row stays. Times are fixed so each
-- revoked_at can be compared exactly; p_now is 12:30.
insert into public.organisations (id, slug, display_name, status, locale, timezone)
values ('33333333-3333-4333-8333-333333333333', 't201-suspended', 'T201 Suspended', 'suspended', 'en', 'UTC');
insert into public.tenant_domains (organisation_id, host, kind, status) values
  ('33333333-3333-4333-8333-333333333333', 't201-suspended.terraoi.app', 'tenant', 'active'),
  ('11111111-1111-4111-8111-111111111111', 't201-retired.terraoi.app', 'tenant', 'suspended');

insert into toi_identity.sessions
  (session_key, user_id, host, created_at, expires_at, revoked_at, key_version,
   access_token_ciphertext, refresh_token_ciphertext, token_expires_at)
values
  ('t201rvc1' || repeat('A', 35), '00000000-0000-4000-8000-0000000000a4', 'company1.terraoi.app',
   timestamptz '2026-11-14 11:00:00+00', timestamptz '2026-11-14 19:00:00+00', null, 'v1',
   'v1.AAAAAAAAAAAAAAAA.GGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG',
   'v1.CCCCCCCCCCCCCCCC.HHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHHH', timestamptz '2026-11-14 12:00:00+00'),
  ('t201rvst' || repeat('A', 35), '00000000-0000-4000-8000-0000000000a4', 'company1-staging.terraoi.app',
   timestamptz '2026-11-14 11:00:00+00', timestamptz '2026-11-14 19:00:00+00', null, 'v1',
   'v1.AAAAAAAAAAAAAAAA.IIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIIII',
   'v1.CCCCCCCCCCCCCCCC.JJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJJ', timestamptz '2026-11-14 12:00:00+00'),
  -- issued after p_now (clock skew between two Worker requests): revoked at its own creation instant
  ('t201rvlt' || repeat('A', 35), '00000000-0000-4000-8000-0000000000a4', 'company1.terraoi.app',
   timestamptz '2026-11-14 12:45:00+00', timestamptz '2026-11-14 20:45:00+00', null, 'v1',
   'v1.AAAAAAAAAAAAAAAA.KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKK',
   'v1.CCCCCCCCCCCCCCCC.LLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLLL', timestamptz '2026-11-14 13:45:00+00'),
  -- already signed out at 11:30: its revocation time is history and is not rewritten
  ('t201rvol' || repeat('A', 35), '00000000-0000-4000-8000-0000000000a4', 'company1.terraoi.app',
   timestamptz '2026-11-14 11:00:00+00', timestamptz '2026-11-14 19:00:00+00', timestamptz '2026-11-14 11:30:00+00', 'v1',
   'v1.AAAAAAAAAAAAAAAA.MMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMMM',
   'v1.CCCCCCCCCCCCCCCC.NNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNNN', timestamptz '2026-11-14 12:00:00+00'),
  ('t201rvc2' || repeat('A', 35), '00000000-0000-4000-8000-0000000000a4', 'company2.terraoi.app',
   timestamptz '2026-11-14 11:00:00+00', timestamptz '2026-11-14 19:00:00+00', null, 'v1',
   'v1.AAAAAAAAAAAAAAAA.OOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOOO',
   'v1.CCCCCCCCCCCCCCCC.PPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPPP', timestamptz '2026-11-14 12:00:00+00'),
  -- another user on the same host: a reset is one user's
  ('t201rvow' || repeat('A', 35), '00000000-0000-4000-8000-0000000000a1', 'company1.terraoi.app',
   timestamptz '2026-11-14 11:00:00+00', timestamptz '2026-11-14 19:00:00+00', null, 'v1',
   'v1.AAAAAAAAAAAAAAAA.QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ',
   'v1.CCCCCCCCCCCCCCCC.RRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRRR', timestamptz '2026-11-14 12:00:00+00');

create function pg_temp.revoked_at(p_key_prefix text) returns text
language sql security invoker set search_path = pg_temp as $fn$
  select coalesce(to_char(s.revoked_at at time zone 'UTC', 'HH24:MI'), 'live')
    from toi_identity.sessions s where s.session_key = p_key_prefix || repeat('A', 35);
$fn$;

select is(
  toi_identity.revoke_user_sessions_v1('00000000-0000-4000-8000-0000000000a4', 'company1.terraoi.app',
                                       timestamptz '2026-11-14 12:30:00+00'),
  true,
  '43 a reset on company1.terraoi.app answers true: the revocation ran (#183)');
select is(pg_temp.revoked_at('t201rvc1') || ' ' || pg_temp.revoked_at('t201rvst'), '12:30 12:30',
  '44 both company1 hosts lose the user''s live session, the sibling staging host included (#182)');
select is(pg_temp.revoked_at('t201rvlt'), '12:45',
  '45 a row created after p_now is revoked at its own created_at, so revoked_at >= created_at holds');
select is(pg_temp.revoked_at('t201rvol'), '11:30',
  '46 a session already signed out keeps its original revocation time');
select is(pg_temp.revoked_at('t201rvc2'), 'live',
  '47 the same user''s session in company2 is untouched: a company1 reset stays in company1 (#182)');
select is(pg_temp.revoked_at('t201rvow'), 'live',
  '48 another user''s session on the same host is untouched');
select is(
  toi_identity.revoke_user_sessions_v1('00000000-0000-4000-8000-0000000000a2', 'company1.terraoi.app',
                                       timestamptz '2026-11-14 12:30:00+00'),
  true,
  '49 a user with no live session still gets true: zero rows revoked is a revocation that ran (#183)');

select throws_ok(
  $$ select toi_identity.revoke_user_sessions_v1('00000000-0000-4000-8000-0000000000a4', 'nowhere.terraoi.app', timestamptz '2026-11-14 12:30:00+00') $$,
  'P0002', 'host does not resolve to an active organisation',
  '50 an unknown host raises; it is never read as "nothing to revoke" (#182)');
select throws_ok(
  $$ select toi_identity.revoke_user_sessions_v1('00000000-0000-4000-8000-0000000000a4', 't201-suspended.terraoi.app', timestamptz '2026-11-14 12:30:00+00') $$,
  'P0002', 'host does not resolve to an active organisation',
  '51 an active host of a suspended organisation raises');
select throws_ok(
  $$ select toi_identity.revoke_user_sessions_v1('00000000-0000-4000-8000-0000000000a4', 't201-retired.terraoi.app', timestamptz '2026-11-14 12:30:00+00') $$,
  'P0002', 'host does not resolve to an active organisation',
  '52 an inactive host of an active organisation raises, as resolve_tenant_host returns no row for it');
select throws_ok(
  $$ select toi_identity.revoke_user_sessions_v1('00000000-0000-4000-8000-0000000000a4', 'Company1.terraoi.app:443', timestamptz '2026-11-14 12:30:00+00') $$,
  '22023', 'host must be a normalized bare hostname',
  '53 a host that is not a normalized bare hostname raises 22023, the resolve_tenant_host guard');
select throws_ok(
  $$ select toi_identity.revoke_user_sessions_v1(null, 'company1.terraoi.app', timestamptz '2026-11-14 12:30:00+00') $$,
  '22023', 'user id and time are required',
  '54 a null user id raises 22023');

select ok(
  not has_function_privilege('anon', 'toi_identity.revoke_user_sessions_v1(uuid, text, timestamptz)', 'execute')
  and not has_function_privilege('authenticated', 'toi_identity.revoke_user_sessions_v1(uuid, text, timestamptz)', 'execute')
  and not has_function_privilege('service_role', 'toi_identity.revoke_user_sessions_v1(uuid, text, timestamptz)', 'execute'),
  '55 anon, authenticated and service_role cannot execute revoke_user_sessions_v1 (#184)');
select ok(has_function_privilege('toi_session_worker', 'toi_identity.revoke_user_sessions_v1(uuid, text, timestamptz)', 'execute'),
  '56 toi_session_worker can execute revoke_user_sessions_v1 (#184)');

-- Runtime, as the worker: it holds no privilege on public, so this proves the definer resolves the
-- host itself. Captured under the role (016 pattern) and asserted after reset.
create function pg_temp.try_revoke_as_worker() returns text
language plpgsql security invoker as $fn$
begin
  begin
    return toi_identity.revoke_user_sessions_v1('00000000-0000-4000-8000-0000000000a4',
      'company2.terraoi.app', timestamptz '2026-11-14 12:30:00+00')::text;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

grant toi_session_worker to postgres;
set local role toi_session_worker;
create temporary table t_worker_revoke (result text not null);
insert into t_worker_revoke select pg_temp.try_revoke_as_worker();
reset role;

select is((select result from t_worker_revoke) || ' ' || pg_temp.revoked_at('t201rvc2'), 'true 12:30',
  '57 (final) toi_session_worker runs it at runtime: a company2 reset revokes the company2 session');

-- ----------------------------------- 58–72: the Entra issuer read, entra_allowed_issuers_v1 (#185)
-- Company1 permits two issuers and company2 one. The suspended organisation from 43–57 has a row of its
-- own, so its empty answer is a refusal and not a missing fixture; the new active organisation has none.
insert into public.organisations (id, slug, display_name, status, locale, timezone)
values ('44444444-4444-4444-8444-444444444444', 't201-no-issuers', 'T201 No Issuers', 'active', 'en', 'UTC');
insert into public.tenant_domains (organisation_id, host, kind, status) values
  ('44444444-4444-4444-8444-444444444444', 't201-no-issuers.terraoi.app', 'tenant', 'active');
insert into public.tenant_entra_issuers (organisation_id, issuer_tenant_id) values
  ('11111111-1111-4111-8111-111111111111', '7b2f0000-0000-4000-8000-0000000000ab'),
  ('11111111-1111-4111-8111-111111111111', '6f1e0000-0000-4000-8000-0000000000aa'),
  ('22222222-2222-4222-8222-222222222222', '8c3a0000-0000-4000-8000-0000000000bb'),
  ('33333333-3333-4333-8333-333333333333', '9d4b0000-0000-4000-8000-0000000000cc');

-- The read as its array text, or its SQLSTATE. Dynamic SQL, so EXECUTE is checked as the current role
-- on every call (see try_redeem_uncached above).
create function pg_temp.try_issuers(p_host text) returns text
language plpgsql security invoker set search_path = pg_temp as $fn$
declare
  r text;
begin
  begin
    execute 'select public.entra_allowed_issuers_v1($1)::text' into r using p_host;
    return coalesce(r, 'null');
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create temp table t_issuers (case_name text primary key, result text);
grant insert on t_issuers to authenticated, anon;

-- …b1 is company2's owner; …e2 holds no membership anywhere (29), the caller this read exists for.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_issuers values
  ('c2_host', pg_temp.try_issuers('company2.terraoi.app')),
  ('c1_org_id', pg_temp.try_issuers('11111111-1111-4111-8111-111111111111')),
  ('c1_slug', pg_temp.try_issuers('company1'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e2';
insert into t_issuers values
  ('c1_host', pg_temp.try_issuers('company1.terraoi.app')),
  ('c1_staging', pg_temp.try_issuers('company1-staging.terraoi.app')),
  ('no_issuers', pg_temp.try_issuers('t201-no-issuers.terraoi.app')),
  ('unknown', pg_temp.try_issuers('nowhere.terraoi.app')),
  ('suspended', pg_temp.try_issuers('t201-suspended.terraoi.app')),
  ('retired', pg_temp.try_issuers('t201-retired.terraoi.app')),
  ('malformed', pg_temp.try_issuers('Company1.terraoi.app:443')),
  ('padded', pg_temp.try_issuers(' company1.terraoi.app')),
  ('null_host', pg_temp.try_issuers(null));
reset role;

set local request.jwt.claim.sub = '';
set local role anon;
insert into t_issuers values ('anon', pg_temp.try_issuers('company1.terraoi.app'));
reset role;

select is((select result from t_issuers where case_name = 'c1_host'),
  '{6f1e0000-0000-4000-8000-0000000000aa,7b2f0000-0000-4000-8000-0000000000ab}',
  '58 company1''s host answers company1''s issuers, to a signed-in identity that holds no membership yet');
select is((select result from t_issuers where case_name = 'c1_staging'),
  (select result from t_issuers where case_name = 'c1_host'),
  '59 company1''s other active host resolves to the same tenant and the same list');
select is((select result from t_issuers where case_name = 'c2_host'), '{8c3a0000-0000-4000-8000-0000000000bb}',
  '60 company2''s host answers company2''s issuer and none of company1''s (#185)');
select is(
  (select string_agg(result, ' ' order by case_name) from t_issuers where case_name in ('c1_org_id', 'c1_slug')),
  '{} {}',
  '61 naming company1 by its organisation id or its slug answers nothing: only a host is a key');
select is(
  (select string_agg(pg_get_function_identity_arguments(p.oid), ' | ') from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'entra_allowed_issuers_v1'),
  'p_host text',
  '62 there is one signature and its only argument is the host: no overload takes an organisation id');
select is((select result from t_issuers where case_name = 'no_issuers'), '{}',
  '63 an active tenant with no issuers answers an empty list');
select is((select result from t_issuers where case_name = 'unknown'),
  (select result from t_issuers where case_name = 'no_issuers'),
  '64 an unknown host answers exactly what a tenant with no issuers answers (#185)');
select is((select result from t_issuers where case_name = 'suspended'), '{}',
  '65 a suspended organisation''s active host answers nothing, though it has an issuer row (#185)');
select is((select result from t_issuers where case_name = 'retired'), '{}',
  '66 an inactive host of company1 answers nothing, as resolve_tenant_host returns no row for it');
select is(
  (select string_agg(result, ' ' order by case_name) from t_issuers where case_name in ('malformed', 'padded', 'null_host')),
  '22023 22023 22023',
  '67 a host that is not a normalized bare hostname raises 22023, the resolve_tenant_host guard');
select is((select result from t_issuers where case_name = 'anon'), '42501',
  '68 anon cannot execute the read at runtime');
select ok(
  has_function_privilege('authenticated', 'public.entra_allowed_issuers_v1(text)', 'execute')
  and not has_function_privilege('anon', 'public.entra_allowed_issuers_v1(text)', 'execute')
  and not has_function_privilege('service_role', 'public.entra_allowed_issuers_v1(text)', 'execute'),
  '69 authenticated alone holds EXECUTE: not anon, not service_role (FAQ-0010)');
select ok(
  (select c.relrowsecurity from pg_class c where c.oid = 'public.tenant_entra_issuers'::regclass)
  and not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'tenant_entra_issuers'),
  '70 tenant_entra_issuers has RLS on and no policy');
select ok(
  not exists (
    select 1 from unnest(array['anon', 'authenticated', 'service_role']) as r(role_name)
     where has_table_privilege(r.role_name::name, 'public.tenant_entra_issuers',
                               'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER')),
  '71 and no request role holds any privilege on it, so the definer functions are the only reads and there is no write');
select throws_ok(
  $$ insert into public.tenant_entra_issuers (organisation_id, issuer_tenant_id)
     values ('44444444-4444-4444-8444-444444444444', '6F1E0000-0000-4000-8000-0000000000AA') $$,
  '23514', null,
  '72 an upper-case issuer id cannot be stored: the gate compares exactly, so it would match nobody');

-- ------------------------- 73–82: the Microsoft button's yes/no read, entra_sign_in_available_v1 (#557)
-- Same hosts and issuer rows as 58–72: company1, company2 and the suspended organisation have issuers.
create function pg_temp.try_available(p_host text) returns text
language plpgsql security invoker set search_path = pg_temp as $fn$
declare
  r text;
begin
  begin
    execute 'select public.entra_sign_in_available_v1($1)::text' into r using p_host;
    return coalesce(r, 'null');
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create temp table t_available (case_name text primary key, result text);
grant insert on t_available to authenticated, anon;

-- The login page's own role: the publishable key, nobody signed in.
set local request.jwt.claim.sub = '';
set local role anon;
insert into t_available values
  ('c1_host', pg_temp.try_available('company1.terraoi.app')),
  ('c1_staging', pg_temp.try_available('company1-staging.terraoi.app')),
  ('c2_host', pg_temp.try_available('company2.terraoi.app')),
  ('no_issuers', pg_temp.try_available('t201-no-issuers.terraoi.app')),
  ('unknown', pg_temp.try_available('nowhere.terraoi.app')),
  ('suspended', pg_temp.try_available('t201-suspended.terraoi.app')),
  ('retired', pg_temp.try_available('t201-retired.terraoi.app')),
  ('c1_org_id', pg_temp.try_available('11111111-1111-4111-8111-111111111111')),
  ('c1_slug', pg_temp.try_available('company1')),
  ('malformed', pg_temp.try_available('Company1.terraoi.app:443')),
  ('padded', pg_temp.try_available(' company1.terraoi.app')),
  ('null_host', pg_temp.try_available(null));
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_available values ('signed_in', pg_temp.try_available('company1.terraoi.app'));
reset role;

select is(
  (select string_agg(result, ' ' order by case_name) from t_available where case_name in ('c1_host', 'c1_staging', 'c2_host')),
  'true true true',
  '73 before sign-in, every active host of a tenant with an issuer answers yes (#557)');
select is((select result from t_available where case_name = 'no_issuers'), 'false',
  '74 an active tenant with no issuers answers no');
select is((select result from t_available where case_name = 'unknown'),
  (select result from t_available where case_name = 'no_issuers'),
  '75 an unknown host answers exactly what a tenant with no issuers answers (#557)');
select is((select result from t_available where case_name = 'suspended'), 'false',
  '76 a suspended organisation''s active host answers no, though it has an issuer row');
select is((select result from t_available where case_name = 'retired'), 'false',
  '77 an inactive host of company1 answers no, though company1 has issuers');
select is(
  (select string_agg(result, ' ' order by case_name) from t_available where case_name in ('c1_org_id', 'c1_slug')),
  'false false',
  '78 naming company1 by its organisation id or its slug answers no: only a host is a key');
select is(
  (select string_agg(result, ' ' order by case_name) from t_available where case_name in ('malformed', 'padded', 'null_host')),
  '22023 22023 22023',
  '79 a host that is not a normalized bare hostname raises 22023, the resolve_tenant_host guard');
select is(
  (select string_agg(pg_get_function_identity_arguments(p.oid) || ' -> ' || pg_get_function_result(p.oid), ' | ')
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'entra_sign_in_available_v1'),
  'p_host text -> boolean',
  '80 there is one signature: it takes only the host and returns only a boolean, so no issuer id can leave it');
select is((select result from t_available where case_name = 'signed_in'), '42501',
  '81 a signed-in user cannot execute it at runtime: the login page asks with the publishable key');
select ok(
  has_function_privilege('anon', 'public.entra_sign_in_available_v1(text)', 'execute')
  and not has_function_privilege('authenticated', 'public.entra_sign_in_available_v1(text)', 'execute')
  and not has_function_privilege('service_role', 'public.entra_sign_in_available_v1(text)', 'execute'),
  '82 anon alone holds EXECUTE: not authenticated, not service_role (FAQ-0010)');

-- ----------------------------------- 83–88: redeem_invitation_v1 for an identity that already has a profile
-- …e7 is an active company1 contributor with a profile, invited to company2 as a member. The profile's
-- display name and dates are fixed values the claim would not write, so an overwrite is visible.
insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  created_at, updated_at, raw_app_meta_data, raw_user_meta_data
) values
  ('00000000-0000-4000-8000-0000000000e7', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'HasProfile@Company1.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Provider Name"}'::jsonb);
insert into public.profiles (id, email, display_name, created_at) values
  ('00000000-0000-4000-8000-0000000000e7', 'hasprofile@company1.test', 'Synthetic Existing Profile',
   timestamptz '2026-01-02 03:04:05+00');
insert into public.organisation_memberships (id, organisation_id, user_id, status, invited_at, joined_at) values
  ('e7000000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '00000000-0000-4000-8000-0000000000e7', 'active',
   timestamptz '2026-01-02 03:04:05+00', timestamptz '2026-01-03 03:04:05+00');
insert into public.membership_roles (organisation_id, membership_id, role_id) values
  ('11111111-1111-4111-8111-111111111111', 'e7000000-0000-4000-8000-000000000001',
   '31000000-0000-4000-8000-000000000004');
insert into public.tenant_invitations (id, organisation_id, email, role_id, status, invited_by, expires_at) values
  ('e0000000-0000-4000-8000-000000000009', '22222222-2222-4222-8222-222222222222', 'hasprofile@company1.test',
   '32000000-0000-4000-8000-000000000001', 'pending', '00000000-0000-4000-8000-0000000000b1', now() + interval '7 days');

-- Every profile row for this person, by identity or by address, whole: a second row or a changed column shows.
create function pg_temp.profile_rows() returns text
language sql security invoker set search_path = pg_temp as $fn$
  select string_agg(to_jsonb(p)::text, ' ' order by p.id) from public.profiles p
   where p.id = '00000000-0000-4000-8000-0000000000e7' or p.email = 'hasprofile@company1.test';
$fn$;

-- Everything they hold outside company2, whole rows: memberships, then the roles on them.
create function pg_temp.held_elsewhere() returns text
language sql security invoker set search_path = pg_temp as $fn$
  select (select string_agg(to_jsonb(m)::text, ' ' order by m.id) from public.organisation_memberships m
           where m.user_id = '00000000-0000-4000-8000-0000000000e7'
             and m.organisation_id <> '22222222-2222-4222-8222-222222222222')
    || ' | ' ||
         (select string_agg(to_jsonb(mr)::text, ' ' order by mr.id) from public.membership_roles mr
            join public.organisation_memberships m on m.id = mr.membership_id
           where m.user_id = '00000000-0000-4000-8000-0000000000e7'
             and m.organisation_id <> '22222222-2222-4222-8222-222222222222');
$fn$;

insert into t_claim values
  ('link_profile_before', pg_temp.profile_rows()),
  ('link_elsewhere_before', pg_temp.held_elsewhere());
insert into t_counts select 'before_link', 'profiles', count(*)::int from public.profiles;
insert into t_counts select 'before_link', 'users', count(*)::int from auth.users;

select is(
  pg_temp.footprint('00000000-0000-4000-8000-0000000000e7') || ' '
  || ((select result from t_claim where case_name = 'link_profile_before') is not null
      and (select result from t_claim where case_name = 'link_elsewhere_before') is not null)::text,
  '1/1/1 true',
  '83 (fixture) the invitee already has one profile, one company1 membership and one role, and both snapshots hold rows');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e7';
insert into t_claim values ('link_claim', pg_temp.try_redeem('22222222-2222-4222-8222-222222222222'));
reset role;

select is(
  (select result from t_claim where case_name = 'link_claim') || ' '
  || pg_temp.invite_status('e0000000-0000-4000-8000-000000000009'),
  'redeemed accepted',
  '84 an identity that already has a profile redeems company2''s invitation');
select is(pg_temp.profile_rows(), (select result from t_claim where case_name = 'link_profile_before'),
  '85 the existing profile row is reused unchanged, and no second row exists for the identity or the address');
select is(
  (select count(*)::int from public.profiles)::text || '/' || (select count(*)::int from auth.users)::text,
  (select n from t_counts where phase = 'before_link' and what = 'profiles')::text || '/'
  || (select n from t_counts where phase = 'before_link' and what = 'users')::text,
  '86 the claim added no profile and no identity anywhere');
select is(
  pg_temp.footprint('00000000-0000-4000-8000-0000000000e7') || ' '
  || (select string_agg(m.status || ':' || (m.joined_at is not null)::text || ':' || mr.role_id::text, ',')
        from public.organisation_memberships m
        left join public.membership_roles mr on mr.membership_id = m.id
       where m.user_id = '00000000-0000-4000-8000-0000000000e7'
         and m.organisation_id = '22222222-2222-4222-8222-222222222222'),
  '1/2/2 active:true:32000000-0000-4000-8000-000000000001',
  '87 exactly one membership was added: company2, active and joined, with the invited role');
select is(pg_temp.held_elsewhere(), (select result from t_claim where case_name = 'link_elsewhere_before'),
  '88 the company1 membership and its role are exactly as they were');

-- ================================================================ 89–93: an address that differs only in case (T-102 box 5)
-- 21–22 above are already this claim: …e1's verified address is `NewHire@Company1.test` and invitation
-- …001 is bound to `newhire@company1.test`. Pinned here so an edit to either fixture cannot quietly turn
-- 21–22 into a same-spelling claim.
select is(
  (select u.email from auth.users u where u.id = '00000000-0000-4000-8000-0000000000e1') || ' '
  || (select i.email from public.tenant_invitations i where i.id = 'e0000000-0000-4000-8000-000000000001'),
  'NewHire@Company1.test newhire@company1.test',
  '89 (fixture) the identity that redeemed in 21 holds a mixed-case verified address and its invitation the lower-case one: they differ only in case');

-- An invitation cannot itself be bound to a mixed-case address, so no spelling of an invitation exists
-- for a raw comparison to match.
create temp table t_case (case_name text primary key, result text);
do $do$
begin
  begin
    insert into public.tenant_invitations (id, organisation_id, email, role_id, status, invited_by, expires_at)
    values ('e0000000-0000-4000-8000-00000000000c', '11111111-1111-4111-8111-111111111111', 'Case.Hire@Company1.TEST',
            '31000000-0000-4000-8000-000000000001', 'pending', '00000000-0000-4000-8000-0000000000a1', now() + interval '7 days');
    insert into t_case values ('mixed_invitation', 'stored');
  exception when others then
    insert into t_case values ('mixed_invitation', sqlstate::text);
  end;
end;
$do$;

select is((select result from t_case where case_name = 'mixed_invitation'), '23514',
  '90 an invitation cannot be bound to a mixed-case address (tenant_invitations CHECK): the bound address is always the canonical one');

-- Teeth. A second identity, verified, never signed in, whose address differs from its invitation only
-- in case. Ids …e8 and …00a are new to this file.
insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  created_at, updated_at, raw_app_meta_data, raw_user_meta_data
) values
  ('00000000-0000-4000-8000-0000000000e8', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'Case.Hire@Company1.TEST',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Case Variant Invitee"}'::jsonb);

insert into public.tenant_invitations (id, organisation_id, email, role_id, status, invited_by, expires_at) values
  ('e0000000-0000-4000-8000-00000000000a', '11111111-1111-4111-8111-111111111111', 'case.hire@company1.test',
   '31000000-0000-4000-8000-000000000001', 'pending', '00000000-0000-4000-8000-0000000000a1', now() + interval '7 days');

-- Take the normalization line out of the function, in this transaction only. The definition is kept so
-- it can be put back; `create or replace` keeps the grants and the owner.
create temp table t_definition (original text, occurrences integer);
insert into t_definition
  select d.def,
         (length(d.def) - length(replace(d.def, 'v_email := lower(btrim(v_email));', '')))
           / length('v_email := lower(btrim(v_email));')
    from (select pg_get_functiondef('public.redeem_invitation_v1(uuid,text)'::regprocedure) as def) d;

select is((select occurrences from t_definition), 1::int,
  '91 (teeth, fixture) redeem_invitation_v1 normalizes the verified address in exactly one line, the line removed next');

do $do$
begin
  execute replace((select original from t_definition), 'v_email := lower(btrim(v_email));', '');
end;
$do$;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e8';
insert into t_claim values ('case_raw', pg_temp.try_redeem_uncached('11111111-1111-4111-8111-111111111111'));
reset role;

select is(
  (select result from t_claim where case_name = 'case_raw') || ' '
  || pg_temp.invite_status('e0000000-0000-4000-8000-00000000000a') || ' '
  || pg_temp.footprint('00000000-0000-4000-8000-0000000000e8'),
  'not_found pending 0/0/0',
  '92 (teeth) without that line the mixed-case identity finds no invitation and nothing is written: a raw comparison is not how case is handled');

do $do$
begin
  execute (select original from t_definition);
end;
$do$;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000e8';
insert into t_claim values ('case_normalized', pg_temp.try_redeem_uncached('11111111-1111-4111-8111-111111111111'));
reset role;

select is(
  (select result from t_claim where case_name = 'case_normalized') || ' '
  || pg_temp.invite_status('e0000000-0000-4000-8000-00000000000a') || ' '
  || pg_temp.footprint('00000000-0000-4000-8000-0000000000e8') || ' '
  || (select string_agg(p.email, ',') from public.profiles p where p.id = '00000000-0000-4000-8000-0000000000e8') || ' '
  || (select count(*)::int from public.profiles p where lower(p.email) = 'case.hire@company1.test')::text,
  'redeemed accepted 1/1/1 case.hire@company1.test 1',
  '93 with the function as merged, the same identity makes the one claim there is: redeemed once, and its only profile holds the canonical address, never the mixed-case one');

select * from finish();
rollback;
