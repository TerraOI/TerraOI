-- T-407 (#687), last of four: the owner erases one organization. ADR-0029.
--
-- Rows go in the order of their foreign keys. A key with "restrict" stops a cascade from organisations,
-- so every table behind such a key is named here. Some would also go by the cascade, but only in the order
-- in which PostgreSQL happens to follow the keys. A new table with one has to be added; suite 196 reads
-- every table that has an organisation_id.
--
-- Edits no merged migration. conversation_erasure_open_v1 and source_opens_refuse_change are redefined;
-- their only change is the exception. pgTAP: 196_erase_organisation.

begin;

-- ---------------------------------------------------------------- the record
alter table toi_control.erasures drop constraint erasures_kind_check;
alter table toi_control.erasures add constraint erasures_kind_check
  check (kind in ('conversation', 'document', 'document_files', 'person', 'organisation', 'organisation_files'));

-- ---------------------------------------------------------------- the guards
create function toi_control.organisation_erasure_open_v1(p_organisation_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from toi_control.erasures e
     where e.kind = 'organisation'
       and e.organisation_id = p_organisation_id
       and e.transaction_id = pg_current_xact_id_if_assigned()
  )
$$;

create or replace function toi_control.conversation_erasure_open_v1(p_organisation_id uuid, p_conversation_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from toi_control.erasures e
     where e.kind = 'conversation'
       and e.organisation_id = p_organisation_id
       and e.subject_id = p_conversation_id
       and e.transaction_id = pg_current_xact_id_if_assigned()
  ) or toi_control.organisation_erasure_open_v1(p_organisation_id)
$$;

create or replace function public.source_opens_refuse_change() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' and toi_control.organisation_erasure_open_v1(old.organisation_id) then
    return old;
  end if;
  raise exception 'source open records are append-only (#556)' using errcode = '23514';
end;
$$;

-- Supabase grants service_role every privilege on a new table.
revoke delete, truncate on table public.organisations from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- the erasure
create function toi_control.erase_organisation_v1(
  p_organisation_id uuid,
  p_slug text,
  p_reason text,
  p_requested_by text
) returns table (o_erasure_id uuid, o_state text, o_files_to_delete text[])
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_slug text;
  v_status text;
  v_people uuid[];
  v_person uuid;
  v_counts jsonb;
begin
  if p_organisation_id is null or p_slug is null then
    raise exception 'p_organisation_id and p_slug are required' using errcode = '22023';
  end if;
  if p_reason is null or p_reason not in ('person', 'tenant', 'retention', 'legal') then
    raise exception 'p_reason must be person, tenant, retention or legal' using errcode = '22023';
  end if;
  if p_requested_by is null or char_length(btrim(p_requested_by)) not between 1 and 200 then
    raise exception 'p_requested_by is required (1-200 characters)' using errcode = '22023';
  end if;

  -- Every row of an organisation holds a key share on it, so nothing can be added from here on.
  select o.slug, o.status into v_slug, v_status from public.organisations o
   where o.id = p_organisation_id for update;

  if v_slug is not null then
    if v_slug <> p_slug then
      raise exception 'p_slug is not the slug of this organisation' using errcode = '22023';
    end if;
    if v_status in ('active', 'provisioning') then
      raise exception 'this organisation is in use: suspend it first' using errcode = '55000';
    end if;

    -- An operator of TerraOI can be a member of a customer. Their sign-in is not the customer's.
    select coalesce(array_agg(distinct m.user_id order by m.user_id), '{}') into v_people
      from public.organisation_memberships m join public.profiles p on p.id = m.user_id
     where m.organisation_id = p_organisation_id and not p.is_platform_admin;

    select jsonb_build_object(
      'people', cardinality(v_people),
      'conversations', (select count(*) from public.conversations c where c.organisation_id = p_organisation_id),
      'documents', (select count(*) from public.knowledge_sources s where s.organisation_id = p_organisation_id),
      'evalRuns', (select count(*) from public.eval_runs r where r.organisation_id = p_organisation_id)) into v_counts;

    insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts)
    values ('organisation', p_organisation_id, p_organisation_id, p_reason, btrim(p_requested_by), session_user::text, v_counts);

    -- Chat and evals name document versions.
    delete from public.agent_run_evidence where organisation_id = p_organisation_id;
    delete from public.source_opens where organisation_id = p_organisation_id;
    delete from public.agent_runs where organisation_id = p_organisation_id;
    delete from public.conversations where organisation_id = p_organisation_id;  -- and messages
    delete from public.eval_runs where organisation_id = p_organisation_id;  -- and results and audit

    -- Documents, then what they stand in.
    delete from public.knowledge_submissions where organisation_id = p_organisation_id;
    delete from public.form_submissions where organisation_id = p_organisation_id;
    delete from public.form_templates where organisation_id = p_organisation_id;
    delete from public.knowledge_upload_sessions where organisation_id = p_organisation_id;
    delete from public.knowledge_reclass_audits where organisation_id = p_organisation_id;
    delete from public.knowledge_sources where organisation_id = p_organisation_id;  -- and versions, chunks, jobs
    delete from public.knowledge_collections where organisation_id = p_organisation_id;

    delete from public.tenant_brands where organisation_id = p_organisation_id;
    delete from public.tenant_experts where organisation_id = p_organisation_id;
    delete from public.tenant_invitations where organisation_id = p_organisation_id;

    -- These two name the organisation without a foreign key.
    delete from toi_identity.sessions s using public.tenant_domains d
     where d.organisation_id = p_organisation_id and s.host = d.host;
    delete from job_api.worker_credentials where organisations <@ array[p_organisation_id];
    update job_api.worker_credentials set organisations = array_remove(organisations, p_organisation_id)
     where p_organisation_id = any (organisations);

    delete from public.organisations where id = p_organisation_id;  -- and everything else

    foreach v_person in array v_people loop
      perform toi_control.erase_sign_in_v1(v_person);
    end loop;
  end if;

  select e.id into o_erasure_id from toi_control.erasures e
   where e.kind = 'organisation' and e.subject_id = p_organisation_id order by e.erased_at, e.id limit 1;
  if o_erasure_id is null then
    raise exception 'no such organisation' using errcode = 'P0002';
  end if;

  -- Every upload path starts with the organisation's id. This also finds a file that arrives later.
  select coalesce(array_agg(o.name order by o.name), '{}') into o_files_to_delete from storage.objects o
   where o.bucket_id = 'knowledge' and starts_with(o.name, 'knowledge/' || p_organisation_id::text || '/');
  o_state := case when cardinality(o_files_to_delete) = 0 then 'deleted' else 'deleting' end;
  if o_state = 'deleted' and not exists (
    select 1 from toi_control.erasures e where e.kind = 'organisation_files' and e.subject_id = p_organisation_id
  ) then
    insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts)
    values ('organisation_files', p_organisation_id, p_organisation_id, p_reason, btrim(p_requested_by), session_user::text, '{}');
  end if;
  return next;
end;
$$;
comment on function toi_control.erase_organisation_v1(uuid, text, text, text) is
  'Erases one suspended organization with all its rows, and the sign-in of every member who belongs to no other. Answers with the files to delete in Storage; a call that finds none ends it (#687, ADR-0029). For the database owner only: no role has EXECUTE.';

revoke all on function toi_control.organisation_erasure_open_v1(uuid) from public, anon, authenticated, service_role, toi_control_plane;
revoke all on function toi_control.erase_organisation_v1(uuid, text, text, text) from public, anon, authenticated, service_role, toi_control_plane;

commit;
