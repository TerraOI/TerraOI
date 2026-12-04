-- T-311 PR-4b (T-117 D-1/D-3 ruling, https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7384587735;
-- FAQ-0021): the server-path read of one pinned expert release for chat composition.
--
-- `expert_definitions` (model_chains) and `prompt_templates` (bodies) grant nothing to request roles
-- (#143 B8, #221 N1), so the chat Worker reads a release through this one SECURITY DEFINER function,
-- executed by the NOLOGIN role `toi_gateway_config` over the CONFIG_DB Hyperdrive binding (#134,
-- #199). The role gets EXECUTE only: no table grants.
--
-- The caller runs outside FAQ-0011's `auth.uid()` check, so this function re-derives scope and
-- entitlement itself (plan §4.3: a privileged read that bypasses RLS scopes itself). It returns at
-- most one row, and only when ALL of these hold:
--   * the organisation is `active` (a provisioning, suspended, archived or deleting tenant gets nothing);
--   * the tenant's service entitlement is enabled;
--   * the tenant's binding is enabled and pinned to exactly `p_expert_version` (never a newer one);
--   * the release is `published` (a `registered` or `withdrawn` release gets nothing; the caller
--     reports those from the user-token grant row's status, FAQ-0021);
--   * its prompt is `published` (closes #221 N2's insert-only check at read time);
--   * no expert lifecycle switch is `off` for the key (missing row = on, D-14).
-- The row carries the STORED `tenant_experts.organisation_id`, so the caller's own org comparison
-- (registry.ts) checks a database value rather than echoing its argument. Every other case, including
-- a null argument (STRICT), returns zero rows. Membership is the one thing this path cannot check
-- without `auth.uid()`: the caller calls this only after the user-token `list_authorized_experts_v1`
-- read and the `permittedServiceKeys` check have passed (FAQ-0021, FAQ-0022).
--
-- Return columns mirror `ExpertDefinitionRow` (src/platform/agents/registry.ts) plus the binding
-- (`collection_bindings`, `vocabulary_override`) and the prompt (`prompt_body`, `prompt_body_hash`).
-- None of it ever reaches a frame, a log or an error message (FAQ-0021).
--
-- Timestamp: later than main's newest (`20261126200000_publish_stage_lease.sql`) and every open PR's
-- migration (`20261127100000_chat_feedback.sql`, #305), per COORDINATION §3.
-- pgTAP: `075_experts_and_prompts` 85-111. Function privileges: `001` test 33 already asserts that
-- no request role can execute anything in `gateway_config`; no allow-list row (FAQ-0010).

begin;

create or replace function gateway_config.load_expert_release_v1(
  p_organisation_id uuid,
  p_expert_key text,
  p_expert_version text
) returns table (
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
language sql
stable
strict
security definer
set search_path = pg_catalog, pg_temp
as $$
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
  from public.tenant_experts te
  join public.organisations o
    on o.id = te.organisation_id
   and o.status = 'active'
  join public.tenant_services ts
    on ts.organisation_id = te.organisation_id
   and ts.service_key = te.service_key
   and ts.enabled = true
  join public.expert_definitions ed
    on ed.expert_key = te.expert_key
   and ed.version = te.expert_version
   and ed.service_key = te.service_key
   and ed.status = 'published'
  join public.prompt_templates pt
    on pt.id = ed.prompt_template_id
   and pt.version = ed.prompt_template_version
   and pt.status = 'published'
  where te.organisation_id = p_organisation_id
    and te.expert_key = p_expert_key
    and te.expert_version = p_expert_version
    and te.enabled = true
    and not exists (
      select 1
        from toi_control.lifecycle_switches ls
       where ls.scope_kind = 'expert'
         and ls.scope_key = te.expert_key
         and ls.state = 'off'
    )
$$;

comment on function gateway_config.load_expert_release_v1(uuid, text, text) is
  'T-311 PR-4b / T-117 D-3 (FAQ-0021): server-path read of one pinned, published expert release with its published prompt body and the tenant binding. SECURITY DEFINER for toi_gateway_config over CONFIG_DB; no table grants. Re-derives org status, service and binding entitlement, release and prompt publication and the expert switch inside the function; returns at most one row carrying the stored organisation_id, otherwise zero rows. Membership rests on the caller''s preceding user-token list_authorized_experts_v1 read.';

-- FAQ-0010: revoke by full signature from every request role and PUBLIC, then grant only the
-- server-path role (#134). The role and the schema USAGE grant come from
-- 20261126150000_provider_health_writer.sql.
revoke execute on function
  gateway_config.load_expert_release_v1(uuid, text, text)
  from public, anon, authenticated, service_role;

grant execute on function
  gateway_config.load_expert_release_v1(uuid, text, text)
  to toi_gateway_config;

commit;
