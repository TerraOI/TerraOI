-- T-217 PR-1 (#708, owner decision 2026-12-24): how authoritative a source is.
--
-- A vendor manual is not company policy (plan §7.1). Until now nothing stored the difference.
--   1. Each source version has an authority. Every version that exists, and every new one, is `unclassified`.
--   2. set_source_authority_v1 is the only writer. The people who may review the version may call it, while it
--      waits for review and after it is published. It makes no new version and no new embedding.
--   3. `company_procedure`, `client_specification` and `regulation` need a reviewer who did not upload the
--      version, and review_decision_v1 then refuses the uploader. This is the open half of the #8 rule (T-213).
--   4. Each change leaves one row in source_authority_changes.
-- Search does not return the value yet. That is PR-2.
--
-- review_decision_v1 is the body of 20261226080000 with only the part marked #708 changed. Its signature and
-- privileges do not change.
-- The column has a constant default, so adding it does not rewrite source_versions.

begin;

alter table public.source_versions
  add column authority text not null default 'unclassified'
    constraint source_versions_authority_valid check (authority in
      ('company_procedure', 'client_specification', 'vendor_manual', 'field_note', 'regulation', 'unclassified'));
comment on column public.source_versions.authority is
  'What kind of source this is (plan §7.1), set by a reviewer through set_source_authority_v1 and never by an uploader''s form or a model. It does not change ranking or access (#708).';
-- Members read it on the versions they may already read. Row level security on the table does not change.
grant select (authority) on public.source_versions to authenticated;

create table public.source_authority_changes (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null,
  source_version_id uuid not null,
  old_authority text not null,
  new_authority text not null,
  changed_by uuid not null references public.profiles (id) on delete restrict,
  changed_at timestamptz not null default now(),
  constraint source_authority_changes_organisation_fk
    foreign key (organisation_id) references public.organisations (id) on delete cascade,
  constraint source_authority_changes_version_fk
    foreign key (source_version_id, organisation_id)
    references public.source_versions (id, organisation_id) on delete cascade,
  constraint source_authority_changes_is_change check (new_authority <> old_authority),
  unique (id, organisation_id)
);
comment on table public.source_authority_changes is
  'One row for each change of source_versions.authority: who, when, the old value and the new one (#708). No request role reads it yet.';
create index source_authority_changes_version_idx
  on public.source_authority_changes (organisation_id, source_version_id, changed_at desc);

-- No policy: with row level security on and no grant, only the function below reaches the table.
alter table public.source_authority_changes enable row level security;
revoke all on table public.source_authority_changes from public, anon, authenticated, service_role;

create function public.source_authority_needs_other_reviewer(p_authority text)
returns boolean
language sql immutable set search_path = public, pg_temp as $$
  select p_authority in ('company_procedure', 'client_specification', 'regulation');
$$;
comment on function public.source_authority_needs_other_reviewer(text) is
  'True for the values that the uploader of a version may neither set nor approve (#8, #708).';
revoke all on function public.source_authority_needs_other_reviewer(text) from public, anon, authenticated, service_role;

create function public.set_source_authority_v1(
  p_organisation_id uuid,
  p_source_version_id uuid,
  p_authority text
) returns boolean
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_source public.knowledge_sources%rowtype;
  v_version public.source_versions%rowtype;
  v_collection public.knowledge_collections%rowtype;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.user_may_review_knowledge(v_organisation) then
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;
  if p_authority is null or p_authority not in
     ('company_procedure', 'client_specification', 'vendor_manual', 'field_note', 'regulation', 'unclassified') then
    raise exception 'unknown source authority' using errcode = '22023';
  end if;

  -- The source row first, as publish and revoke take it. Two changes wait for each other, so the old value
  -- in the record is the true one, and a version being revoked cannot take a value.
  select s.* into v_source
    from public.knowledge_sources s
    join public.source_versions v on v.source_id = s.id and v.organisation_id = s.organisation_id
   where v.id = p_source_version_id
     and s.organisation_id = v_organisation
     for update of s;
  if not found or v_source.lifecycle_state <> 'active' then
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;
  select * into v_version
    from public.source_versions
   where id = p_source_version_id
     and organisation_id = v_organisation;
  select * into v_collection
    from public.knowledge_collections
   where id = v_version.collection_id
     and organisation_id = v_organisation;
  if not found
     or not public.collection_is_readable(v_collection.id)
     or not public.user_in_collection_audience(v_collection.id) then
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;

  if v_version.state not in ('awaiting_review', 'published') then
    raise exception 'version is neither awaiting review nor published' using errcode = '22023';
  end if;
  if (v_collection.review_independent or public.source_authority_needs_other_reviewer(p_authority))
     and v_version.uploaded_by = v_user then
    raise exception 'uploader cannot give their own version this authority'
      using errcode = '42501', detail = 'needs_other_reviewer';
  end if;
  if v_source.kind in ('note', 'form_submission') and p_authority not in ('field_note', 'unclassified') then
    raise exception 'a note or form submission can only be a field note' using errcode = '22023', detail = 'not_for_this_kind';
  end if;
  if p_authority = 'regulation' and v_collection.service_key <> 'uav-compliance' then
    raise exception 'regulation is a value of the UAV service only' using errcode = '22023', detail = 'not_for_this_service';
  end if;

  if v_version.authority = p_authority then
    return false;
  end if;
  update public.source_versions
     set authority = p_authority
   where id = p_source_version_id
     and organisation_id = v_organisation;
  insert into public.source_authority_changes (organisation_id, source_version_id, old_authority, new_authority, changed_by)
  values (v_organisation, p_source_version_id, v_version.authority, p_authority, v_user);
  return true;
end;
$$;
comment on function public.set_source_authority_v1(uuid, uuid, text) is
  'A reviewer of a waiting or published version sets its authority; true when the value changed, which leaves one source_authority_changes row. DETAIL on a refusal: needs_other_reviewer, not_for_this_kind, not_for_this_service (#708).';
revoke all on function public.set_source_authority_v1(uuid, uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.set_source_authority_v1(uuid, uuid, text) to authenticated;

create or replace function public.review_decision_v1(
  p_organisation_id uuid,
  p_source_version_id uuid,
  p_decision text,
  p_reason text default null
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_version public.source_versions%rowtype;
  v_collection public.knowledge_collections%rowtype;
  v_existing uuid;
  v_existing_decision text;
  v_id uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if p_decision is null or p_decision not in ('approve', 'reject') then
    raise exception 'decision must be approve or reject' using errcode = '22023';
  end if;
  if not public.user_may_review_knowledge(v_organisation) then
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;

  select * into v_version
    from public.source_versions
   where id = p_source_version_id
     and organisation_id = v_organisation;
  if not found then
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;
  if v_version.state <> 'awaiting_review' then
    raise exception 'version is not awaiting review' using errcode = '22023';
  end if;

  select * into v_collection
    from public.knowledge_collections
   where id = v_version.collection_id
     and organisation_id = v_organisation;
  if not found
     or not public.collection_is_readable(v_collection.id)
     or not public.user_in_collection_audience(v_collection.id) then
    raise exception 'not permitted to review knowledge' using errcode = '42501';
  end if;

  -- #708: a version called a procedure, a client specification or a regulation needs another reviewer too.
  if (v_collection.review_independent or public.source_authority_needs_other_reviewer(v_version.authority))
     and v_version.uploaded_by = v_user then
    raise exception 'uploader cannot review their own version' using errcode = '42501';
  end if;

  select id, decision into v_existing, v_existing_decision
    from public.knowledge_review_decisions
   where organisation_id = v_organisation
     and source_version_id = p_source_version_id;
  if v_existing is not null then
    if v_existing_decision <> p_decision then
      -- #267 N2: a different second decision must not read as success.
      raise exception 'version already decided as %', v_existing_decision using errcode = '22023';
    end if;
    return v_existing; -- the same decision again is a no-op
  end if;

  if p_decision = 'approve' then
    -- #631: publish checks this again under its lock.
    if exists (
      select 1
        from public.knowledge_sources s
        join public.source_versions cur
          on cur.id = s.current_version_id and cur.organisation_id = s.organisation_id
       where s.id = v_version.source_id
         and s.organisation_id = v_organisation
         and cur.version_number >= v_version.version_number
    ) then
      raise exception 'a newer version is already published' using errcode = '22023', detail = 'newer_version';
    end if;
  end if;

  insert into public.knowledge_review_decisions (
    organisation_id, source_version_id, decision, reviewer_user_id, reason
  ) values (
    v_organisation, p_source_version_id, p_decision, v_user, nullif(btrim(coalesce(p_reason, '')), '')
  ) returning id into v_id;

  if p_decision = 'reject' then
    update public.source_versions
       set state = 'failed',
           failure_note = coalesce(nullif(btrim(coalesce(p_reason, '')), ''), 'rejected_in_review'),
           updated_at = now()
     where id = p_source_version_id
       and organisation_id = v_organisation
       and state = 'awaiting_review';
  end if;

  return v_id;
end;
$$;
comment on function public.review_decision_v1(uuid, uuid, text, text) is
  'F13 review: approve or reject an awaiting_review version. The uploader is refused in an independent collection (#8) and for a company_procedure, client_specification or regulation (#708). A version that is not newer than the current one can only be rejected (#631).';

commit;
