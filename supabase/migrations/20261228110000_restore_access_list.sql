-- #1073 (T-404, supervisor ruling 2026-12-28): a restore puts back what was taken away after the backup.
--
-- A removed role or project member is a deleted row, so the broken database cannot say what was removed. It can
-- say who has access now. The list therefore holds every access there is, plus the erasure records. Whatever the
-- restored copy allows and the list does not name is taken away again.
--
-- The database owner runs it, as docs/runbooks/restore-rehearsal.md describes, before the copy serves anybody.
-- The list holds ids, keys of our registries and times. It holds no name, no address and no text.
begin;

-- ---------------------------------------------------------------- every access there is
-- A level or a class is written out as everything it allows, so a lower level or a higher class is a missing row.
create function toi_control.access_grants_v1() returns table (o_kind text, o_organisation_id uuid, o_key text)
language sql stable security definer set search_path = '' as $$
  select 'tenant', o.id, 'active' from public.organisations o where o.status = 'active'
  union all
  select 'domain', d.organisation_id, d.id::text from public.tenant_domains d where d.status = 'active'
  union all
  select 'sign_in', null, u.id::text from auth.users u
  union all
  select 'operator', null, p.id::text from public.profiles p where p.is_platform_admin
  union all
  select 'member', m.organisation_id, m.user_id::text from public.organisation_memberships m where m.status = 'active'
  union all
  select 'role', m.organisation_id, m.user_id || ' ' || mr.role_id
    from public.membership_roles mr join public.organisation_memberships m on m.id = mr.membership_id
  union all
  select 'permission', rp.organisation_id, rp.role_id || ' ' || rp.area || ' ' || l.level
    from public.role_permissions rp
    join (values ('read', 1), ('write', 2), ('admin', 3)) as l(level, rank)
      on l.rank <= array_position(array['read', 'write', 'admin'], rp.level)
  union all
  select 'invitation', i.organisation_id, i.id::text from public.tenant_invitations i where i.status = 'pending'
  union all
  select 'entra_issuer', e.organisation_id, e.issuer_tenant_id from public.tenant_entra_issuers e
  union all
  select 'project', p.organisation_id, p.id::text from public.projects p where p.status = 'active'
  union all
  select 'open_project', p.organisation_id, p.id::text from public.projects p where p.visibility = 'organisation'
  union all
  select 'project_member', pm.organisation_id, pm.project_id || ' ' || pm.user_id from public.project_memberships pm
  union all
  select 'source', s.organisation_id, s.id::text from public.knowledge_sources s where s.lifecycle_state = 'active'
  union all
  select 'source_project', b.organisation_id, b.source_id || ' ' || b.project_id from public.source_acl_bindings b
  union all
  select 'class', c.organisation_id, c.id || ' ' || k.data_class
    from public.knowledge_collections c
    join unnest(array['public', 'internal', 'client_confidential', 'restricted']) as k(data_class)
      on public.data_class_rank(k.data_class) >= public.data_class_rank(c.data_class)
  union all
  select 'worker', w.organisation_id, c.id::text
    from job_api.worker_credentials c cross join unnest(c.organisations) as w(organisation_id)
   where c.revoked_at is null
  union all
  select 'service', ts.organisation_id, ts.service_key from public.tenant_services ts where ts.enabled
  union all
  select 'expert', te.organisation_id, te.expert_key || ' ' || te.expert_version
    from public.tenant_experts te where te.enabled
  union all
  select 'expert_collection', te.organisation_id, te.expert_key || ' ' || te.expert_version || ' ' || b.collection_id
    from public.tenant_experts te cross join unnest(te.collection_bindings) as b(collection_id)
  union all
  select 'expert_release', null, d.expert_key || ' ' || d.version from public.expert_definitions d where d.status = 'published'
  union all
  select 'expert_switch', null, d.expert_key
    from (select distinct e.expert_key from public.expert_definitions e) d
   where not exists (select 1 from toi_control.lifecycle_switches s
                      where s.scope_kind = 'expert' and s.scope_key = d.expert_key and s.state = 'off')
  union all
  select 'provider', null, mp.provider_key || ' ' || k.data_class
    from public.model_providers mp
    join unnest(array['public', 'internal', 'client_confidential', 'restricted']) as k(data_class)
      on public.data_class_rank(k.data_class) <= public.data_class_rank(mp.max_cleared_class)
   where mp.enabled
     and not exists (select 1 from toi_control.lifecycle_switches s
                      where s.scope_kind = 'provider' and s.scope_key = mp.provider_key and s.state = 'off')
$$;
comment on function toi_control.access_grants_v1() is
  'Every access this database gives, one row each (#1073). A new way to give access needs a row here and an action in apply_access_list_v1.';

-- ---------------------------------------------------------------- the list, from the database that is given up
create function toi_control.export_access_list_v1() returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'version', 1,
    'exportedAt', now(),
    'grants', (select jsonb_agg(concat_ws(' ', g.o_kind, coalesce(g.o_organisation_id::text, '-'), g.o_key))
                 from toi_control.access_grants_v1() g),
    'erasures', (select coalesce(jsonb_agg(jsonb_build_object('id', e.id, 'kind', e.kind, 'organisationId', e.organisation_id,
                                                              'subjectId', e.subject_id, 'reason', e.reason, 'erasedAt', e.erased_at)
                                           order by e.erased_at, e.id), '[]')
                   from toi_control.erasures e))
$$;

-- ---------------------------------------------------------------- what the copy has and the list does not
create function toi_control.access_list_open_v1(p_list jsonb)
returns table (o_kind text, o_organisation_id uuid, o_key text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_list is null or p_list ->> 'version' is distinct from '1' or p_list ->> 'exportedAt' is null
     or jsonb_typeof(p_list -> 'grants') is distinct from 'array'
     or jsonb_typeof(p_list -> 'erasures') is distinct from 'array' then
    raise exception 'this is not a list of export_access_list_v1' using errcode = '22023';
  end if;
  -- A list of another database names none of these organisations, and would take everything away.
  if exists (select 1 from public.organisations)
     and not exists (select 1 from public.organisations o, jsonb_array_elements_text(p_list -> 'grants') g(line)
                      where split_part(g.line, ' ', 2) = o.id::text) then
    raise exception 'the list names no organisation of this database: it comes from another one' using errcode = '22023';
  end if;
  -- An old list on a database in use would take away what was given since.
  if (select max(t.at) from (select max(m.created_at) as at from public.messages m
                             union all select max(v.created_at) from public.source_versions v
                             union all select max(m.created_at) from public.organisation_memberships m
                             union all select max(u.created_at) from auth.users u) t) > (p_list ->> 'exportedAt')::timestamptz then
    raise exception 'this database was used after the list was made: it is not the restored copy' using errcode = '55000';
  end if;

  -- An erasure that this copy already records was done before the backup.
  return query
    select 'erase_' || replace(e.kind, '_files', ''), e.organisation_id, e.subject_id::text
      from (select distinct x."organisationId" as organisation_id, x."subjectId" as subject_id, x.kind
              from jsonb_to_recordset(p_list -> 'erasures') as x(id uuid, kind text, "organisationId" uuid, "subjectId" uuid)
             where not exists (select 1 from toi_control.erasures d where d.id = x.id)) e
     where case replace(e.kind, '_files', '')
             when 'organisation' then
               exists (select 1 from public.organisations o where o.id = e.subject_id)
               or (exists (select 1 from toi_control.erasures d where d.kind = 'organisation' and d.subject_id = e.subject_id)
                   and exists (select 1 from storage.objects o
                                where o.bucket_id = 'knowledge' and starts_with(o.name, 'knowledge/' || e.subject_id || '/')))
             when 'person' then
               exists (select 1 from public.organisation_memberships m
                        where m.organisation_id = e.organisation_id and m.user_id = e.subject_id)
             when 'document' then
               exists (select 1 from public.knowledge_sources s
                        where s.organisation_id = e.organisation_id and s.id = e.subject_id
                          and (s.lifecycle_state <> 'deleted'
                               or exists (select 1 from public.source_versions v where v.source_id = s.id and v.state <> 'deleted')))
             when 'conversation' then
               exists (select 1 from public.conversations c
                        where c.organisation_id = e.organisation_id and c.id = e.subject_id)
             else true  -- a kind this function does not know stays open
           end
    group by 1, 2, 3
    union all
    select g.o_kind, g.o_organisation_id, g.o_key
      from toi_control.access_grants_v1() g
     where concat_ws(' ', g.o_kind, coalesce(g.o_organisation_id::text, '-'), g.o_key)
           not in (select l.line from jsonb_array_elements_text(p_list -> 'grants') l(line) where l.line is not null);
end;
$$;

-- ---------------------------------------------------------------- take it away again
create function toi_control.apply_access_list_v1(p_list jsonb, p_requested_by text)
returns table (o_kind text, o_organisation_id uuid, o_key text)
language plpgsql volatile security definer set search_path = '' as $$
declare
  c_reason constant text := 'Taken away before the restore (#1073)';
  v_item record;
  v_reason text;
  v_to text;
begin
  if p_requested_by is null or char_length(btrim(p_requested_by)) not between 1 and 200 then
    raise exception 'p_requested_by is required (1-200 characters)' using errcode = '22023';
  end if;

  -- The erasures first, the widest first: an organisation holds persons, and a person holds conversations.
  for v_item in
    select o.* from toi_control.access_list_open_v1(p_list) o where o.o_kind like 'erase\_%'
     order by array_position(array['erase_organisation', 'erase_person', 'erase_document', 'erase_conversation'], o.o_kind),
              o.o_organisation_id, o.o_key
  loop
    select x.reason into v_reason
      from jsonb_to_recordset(p_list -> 'erasures') as x(kind text, "organisationId" uuid, "subjectId" uuid, reason text)
     where 'erase_' || x.kind = v_item.o_kind and x."organisationId" = v_item.o_organisation_id
       and x."subjectId" = v_item.o_key::uuid
     limit 1;
    case v_item.o_kind
      when 'erase_organisation' then
        if exists (select 1 from public.organisations o
                    where o.id = v_item.o_organisation_id and o.status in ('active', 'provisioning')) then
          perform toi_control.suspend_tenant_v1(v_item.o_organisation_id, c_reason, p_requested_by);
        end if;
        perform toi_control.erase_organisation_v1(v_item.o_organisation_id,
          coalesce((select o.slug from public.organisations o where o.id = v_item.o_organisation_id), ''),
          coalesce(v_reason, 'tenant'), p_requested_by);
      when 'erase_person' then
        -- The admin who came after them may be newer than the backup. The last-admin rule counts active members only.
        update public.organisation_memberships m set status = 'removed'
         where m.organisation_id = v_item.o_organisation_id and m.user_id = v_item.o_key::uuid;
        if found then  -- not already gone with the organisation
          perform toi_control.erase_person_v1(v_item.o_organisation_id, v_item.o_key::uuid, coalesce(v_reason, 'person'), p_requested_by);
        end if;
      when 'erase_document' then
        if exists (select 1 from public.knowledge_sources s
                    where s.organisation_id = v_item.o_organisation_id and s.id = v_item.o_key::uuid) then
          perform toi_control.erase_document_v1(v_item.o_organisation_id, v_item.o_key::uuid, coalesce(v_reason, 'tenant'), p_requested_by);
        end if;
      when 'erase_conversation' then
        if exists (select 1 from public.conversations c
                    where c.organisation_id = v_item.o_organisation_id and c.id = v_item.o_key::uuid) then
          perform toi_control.erase_conversation_v1(v_item.o_organisation_id, v_item.o_key::uuid, coalesce(v_reason, 'person'), p_requested_by);
        end if;
      else
        null;  -- unknown: it stays open
    end case;
  end loop;

  -- Then every access that is not on the list. An expert is changed while its service is still on, because
  -- tenant_experts_guard refuses the change afterwards.
  for v_item in
    select o.*, split_part(o.o_key, ' ', 1) as a, split_part(o.o_key, ' ', 2) as b, split_part(o.o_key, ' ', 3) as c
      from toi_control.access_list_open_v1(p_list) o where o.o_kind not like 'erase\_%'
     order by coalesce(array_position(array['expert_collection', 'expert', 'service', 'expert_release'], o.o_kind), 5),
              o.o_kind = 'sign_in', o.o_kind, o.o_organisation_id, o.o_key
  loop
    case v_item.o_kind
      when 'tenant' then
        perform toi_control.suspend_tenant_v1(v_item.o_organisation_id, c_reason, p_requested_by);
      when 'domain' then
        update public.tenant_domains d set status = 'suspended' where d.id = v_item.a::uuid;
      when 'operator' then
        update public.profiles p set is_platform_admin = false where p.id = v_item.a::uuid;
      when 'member' then
        update public.organisation_memberships m set status = 'removed'
         where m.organisation_id = v_item.o_organisation_id and m.user_id = v_item.a::uuid;
      when 'role' then
        delete from public.membership_roles mr using public.organisation_memberships m
         where m.id = mr.membership_id and m.organisation_id = v_item.o_organisation_id
           and m.user_id = v_item.a::uuid and mr.role_id = v_item.b::uuid;
      when 'permission' then
        select l.level into v_to from unnest(array['admin', 'write', 'read', 'none']) with ordinality as l(level, n)
         where l.level = 'none' or p_list -> 'grants' ? concat_ws(' ', 'permission', v_item.o_organisation_id, v_item.a, v_item.b, l.level)
         order by l.n limit 1;
        update public.role_permissions rp set level = v_to
         where rp.role_id = v_item.a::uuid and rp.area = v_item.b and rp.level <> v_to;
      when 'invitation' then
        update public.tenant_invitations i set status = 'revoked' where i.id = v_item.a::uuid;
      when 'entra_issuer' then
        delete from public.tenant_entra_issuers e
         where e.organisation_id = v_item.o_organisation_id and e.issuer_tenant_id = v_item.a;
      when 'project' then
        update public.projects p set status = 'archived' where p.id = v_item.a::uuid;
      when 'open_project' then
        update public.projects p set visibility = 'project' where p.id = v_item.a::uuid;
      when 'project_member' then
        delete from public.project_memberships pm where pm.project_id = v_item.a::uuid and pm.user_id = v_item.b::uuid;
      when 'source' then
        perform public.revoke_source_rows(v_item.o_organisation_id, v_item.a::uuid, c_reason);
      when 'source_project' then
        delete from public.source_acl_bindings b where b.source_id = v_item.a::uuid and b.project_id = v_item.b::uuid;
      when 'class' then
        -- The lowest class the list still names. The first row of a collection raises it; the next ones find it done.
        select k.data_class into v_to
          from unnest(array['public', 'internal', 'client_confidential']) with ordinality as k(data_class, n)
          join public.knowledge_collections c on c.id = v_item.a::uuid
         where public.data_class_rank(k.data_class) > public.data_class_rank(c.data_class)
           and p_list -> 'grants' ? concat_ws(' ', 'class', v_item.o_organisation_id, v_item.a, k.data_class)
           and not p_list -> 'grants' ? concat_ws(' ', 'class', v_item.o_organisation_id, v_item.a, c.data_class)
         order by k.n limit 1;
        if found then
          perform 1 from public.raise_collection_rows(v_item.o_organisation_id, v_item.a::uuid, v_to);
        end if;
      when 'worker' then
        update job_api.worker_credentials w
           set organisations = case when cardinality(w.organisations) > 1
                                    then array_remove(w.organisations, v_item.o_organisation_id) else w.organisations end,
               revoked_at = case when cardinality(w.organisations) > 1 then w.revoked_at else now() end
         where w.id = v_item.a::uuid;
      when 'service' then
        update public.tenant_services ts set enabled = false
         where ts.organisation_id = v_item.o_organisation_id and ts.service_key = v_item.a;
      when 'expert' then
        update public.tenant_experts te set enabled = false
         where te.organisation_id = v_item.o_organisation_id and te.expert_key = v_item.a and te.expert_version = v_item.b;
      when 'expert_collection' then
        update public.tenant_experts te set collection_bindings = array_remove(te.collection_bindings, v_item.c::uuid)
         where te.organisation_id = v_item.o_organisation_id and te.expert_key = v_item.a and te.expert_version = v_item.b;
      when 'expert_release' then
        update public.expert_definitions d set status = 'withdrawn' where d.expert_key = v_item.a and d.version = v_item.b;
      when 'expert_switch' then
        perform toi_control.set_lifecycle_switch_v1('expert', null, v_item.a, 'off', c_reason, p_requested_by);
      when 'provider' then
        -- A provider that is cleared for less now is switched off. The owner corrects it and switches it on again.
        perform toi_control.set_lifecycle_switch_v1('provider', null, v_item.a, 'off', c_reason, p_requested_by);
      when 'sign_in' then
        delete from public.organisation_memberships m where m.user_id = v_item.a::uuid;
        perform toi_control.erase_sign_in_v1(v_item.a::uuid);
    end case;
  end loop;

  -- Somebody may have signed out, or lost a device, since the backup. Everybody signs in again.
  delete from toi_identity.sessions;
  if to_regclass('auth.refresh_tokens') is not null then execute 'delete from auth.refresh_tokens'; end if;
  if to_regclass('auth.sessions') is not null then execute 'delete from auth.sessions'; end if;

  return query select o.* from toi_control.access_list_open_v1(p_list) o;
end;
$$;
comment on function toi_control.apply_access_list_v1(jsonb, text) is
  'Takes away from a restored copy every access that the list of export_access_list_v1 does not name, and repeats the erasures (#1073). Answers with what is still open. The copy serves nobody until that is empty.';

revoke all on function toi_control.access_grants_v1() from public, anon, authenticated, service_role, toi_control_plane;
revoke all on function toi_control.export_access_list_v1() from public, anon, authenticated, service_role, toi_control_plane;
revoke all on function toi_control.access_list_open_v1(jsonb) from public, anon, authenticated, service_role, toi_control_plane;
revoke all on function toi_control.apply_access_list_v1(jsonb, text) from public, anon, authenticated, service_role, toi_control_plane;

commit;
