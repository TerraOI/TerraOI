-- T-407 (#687), third of four: the owner erases one person from one organization. ADR-0029.
--
-- About twenty columns name a person, most of them in rows that the company keeps. So the profile row
-- stays as an id without a name or an address, and only the sign-in behind it is deleted.
--
-- Edits no merged migration. pgTAP: 194_erase_person.

begin;

-- ---------------------------------------------------------------- the record
alter table toi_control.erasures drop constraint erasures_kind_check;
alter table toi_control.erasures add constraint erasures_kind_check
  check (kind in ('conversation', 'document', 'document_files', 'person'));

-- ---------------------------------------------------------------- the profile outlives the sign-in
alter table public.profiles drop constraint profiles_id_fkey;
comment on column public.profiles.id is
  'The id of the sign-in in auth.users. No foreign key: an erased person''s row stays, without a name or an address (#687).';

-- Also when a user is deleted in the Supabase dashboard: without the key, the address would stay behind.
create function public.profile_forgets_deleted_sign_in() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  update public.profiles set email = null, display_name = null, is_platform_admin = false where id = old.id;
  return null;
end;
$$;
create trigger profiles_forget_deleted_sign_in after delete on auth.users
  for each row execute function public.profile_forgets_deleted_sign_in();

-- Supabase grants service_role every privilege on a new table.
revoke delete, truncate on table public.profiles, public.knowledge_submissions, public.form_submissions
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- the sign-in, also for the organization case
-- Answers whether the sign-in is gone. It stays while any organisation has this person as a member.
create function toi_control.erase_sign_in_v1(p_user_id uuid) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_email text;
begin
  select p.email into v_email from public.profiles p where p.id = p_user_id for update;
  if exists (select 1 from public.organisation_memberships m where m.user_id = p_user_id) then
    return not exists (select 1 from auth.users u where u.id = p_user_id);
  end if;
  if v_email is not null then
    delete from intake.pilot_inquiries where email = v_email;
    -- Supabase Auth's own log holds the address and has no key to the user.
    if to_regclass('auth.audit_log_entries') is not null then
      execute 'delete from auth.audit_log_entries
                where strpos(payload::text, $1) > 0 or strpos(lower(payload::text), $2) > 0'
        using to_json(p_user_id)::text, to_json(v_email)::text;
    end if;
  end if;
  -- The tokens of a sign-in with a code or a link, also without a key to the user.
  if to_regclass('auth.flow_state') is not null then
    execute 'delete from auth.flow_state where user_id = $1' using p_user_id;
  end if;
  delete from auth.users where id = p_user_id;  -- and its sessions; the trigger above empties the profile
  return true;
end;
$$;
comment on function toi_control.erase_sign_in_v1(uuid) is
  'Deletes the sign-in, name and address of a person whom no organisation has as a member (#687). Called by the erasures; no role has EXECUTE.';

-- ---------------------------------------------------------------- the erasure
create function toi_control.erase_person_v1(
  p_organisation_id uuid,
  p_user_id uuid,
  p_reason text,
  p_requested_by text
) returns table (o_erasure_id uuid, o_sign_in_erased boolean)
language plpgsql volatile security definer set search_path = '' as $$
declare
  c_no_address constant text := 'erased@erased.invalid';
  v_email text;
  v_member boolean;
  v_conversation uuid;
  v_conversations integer := 0;
  v_notes integer;
  v_forms integer;
  v_invitations integer;
begin
  if p_organisation_id is null or p_user_id is null then
    raise exception 'p_organisation_id and p_user_id are required' using errcode = '22023';
  end if;
  if p_reason is null or p_reason not in ('person', 'tenant', 'retention', 'legal') then
    raise exception 'p_reason must be person, tenant, retention or legal' using errcode = '22023';
  end if;
  if p_requested_by is null or char_length(btrim(p_requested_by)) not between 1 and 200 then
    raise exception 'p_requested_by is required (1-200 characters)' using errcode = '22023';
  end if;

  -- Every row that names a person holds a key share on the profile, so this waits for those being written.
  select p.email into v_email from public.profiles p where p.id = p_user_id for update;
  v_member := exists (select 1 from public.organisation_memberships m
                       where m.organisation_id = p_organisation_id and m.user_id = p_user_id);
  select e.id into o_erasure_id from toi_control.erasures e
   where e.kind = 'person' and e.organisation_id = p_organisation_id and e.subject_id = p_user_id
   order by e.erased_at desc, e.id limit 1;
  if not v_member and o_erasure_id is null then
    raise exception 'no such person in this organisation' using errcode = 'P0002';
  end if;

  -- The rule of revoke_membership_role_v1 (#202). The locks make two erasures at once count each other.
  perform 1 from public.membership_roles mr
    where mr.organisation_id = p_organisation_id order by mr.id for update;
  if exists (
    select 1 from public.organisation_memberships m
      join public.membership_roles mr on mr.membership_id = m.id
      join public.role_permissions rp on rp.role_id = mr.role_id and rp.area = 'members.admin' and rp.level = 'admin'
     where m.organisation_id = p_organisation_id and m.status = 'active'
    having bool_and(m.user_id = p_user_id)
  ) then
    raise exception 'this is the last admin of the organisation: make someone else admin first' using errcode = '23514';
  end if;

  delete from public.project_memberships
   where organisation_id = p_organisation_id and user_id = p_user_id;
  delete from public.organisation_memberships  -- and its roles
   where organisation_id = p_organisation_id and user_id = p_user_id;

  for v_conversation in
    select c.id from public.conversations c
     where c.organisation_id = p_organisation_id and c.user_id = p_user_id order by c.id
  loop
    perform toi_control.erase_conversation_v1(p_organisation_id, v_conversation, p_reason, p_requested_by);
    v_conversations := v_conversations + 1;
  end loop;

  -- An approved note and a submitted form are documents of the company. These never became one.
  delete from public.knowledge_submissions
   where organisation_id = p_organisation_id and author_user_id = p_user_id and state <> 'approved';
  get diagnostics v_notes = row_count;
  delete from public.form_submissions
   where organisation_id = p_organisation_id and created_by = p_user_id and state = 'draft';
  get diagnostics v_forms = row_count;

  update public.eval_cases set drafted_by = 'Erased person'
   where organisation_id = p_organisation_id and created_by = p_user_id;
  delete from public.tenant_invitations
   where organisation_id = p_organisation_id and email = v_email;
  get diagnostics v_invitations = row_count;
  update toi_control.lifecycle_switch_flips set invited_email = c_no_address
   where organisation_id = p_organisation_id and invited_email = v_email;

  o_sign_in_erased := toi_control.erase_sign_in_v1(p_user_id);

  if o_erasure_id is null or v_member or v_conversations + v_notes + v_forms + v_invitations > 0 then
    insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts)
    values ('person', p_organisation_id, p_user_id, p_reason, btrim(p_requested_by), session_user::text,
      jsonb_build_object(
        'conversations', v_conversations,
        'unapprovedNotes', v_notes,
        'formDrafts', v_forms,
        'invitations', v_invitations,
        'documentsKept', (select count(distinct v.source_id) from public.source_versions v
                           where v.organisation_id = p_organisation_id and v.uploaded_by = p_user_id)))
    returning id into o_erasure_id;
  end if;
  return next;
end;
$$;
comment on function toi_control.erase_person_v1(uuid, uuid, text, text) is
  'Erases one person from one organization: membership, conversations, notes that were never approved and form drafts. With no other membership left, also the sign-in, name and address (#687, ADR-0029). For the database owner only: no role has EXECUTE.';

revoke all on function public.profile_forgets_deleted_sign_in() from public, anon, authenticated, service_role;
revoke all on function toi_control.erase_sign_in_v1(uuid) from public, anon, authenticated, service_role, toi_control_plane;
revoke all on function toi_control.erase_person_v1(uuid, uuid, text, text) from public, anon, authenticated, service_role, toi_control_plane;

commit;
