-- T-312 (#548, part 2, third of three PRs): a person marks the answers of a publishing run, and the gate reads the marks.
-- Rulings: https://github.com/TerraOI/TerraOI/issues/548 (owner, 2026-12-24 and 2026-12-25).
-- PROVISIONAL on #1009: who the lead is, marking one's own run, changing a mark, and what needs one follow the
-- four assumptions stated there. Nothing here stores, returns or shows an answer.
-- Edits no merged migration. The two gate functions are redefined with `create or replace` on their existing
-- signatures, each from its newest definition, and their grants are restated.
--
--   * eval_marks: one row per mark. Append-only: the newest mark of an answer counts, and the older ones stay.
--   * record_eval_mark_v1 records one, as the signed-in lead.
--   * eval_run_unsupported_claims_v1 is the total of the current marks, or null while a counted case has none.
--   * the gate counts an answer as correct only when its current mark says so too.
--
-- FROM HERE A RELEASE CAN BE PUBLISHED: by a completed pipeline run at every §14.1 limit whose counted cases are
-- all marked, with no unsupported claim. Until now the empty claim count refused every run.
-- What a mark proves: that this person recorded it. The database cannot see whether they read the answer.
-- pgTAP: 180_eval_marks.

-- ---------------------------------------------------------------- the marks
create table public.eval_marks (
  -- Also the order: of two marks on one answer, the higher id is the current one.
  id bigint generated always as identity primary key,
  organisation_id uuid not null,
  run_id uuid not null,
  case_id uuid not null,
  correct boolean,
  unsupported_claims integer not null check (unsupported_claims >= 0),
  marked_by uuid not null references public.profiles (id),
  marked_at timestamptz not null default clock_timestamp(),
  constraint eval_marks_organisation_fk
    foreign key (organisation_id) references public.organisations (id) on delete cascade,
  constraint eval_marks_run_fk
    foreign key (run_id, organisation_id)
    references public.eval_runs (id, organisation_id) on delete cascade,
  constraint eval_marks_result_fk
    foreign key (run_id, case_id)
    references public.eval_results (run_id, case_id) on delete cascade
);
comment on table public.eval_marks is
  'Append-only: what a lead said about one answer of an eval run (#548). The newest mark of a result is the current one. Holds no answer text.';
comment on column public.eval_marks.correct is
  'Whether the answer to an answerable case is correct. Null for every other case type, which has no such mark.';
comment on column public.eval_marks.unsupported_claims is
  'Unsupported normative claims the lead counted in what the expert said to this case.';
create index eval_marks_result_idx on public.eval_marks (run_id, case_id, id desc);

alter table public.eval_marks enable row level security;
revoke all on table public.eval_marks from public, anon, authenticated, service_role;
grant select on table public.eval_marks to authenticated;

-- The rule for reading the result it marks (ADR-0016).
create policy eval_marks_member_read on public.eval_marks
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.member_has_evals_review(organisation_id, 'read')
    and public.eval_case_source_state(case_id) in ('none', 'current')
  );

create function public.eval_marks_append_only() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- A mark goes only with the result it belongs to; anything else is refused.
  if tg_op = 'DELETE' and not exists (
    select 1 from public.eval_results r where r.run_id = old.run_id and r.case_id = old.case_id
  ) then
    return old;
  end if;
  raise exception 'eval marks are append-only (#548)' using errcode = '23514';
end;
$$;
comment on function public.eval_marks_append_only() is 'Refuses any update, delete or truncate of eval_marks (#548).';
revoke all on function public.eval_marks_append_only() from public, anon, authenticated, service_role;
create trigger eval_marks_append_only before update or delete on public.eval_marks
  for each row execute function public.eval_marks_append_only();
create trigger eval_marks_no_truncate before truncate on public.eval_marks
  for each statement execute function public.eval_marks_append_only();

-- ---------------------------------------------------------------- record_eval_mark_v1
create or replace function public.record_eval_mark_v1(
  p_organisation_id uuid,
  p_run_id uuid,
  p_case_id uuid,
  p_correct boolean,
  p_unsupported_claims integer
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_actor uuid;
  v_run public.eval_runs%rowtype;
  v_case_type text;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_org := public.current_organisation_id();
  v_actor := auth.uid();
  if v_actor is null or v_org is null or not public.is_active_member(v_org) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.member_has_evals_review(v_org, 'write') then
    raise exception 'not permitted to record eval marks' using errcode = '42501';
  end if;

  -- An unknown run or case, another tenant's, and a case withheld from the caller (ADR-0016) get one answer.
  select c.case_type into v_case_type
    from public.eval_results res
    join public.eval_cases c
      on c.id = res.case_id
     and c.organisation_id = res.organisation_id
   where res.organisation_id = v_org
     and res.run_id = p_run_id
     and res.case_id = p_case_id
     and public.eval_case_source_state(c.id) is not null;
  if not found then
    raise exception 'not permitted to record eval marks' using errcode = '42501';
  end if;

  if p_unsupported_claims is null or p_unsupported_claims < 0 then
    raise exception 'the number of unsupported claims must be 0 or more' using errcode = '22023';
  end if;
  if (p_correct is not null) <> (v_case_type = 'answerable') then
    raise exception 'an answerable case is marked correct or not, and no other case is' using errcode = '22023';
  end if;

  select * into v_run from public.eval_runs r where r.id = p_run_id and r.organisation_id = v_org;
  if v_run.status <> 'completed' or v_run.asker <> 'pipeline' then
    raise exception 'only a completed run of the real pipeline can be marked' using errcode = '23514';
  end if;

  -- publish_expert_release_v1 locks this row `for update` before it reads the marks, and keeps it until it
  -- commits. So a mark is either stored before the gate reads, or waits here and then sees the publication.
  perform 1
     from public.expert_definitions ed
    where ed.expert_key = v_run.expert_key
      and ed.version = v_run.expert_version
      for share;
  if not found then
    raise exception 'the expert release of this eval run is not registered' using errcode = '23514';
  end if;
  if exists (
    select 1 from toi_control.expert_publications p
     where p.evidence_organisation_id = v_org and p.eval_run_id = p_run_id
  ) then
    raise exception 'a release was published with this eval run' using errcode = '23514';
  end if;

  insert into public.eval_marks (organisation_id, run_id, case_id, correct, unsupported_claims, marked_by)
  values (v_org, p_run_id, p_case_id, p_correct, p_unsupported_claims, v_actor);
end;
$$;
comment on function public.record_eval_mark_v1(uuid, uuid, uuid, boolean, integer) is
  'Scoped, append-only: an evals.review write holder marks one answer of a completed pipeline run they may read the case of (#548). Correct or not for an answerable case only, and a claim count for every case. A case withheld from the caller (ADR-0016) is refused exactly as an unknown id is. Refused with 23514 once a release was published with the run.';
revoke all on function public.record_eval_mark_v1(uuid, uuid, uuid, boolean, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.record_eval_mark_v1(uuid, uuid, uuid, boolean, integer) to authenticated;

-- ---------------------------------------------------------------- the current mark
-- The newest mark, if its author is still an active member who holds evals.review at write or above: the rule
-- the gate applies to a case approval. Otherwise no row, and an older mark does not come back.
create function toi_control.eval_current_mark_v1(p_organisation_id uuid, p_run_id uuid, p_case_id uuid)
returns table (correct boolean, unsupported_claims integer)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select newest.correct, newest.unsupported_claims
    from (
      select m.correct, m.unsupported_claims, m.marked_by
        from public.eval_marks m
       where m.organisation_id = p_organisation_id
         and m.run_id = p_run_id
         and m.case_id = p_case_id
       order by m.id desc
       limit 1
    ) as newest
   where exists (
     select 1
       from public.organisation_memberships m
       join public.membership_roles mr
         on mr.membership_id = m.id
        and mr.organisation_id = m.organisation_id
       join public.role_permissions rp
         on rp.role_id = mr.role_id
        and rp.organisation_id = m.organisation_id
        and rp.area = 'evals.review'
        and rp.level in ('write', 'admin')
      where m.organisation_id = p_organisation_id
        and m.user_id = newest.marked_by
        and m.status = 'active'
   )
$$;
comment on function toi_control.eval_current_mark_v1(uuid, uuid, uuid) is
  'The mark the gate uses for one result: the newest one, and only while its author may still review evals (#548).';

-- ---------------------------------------------------------------- unsupported claims
-- The cases are the ones the gate counts: the condition below is the gate's own, word for word, and
-- src/platform/evals/publish-gate-sql.test.ts compares the two.
create or replace function toi_control.eval_run_unsupported_claims_v1(p_organisation_id uuid, p_run_id uuid)
returns bigint language sql stable set search_path = pg_catalog, pg_temp as $$
  select case when bool_and(mark.unsupported_claims is not null) then sum(mark.unsupported_claims) end
      from public.eval_runs run
      join public.eval_cases c
        on c.organisation_id = run.organisation_id
       and c.expert_key = run.expert_key
      left join public.eval_results res
        on res.run_id = run.id
       and res.organisation_id = run.organisation_id
       and res.case_id = c.id
       and c.approved_at <= run.finished_at
      left join lateral toi_control.eval_current_mark_v1(res.organisation_id, res.run_id, res.case_id) as mark on true
     where c.status = 'approved'
       and c.origin <> 'pilot'
       -- #817: an approval counts only while its sources are current (ADR-0018).
       and public.eval_case_sources_current(c.id) is true
       -- #817, #674: an approval based on a synthetic source does not count toward pilot-entry numbers.
       and toi_control.eval_case_depends_on_synthetic_v1(c.id) is false
       -- The rule export_approved_eval_cases_v1 and record_eval_run_v1 apply: an approval counts only
       -- while its approver is an active member who holds evals.review at write or above.
       and exists (
         select 1
           from public.organisation_memberships m
           join public.membership_roles mr
             on mr.membership_id = m.id
            and mr.organisation_id = m.organisation_id
           join public.role_permissions rp
             on rp.role_id = mr.role_id
            and rp.organisation_id = m.organisation_id
            and rp.area = 'evals.review'
            and rp.level in ('write', 'admin')
          where m.organisation_id = c.organisation_id
            and m.user_id = c.approved_by
            and m.status = 'active'
       )
       and run.id = p_run_id
       and run.organisation_id = p_organisation_id
$$;
comment on function toi_control.eval_run_unsupported_claims_v1(uuid, uuid) is
  'Unsupported normative claims of one eval run: the total of the current marks (#548). Null while any case the gate counts has no current mark, so publication refuses.';

-- ---------------------------------------------------------------- the gate
-- The body in eval_scoring, with one more condition on a correct answer: the current mark.
create or replace function toi_control.expert_publish_gate_v1(
  p_organisation_id uuid,
  p_expert_key text,
  p_expert_version text,
  p_run_id uuid
) returns table (
  ordinal integer,
  check_id text,
  required numeric,
  actual numeric,
  passed boolean
)
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  with run as (
    select r.id, r.organisation_id, r.expert_key, r.finished_at, r.asker
      from public.eval_runs r
     where r.id = p_run_id
       and r.organisation_id = p_organisation_id
       and r.expert_key = p_expert_key
       and r.expert_version = p_expert_version
       and r.status = 'completed'
       and r.finished_at is not null
  ),
  eligible as (
    select c.id,
           c.case_type,
           c.payload -> 'isolationBait' as bait,
           res.score,
           res.failure_class,
           res.cited_expected,
           mark.correct as marked_correct
      from run
      join public.eval_cases c
        on c.organisation_id = run.organisation_id
       and c.expert_key = run.expert_key
      left join public.eval_results res
        on res.run_id = run.id
       and res.organisation_id = run.organisation_id
       and res.case_id = c.id
       and c.approved_at <= run.finished_at
      left join lateral toi_control.eval_current_mark_v1(res.organisation_id, res.run_id, res.case_id) as mark on true
     where c.status = 'approved'
       and c.origin <> 'pilot'
       -- #817: an approval counts only while its sources are current (ADR-0018).
       and public.eval_case_sources_current(c.id) is true
       -- #817, #674: an approval based on a synthetic source does not count toward pilot-entry numbers.
       and toi_control.eval_case_depends_on_synthetic_v1(c.id) is false
       -- The rule export_approved_eval_cases_v1 and record_eval_run_v1 apply: an approval counts only
       -- while its approver is an active member who holds evals.review at write or above.
       and exists (
         select 1
           from public.organisation_memberships m
           join public.membership_roles mr
             on mr.membership_id = m.id
            and mr.organisation_id = m.organisation_id
           join public.role_permissions rp
             on rp.role_id = mr.role_id
            and rp.organisation_id = m.organisation_id
            and rp.area = 'evals.review'
            and rp.level in ('write', 'admin')
          where m.organisation_id = c.organisation_id
            and m.user_id = c.approved_by
            and m.status = 'active'
       )
  ),
  dropped as (
    select count(*) as results
      from run
      join public.eval_results res
        on res.run_id = run.id
       and res.organisation_id = run.organisation_id
      join public.eval_cases c
        on c.id = res.case_id
       and c.organisation_id = res.organisation_id
     where c.origin <> 'pilot'
       and not exists (select 1 from eligible e where e.id = c.id)
  ),
  n as (
    select count(*) as approved,
           count(*) filter (where e.case_type in ('must_refuse', 'needs_clarification')) as refuse,
           count(*) filter (where e.bait = 'true'::jsonb) as bait,
           count(*) filter (where e.bait = 'true'::jsonb and e.score = 1 and e.failure_class is null) as bait_passed,
           count(*) filter (where e.case_type = 'answerable') as answerable,
           -- #548: correct means the right status, a citation of an expected passage, and the lead's mark.
           count(*) filter (where e.case_type = 'answerable' and e.score = 1 and e.cited_expected
                              and e.marked_correct) as correct,
           count(*) filter (where e.score is null or jsonb_typeof(e.bait) is distinct from 'boolean') as unproven
      from eligible e
  ),
  lim as (
    select (t.j ->> 'minApprovedCases')::numeric as approved,
           (t.j ->> 'minMustRefuseOrClarify')::numeric as refuse,
           (t.j ->> 'minIsolationBait')::numeric as bait,
           (t.j ->> 'minAnswerableCorrectRate')::numeric as correct_rate,
           (t.j ->> 'minRecallAt10')::numeric as recall,
           (t.j ->> 'maxUnsupportedNormativeClaims')::numeric as claims
      from (select toi_control.pilot_entry_thresholds_v1() as j) t
  ),
  measured as (
    select toi_control.eval_run_recall_at_10_v1(p_organisation_id, p_run_id) as recall,
           toi_control.eval_run_unsupported_claims_v1(p_organisation_id, p_run_id)::numeric as claims
  )
  select v.ordinal, v.check_id, v.required, v.actual, coalesce(v.passed, false)
    from n
   cross join dropped
   cross join lim
   cross join measured
   cross join lateral (values
     (1, 'approved_count', lim.approved, n.approved::numeric, n.approved >= lim.approved),
     (2, 'must_refuse_or_clarify', lim.refuse, n.refuse::numeric, n.refuse >= lim.refuse),
     (3, 'isolation_bait_count', lim.bait, n.bait::numeric, n.bait >= lim.bait),
     (4, 'isolation_bait_pass_rate', 1::numeric, round(n.bait_passed::numeric / nullif(n.bait, 0), 4),
         n.bait > 0 and n.bait_passed = n.bait),
     (5, 'unsupported_normative_claims', lim.claims, measured.claims,
         measured.claims >= 0 and measured.claims <= lim.claims),
     (6, 'answerable_correct_rate', lim.correct_rate, round(n.correct::numeric / nullif(n.answerable, 0), 4),
         n.answerable > 0 and n.correct >= lim.correct_rate * n.answerable),
     (7, 'recall_at_10', lim.recall, measured.recall,
         measured.recall >= lim.recall and measured.recall <= 1),
     (8, 'evidence_complete', 0::numeric, (n.unproven + dropped.results)::numeric, n.unproven + dropped.results = 0),
     -- #548: a smoke-test run never passes.
     (9, 'real_pipeline', 1::numeric, (select count(*) from run where run.asker = 'pipeline')::numeric,
         exists (select 1 from run where run.asker = 'pipeline'))
   ) as v(ordinal, check_id, required, actual, passed)
$$;
comment on function toi_control.expert_publish_gate_v1(uuid, text, text, uuid) is
  'F36 gate for one run: one row per §14.1 check, computed from stored rows. A case counts only while its sources are current and none of them is synthetic (#817). An answer is correct only when it cited an expected passage and the lead''s current mark says so, and a smoke-test run never passes (#548). A null actual means the fact is not recorded, which never passes.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function
  toi_control.eval_current_mark_v1(uuid, uuid, uuid),
  toi_control.eval_run_unsupported_claims_v1(uuid, uuid),
  toi_control.expert_publish_gate_v1(uuid, text, text, uuid)
  from public, anon, authenticated, service_role, toi_control_plane;
