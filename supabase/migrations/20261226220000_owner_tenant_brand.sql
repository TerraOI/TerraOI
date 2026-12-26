-- T-103 (#560, owner decision 2026-12-24): for the pilot, the owner sets a tenant's brand.
--
-- put_tenant_brand_v1 needs a signed-in member with brand.admin, and no provisioned role has that. The owner
-- now uses toi_control.set_tenant_brand_v1, which only the control-plane login can call (ADR-0012).
--
-- The checks and the write move, unchanged, from put_tenant_brand_v1 into toi_control.write_tenant_brand, and
-- both functions call it. put_tenant_brand_v1 keeps its signature, its own checks on the caller and its order
-- of refusals, and it is still granted to nobody.
--
-- pgTAP: 188_owner_tenant_brand, 026_brand_config. Script: scripts/set-tenant-brand.mjs.

begin;

-- ---------------------------------------------------------------- the record of each change
create table toi_control.tenant_brand_events (
  id bigint generated always as identity primary key,
  organisation_id uuid not null references public.organisations (id) on delete cascade,
  config_version bigint not null check (config_version > 0),
  reason text not null check (char_length(btrim(reason)) between 1 and 500),
  actor_role text not null check (char_length(actor_role) between 1 and 63),
  requested_by text not null check (char_length(btrim(requested_by)) between 1 and 200),
  recorded_at timestamptz not null default now()
);
comment on table toi_control.tenant_brand_events is
  'Append-only record of set_tenant_brand_v1 (#560, ADR-0012): the login, who asked, the reason and the new brand version. No request role and not the control-plane role may read or change it.';

create index tenant_brand_events_org_idx
  on toi_control.tenant_brand_events (organisation_id, recorded_at desc, id desc);

alter table toi_control.tenant_brand_events enable row level security;
revoke all on table toi_control.tenant_brand_events
  from public, anon, authenticated, service_role, toi_control_plane;

-- ---------------------------------------------------------------- the one set of checks and the one writer
-- It does not check the caller: each function that calls it does that first. Security invoker, so that a
-- grant made by mistake would still give no access to the tables.
create function toi_control.write_tenant_brand(
  p_organisation_id uuid,
  p_brand jsonb,
  p_assets jsonb
)
returns bigint
language plpgsql volatile security invoker set search_path = toi_control, pg_temp as $$
declare
  v_version bigint;
  v_asset jsonb;
  v_name text;
  v_kind text;
  v_bytes bytea;
  v_svg text;
  v_brand public.tenant_brands%rowtype;
begin
  if p_brand is null or jsonb_typeof(p_brand) <> 'object'
     or p_assets is null or jsonb_typeof(p_assets) <> 'array' then
    raise exception 'brand and assets are required' using errcode = '22023';
  end if;

  -- The row is built through the table's own CHECKs, so this function cannot accept a shape the
  -- schema would refuse; a violation surfaces as 23514 with the constraint name.
  v_brand.organisation_id := p_organisation_id;
  v_brand.mode := p_brand ->> 'mode';
  v_brand.display_name := p_brand ->> 'displayName';
  v_brand.legal_name := nullif(p_brand ->> 'legalName', '');
  v_brand.descriptor := coalesce(p_brand ->> 'descriptor', 'Operational Intelligence');
  v_brand.tagline := coalesce(p_brand ->> 'tagline', '');
  v_brand.report_owner := coalesce(p_brand ->> 'reportOwner', p_brand ->> 'displayName');
  v_brand.email_sender_name := coalesce(p_brand ->> 'emailSenderName', p_brand ->> 'displayName');
  v_brand.email_reply_to := nullif(p_brand ->> 'emailReplyTo', '');
  v_brand.document_prefix := p_brand ->> 'documentPrefix';
  v_brand.support_label := coalesce(p_brand ->> 'supportLabel', 'Contact your workspace administrator');
  v_brand.support_url := nullif(p_brand ->> 'supportUrl', '');
  v_brand.primary_color := p_brand ->> 'primary';
  v_brand.on_primary_color := p_brand ->> 'onPrimary';
  v_brand.accent_color := p_brand ->> 'accent';

  insert into public.tenant_brands as b (
    organisation_id, mode, display_name, legal_name, descriptor, tagline, report_owner,
    email_sender_name, email_reply_to, document_prefix, support_label, support_url,
    primary_color, on_primary_color, accent_color, config_version
  ) values (
    v_brand.organisation_id, v_brand.mode, v_brand.display_name, v_brand.legal_name,
    v_brand.descriptor, v_brand.tagline, v_brand.report_owner, v_brand.email_sender_name,
    v_brand.email_reply_to, v_brand.document_prefix, v_brand.support_label, v_brand.support_url,
    v_brand.primary_color, v_brand.on_primary_color, v_brand.accent_color,
    coalesce((select x.config_version from public.tenant_brands x where x.organisation_id = p_organisation_id), 0) + 1
  )
  on conflict (organisation_id) do update set
    mode = excluded.mode, display_name = excluded.display_name, legal_name = excluded.legal_name,
    descriptor = excluded.descriptor, tagline = excluded.tagline, report_owner = excluded.report_owner,
    email_sender_name = excluded.email_sender_name, email_reply_to = excluded.email_reply_to,
    document_prefix = excluded.document_prefix, support_label = excluded.support_label,
    support_url = excluded.support_url, primary_color = excluded.primary_color,
    on_primary_color = excluded.on_primary_color, accent_color = excluded.accent_color,
    config_version = b.config_version + 1
  returning b.config_version into v_version;

  -- A retry always bumps config_version (N1); it is not idempotent. Duplicate names inside one p_assets
  -- array are refused rather than silently dropped on conflict.
  if (
    select count(*) <> count(distinct nullif(elem ->> 'name', ''))
      from jsonb_array_elements(p_assets) as t(elem)
  ) then
    raise exception 'duplicate asset names in one write are refused' using errcode = '22023';
  end if;

  for v_asset in select jsonb_array_elements(p_assets) loop
    v_name := v_asset ->> 'name';
    v_kind := v_asset ->> 'contentType';
    v_bytes := decode(coalesce(v_asset ->> 'contentBase64', ''), 'base64');

    if v_name is null or v_kind is null or v_bytes is null or octet_length(v_bytes) = 0 then
      raise exception 'an asset needs name, contentType and contentBase64' using errcode = '22023';
    end if;
    if octet_length(v_bytes) > 65536 then
      raise exception 'brand assets are limited to 65536 bytes (#117)' using errcode = '22023';
    end if;

    -- Reject, not sanitize (plan §5.1 line 269): scripts, handlers, foreignObject, DTD/entity
    -- expansion, and CSS url()/@import are refused outright. No sanitizer ships in this slice; the
    -- CSP sandbox on the asset response is defence in depth, not a substitute for this check.
    if v_kind = 'image/svg+xml' then
      begin
        v_svg := convert_from(v_bytes, 'UTF8');
      exception when others then
        raise exception 'an SVG brand asset must be valid UTF-8 text' using errcode = '22023';
      end;
      if v_svg ~* '<[[:space:]]*(script|iframe|object|embed|foreignObject)'
         or v_svg ~* '<![[:space:]]*(DOCTYPE|ENTITY)'
         or v_svg ~* 'url[[:space:]]*\('
         or v_svg ~* '@import'
         or v_svg ~* '[[:space:]]on[a-z]+[[:space:]]*='
         or v_svg ~* '(xlink:)?href[[:space:]]*=' then
        raise exception 'an SVG brand asset may not carry scripts, handlers or external references'
          using errcode = '22023';
      end if;
    end if;

    insert into public.tenant_brand_assets (organisation_id, config_version, name, content_type, byte_size, content)
      values (p_organisation_id, v_version, v_name, v_kind, octet_length(v_bytes), v_bytes);
  end loop;

  -- Point the row at this version's assets. Unknown names are a caller error, not a silent drop:
  -- a logo that quietly disappears is exactly the half-brand the packet's failure box forbids.
  update public.tenant_brands b
     set logo_asset_id = (select a.id from public.tenant_brand_assets a
                           where a.organisation_id = p_organisation_id and a.config_version = v_version
                             and a.name = p_brand ->> 'logoName'),
         favicon_asset_id = (select a.id from public.tenant_brand_assets a
                              where a.organisation_id = p_organisation_id and a.config_version = v_version
                                and a.name = p_brand ->> 'faviconName')
   where b.organisation_id = p_organisation_id;

  if (p_brand ->> 'logoName') is not null
     and not exists (select 1 from public.tenant_brands b
                      where b.organisation_id = p_organisation_id and b.logo_asset_id is not null) then
    raise exception 'the named logo asset was not among the submitted assets' using errcode = '22023';
  end if;
  if (p_brand ->> 'faviconName') is not null
     and not exists (select 1 from public.tenant_brands b
                      where b.organisation_id = p_organisation_id and b.favicon_asset_id is not null) then
    raise exception 'the named favicon asset was not among the submitted assets' using errcode = '22023';
  end if;

  return v_version;
end;
$$;
comment on function toi_control.write_tenant_brand(uuid, jsonb, jsonb) is
  'The checks and the write that put_tenant_brand_v1 and set_tenant_brand_v1 share. Granted to nobody.';

-- ---------------------------------------------------------------- the member's function, now calling it
create or replace function public.put_tenant_brand_v1(
  p_organisation_id uuid,
  p_brand jsonb,
  p_assets jsonb
)
returns bigint
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_org := public.current_organisation_id();
  if v_org is null then
    raise exception 'a tenant scope is required to write a brand' using errcode = '28000';
  end if;
  if not public.is_active_member(v_org) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  -- Branding is a customer-visible identity change, so it is permissioned, not merely membership:
  -- the same area/level shape knowledge's publish predicate uses (FAQ-0006). The area is 'brand.admin'.
  if not exists (
    select 1
      from public.membership_roles mr
      join public.role_permissions rp on rp.role_id = mr.role_id
       and rp.organisation_id = mr.organisation_id
      join public.organisation_memberships m on m.id = mr.membership_id
     where m.organisation_id = v_org
       and m.user_id = auth.uid()
       and m.status = 'active'
       and rp.area = 'brand.admin'
       and rp.level in ('write', 'admin')
  ) then
    raise exception 'branding requires the brand.admin permission' using errcode = '42501';
  end if;

  return toi_control.write_tenant_brand(v_org, p_brand, p_assets);
end;
$$;

-- ---------------------------------------------------------------- the owner's function
create function toi_control.set_tenant_brand_v1(
  p_slug text,
  p_brand jsonb,
  p_assets jsonb,
  p_reason text,
  p_requested_by text
) returns table (
  organisation_id uuid,
  status text,
  host text,
  config_version bigint
)
language plpgsql volatile security definer set search_path = toi_control, pg_temp as $$
#variable_conflict use_column
declare
  v_org uuid;
  v_status text;
  v_version bigint;
begin
  perform toi_control.require_control_plane();

  if p_slug is null or p_slug !~ '^[a-z0-9][a-z0-9-]{1,62}$' then
    raise exception 'p_slug must match the organisations.slug CHECK (lowercase, 2-63 characters)'
      using errcode = '22023';
  end if;
  if p_reason is null or btrim(p_reason) = '' or char_length(p_reason) > 500 then
    raise exception 'p_reason is required (1-500 characters)' using errcode = '22023';
  end if;
  if p_requested_by is null or btrim(p_requested_by) = '' or char_length(p_requested_by) > 200 then
    raise exception 'p_requested_by is required (1-200 characters)' using errcode = '22023';
  end if;

  select o.id, o.status into v_org, v_status from public.organisations o where o.slug = p_slug;
  if v_org is null then
    raise exception 'no such organisation' using errcode = '23503';
  end if;
  if v_status in ('archived', 'deleting') then
    raise exception 'cannot brand an archived or deleting organisation' using errcode = '22023';
  end if;

  v_version := toi_control.write_tenant_brand(v_org, p_brand, p_assets);

  insert into toi_control.tenant_brand_events (organisation_id, config_version, reason, actor_role, requested_by)
    values (v_org, v_version, p_reason, session_user::text, p_requested_by);

  return query
    select v_org, v_status,
           (select d.host from public.tenant_domains d
             where d.organisation_id = v_org and d.status = 'active' and d.kind = 'tenant'
             order by d.is_canonical desc, d.created_at, d.host
             limit 1),
           v_version;
end;
$$;
comment on function toi_control.set_tenant_brand_v1(text, jsonb, jsonb, text, text) is
  'ADR-0012 (#560): the owner sets one tenant''s brand. Same checks and writer as put_tenant_brand_v1, plus one row in tenant_brand_events, in one transaction. Returns the new version and reads back nothing else of the brand.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke execute on function toi_control.write_tenant_brand(uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;
revoke execute on function public.put_tenant_brand_v1(uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;
revoke execute on function toi_control.set_tenant_brand_v1(text, jsonb, jsonb, text, text)
  from public, anon, authenticated, service_role;
grant execute on function toi_control.set_tenant_brand_v1(text, jsonb, jsonb, text, text) to toi_control_plane;

commit;
