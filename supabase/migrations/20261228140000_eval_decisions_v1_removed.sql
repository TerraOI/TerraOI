-- T-303 (#1078, point 5) and T-312 (#674): finish the decision functions of the eval review.
--
--   1. review_eval_case_v2 refuses to approve answer points that name no source. Until now only the page did, so a
--      reviewer who called the function directly could approve them. Its body is the one in 20261226150000_eval_case_edit
--      plus the block marked #1078.
--   2. A decision that names no revision can approve text that the reviewer never read. review_eval_case_v1 is
--      dropped. approve_eval_case_with_evidence_v1 stays, because v2 calls it, but no request role may call it.
--
-- The app has called only the v2 functions since #674. No build with a page that calls v1 was ever deployed.
-- Cases that are approved already keep their status.
-- pgTAP: 184_eval_case_edit; `001` test 32 loses the two entries.
begin;

create or replace function public.review_eval_case_v2(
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
  -- #1078: the expected answer points must say where they come from, for a pilot case too. The page refuses the same.
  if p_decision = 'approve'
     and v_source_state = 'none'
     and coalesce(v_case.payload ->> 'expectedSource', '') !~ '\S'
     and coalesce(v_case.payload -> 'expectedAnswerPoints', 'null'::jsonb) not in ('[]'::jsonb, 'null'::jsonb) then
    raise exception 'the answer points of this case name no source' using errcode = '22023';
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

drop function public.review_eval_case_v1(uuid, uuid, text, jsonb);

revoke all on function public.approve_eval_case_with_evidence_v1(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;
comment on function public.approve_eval_case_with_evidence_v1(uuid, uuid, jsonb) is
  'Internal: the approval with evidence of ADR-0018, called by approve_eval_case_with_evidence_v2 after it has checked the revision (#674). Not granted to request roles.';

commit;
