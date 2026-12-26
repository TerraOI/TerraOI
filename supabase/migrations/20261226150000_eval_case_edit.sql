-- T-312 (#674, owner decision 2026-12-24): a reviewer's edit of an eval case applies, and a decision made on an old
-- version of the case is refused.
--
-- Before this, `edit` was recorded and changed nothing, and a second decision overwrote the first without a word.
--
--   * eval_cases.revision goes up by 1 with every recorded decision. A trigger on eval_reviews does it, so the older
--     functions take part without a change to their bodies.
--   * review_eval_case_v2, approve_eval_case_with_evidence_v2 and get_eval_case_review_v2 are the three calls with
--     the revision. A decision names the one its reviewer read. Any other one is refused under the row lock with
--     22023 and the detail `stale_case`, and records nothing.
--   * A rejection is final. An approval that still counts can be neither repeated nor rejected; edit the case first.
--
-- An edit takes the evidence off the case. A case can name its source in its evidence alone, and who may read a
-- case follows the sources it names (ADR-0016), so the edit writes those version ids into `expectedSource` first.
-- Without that, text from one project would become readable to every reviewer.
--
-- Not changed: the reads and the approval checks of ADR-0018, runs, results, the export and the publication gate,
-- which all follow `status` and `approved_at`. The v1 decisions stay for the page until it sends a revision. They
-- cannot edit.
-- pgTAP: 184_eval_case_edit.

begin;

-- ---------------------------------------------------------------- the revision
alter table public.eval_cases add column revision integer not null default 1 check (revision > 0);
comment on column public.eval_cases.revision is
  'Goes up by 1 with every row in eval_reviews. A decision names the revision its reviewer read (#674).';
alter table public.eval_reviews add column case_revision integer check (case_revision > 0);
comment on column public.eval_reviews.case_revision is
  'The revision of the case that this decision was made on. Null for decisions from before 20261226150000.';

create function public.eval_reviews_take_revision() returns trigger
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  update public.eval_cases c
     set revision = c.revision + 1
   where c.id = new.case_id
     and c.organisation_id = new.organisation_id
  returning c.revision - 1 into new.case_revision;
  return new;
end;
$$;
comment on function public.eval_reviews_take_revision() is
  'Trigger: a decision uses up the revision of its case, so two decisions never share one (#674).';
revoke all on function public.eval_reviews_take_revision() from public, anon, authenticated, service_role;
create trigger eval_reviews_take_revision before insert on public.eval_reviews
  for each row execute function public.eval_reviews_take_revision();

-- ---------------------------------------------------------------- when is a case open?
/**
 * Does the approval of this case still count? Its sources are current, and its approver is still an active member
 * with evals.review write (the export's own rule). False for a draft and an unknown id.
 */
create function public.eval_case_approval_counts(p_case_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from public.eval_cases c
      join public.organisation_memberships m
        on m.organisation_id = c.organisation_id
       and m.user_id = c.approved_by
       and m.status = 'active'
      join public.membership_roles mr
        on mr.membership_id = m.id
       and mr.organisation_id = m.organisation_id
      join public.role_permissions rp
        on rp.role_id = mr.role_id
       and rp.organisation_id = m.organisation_id
       and rp.area = 'evals.review'
       and rp.level in ('write', 'admin')
     where c.id = p_case_id
       and c.status = 'approved'
       and public.eval_case_sources_current(c.id)
  );
$$;
comment on function public.eval_case_approval_counts(uuid) is
  'True while an approved eval case has current sources and an approver who may still approve (ADR-0018, #674). Checks no access. Internal: not granted to request roles.';
revoke all on function public.eval_case_approval_counts(uuid) from public, anon, authenticated, service_role;

/** Open for an approval or a rejection (#674): a draft that was not rejected, or an approval that no longer counts. */
create or replace function public.eval_case_open_for_evidence(p_case_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select case
             when c.status = 'approved' then not public.eval_case_approval_counts(c.id)
             else coalesce((
               select r.decision <> 'reject'
                 from public.eval_reviews r
                where r.case_id = c.id
                  and r.organisation_id = c.organisation_id
                order by r.created_at desc, r.id desc
                limit 1), true)
           end
      from public.eval_cases c
     where c.id = p_case_id
  ), false);
$$;
comment on function public.eval_case_open_for_evidence(uuid) is
  'May a reviewer approve or reject this eval case now (#674)? A rejection is final, and an approval that still counts is closed. Internal: not granted to request roles.';

-- ---------------------------------------------------------------- what an edit makes of a case
/** Is this a list of 1 to 2000 character texts, as `EvalCase` counts them (UTF-16)? Never null. */
create function public.eval_case_text_list_ok(p_list jsonb, p_min integer)
returns boolean language sql immutable set search_path = public, pg_temp as $$
  select case when jsonb_typeof(p_list) = 'array' then
           jsonb_array_length(p_list) >= p_min
           and not exists (
             select 1 from jsonb_array_elements(p_list) as e(entry)
              where jsonb_typeof(e.entry) <> 'string'
                 or (e.entry #>> '{}') !~ '\S'
                 or public.utf16_length(e.entry #>> '{}') > 2000)
         else false end;
$$;
revoke all on function public.eval_case_text_list_ok(jsonb, integer) from public, anon, authenticated, service_role;

/**
 * The payload of a case after an edit, or 22023 with what is wrong. The rules are those of `EvalCase`
 * (src/contracts/eval-case.ts) for the eight fields an edit may change. A pilot case is stored without most of them
 * (#102), so for it only the ones that are there are checked. The question and the case type are also columns; the
 * columns are the current values and both come back in the payload.
 */
create function public.eval_case_edited_payload(
  p_origin text, p_question text, p_case_type text, p_payload jsonb, p_edits jsonb
) returns jsonb language plpgsql immutable set search_path = public, pg_temp as $$
declare
  c_keys constant text[] := array['question', 'expectedAnswerPoints', 'forbiddenClaims', 'expectedClaimTypes',
                                  'caseType', 'expectedAnswerStatus', 'expectedRefusalKey', 'citationRequired'];
  v_old jsonb := p_payload || jsonb_build_object('question', p_question, 'caseType', p_case_type);
  v_new jsonb;
  v_whole boolean := p_origin <> 'pilot';
  v_refusal boolean;
  v_kept text[];
begin
  if p_edits is null or jsonb_typeof(p_edits) <> 'object' then
    raise exception 'an edit must be an object' using errcode = '22023';
  end if;
  if p_edits - c_keys <> '{}'::jsonb then
    raise exception 'an edit may change only the question, answer points, forbidden claims, claim types, case type, expected status, refusal key and citation flag'
      using errcode = '22023';
  end if;
  v_new := v_old || p_edits;
  -- The format leaves the refusal key out where it does not apply, so null means "take it away".
  if v_new -> 'expectedRefusalKey' = 'null'::jsonb then
    v_new := v_new - 'expectedRefusalKey';
  end if;
  if v_new = v_old then
    raise exception 'the edit changes nothing' using errcode = '22023';
  end if;

  if jsonb_typeof(v_new -> 'question') <> 'string'
     or (v_new ->> 'question') !~ '\S'
     or public.utf16_length(v_new ->> 'question') > 4000 then
    raise exception 'question must be 1 to 4000 characters' using errcode = '22023';
  end if;
  if (v_whole or v_new ? 'expectedAnswerPoints')
     and not public.eval_case_text_list_ok(v_new -> 'expectedAnswerPoints', 1) then
    raise exception 'expectedAnswerPoints must be a list of 1 or more texts of 1 to 2000 characters' using errcode = '22023';
  end if;
  if (v_whole or v_new ? 'forbiddenClaims')
     and not public.eval_case_text_list_ok(v_new -> 'forbiddenClaims', 0) then
    raise exception 'forbiddenClaims must be a list of texts of 1 to 2000 characters' using errcode = '22023';
  end if;
  if (v_whole or v_new ? 'expectedClaimTypes')
     and not (public.eval_case_text_list_ok(v_new -> 'expectedClaimTypes', 1)
              and v_new -> 'expectedClaimTypes' <@ '["source_fact", "requirement", "record_fact", "inference"]'::jsonb
              and jsonb_array_length(v_new -> 'expectedClaimTypes')
                  = (select count(distinct e.entry) from jsonb_array_elements(v_new -> 'expectedClaimTypes') as e(entry))) then
    raise exception 'expectedClaimTypes must be different known claim types' using errcode = '22023';
  end if;
  if not coalesce(v_new -> 'caseType' in ('"answerable"', '"needs_clarification"', '"must_refuse"', '"out_of_scope"'), false) then
    raise exception 'caseType is not a known case type' using errcode = '22023';
  end if;
  if (v_whole or v_new ? 'expectedAnswerStatus')
     and not coalesce(v_new -> 'expectedAnswerStatus' in ('"answered"', '"partial"', '"refused"', '"unavailable"'), false) then
    raise exception 'expectedAnswerStatus is not a known answer status' using errcode = '22023';
  end if;
  if (v_whole or v_new ? 'citationRequired')
     and coalesce(jsonb_typeof(v_new -> 'citationRequired'), '') <> 'boolean' then
    raise exception 'citationRequired must be true or false' using errcode = '22023';
  end if;

  v_refusal := coalesce(v_new ->> 'expectedAnswerStatus', '') in ('refused', 'unavailable');
  if not (case coalesce(v_new ->> 'expectedAnswerStatus', '')
           when 'refused' then
             coalesce(v_new -> 'expectedRefusalKey' in ('"no_evidence"', '"insufficient_support"', '"out_of_scope"'), false)
           when 'unavailable' then coalesce(v_new -> 'expectedRefusalKey' = '"unavailable"', false)
           else not v_new ? 'expectedRefusalKey'
         end) then
    raise exception 'expectedRefusalKey does not fit expectedAnswerStatus' using errcode = '22023';
  end if;
  if v_refusal and v_new -> 'citationRequired' = 'true'::jsonb then
    raise exception 'a refused or unavailable answer takes no citation' using errcode = '22023';
  end if;
  -- An answer keeps a "no citation" only from an answer that had it. Otherwise an edit to a refusal and one back
  -- would switch the citation off.
  if not v_refusal and v_new -> 'citationRequired' = 'false'::jsonb
     and (v_old -> 'citationRequired' is distinct from 'false'::jsonb
          or coalesce(v_old ->> 'expectedAnswerStatus', '') in ('refused', 'unavailable')) then
    raise exception 'citationRequired may be turned off only for a refused or unavailable answer' using errcode = '22023';
  end if;

  if v_new ? 'expectedEvidence' then
    v_new := v_new || '{"expectedEvidence": []}'::jsonb;
    v_kept := array(select r.ref from unnest(public.eval_case_source_refs(p_payload)) as r(ref)
                     where r.ref <> all (public.eval_case_source_refs(v_new)) order by r.ref);
    if cardinality(v_kept) > 0 then
      v_new := v_new || jsonb_build_object('expectedSource', concat_ws(' ', nullif(p_payload ->> 'expectedSource', ''),
        (select string_agg('sourceVersionId:' || k.ref, ' ' order by k.ref) from unnest(v_kept) as k(ref))));
      if public.utf16_length(v_new ->> 'expectedSource') > 2000 then
        raise exception 'the expected source is too long to keep the sources of the evidence' using errcode = '22023';
      end if;
    end if;
  end if;
  return v_new;
end;
$$;
comment on function public.eval_case_edited_payload(text, text, text, jsonb, jsonb) is
  'The payload of an eval case after a reviewer''s edit, checked against the case format (#674, ADR-0010). Clears the evidence and keeps the source versions it named in expectedSource. Internal: not granted to request roles.';
revoke all on function public.eval_case_edited_payload(text, text, text, jsonb, jsonb)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- review_eval_case_v2
/**
 * Approve, edit or reject a case as it was at `p_revision`. Refusals, in this order:
 *   28000  not an active member of this organisation
 *   42501  no permission, a case they cannot see (as an unknown id), or the author's own draft
 *   22023  detail `stale_case`: the case was decided or edited since that revision
 *   23514  approve or edit, and the source is not current; an edit is refused only when the source was revoked
 *   22023  not open for this decision, an approval that needs evidence, or an edit that is not acceptable
 */
create function public.review_eval_case_v2(
  p_organisation_id uuid,
  p_case_id uuid,
  p_revision integer,
  p_decision text,
  p_edits jsonb
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_actor uuid;
  v_case public.eval_cases%rowtype;
  v_source_state text;
  v_edits jsonb := coalesce(p_edits, '{}'::jsonb);
  v_old jsonb;
  v_payload jsonb;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_org := public.current_organisation_id();
  v_actor := auth.uid();
  if v_actor is null or v_org is null or not public.is_active_member(v_org) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.member_has_evals_review(v_org, 'write') then
    raise exception 'not permitted to review eval cases' using errcode = '42501';
  end if;
  if p_decision is null or p_decision not in ('approve', 'edit', 'reject') then
    raise exception 'decision must be approve, edit or reject' using errcode = '22023';
  end if;

  -- Locked once this reviewer is known to see it. The state is read again under the lock.
  if public.eval_case_source_state(p_case_id) is not null then
    select * into v_case
      from public.eval_cases c
     where c.id = p_case_id
       and c.organisation_id = v_org
       for update;
    if found then
      v_source_state := public.eval_case_source_state(p_case_id);
    end if;
  end if;
  if v_source_state is null then
    raise exception 'not permitted to review eval cases' using errcode = '42501';
  end if;
  if v_case.created_by = v_actor then
    raise exception 'author cannot review their own draft' using errcode = '42501';
  end if;
  if p_revision is distinct from v_case.revision then
    raise exception 'this case was decided or edited since it was read'
      using errcode = '22023', detail = 'stale_case';
  end if;
  if (p_decision = 'approve' and v_source_state not in ('none', 'current'))
     or (p_decision = 'edit' and v_source_state = 'revoked') then
    raise exception 'the source of this case is no longer current' using errcode = '23514';
  end if;
  -- An approved case can always be edited. Otherwise all three need an open case.
  if not (public.eval_case_open_for_evidence(p_case_id) or (p_decision = 'edit' and v_case.status = 'approved')) then
    raise exception 'this case is not open for this decision' using errcode = '22023';
  end if;
  -- ADR-0018 §3: nothing here checks evidence, so a case that needs some, or whose draft already holds some, is
  -- approved by approve_eval_case_with_evidence_v2. Pilot cases are exempt.
  if p_decision = 'approve'
     and v_case.origin <> 'pilot'
     and (coalesce(v_case.payload -> 'citationRequired', 'false'::jsonb) <> 'false'::jsonb
          or coalesce(v_case.payload -> 'expectedEvidence', '[]'::jsonb) not in ('[]'::jsonb, 'null'::jsonb)) then
    raise exception 'approve this case with evidence' using errcode = '22023';
  end if;

  if p_decision = 'edit' then
    v_payload := public.eval_case_edited_payload(v_case.origin, v_case.question, v_case.case_type, v_case.payload, p_edits);
    v_old := v_case.payload || jsonb_build_object('question', v_case.question, 'caseType', v_case.case_type);
    -- The cleared locators are rebuilt field by field: a draft can hold a quote, which must not be copied here.
    v_edits := jsonb_build_object(
      'changes', (
        select jsonb_object_agg(k.key, jsonb_build_object('old', v_old -> k.key, 'new', v_payload -> k.key))
          from jsonb_object_keys(p_edits) as k(key)
         where v_old -> k.key is distinct from v_payload -> k.key),
      'replacedEvidence', (
        select coalesce(jsonb_agg(jsonb_build_object(
                 'kind', 'chunk', 'sourceVersionId', e.entry -> 'sourceVersionId',
                 'chunkId', case when e.entry ->> 'chunkId' ~* '^[0-9a-f-]{36}$' then e.entry -> 'chunkId' end,
                 'span', jsonb_build_object(
                   'startChar', case when jsonb_typeof(e.entry -> 'span' -> 'startChar') = 'number'
                                     then e.entry -> 'span' -> 'startChar' end,
                   'endChar', case when jsonb_typeof(e.entry -> 'span' -> 'endChar') = 'number'
                                   then e.entry -> 'span' -> 'endChar' end)) order by e.n), '[]'::jsonb)
          from jsonb_array_elements(case when jsonb_typeof(v_case.payload -> 'expectedEvidence') = 'array'
                                         then v_case.payload -> 'expectedEvidence' else '[]'::jsonb end)
               with ordinality as e(entry, n)));
  end if;

  -- clock_timestamp(), under the lock: a later decision always sorts later. The trigger raises the revision.
  insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision, edits, created_at)
  values (v_org, p_case_id, v_actor, p_decision, v_edits, clock_timestamp());

  update public.eval_cases
     set status = case when p_decision = 'approve' then 'approved' else 'drafted' end,
         approved_by = case when p_decision = 'approve' then v_actor end,
         approved_at = case when p_decision = 'approve' then now() end,
         question = coalesce(v_payload ->> 'question', question),
         case_type = coalesce(v_payload ->> 'caseType', case_type),
         payload = coalesce(v_payload, payload),
         updated_at = now()
   where id = p_case_id
     and organisation_id = v_org;
end;
$$;
comment on function public.review_eval_case_v2(uuid, uuid, integer, text, jsonb) is
  'Scoped review of an eval case at the revision the reviewer read (#674): a non-author with evals.review write approves, edits or rejects a case whose sources they may read. An edit applies to eight fields, returns the case to drafted and clears its approval and evidence. A stale revision is 22023 with detail stale_case. A rejection is final.';
revoke all on function public.review_eval_case_v2(uuid, uuid, integer, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.review_eval_case_v2(uuid, uuid, integer, text, jsonb) to authenticated;

-- The decision without a revision, for the page until it sends one. It takes the revision of this moment, so it
-- cannot see that the reviewer read an older text. That is why an edit gets no revision here, and is refused.
create or replace function public.review_eval_case_v1(
  p_organisation_id uuid,
  p_case_id uuid,
  p_decision text,
  p_edits jsonb
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
begin
  perform public.review_eval_case_v2(p_organisation_id, p_case_id,
    (select c.revision from public.eval_cases c
      where c.id = p_case_id and c.organisation_id = p_organisation_id and p_decision <> 'edit'),
    p_decision, p_edits);
end;
$$;
comment on function public.review_eval_case_v1(uuid, uuid, text, jsonb) is
  'Replaced by review_eval_case_v2, which takes the revision the reviewer read (#674). Approves or rejects the case as it is now; refuses an edit with 22023.';

-- ---------------------------------------------------------------- approve_eval_case_with_evidence_v2
/**
 * approve_eval_case_with_evidence_v1 for the case as it was at `p_revision`. Only a reviewer who may decide the case
 * is told that it changed. Everyone else gets the refusal of v1, which checks all of it again.
 */
create function public.approve_eval_case_with_evidence_v2(
  p_organisation_id uuid,
  p_case_id uuid,
  p_revision integer,
  p_evidence jsonb
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_revision integer;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_org := public.current_organisation_id();
  if public.is_active_member(v_org)
     and public.member_has_evals_review(v_org, 'write')
     and public.eval_case_source_state(p_case_id) is not null then
    select c.revision into v_revision
      from public.eval_cases c
     where c.id = p_case_id
       and c.organisation_id = v_org
       and c.created_by <> auth.uid()
       for update;
    if found and p_revision is distinct from v_revision then
      raise exception 'this case was decided or edited since it was read'
        using errcode = '22023', detail = 'stale_case';
    end if;
  end if;
  perform public.approve_eval_case_with_evidence_v1(p_organisation_id, p_case_id, p_evidence);
end;
$$;
comment on function public.approve_eval_case_with_evidence_v2(uuid, uuid, integer, jsonb) is
  'approve_eval_case_with_evidence_v1 at the revision the reviewer read (#674, ADR-0018). A stale revision is 22023 with detail stale_case.';
revoke all on function public.approve_eval_case_with_evidence_v2(uuid, uuid, integer, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.approve_eval_case_with_evidence_v2(uuid, uuid, integer, jsonb) to authenticated;

-- ---------------------------------------------------------------- get_eval_case_review_v2
/**
 * get_eval_case_review_v1 with the revision. A decision that commits while this runs can pair new content with the
 * revision before it, never the other way round, because v1 reads after this query's snapshot. The reviewer then
 * gets a conflict, which is safe.
 */
create function public.get_eval_case_review_v2(
  p_organisation_id uuid,
  p_case_id uuid
) returns table (
  id uuid,
  case_key text,
  expert_key text,
  status text,
  origin text,
  case_type text,
  question text,
  data_class text,
  approved_by uuid,
  approved_at timestamptz,
  created_by uuid,
  source_state text,
  payload jsonb,
  expected_source_version_ids uuid[],
  last_review_decision text,
  last_review_edits jsonb,
  last_reviewer_id uuid,
  last_reviewed_at timestamptz,
  revision integer
)
language sql volatile security definer set search_path = public, pg_temp as $$
  select r.*, c.revision
    from public.get_eval_case_review_v1(p_organisation_id, p_case_id) as r
    join public.eval_cases c
      on c.id = r.id
     and c.organisation_id = p_organisation_id;
$$;
comment on function public.get_eval_case_review_v2(uuid, uuid) is
  'get_eval_case_review_v1 with the revision that a decision must name (#674).';
revoke all on function public.get_eval_case_review_v2(uuid, uuid) from public, anon, authenticated, service_role;
grant execute on function public.get_eval_case_review_v2(uuid, uuid) to authenticated;

commit;
