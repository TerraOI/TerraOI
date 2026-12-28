-- T-312 (#674, ADR-0018 section 4; owner, on #778, 2026-12-23): the way back for a case that takes no evidence.
--
-- A pilot, must-refuse or out-of-scope case, or one that expects no answer, names its source in `expectedSource`
-- alone. Before this, a newer version of that source left it with nothing but a rejection, and a raised class was
-- not noticed at all: the case stayed approved and was exported under its old class.
--
--   * eval_case_sources_current also compares the class of every version the case names. Everything that asks it
--     follows: the reads report such a case as drafted with `evidence_outdated`, and the export, the results and the
--     publication gate leave it out.
--   * list_eval_case_current_sources_v1 gives the versions that are published now, for the reviewer to read.
--   * approve_eval_case_again_v1 approves such a case for exactly the versions the reviewer names. A source can be
--     replaced while the page is open, and that does not raise the revision of the case, so the revision alone cannot
--     show it. review_eval_case_v2 therefore stays closed for a source that is not current.
--
-- A case that takes evidence keeps its own way back, approve_eval_case_with_evidence_v2.
-- pgTAP: 201_refusal_reapproval.

begin;

-- ---------------------------------------------------------------- a raised class counts for a named version too
-- The body in 20261223220000_eval_evidence_binding.sql, with the class line added to the first check.
create or replace function public.eval_case_sources_current(p_case_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select not exists (
             select 1
               from unnest(public.eval_case_source_refs(c.payload)) as r(ref)
               left join public.source_versions v
                 on v.id = case
                             when r.ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then r.ref::uuid
                           end
                and v.organisation_id = c.organisation_id
               left join public.knowledge_sources s
                 on s.id = v.source_id
                and s.organisation_id = v.organisation_id
              where v.state is distinct from 'published'
                 or s.lifecycle_state is distinct from 'active'
                 or public.data_class_rank(v.data_class) > public.data_class_rank(c.data_class)
           )
       and not exists (
             select 1
               from jsonb_array_elements(
                      case when jsonb_typeof(c.payload -> 'expectedEvidence') = 'array'
                           then c.payload -> 'expectedEvidence' else '[]'::jsonb end) as e(entry)
               left join public.source_versions v
                 on v.id = case
                             when lower(e.entry ->> 'sourceVersionId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                               then (e.entry ->> 'sourceVersionId')::uuid
                           end
                and v.organisation_id = c.organisation_id
               left join public.knowledge_chunks k
                 on k.id = case
                             when lower(e.entry ->> 'chunkId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                               then (e.entry ->> 'chunkId')::uuid
                           end
                and k.source_version_id = v.id
                and k.organisation_id = v.organisation_id
              where public.data_class_rank(v.data_class) > public.data_class_rank(c.data_class)
                 or public.data_class_rank(k.data_class) > public.data_class_rank(c.data_class)
                 or (k.id is null
                     and coalesce(c.payload -> 'citationRequired', 'false'::jsonb) <> 'false'::jsonb)
           )
      from public.eval_cases c
     where c.id = p_case_id
  ), false);
$$;
comment on function public.eval_case_sources_current(uuid) is
  'True when every source version an eval case names is still published and not above the case''s data class, and its evidence is still sound (ADR-0018). Has no caller identity and checks no access. Internal: not granted to request roles.';

-- ---------------------------------------------------------------- the version published now
/**
 * For every version an eval case names: the version of the same source that is published now, or null. A source has
 * one published version; the newest wins if there were ever two. A reference that is no version of this organisation
 * gives no row, and eval_case_source_state withholds such a case. The caller checks access.
 */
create function public.eval_case_current_versions(p_case_id uuid)
returns table (named_id uuid, source_id uuid, version_id uuid)
language sql stable security definer set search_path = public, pg_temp as $$
  select v.id, v.source_id,
         (select n.id
            from public.source_versions n
            join public.knowledge_sources s
              on s.id = n.source_id
             and s.organisation_id = n.organisation_id
             and s.lifecycle_state = 'active'
           where n.source_id = v.source_id
             and n.organisation_id = v.organisation_id
             and n.state = 'published'
           order by n.version_number desc
           limit 1)
    from public.eval_cases c
   cross join lateral unnest(public.eval_case_source_refs(c.payload)) as r(ref)
    join public.source_versions v
      on v.id = case
                  when r.ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then r.ref::uuid
                end
     and v.organisation_id = c.organisation_id
   where c.id = p_case_id;
$$;
comment on function public.eval_case_current_versions(uuid) is
  'For each source version an eval case names, the version of that source published now, or null (ADR-0018). Checks no access. Internal: not granted to request roles.';
revoke all on function public.eval_case_current_versions(uuid) from public, anon, authenticated, service_role;

/** The published versions of the sources a case names, one row each. Empty for a case the caller cannot see. */
create function public.list_eval_case_current_sources_v1(
  p_organisation_id uuid,
  p_case_id uuid
) returns table (
  source_version_id uuid,
  file_name text,
  version_number integer,
  data_class text
)
language plpgsql volatile security definer set search_path = public, pg_temp as $$
#variable_conflict use_column
begin
  perform public.set_tenant_scope(p_organisation_id);
  if not public.is_active_member(public.current_organisation_id())
     or not public.member_has_evals_review(public.current_organisation_id(), 'read')
     or public.eval_case_source_state(p_case_id) is null then
    return;
  end if;
  return query
    select v.id, v.payload ->> 'filename', v.version_number, v.data_class
      from public.source_versions v
     where v.organisation_id = public.current_organisation_id()
       and v.id in (select n.version_id from public.eval_case_current_versions(p_case_id) as n)
       and public.source_is_readable(v.source_id)
     order by v.id;
end;
$$;
comment on function public.list_eval_case_current_sources_v1(uuid, uuid) is
  'The versions published now of the sources an eval case names, for a reviewer who may see the case and read the source (ADR-0018). approve_eval_case_again_v1 takes their ids.';
revoke all on function public.list_eval_case_current_sources_v1(uuid, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.list_eval_case_current_sources_v1(uuid, uuid) to authenticated;

-- ---------------------------------------------------------------- approve_eval_case_again_v1
/**
 * Approve a case that takes no evidence, after its source was replaced or its class raised. `p_source_version_ids`
 * are the versions the reviewer read, all of them. Refusals, in this order:
 *   28000  not an active member of this organisation
 *   42501  no permission, a case they cannot see (as an unknown id), or the author's own draft
 *   22023  detail `stale_case`: the case was decided or edited since that revision
 *   22023  the case takes evidence, was rejected, or its approval still counts
 *   23514  a source was revoked, or has no published version this reviewer may read
 *   22023  detail `stale_case`: other versions are published now than the ones named
 */
create function public.approve_eval_case_again_v1(
  p_organisation_id uuid,
  p_case_id uuid,
  p_revision integer,
  p_source_version_ids uuid[]
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_actor uuid;
  v_case public.eval_cases%rowtype;
  v_source_state text;
  v_source_ids uuid[];
  v_current uuid[];
  v_class text;
  v_expected_source text;
  v_payload jsonb;
  v_move record;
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
  -- Exactly the cases that approve_eval_case_with_evidence_v1 turns away. One of them that holds evidence was made by
  -- no normal writer, and nobody checked that evidence.
  if not (v_case.origin = 'pilot'
          or v_case.case_type in ('must_refuse', 'out_of_scope')
          or coalesce(v_case.payload ->> 'expectedAnswerStatus', '') in ('refused', 'unavailable'))
     or coalesce(v_case.payload -> 'citationRequired', 'false'::jsonb) <> 'false'::jsonb
     or coalesce(v_case.payload -> 'expectedEvidence', '[]'::jsonb) not in ('[]'::jsonb, 'null'::jsonb) then
    raise exception 'this case is not approved this way' using errcode = '22023';
  end if;
  if v_source_state in ('none', 'current') or not public.eval_case_open_for_evidence(p_case_id) then
    raise exception 'this case is not open for this decision' using errcode = '22023';
  end if;
  if v_source_state = 'revoked' then
    raise exception 'the source of this case is no longer current' using errcode = '23514';
  end if;

  -- The locks and their order are those of approve_eval_case_with_evidence_v1: collections, sources, versions. A
  -- publish, a revocation or a raised class at this moment finishes first and is seen, or waits.
  v_source_ids := array(select distinct n.source_id from public.eval_case_current_versions(p_case_id) as n);
  perform 1
     from public.knowledge_collections k
    where k.organisation_id = v_org
      and k.id in (select s.collection_id from public.knowledge_sources s
                    where s.id = any (v_source_ids) and s.organisation_id = v_org)
    order by k.id
      for share;
  perform 1
     from public.knowledge_sources s
    where s.organisation_id = v_org
      and s.id = any (v_source_ids)
    order by s.id
      for share;
  perform 1
     from public.source_versions v
    where v.organisation_id = v_org
      and v.source_id = any (v_source_ids)
      and v.state = 'published'
    order by v.id
      for share;

  if exists (select 1 from public.eval_case_current_versions(p_case_id) as n
              where n.version_id is null or not public.source_is_readable(n.source_id)) then
    raise exception 'the source of this case is no longer current' using errcode = '23514';
  end if;
  v_current := array(select distinct n.version_id from public.eval_case_current_versions(p_case_id) as n order by 1);
  if array(select distinct i.id from unnest(p_source_version_ids) as i(id) order by 1) is distinct from v_current then
    raise exception 'the source of this case changed since it was read'
      using errcode = '22023', detail = 'stale_case';
  end if;

  -- The class never goes down.
  select x.class into v_class
    from (select v_case.data_class as class
          union all select v_case.payload ->> 'dataClass'
          union all select v.data_class from public.source_versions v
                     where v.id = any (v_current) and v.organisation_id = v_org) as x
   where x.class is not null
   order by public.data_class_rank(x.class) desc nulls last
   limit 1;

  -- Without evidence, every id the case names stands in the text of `expectedSource`.
  v_expected_source := v_case.payload ->> 'expectedSource';
  for v_move in
    select n.named_id, n.version_id from public.eval_case_current_versions(p_case_id) as n
     where n.named_id <> n.version_id
  loop
    v_expected_source := regexp_replace(v_expected_source, v_move.named_id::text, v_move.version_id::text, 'gi');
  end loop;
  v_payload := v_case.payload || jsonb_build_object('expectedSource', v_expected_source, 'dataClass', v_class);

  -- clock_timestamp(), under the lock: a later decision always sorts later. The trigger raises the revision.
  insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision, edits, created_at)
  values (v_org, p_case_id, v_actor, 'approve',
          jsonb_build_object(
            'sourceVersionIds', to_jsonb(v_current),
            'replacedSourceVersionIds', to_jsonb(array(
              select n.named_id from public.eval_case_current_versions(p_case_id) as n
               where n.named_id <> n.version_id order by n.named_id)),
            'replacedDataClass', v_case.data_class),
          clock_timestamp());

  update public.eval_cases
     set status = 'approved',
         approved_by = v_actor,
         approved_at = now(),
         data_class = v_class,
         payload = v_payload,
         updated_at = now()
   where id = p_case_id
     and organisation_id = v_org;
end;
$$;
comment on function public.approve_eval_case_again_v1(uuid, uuid, integer, uuid[]) is
  'Approves an eval case that takes no evidence after its source was replaced or its class raised (#674, ADR-0018), for exactly the published versions the reviewer names. Moves the case to them and raises its class. A stale revision or version is 22023 with detail stale_case.';
revoke all on function public.approve_eval_case_again_v1(uuid, uuid, integer, uuid[])
  from public, anon, authenticated, service_role;
grant execute on function public.approve_eval_case_again_v1(uuid, uuid, integer, uuid[]) to authenticated;

commit;
