-- #306 (T-312 for T-303; ADR-0016, proposed): eval case review read, filtered to what the caller may read.
-- Timestamp after 20261223000000 (#709, open; COORDINATION §3). Edits no merged migration: three
-- functions are redefined with `create or replace` and three policies are re-created.
--
-- Before this, any evals.review holder read every case in the tenant, through the RPCs and through a
-- direct table read, including a case written from a client_confidential source of a project they are
-- not in. Now one predicate, `eval_case_is_readable`, decides for all of them:
--   * RLS on eval_cases, eval_reviews (its `edits` can hold case text) and eval_results (its `evidence`)
--   * list_eval_cases_v1, export_approved_eval_cases_v1 and the new get_eval_case_review_v1
--   * review_eval_case_v1, for every decision
-- SECURITY DEFINER functions bypass RLS, so each RPC applies the predicate itself.
--
-- Not changed: what `edit` does (#674), any data class column (#603), record_eval_run_v1, eval_runs and
-- the ops_metrics views (owner-run aggregates). Return shapes of the existing RPCs are the same.
-- pgTAP: 091_eval_case_review_read.

-- ---------------------------------------------------------------- which source versions a case names
/**
 * Every source version reference in a case payload, lower-cased, as text: `expectedEvidence[]
 * .sourceVersionId` (approved cases) and each `sourceVersionId:<uuid>` marker in `expectedSource` (F34
 * drafts, src/platform/evals/draft.ts). `expectedSource` is free text, so the other spellings of that
 * marker count too (`source_version_id: …`, `sourceVersionId=…`). A reference that is present but not usable comes back as text
 * that is not a uuid, so the caller of this function refuses it instead of overlooking it.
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
    ) as r;
$$;
comment on function public.eval_case_source_refs(jsonb) is
  'Source version references named by an eval case payload, as text; a malformed one is returned as a non-uuid so it fails closed (#306, ADR-0016). Internal: not granted to request roles.';
revoke execute on function public.eval_case_source_refs(jsonb)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- the one predicate
/**
 * May the caller read this case, as far as its sources go? In the transaction's tenant scope:
 *   1. Every version the case names is published and its source passes `source_is_readable`: what
 *      retrieval requires (search_corpus_v1). A revoked, superseded or foreign version, and a malformed
 *      reference, all give false.
 *   2. A pilot draft names no expected source, but its text comes from an answer. Every version that
 *      answer cited must pass `source_version_is_readable`, the rule that withholds the answer itself
 *      (chat_run_answer_withheld). Open gap (ADR-0016): an answer that cited nothing, or only a public
 *      source, restricts nobody, even when the case is client_confidential.
 *   3. A case that names nothing and comes from no run is readable while its class is public or
 *      internal: must-refuse, clarification and missing-source cases. Above that its audience is
 *      unknown, so it is withheld.
 * It takes the id, not the payload, so a direct call answers only about an existing case, and false
 * means "no such case" as much as "withheld". evals.review is the callers' check.
 */
create function public.eval_case_is_readable(p_case_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select exists (
    select 1
      from public.eval_cases c
     cross join lateral (select public.eval_case_source_refs(c.payload) as refs) as named
     where c.id = p_case_id
       and c.organisation_id = public.current_organisation_id()
       and public.is_active_member(c.organisation_id)
       and not exists (
         select 1
           from unnest(named.refs) as r(ref)
          where not case
            when r.ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then exists (
              select 1
                from public.source_versions v
               where v.id = r.ref::uuid
                 and v.organisation_id = c.organisation_id
                 and v.state = 'published'
                 and public.source_is_readable(v.source_id)
            )
            else false
          end
       )
       and not exists (
         select 1
           from public.agent_run_evidence e
          where e.run_id = c.derived_from_run_id
            and e.organisation_id = c.organisation_id
            and e.source_version_id is not null
            and not public.source_version_is_readable(e.source_version_id)
       )
       and (
         c.data_class in ('public', 'internal')
         or cardinality(named.refs) > 0
         or exists (
           select 1
             from public.agent_runs run
            where run.id = c.derived_from_run_id
              and run.organisation_id = c.organisation_id
         )
       )
  );
$$;
comment on function public.eval_case_is_readable(uuid) is
  'Source half of eval case access (#306, ADR-0016): every source version the case names is published and readable by the caller; a pilot draft follows the sources its rated answer cited; a case above internal that names no source is withheld. False for an unknown id too. EXECUTE is granted to authenticated because RLS evaluates it as the querying role; it does not check evals.review.';
revoke execute on function public.eval_case_is_readable(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.eval_case_is_readable(uuid) to authenticated;

-- ---------------------------------------------------------------- RLS: the direct table path
drop policy eval_cases_member_read on public.eval_cases;
create policy eval_cases_member_read on public.eval_cases
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.member_has_evals_review(organisation_id, 'read')
    and public.eval_case_is_readable(id)
  );

drop policy eval_reviews_member_read on public.eval_reviews;
create policy eval_reviews_member_read on public.eval_reviews
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.member_has_evals_review(organisation_id, 'read')
    and public.eval_case_is_readable(case_id)
  );

drop policy eval_results_member_read on public.eval_results;
create policy eval_results_member_read on public.eval_results
  for select to authenticated
  using (
    public.is_active_member(organisation_id)
    and organisation_id = public.current_organisation_id()
    and public.member_has_evals_review(organisation_id, 'read')
    and public.eval_case_is_readable(case_id)
  );

-- ---------------------------------------------------------------- list_eval_cases_v1
create or replace function public.list_eval_cases_v1(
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
  created_by uuid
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
    select c.id, c.case_key, c.expert_key, c.status, c.origin, c.case_type, c.question,
           c.data_class, c.approved_by, c.approved_at, c.created_by
      from public.eval_cases c
     where c.organisation_id = public.current_organisation_id()
       and (p_status is null or c.status = p_status)
       and public.eval_case_is_readable(c.id)
     order by c.expert_key, c.case_key, c.id;
end;
$$;
comment on function public.list_eval_cases_v1(uuid, text) is
  'Scoped list of eval cases for reviewers (evals.review read+) whose sources the caller may read (eval_case_is_readable, #306). Empty when unscoped or unentitled.';

-- ---------------------------------------------------------------- get_eval_case_review_v1
/**
 * One case as a reviewer reads it: the list columns, the reviewed payload (ADR-0010 keeps the answer
 * points, source, evidence, status and claim types there), the source versions it names, and its latest
 * review. No row for an unknown id, another tenant's case, a withheld case or a caller without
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
     or not public.eval_case_is_readable(p_case_id) then
    return;
  end if;

  -- The predicate above admits a case only when every reference is a real version id, so the cast holds.
  return query
    select c.id, c.case_key, c.expert_key, c.status, c.origin, c.case_type, c.question,
           c.data_class, c.approved_by, c.approved_at, c.created_by, c.payload,
           public.eval_case_source_refs(c.payload)::uuid[],
           r.decision, r.edits, r.reviewer_id, r.created_at
      from public.eval_cases c
      left join lateral (
        select er.decision, er.edits, er.reviewer_id, er.created_at
          from public.eval_reviews er
         where er.case_id = c.id
           and er.organisation_id = c.organisation_id
         order by er.created_at desc, er.id desc
         limit 1
      ) as r on true
     where c.id = p_case_id
       and c.organisation_id = public.current_organisation_id();
end;
$$;
comment on function public.get_eval_case_review_v1(uuid, uuid) is
  'T-303 case detail (#306, ADR-0016): one readable eval case with its payload, the source versions it names and its latest review, for evals.review read+. No row, and no reason, for anything withheld.';
revoke execute on function public.get_eval_case_review_v1(uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.get_eval_case_review_v1(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------- review_eval_case_v1
-- Unchanged except for the readability test in the row lookup. A case whose source is revoked,
-- superseded or outside the caller's projects gets the same refusal as a case that does not exist,
-- for every decision and before the author check, so the answer says nothing about it.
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

  select * into v_case
    from public.eval_cases c
   where c.id = p_case_id
     and c.organisation_id = v_org
     and public.eval_case_is_readable(c.id)
   for update;
  if not found then
    raise exception 'not permitted to review eval cases' using errcode = '42501';
  end if;
  if v_case.created_by = v_actor then
    raise exception 'author cannot review their own draft' using errcode = '42501';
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
  'Scoped review: non-author with evals.review write may approve/edit/reject (#82) a case whose sources they may read (#306). An unreadable or revoked source is refused like an unknown case.';

-- ---------------------------------------------------------------- export_approved_eval_cases_v1
-- Unchanged except for the readability test: this RPC returns the payload, so without it an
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
       and public.eval_case_is_readable(c.id)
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
  'Export approved non-pilot cases whose approver is still an active member and whose sources the caller may read (#306), for evals/<expert>/ fixtures (#82 / #102). Requires evals.review admin.';

-- Restated: `create or replace` keeps the grants 20261125100000 set.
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
