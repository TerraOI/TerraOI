-- #879 (T-312; ADR-0023 decision 8): the approved-case export leaves out a case that depends on a
-- synthetic source.
--
-- The publication gate drops the result of such a case, so a full run made from the export could never
-- pass. Both now ask toi_control.eval_case_depends_on_synthetic_v1 (20261223221000). That is the only
-- change to public.export_approved_eval_cases_v1 (20261223130000): same signature, same grants.
-- Nothing stored changes, and the review list still shows these cases.
-- pgTAP: 127 (32-37).

begin;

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
       -- #879: the rule the publication gate applies (ADR-0023), so a full run holds only cases that count.
       and toi_control.eval_case_depends_on_synthetic_v1(c.id) is false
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
  'Export approved non-pilot cases whose approver is still an active member, whose sources the caller may read and are still current (#306), and which depend on no synthetic source (#879), for evals/<expert>/ fixtures (#82 / #102). Requires evals.review admin.';

revoke execute on function public.export_approved_eval_cases_v1(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.export_approved_eval_cases_v1(uuid) to authenticated;

commit;
