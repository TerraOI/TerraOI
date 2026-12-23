-- #674 (T-312; ADR-0018 slice 1): evidence is attached to an eval case at the moment it is approved.
-- Follows eval_case_source_readability (#306, ADR-0016) and reuses its `eval_case_source_refs` and
-- `eval_case_source_state`. Edits no merged migration: review_eval_case_v1 is redefined with
-- `create or replace`, and eval_cases gains one constraint.
--
-- An approved case that requires a citation must name a published version, a chunk and a span
-- (eval-case-format.md §3). Until now nothing could attach one, and nothing in the database refused an
-- approval without one. This adds:
--   * approve_eval_case_with_evidence_v1: checks the evidence, stores its locator and approves, in one
--     transaction. The caller sends a chunk and a quote; the database finds the quote and derives the
--     span. No quote is stored.
--   * review_eval_case_v1: `approve` is refused for a case that needs evidence or holds unchecked evidence.
--   * eval_cases_citation_has_evidence: the same rule on the table, for every other writer.
--   * eval_case_sources_current: "is this approval still good" without a signed-in user, for the export
--     (slice 2) and the publication gate (#817).
--
-- Not changed: what `edit` does and what a conflicting second decision does (#674, open), the export, the
-- reads, and the RLS policies.
-- pgTAP: 092_eval_evidence_binding.

-- ---------------------------------------------------------------- UTF-16 length
/**
 * A length as JavaScript counts it. ADR-0008 fixes spans in UTF-16 code units; PostgreSQL counts
 * characters. They differ by one for every character above U+FFFF, so each of those is counted as two.
 */
create function public.utf16_length(p_text text)
returns integer language sql immutable strict set search_path = public, pg_temp as $$
  select char_length(regexp_replace(p_text, '[\U00010000-\U0010FFFF]', 'xx', 'g'));
$$;
comment on function public.utf16_length(text) is
  'Length in UTF-16 code units, the unit of every citation span (ADR-0008, amended by ADR-0018). Internal: not granted to request roles.';
revoke execute on function public.utf16_length(text) from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- is an approval still good?
/**
 * Are the sources this case names current, whoever asks? True when every version named is published and
 * its source is active; a case that names none is current. `eval_case_source_state` answers the same
 * question for a signed-in reader and also says why not. This one has no caller, so a job or a gate can use
 * it, and it adds two checks on stored evidence:
 *   * the case's class is no lower than the class its evidence has now: a class can be raised after the
 *     approval, and the case would otherwise go to a provider under the old one (AGENTS.md §4.4)
 *   * when a citation is required, each chunk belongs to the version named
 * It says nothing about who may read the case. False for an unknown id.
 */
create function public.eval_case_sources_current(p_case_id uuid)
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
  'True when every source version an eval case names is still published and its evidence is still sound (ADR-0018). Has no caller identity and checks no access. Internal: not granted to request roles.';
revoke execute on function public.eval_case_sources_current(uuid)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- is a case open for this approval?
/**
 * #674 has not ruled what a second decision does, so this is the strict answer, in one place to replace:
 *   * a case with no decision yet is open
 *   * an approved case is open again only when its approval no longer counts: its sources are not current,
 *     or its approver is no longer an active member with evals.review write (the export's own rule: it
 *     stays out "until an eligible reviewer approves it again"). A later edit or reject closes it. "Later"
 *     compares review rows: both RPCs stamp them while they hold the case lock, so the order is the real one.
 *     `approved_at` is the start of its transaction and could not tell an edit that waited for that lock.
 * Everything else is closed, a rejected case included.
 */
create function public.eval_case_open_for_evidence(p_case_id uuid)
returns boolean language sql stable security definer set search_path = public, pg_temp as $$
  select coalesce((
    select case
             when c.status = 'approved' then
               not exists (
                 select 1
                   from public.eval_reviews r
                  where r.case_id = c.id
                    and r.organisation_id = c.organisation_id
                    and r.decision <> 'approve'
                    and r.created_at >= coalesce(
                          (select max(a.created_at)
                             from public.eval_reviews a
                            where a.case_id = c.id
                              and a.organisation_id = c.organisation_id
                              and a.decision = 'approve'), c.approved_at)
               )
               and (
                 not public.eval_case_sources_current(c.id)
                 or not exists (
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
               )
             else not exists (
               select 1
                 from public.eval_reviews r
                where r.case_id = c.id
                  and r.organisation_id = c.organisation_id
             )
           end
      from public.eval_cases c
     where c.id = p_case_id
  ), false);
$$;
comment on function public.eval_case_open_for_evidence(uuid) is
  'May approve_eval_case_with_evidence_v1 decide this case now? The strict answer until #674 is ruled (ADR-0018). Internal: not granted to request roles.';
revoke execute on function public.eval_case_open_for_evidence(uuid)
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- the constraint
-- `citationRequired` counts as true unless it is absent or exactly false. Absent stays allowed: 090 and 091
-- approve such cases (ADR-0018 §3, the gap left open). Pilot cases are exempt and never exported (#102).
alter table public.eval_cases
  add constraint eval_cases_citation_has_evidence check (
    status <> 'approved'
    or origin = 'pilot'
    or coalesce(payload -> 'citationRequired', 'false'::jsonb) = 'false'::jsonb
    or coalesce(jsonb_typeof(payload -> 'expectedEvidence') = 'array'
                and payload -> 'expectedEvidence' <> '[]'::jsonb, false)
  );

-- ---------------------------------------------------------------- approve_eval_case_with_evidence_v1
/**
 * Approve a case with the evidence that supports it. `p_evidence` is a list of 1 to 10 objects with exactly
 * `sourceVersionId`, `chunkId` and `quotedText`. Everything else is derived here: the span, the data class,
 * the project scope, the reviewer and the time (AGENTS.md §4.1, §4.4).
 *
 * Refusals. The Worker reads the SQLSTATE only, so each one has one meaning for the caller:
 *   28000  not an active member of this organisation
 *   42501  no permission, the author's own draft, a case they cannot see (as an unknown id), or a passage
 *          they may not cite: one message for every reason a passage is refused, so nothing can be probed
 *   23514  a source this case names was revoked: reject the case and draft a new one
 *   22023  the evidence is not acceptable, or the case takes none or is not open; see the messages
 *
 * Locks: the case, then the collections, the sources and the versions, each in id order. Publishing and
 * revoking lock the source first, and review_reclass_v1 locks the collection first and then its versions in
 * no fixed order, so each of them meets this function at a row both take before any version. A revocation or
 * a raised class at the same moment either finishes first and is seen here, or waits and then leaves the
 * case not current. Nothing is locked that the reviewer may not read, so a wait reveals nothing either.
 */
create function public.approve_eval_case_with_evidence_v1(
  p_organisation_id uuid,
  p_case_id uuid,
  p_evidence jsonb
) returns void
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  c_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
  -- Any character but white space, the Unicode spaces and the zero-width ones included.
  c_not_blank constant text := '[^\s\u00A0\u1680\u2000-\u200D\u2028\u2029\u202F\u205F\u2060\u3000\uFEFF]';
  c_shape constant text := 'evidence must be 1 to 10 entries of sourceVersionId, chunkId and quotedText';
  v_org uuid;
  v_actor uuid;
  v_case public.eval_cases%rowtype;
  v_source_state text;
  v_entry jsonb;
  v_version_ids uuid[] := '{}'::uuid[];
  v_chunk_ids uuid[] := '{}'::uuid[];
  v_source_ids uuid[] := '{}'::uuid[];
  v_lock_ids uuid[];
  v_quotes text[] := '{}'::text[];
  v_bodies text[] := '{}'::text[];
  v_passage record;
  v_named record;
  v_position integer;
  v_start integer;
  v_case_class text;
  v_class text;
  v_bound_rank integer := -1;
  v_projects uuid[];
  v_scope uuid[];
  v_evidence jsonb := '[]'::jsonb;
  v_replaced jsonb;
  v_payload jsonb;
  v_expected_source text;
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

  -- The shape of the request, which says nothing about any case or source.
  if p_evidence is null or jsonb_typeof(p_evidence) <> 'array' then
    raise exception '%', c_shape using errcode = '22023';
  end if;
  if jsonb_array_length(p_evidence) not between 1 and 10 then
    raise exception '%', c_shape using errcode = '22023';
  end if;
  for v_entry in select e.entry from jsonb_array_elements(p_evidence) with ordinality as e(entry, n) order by e.n loop
    if jsonb_typeof(v_entry) <> 'object' then
      raise exception '%', c_shape using errcode = '22023';
    end if;
    if (v_entry - array['sourceVersionId', 'chunkId', 'quotedText']) <> '{}'::jsonb
       or jsonb_typeof(v_entry -> 'sourceVersionId') is distinct from 'string'
       or jsonb_typeof(v_entry -> 'chunkId') is distinct from 'string'
       or jsonb_typeof(v_entry -> 'quotedText') is distinct from 'string'
       or (v_entry ->> 'sourceVersionId') !~* c_uuid
       or (v_entry ->> 'chunkId') !~* c_uuid then
      raise exception '%', c_shape using errcode = '22023';
    end if;
    v_version_ids := v_version_ids || (v_entry ->> 'sourceVersionId')::uuid;
    v_chunk_ids := v_chunk_ids || (v_entry ->> 'chunkId')::uuid;
    v_quotes := v_quotes || (v_entry ->> 'quotedText');
  end loop;

  -- The case: locked once this reviewer is known to see it, and its state read again under the lock, so the
  -- checks below read what the last decision left.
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
  if v_case.origin = 'pilot'
     or v_case.case_type in ('must_refuse', 'out_of_scope')
     or coalesce(v_case.payload ->> 'expectedAnswerStatus', '') in ('refused', 'unavailable') then
    raise exception 'this case does not take evidence' using errcode = '22023';
  end if;
  if not public.eval_case_open_for_evidence(p_case_id) then
    raise exception 'this case is not open for approval' using errcode = '22023';
  end if;
  if v_source_state = 'revoked' then
    raise exception 'the source of this case is no longer current' using errcode = '23514';
  end if;

  v_lock_ids := array(
    select distinct v.source_id
      from public.source_versions v
     where v.id = any (v_version_ids)
       and v.organisation_id = v_org
       and public.source_is_readable(v.source_id));
  perform 1
     from public.knowledge_collections k
    where k.organisation_id = v_org
      and k.id in (select s.collection_id from public.knowledge_sources s
                    where s.id = any (v_lock_ids) and s.organisation_id = v_org)
    order by k.id
      for share;
  perform 1
     from public.knowledge_sources s
    where s.organisation_id = v_org
      and s.id = any (v_lock_ids)
    order by s.id
      for share;
  perform 1
     from public.source_versions v
    where v.organisation_id = v_org
      and v.id = any (v_version_ids)
      and v.source_id = any (v_lock_ids)
    order by v.id
      for share;

  -- May this reviewer cite each passage? Settled for every entry before any quote is looked at.
  v_case_class := v_case.data_class;
  if public.data_class_rank(v_case.payload ->> 'dataClass') > public.data_class_rank(v_case_class) then
    v_case_class := v_case.payload ->> 'dataClass';
  end if;
  v_class := v_case_class;
  for i in 1 .. cardinality(v_version_ids) loop
    select k.body_text, v.source_id,
           case when public.data_class_rank(k.data_class) > public.data_class_rank(v.data_class)
                then k.data_class else v.data_class end as data_class
      into v_passage
      from public.knowledge_chunks k
      join public.source_versions v
        on v.id = k.source_version_id
       and v.organisation_id = k.organisation_id
     where k.id = v_chunk_ids[i]
       and k.organisation_id = v_org
       and v.id = v_version_ids[i]
       and v.state = 'published'
       and public.source_is_readable(v.source_id);
    if not found then
      raise exception 'not permitted to cite this source' using errcode = '42501';
    end if;
    v_bodies := v_bodies || v_passage.body_text;
    v_source_ids := v_source_ids || v_passage.source_id;
    v_bound_rank := greatest(v_bound_rank, public.data_class_rank(v_passage.data_class));
    if public.data_class_rank(v_passage.data_class) > public.data_class_rank(v_class) then
      v_class := v_passage.data_class;
    end if;
  end loop;

  -- Each quote, found exactly, first occurrence, measured in UTF-16 units (ADR-0008 as amended).
  for i in 1 .. cardinality(v_quotes) loop
    if public.utf16_length(v_quotes[i]) not between 1 and 4000
       or v_quotes[i] !~ c_not_blank then
      raise exception 'a quote must be 1 to 4000 characters and not blank' using errcode = '22023';
    end if;
    v_position := strpos(v_bodies[i], v_quotes[i]);
    if v_position = 0 then
      raise exception 'the quoted text is not in the passage' using errcode = '22023';
    end if;
    v_start := public.utf16_length(left(v_bodies[i], v_position - 1));
    v_evidence := v_evidence || jsonb_build_array(jsonb_build_object(
      'kind', 'chunk',
      'sourceVersionId', v_version_ids[i],
      'chunkId', v_chunk_ids[i],
      'span', jsonb_build_object('startChar', v_start,
                                 'endChar', v_start + public.utf16_length(v_quotes[i]))));
  end loop;

  -- A case written from one document cannot be moved to another, more widely readable one. Every reference
  -- is a uuid of this organisation here, or eval_case_source_state would have withheld the case.
  if exists (
    select 1
      from unnest(public.eval_case_source_refs(v_case.payload)) as r(ref)
      join public.source_versions v
        on v.id = r.ref::uuid
       and v.organisation_id = v_org
     where not (v.source_id = any (v_source_ids))
  ) then
    raise exception 'the evidence must cover every source the case names' using errcode = '22023';
  end if;

  -- One project. A source's projects are its collection's, or for a tenant-wide collection the bound ones
  -- this reviewer is in (T-214); no project means tenant-wide.
  for v_named in
    select s.id, k.project_id
      from public.knowledge_sources s
      join public.knowledge_collections k
        on k.id = s.collection_id
       and k.organisation_id = s.organisation_id
     where s.id = any (v_source_ids)
       and s.organisation_id = v_org
  loop
    if v_named.project_id is not null then
      v_projects := array[v_named.project_id];
    else
      select array_agg(b.project_id order by b.project_id) into v_projects
        from public.source_acl_bindings b
        join public.projects p
          on p.id = b.project_id
         and p.organisation_id = b.organisation_id
         and p.status = 'active'
       where b.source_id = v_named.id
         and b.organisation_id = v_org
         and public.is_project_member(b.project_id);
    end if;
    if v_projects is not null then
      if v_scope is null then
        v_scope := v_projects;
      else
        v_scope := array(select x.id from unnest(v_scope) as x(id) where x.id = any (v_projects) order by x.id);
      end if;
    end if;
  end loop;
  if cardinality(v_scope) = 0 then
    raise exception 'the evidence must come from one project' using errcode = '22023';
  end if;

  -- A confidential case that rests only on lower sources would be readable by their wider audience.
  if public.data_class_rank(v_case_class) > public.data_class_rank('internal')
     and v_bound_rank < public.data_class_rank(v_case_class) then
    raise exception 'the evidence must include a source of the case''s own data class' using errcode = '22023';
  end if;

  v_payload := v_case.payload || jsonb_build_object(
    'expectedEvidence', v_evidence, 'dataClass', v_class, 'projectScope', v_scope[1]);

  -- A marker that names an older version moves to the version now cited from the same source.
  v_expected_source := (v_payload -> 'expectedSource')::text;
  if v_expected_source is not null then
    for v_named in
      select r.ref,
             (select b.id
                from public.source_versions b
               where b.id = any (v_version_ids)
                 and b.source_id = v.source_id
                 and b.organisation_id = v_org
               order by b.version_number desc
               limit 1) as bound_id
        from unnest(public.eval_case_source_refs(v_case.payload)) as r(ref)
        join public.source_versions v
          on v.id = r.ref::uuid
         and v.organisation_id = v_org
       where not (v.id = any (v_version_ids))
    loop
      v_expected_source := regexp_replace(v_expected_source, v_named.ref, v_named.bound_id::text, 'gi');
    end loop;
    v_payload := v_payload || jsonb_build_object('expectedSource', v_expected_source::jsonb);
  end if;

  -- The locators this replaces, rebuilt field by field: a draft can hold a quote, another key, or text where an
  -- id or a number belongs, and none of that may reach the review row.
  select coalesce(jsonb_agg(jsonb_build_object(
           'kind', 'chunk',
           'sourceVersionId', o.entry -> 'sourceVersionId',
           'chunkId', case when o.entry ->> 'chunkId' ~* c_uuid then o.entry -> 'chunkId' end,
           'span', jsonb_build_object(
             'startChar', case when jsonb_typeof(o.entry -> 'span' -> 'startChar') = 'number'
                               then o.entry -> 'span' -> 'startChar' end,
             'endChar', case when jsonb_typeof(o.entry -> 'span' -> 'endChar') = 'number'
                             then o.entry -> 'span' -> 'endChar' end)) order by o.n), '[]'::jsonb)
    into v_replaced
    from jsonb_array_elements(
           case when jsonb_typeof(v_case.payload -> 'expectedEvidence') = 'array'
                then v_case.payload -> 'expectedEvidence' else '[]'::jsonb end) with ordinality as o(entry, n);

  -- What the approval overwrites on the case: the versions it named, in a marker or in evidence, that it no
  -- longer names, its class and its scope. `expectedSource` and a draft's scope label are the drafter's text,
  -- so only ids are kept.
  insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision, edits, created_at)
  values (v_org, p_case_id, v_actor, 'approve',
          jsonb_build_object(
            'evidence', v_evidence,
            'replacedEvidence', v_replaced,
            'replacedSourceVersionIds', to_jsonb(array(
              select r.ref from unnest(public.eval_case_source_refs(v_case.payload)) as r(ref)
               where not (r.ref::uuid = any (v_version_ids)) order by r.ref)),
            'replacedDataClass', v_case.data_class,
            'replacedProjectScope', case when v_case.payload ->> 'projectScope' ~* c_uuid
                                         then v_case.payload -> 'projectScope' end),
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
comment on function public.approve_eval_case_with_evidence_v1(uuid, uuid, jsonb) is
  'Scoped approval with evidence (#674, ADR-0018): a non-author with evals.review write binds a case to exact quotes from published sources they may read. Stores the locator the database derives, never the quote; raises the data class to the sources''.';
revoke execute on function public.approve_eval_case_with_evidence_v1(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.approve_eval_case_with_evidence_v1(uuid, uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------- review_eval_case_v1
-- The body in eval_case_source_readability with two changes: one refusal, after the source check so that a case
-- whose source is not current keeps its own code (23514), and the review row's time, taken under the lock.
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
  -- ADR-0018 §3: nothing here checks evidence, so a case that needs some, or whose draft already holds
  -- some, is approved by approve_eval_case_with_evidence_v1. Pilot cases are exempt.
  if p_decision = 'approve'
     and v_case.origin <> 'pilot'
     and (coalesce(v_case.payload -> 'citationRequired', 'false'::jsonb) <> 'false'::jsonb
          or coalesce(v_case.payload -> 'expectedEvidence', '[]'::jsonb) not in ('[]'::jsonb, 'null'::jsonb)) then
    raise exception 'approve this case with evidence' using errcode = '22023';
  end if;

  insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision, edits, created_at)
  values (v_org, p_case_id, v_actor, p_decision, coalesce(p_edits, '{}'::jsonb), clock_timestamp());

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
  'Scoped review: non-author with evals.review write may approve/edit/reject (#82) a case whose sources they may read (#306). An unreadable source is refused like an unknown case; approving on a revoked or superseded one is refused with 23514; approving a non-pilot case that requires a citation or already holds evidence is refused with 22023 (ADR-0018: use approve_eval_case_with_evidence_v1).';
revoke execute on function public.review_eval_case_v1(uuid, uuid, text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.review_eval_case_v1(uuid, uuid, text, jsonb) to authenticated;
