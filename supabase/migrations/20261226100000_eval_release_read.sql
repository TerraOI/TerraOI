-- T-312 (#548 part 2, owner ruling of 2026-12-25, point 1): a release read for eval runs only.
--
-- Publication needs a passing eval run of the exact release (F36), and chat reads published releases only,
-- so without this nothing could measure a release before it is published.
--
-- TWO STEPS, because no single connection can do both halves:
--   * `toi_gateway_config` over CONFIG_DB may read prompts and model chains, but it cannot tell who the user
--     is, and a user id passed as an argument would prove nothing;
--   * the user's own token proves who they are, but no request role may read prompts or model chains
--     (#143 B8, #221 N1, FAQ-0021), and a function granted to `authenticated` would hand them to the browser.
-- So the user opens the release with their token and gets a ticket, and the server path exchanges the ticket
-- for the release. A ticket names one organisation, expert and version, works once and lasts one minute.
-- The user never receives the release, and the server path cannot open one for a user it names.
--
-- WHO: an active member with evals.review at write, as in record_eval_run_v1.
-- WHAT: a `registered` release only. A published one is served by chat's read, and a withdrawn one by neither.
-- The organisation, its service, the prompt and the expert switch are checked as in load_expert_release_v1.
-- The one difference is the tenant's row: the release need not be the version the tenant runs. The tenant's
-- row for that version is used, switched on or not; otherwise the row of the version it runs now, so a new
-- version is measured on the collections chat searches today. With neither there is nothing to read.
--
-- Every refused release raises one error, whether the version is unknown, in another state, not the
-- tenant's, or the caller lacks the permission. A caller who is no active member gets set_tenant_scope's
-- 28000, before any release is looked at.
--
-- load_expert_release_v1 and list_authorized_experts_v1 are not changed: chat's read stays published-only.
-- pgTAP: 179; `001` test 32 lists the one function granted to authenticated.

begin;

create table gateway_config.eval_release_tickets (
  id uuid primary key default gen_random_uuid(),
  organisation_id uuid not null references public.organisations (id) on delete cascade,
  expert_key text not null,
  expert_version text not null,
  expires_at timestamptz not null default now() + interval '1 minute'
);
comment on table gateway_config.eval_release_tickets is
  'One-time tickets for load_eval_expert_release_v1 (#548). Deleted on use; expired rows are deleted by the next open. No role holds a privilege.';
alter table gateway_config.eval_release_tickets enable row level security;
revoke all on table gateway_config.eval_release_tickets
  from public, anon, authenticated, service_role, toi_gateway_config;

-- ---------------------------------------------------------------- the one release check
create or replace function gateway_config.eval_release_binding_v1(
  p_organisation_id uuid,
  p_expert_key text,
  p_expert_version text
) returns uuid
language sql stable set search_path = pg_catalog, pg_temp as $$
  select te.id
    from public.expert_definitions ed
    join public.prompt_templates pt
      on pt.id = ed.prompt_template_id
     and pt.version = ed.prompt_template_version
     and pt.status = 'published'
    join public.organisations o
      on o.id = p_organisation_id
     and o.status = 'active'
    join public.tenant_services ts
      on ts.organisation_id = o.id
     and ts.service_key = ed.service_key
     and ts.enabled = true
    join public.tenant_experts te
      on te.organisation_id = o.id
     and te.service_key = ed.service_key
     and te.expert_key = ed.expert_key
     and (te.expert_version = ed.version or te.enabled)
   where ed.expert_key = p_expert_key
     and ed.version = p_expert_version
     and ed.status = 'registered'
     and not exists (
       select 1
         from toi_control.lifecycle_switches ls
        where ls.scope_kind = 'expert'
          and ls.scope_key = ed.expert_key
          and ls.state = 'off'
     )
   order by (te.expert_version = ed.version) desc
   limit 1
$$;
comment on function gateway_config.eval_release_binding_v1(uuid, text, text) is
  'The tenant_experts row an eval of one registered release runs with, or null when that release may not be read. Internal to the two functions below; no role is granted EXECUTE.';

-- ---------------------------------------------------------------- step 1: the user
create or replace function public.open_eval_expert_release_v1(
  p_organisation_id uuid,
  p_expert_key text,
  p_expert_version text
) returns uuid
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
declare
  v_org uuid;
  v_ticket uuid;
begin
  -- FAQ-0011: refuses unless auth.uid() is an active member.
  v_org := public.set_tenant_scope(p_organisation_id);
  if not public.member_has_evals_review(v_org, 'write')
     or gateway_config.eval_release_binding_v1(v_org, p_expert_key, p_expert_version) is null then
    raise exception 'not permitted to read this expert release' using errcode = '42501';
  end if;

  delete from gateway_config.eval_release_tickets t where t.expires_at <= now();
  insert into gateway_config.eval_release_tickets (organisation_id, expert_key, expert_version)
  values (v_org, p_expert_key, p_expert_version)
  returning id into v_ticket;
  return v_ticket;
end;
$$;
comment on function public.open_eval_expert_release_v1(uuid, text, text) is
  'Opens one registered expert release for an eval run (#548): checks that the signed-in user is an active member with evals.review at write, and returns a one-time ticket for load_eval_expert_release_v1. Returns nothing of the release. Every refusal of a release is the same 42501.';

-- ---------------------------------------------------------------- step 2: the server path
create or replace function gateway_config.load_eval_expert_release_v1(p_ticket uuid)
returns table (
  organisation_id uuid,
  service_key text,
  expert_key text,
  version text,
  instruction_template_version text,
  retrieval_profile_version text,
  tool_keys text[],
  workflow_keys text[],
  answer_schema_version text,
  evaluation_set_version text,
  risk_class text,
  prompt_template_id text,
  prompt_template_version text,
  model_chains jsonb,
  embedding_index_key text,
  limits jsonb,
  clarification_policy text,
  refusal_templates jsonb,
  min_verifier_tier text,
  status text,
  collection_bindings uuid[],
  vocabulary_override jsonb,
  prompt_body text,
  prompt_body_hash text
)
language sql volatile security definer set search_path = pg_catalog, pg_temp as $$
  with ticket as (
    delete from gateway_config.eval_release_tickets t
     where t.id = p_ticket
    returning t.organisation_id, t.expert_key, t.expert_version, t.expires_at
  )
  select
    te.organisation_id,
    ed.service_key,
    ed.expert_key,
    ed.version,
    ed.instruction_template_version,
    ed.retrieval_profile_version,
    ed.tool_keys,
    ed.workflow_keys,
    ed.answer_schema_version,
    ed.evaluation_set_version,
    ed.risk_class,
    ed.prompt_template_id,
    ed.prompt_template_version,
    ed.model_chains,
    ed.embedding_index_key,
    ed.limits,
    ed.clarification_policy,
    ed.refusal_templates,
    ed.min_verifier_tier,
    ed.status,
    te.collection_bindings,
    te.vocabulary_override,
    pt.body,
    pt.body_hash
  from ticket
  join public.tenant_experts te
    on te.id = gateway_config.eval_release_binding_v1(ticket.organisation_id, ticket.expert_key, ticket.expert_version)
  join public.expert_definitions ed
    on ed.expert_key = ticket.expert_key
   and ed.version = ticket.expert_version
  join public.prompt_templates pt
    on pt.id = ed.prompt_template_id
   and pt.version = ed.prompt_template_version
  where ticket.expires_at > now()
$$;
comment on function gateway_config.load_eval_expert_release_v1(uuid) is
  'Exchanges a ticket from open_eval_expert_release_v1 for its release, once (#548). The row has the columns of load_expert_release_v1 and the same rule: none of it reaches a frame, a log or an error message (FAQ-0021). The release is checked again; an unknown, used or expired ticket returns zero rows.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function
  gateway_config.eval_release_binding_v1(uuid, text, text),
  public.open_eval_expert_release_v1(uuid, text, text),
  gateway_config.load_eval_expert_release_v1(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.open_eval_expert_release_v1(uuid, text, text) to authenticated;
grant execute on function gateway_config.load_eval_expert_release_v1(uuid) to toi_gateway_config;

commit;
