-- #306 (T-312 for T-303; ADR-0016): eval case review read, filtered to what the caller may read.
-- Timestamp after 20261223000000 (#709, open; COORDINATION §3). Edits no merged migration: two functions
-- are redefined with `create or replace`, list_eval_cases_v1 is dropped and re-created because it gains a
-- column, and three policies are re-created.
--
-- Before this, any evals.review holder read every case in the tenant, through the RPCs and through a
-- direct table read, including a case written from a client_confidential source of a project they are
-- not in. Now one function, `eval_case_source_state`, decides for all of them. It answers null (withheld),
-- or whether the sources the case names are still current:
--   * not null: RLS on eval_cases and eval_reviews, list_eval_cases_v1, get_eval_case_review_v1 (new), and
--     review_eval_case_v1 for every decision
--   * none or current only: approving, export_approved_eval_cases_v1, and RLS on eval_results, whose
--     `evidence` can quote the source
-- SECURITY DEFINER functions bypass RLS, so each RPC applies it itself.
--
-- A case whose source was revoked or superseded goes back for review (T-312, eval-case-format.md §5): the
-- two reads report it as `drafted` with no approver, whatever the row stores. The row is not changed, so
-- anything that reads eval_cases.status directly still sees the old approval (ADR-0016, consequences).
--
-- Not changed: what `edit` does (#674), any data class column (#603), record_eval_run_v1, eval_runs and
-- the ops_metrics views (owner-run aggregates).
-- pgTAP: 091_eval_case_review_read.

-- ---------------------------------------------------------------- which source versions a case names
/**
 * Every source version reference in a case payload, lower-cased, as text: `expectedEvidence[]
 * .sourceVersionId` (approved cases), and from the free text of `expectedSource` (F34 drafts,
 * src/platform/evals/draft.ts) every uuid, however it is labelled. A reference that is present but not
 * usable, such as `sourceVersionId:unknown`, comes back as text that is not a uuid, so the caller of this
 * function refuses it instead of overlooking it.
 */
create function public.eval_case_source_refs(p_payload jsonb)
returns text[] language sql immutable set search_path = public, pg_temp as $$
  select coalesce(array_agg(distinct lower(r.ref)), '{}'::text[])
    from (
      select coalesce(e.entry ->> 'sourceVersionId', '') as ref
        from jsonb_array_elements(
               case when jsonb_typeof(p_payload -> 'expectedEvidence') = 'array'
                    then p_payload -> 'expectedEvidence' else '[]'::jsonb end) as e(entry)
      union all
      select '' where jsonb_typeof(p_payload -> 'expectedEvidence') not in ('array', 'null')
      union all
      select m.parts[1]
        from regexp_matches(coalesce(p_payload ->> 'expectedSource', ''),
                            'source[\s_-]?version[\s_-]?id"?\s*[:=]\s*"?([0-9a-f-]*)', 'gi') as m(parts)
      union all
      select u.parts[1]
        from regexp_matches(coalesce(p_payload ->> 'expectedSource', ''),
                            '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi') as u(parts)
    ) as r;
$$;
comment on function public.eval_case_source_refs(jsonb) is
  'Source version references named by an eval case payload, as text; a malformed one is returned as a non-uuid so it fails closed (#306, ADR-0016). Internal: not granted to request roles.';
revoke execute on function public.eval_case_source_refs(jsonb)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- the one decision
/**
 * May the caller read this case, as far as its sources go, and are those sources still current? Null means
 * no: withheld, or no such case. Otherwise `none` (it names no source), `current`, `superseded` or
 * `revoked` (which wins when both apply). In the transaction's tenant scope:
 *   1. The caller must be in the audience of every source the case names, by the rule retrieval uses
 *      (`source_audience_allows`: project and bindings). That holds for a revoked or superseded version
 *      too, so its case goes back to the people who could read it and to nobody else. A foreign version,
 *      one never published or being deleted, and a malformed reference all give null.
 *   2. A pilot draft names no expected source, but its text comes from an answer. Every version that
 *      answer cited must pass `source_version_is_readable`, the rule that withholds the answer itself
 *      (chat_run_answer_withheld), so a revoked one still withholds the draft.
 *   3. A public or internal case that passes 1 and 2 is readable: must-refuse, clarification and
 *      missing-source cases belong here. Above that, something must establish the audience. A case must
 *      name a source. A pilot draft's answer must have cited a source limited to a project, because its
 *      question and correction can repeat an earlier confidential turn; its own payload does not count,
 *      as any member can write it. Otherwise only the member who drafted it reads it.
 * It takes the id, not the payload, so a direct call answers only about an existing case. evals.review is
 * the callers' check.
 */
create function public.eval_case_source_state(p_case_id uuid)
returns text language sql stable security definer set search_path = public, pg_temp as $$
  select case
           when cardinality(named.refs) = 0 then 'none'
           when src.any_revoked then 'revoked'
           when src.any_superseded then 'superseded'
           else 'current'
         end
    from public.eval_cases c
   cross join lateral (select public.eval_case_source_refs(c.payload) as refs) as named
   cross join lateral (
     select bool_and(coalesce(
              v.state in ('published', 'superseded', 'revoked')
              and s.lifecycle_state in ('active', 'revoked')
              and public.source_audience_allows(v.source_id), false)) as all_in_audience,
            bool_or(v.state = 'revoked' or s.lifecycle_state = 'revoked') as any_revoked,
            bool_or(v.state = 'superseded') as any_superseded
       from unnest(named.refs) as r(ref)
       left join public.source_versions v
         on v.id = case
                     when r.ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then r.ref::uuid
                   end
        and v.organisation_id = c.organisation_id
       left join public.knowledge_sources s
         on s.id = v.source_id
        and s.organisation_id = v.organisation_id
   ) as src
   where c.id = p_case_id
     and c.organisation_id = public.current_organisation_id()
     and public.is_active_member(c.organisation_id)
     and coalesce(src.all_in_audience, true)
     and not exists (
       select 1
         from public.agent_run_evidence e
        where e.run_id = c.derived_from_run_id
          and e.organisation_id = c.organisation_id
          and e.source_version_id is not null
          and not public.source_version_is_readable(e.source_version_id)
     )
     and case
           when c.data_class in ('public', 'internal') then true
           when c.origin = 'pilot' then
             c.created_by = auth.uid()
             or exists (
               select 1
                 from public.agent_run_evidence e
                 join public.source_versions ev
                   on ev.id = e.source_version_id and ev.organisation_id = e.organisation_id
                 join public.knowledge_sources es
                   on es.id = ev.source_id and es.organisation_id = ev.organisation_id
                 join public.knowledge_collections k
                   on k.id = es.collection_id and k.organisation_id = es.organisation_id
                where e.run_id = c.derived_from_run_id
                  and e.organisation_id = c.organisation_id
                  and (k.project_id is not null
                       or exists (select 1
                                    from public.source_acl_bindings b
                                   where b.source_id = es.id
                                     and b.organisation_id = es.organisation_id))
             )
           else cardinality(named.refs) > 0
         end;
$$;
comment on function public.eval_case_source_state(uuid) is
  'Source half of eval case access (#306, ADR-0016): null when the case is withheld from the caller or does not exist; otherwise none, current, superseded or revoked for the source versions it names. Only none and current may be approved or exported. EXECUTE is granted to authenticated because RLS evaluates it as the querying role; it does not check evals.review.';
revoke execute on function public.eval_case_source_state(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.eval_case_source_state(uuid) to authenticated;

-- ---------------------------------------------------------------- RLS: the direct table path
drop policy eval_cases_member_read on public.eval_cases;
create policy eval_cases_member_read on public.eval_cases
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.member_has_evals_review(organisation_id, 'read')
    and public.eval_case_source_state(id) is not null
  );

drop policy eval_reviews_member_read on public.eval_reviews;
create policy eval_reviews_member_read on public.eval_reviews
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.member_has_evals_review(organisation_id, 'read')
    and public.eval_case_source_state(case_id) is not null
  );

drop policy eval_results_member_read on public.eval_results;
create policy eval_results_member_read on public.eval_results
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.member_has_evals_review(organisation_id, 'read')
    and public.eval_case_source_state(case_id) in ('none', 'current')
  );

-- ---------------------------------------------------------------- list_eval_cases_v1
-- One more column, source_state, which `create or replace` cannot add. A case whose source is no longer
-- current is listed as drafted, so p_status = 'approved' (how a run maps its cases) leaves it out.
drop function public.list_eval_cases_v1(uuid, text);
create function public.list_eval_cases_v1(
  p_organisation_id uuid,
  p_status text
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
  source_state text
)
-- volatile, not stable: it sets the tenant scope (FAQ-0011).
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform public.set_tenant_scope(p_organisation_id);
  if public.current_organisation_id() is null
     or not public.is_active_member(public.current_organisation_id())
     or not public.member_has_evals_review(public.current_organisation_id(), 'read') then
    return;
  end if;

  return query
    select c.id, c.case_key, c.expert_key, eff.status, c.origin, c.case_type, c.question,
           c.data_class,
           case when eff.status = 'approved' then c.approved_by end,
           case when eff.status = 'approved' then c.approved_at end,
           c.created_by, src.state
      from public.eval_cases c
     cross join lateral public.eval_case_source_state(c.id) as src(state)
     cross join lateral (
       select case when src.state in ('none', 'current') then c.status else 'drafted' end as status
     ) as eff
     where c.organisation_id = public.current_organisation_id()
       and src.state is not null
       and (p_status is null or eff.status = p_status)
     order by c.expert_key, c.case_key, c.id;
end;
$$;
comment on function public.list_eval_cases_v1(uuid, text) is
  'Scoped list of eval cases for reviewers (evals.review read+) who are in the audience of the sources they name (#306, ADR-0016). A case whose source was revoked or superseded is listed as drafted, with source_state saying which. Empty when unscoped or unentitled.';

-- ---------------------------------------------------------------- get_eval_case_review_v1
/**
 * One case as a reviewer reads it: the list columns, the reviewed payload (ADR-0010 keeps the answer
 * points, source, evidence, status and claim types there), the source versions it names, whether they are
 * still current, and its latest review. Status and approval are as in the list. No row for an unknown id, another tenant's case, a withheld case or a caller without
 * evals.review: one answer for all four.
 */
create function public.get_eval_case_review_v1(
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
  last_reviewed_at timestamptz
)
-- volatile, not stable: it sets the tenant scope (FAQ-0011).
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform public.set_tenant_scope(p_organisation_id);
  if public.current_organisation_id() is null
     or not public.is_active_member(public.current_organisation_id())
     or not public.member_has_evals_review(public.current_organisation_id(), 'read')
     or public.eval_case_source_state(p_case_id) is null then
    return;
  end if;

  -- The check above admits a case only when every reference is a real version id, so the cast holds.
  return query
    select c.id, c.case_key, c.expert_key, eff.status, c.origin, c.case_type, c.question,
           c.data_class,
           case when eff.status = 'approved' then c.approved_by end,
           case when eff.status = 'approved' then c.approved_at end,
           c.created_by, src.state, c.payload,
           public.eval_case_source_refs(c.payload)::uuid[],
           r.decision, r.edits, r.reviewer_id, r.created_at
      from public.eval_cases c
     cross join lateral public.eval_case_source_state(c.id) as src(state)
     cross join lateral (
       select case when src.state in ('none', 'current') then c.status else 'drafted' end as status
     ) as eff
      left join lateral (
        select er.decision, er.edits, er.reviewer_id, er.created_at
          from public.eval_reviews er
         where er.case_id = c.id
           and er.organisation_id = c.organisation_id
         order by er.created_at desc, er.id desc
         limit 1
      ) as r on true
     where c.id = p_case_id
       and c.organisation_id = public.current_organisation_id()
       and src.state is not null;
end;
$$;
comment on function public.get_eval_case_review_v1(uuid, uuid) is
  'T-303 case detail (#306, ADR-0016): one readable eval case with its payload, the source versions it names, their source_state and its latest review, for evals.review read+. No row, and no reason, for anything withheld.';
revoke execute on function public.get_eval_case_review_v1(uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.get_eval_case_review_v1(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------- review_eval_case_v1
-- Unchanged except for the source checks. A case outside the caller's audience gets the same refusal as a
-- case that does not exist, for every decision and before the author check, so the answer says nothing
-- about it. A reviewer who can read the case may reject it, but not approve it, once its source is revoked
-- or superseded; they already see that in source_state, so that refusal has its own code.
create or replace function public.review_eval_case_v1(
  p_organisation_id uuid,
  p_case_id uuid,
  p_decision text,
  p_edits jsonb
) returns void
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_actor uuid;
  v_case public.eval_cases%rowtype;
  v_source_state text;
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

  v_source_state := public.eval_case_source_state(p_case_id);
  select * into v_case
    from public.eval_cases c
   where c.id = p_case_id
     and c.organisation_id = v_org
     and v_source_state is not null
   for update;
  if not found then
    raise exception 'not permitted to review eval cases' using errcode = '42501';
  end if;
  if v_case.created_by = v_actor then
    raise exception 'author cannot review their own draft' using errcode = '42501';
  end if;
  if p_decision = 'approve' and v_source_state not in ('none', 'current') then
    raise exception 'the source of this case is no longer current' using errcode = '23514';
  end if;

  insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision, edits)
  values (v_org, p_case_id, v_actor, p_decision, coalesce(p_edits, '{}'::jsonb));

  if p_decision = 'approve' then
    update public.eval_cases
       set status = 'approved',
           approved_by = v_actor,
           approved_at = now(),
           updated_at = now()
     where id = p_case_id
       and organisation_id = v_org;
  elsif p_decision = 'reject' then
    update public.eval_cases
       set status = 'drafted',
           approved_by = null,
           approved_at = null,
           updated_at = now()
     where id = p_case_id
       and organisation_id = v_org;
  end if;
end;
$$;
comment on function public.review_eval_case_v1(uuid, uuid, text, jsonb) is
  'Scoped review: non-author with evals.review write may approve/edit/reject (#82) a case whose sources they may read (#306). An unreadable source is refused like an unknown case; approving on a revoked or superseded one is refused with 23514.';

-- ---------------------------------------------------------------- export_approved_eval_cases_v1
-- Unchanged except for the source test (readable and still current): this RPC returns the payload, so without it an
-- evals.review admin outside a project would still read that project's cases here.
create or replace function public.export_approved_eval_cases_v1(
  p_organisation_id uuid
) returns table (
  id uuid,
  case_key text,
  expert_key text,
  origin text,
  question text,
  data_class text,
  approved_by uuid,
  approved_at timestamptz,
  payload jsonb
)
-- volatile, not stable: it sets the tenant scope (FAQ-0011).
language plpgsql volatile security definer set search_path = public, pg_temp as $$
begin
  perform public.set_tenant_scope(p_organisation_id);
  if public.current_organisation_id() is null
     or not public.is_active_member(public.current_organisation_id())
     or not public.member_has_evals_review(public.current_organisation_id(), 'admin') then
    return;
  end if;

  return query
    select c.id, c.case_key, c.expert_key, c.origin, c.question, c.data_class,
           c.approved_by, c.approved_at, c.payload
      from public.eval_cases c
     where c.organisation_id = public.current_organisation_id()
       and c.status = 'approved'
       and c.approved_by is not null
       and c.origin <> 'pilot'
       and public.eval_case_source_state(c.id) in ('none', 'current')
       -- T-312 acceptance: an approval is valid only while its approver is still an active member
       -- who still holds evals.review at write or above (the same test review_eval_case_v1 applied
       -- when they approved). Otherwise the case stays out of the exported (scored) set until an
       -- eligible reviewer approves it again.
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
     order by c.expert_key, c.case_key, c.id;
end;
$$;
comment on function public.export_approved_eval_cases_v1(uuid) is
  'Export approved non-pilot cases whose approver is still an active member and whose sources the caller may read and are still current (#306), for evals/<expert>/ fixtures (#82 / #102). Requires evals.review admin.';

-- list_eval_cases_v1 was re-created, so its grants are new; the other two are restated.
revoke execute on function
  public.list_eval_cases_v1(uuid, text),
  public.review_eval_case_v1(uuid, uuid, text, jsonb),
  public.export_approved_eval_cases_v1(uuid)
  from public, anon, authenticated, service_role;
grant execute on function
  public.list_eval_cases_v1(uuid, text),
  public.review_eval_case_v1(uuid, uuid, text, jsonb),
  public.export_approved_eval_cases_v1(uuid)
  to authenticated;
