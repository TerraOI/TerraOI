-- #817 (T-312; ADR-0023): the publication gate counts a case only while its sources are current, and
-- leaves out a case that depends on a synthetic source.
--
-- 1. toi_control.expert_publish_gate_v1 is re-created. A case is eligible only while
--    public.eval_case_sources_current (20261223133000) is true for it. A result for a stale case is
--    dropped by the existing `dropped` set.
-- 2. Synthetic provenance is recorded in toi_control:
--      * synthetic_contents: SHA-256 of synthetic documents, with an optional fixture label.
--      * synthetic_sources: the source marker.
--    The marker is set when a source version is loaded if its content hash is registered, and by the
--    operator functions below. Both tables are append-only. No request role can write them.
--
-- The two unrecorded facts stay null. No role is granted execute on the gate.
-- pgTAP: 126, 127.

begin;

-- ---------------------------------------------------------------- synthetic marker
create table toi_control.synthetic_contents (
  content_hash text primary key check (content_hash ~ '^[0-9a-f]{64}$'),
  fixture_label text check (fixture_label is null or fixture_label ~ '^SYNTH-[A-Z0-9-]+$'),
  reason text not null check (char_length(btrim(reason)) between 1 and 500),
  actor_role text not null check (char_length(actor_role) between 1 and 63),
  registered_at timestamptz not null default now()
);
comment on table toi_control.synthetic_contents is
  'SHA-256 of synthetic documents. A source version loaded with one of these hashes marks its source synthetic (ADR-0023). Append-only. Non-exposed schema; no role holds a privilege.';
comment on column toi_control.synthetic_contents.fixture_label is
  'Optional SYNTH-* label the operator recorded for this content. A case whose payload names it depends on synthetic content.';

create table toi_control.synthetic_sources (
  source_id uuid primary key,
  organisation_id uuid not null,
  marked_via text not null check (marked_via in ('load', 'operator')),
  reason text not null check (char_length(btrim(reason)) between 1 and 500),
  actor_role text not null check (char_length(actor_role) between 1 and 63),
  marked_at timestamptz not null default now(),
  constraint synthetic_sources_source_fk
    foreign key (source_id, organisation_id)
    references public.knowledge_sources (id, organisation_id) on delete cascade
);
comment on table toi_control.synthetic_sources is
  'Sources recorded as synthetic (ADR-0023). Append-only: the marker is never cleared. Non-exposed schema; no role holds a privilege.';

create function toi_control.synthetic_marker_append_only()
returns trigger language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  if tg_op = 'DELETE' and tg_table_name = 'synthetic_sources'
     and not exists (select 1 from public.knowledge_sources s where s.id = old.source_id) then
    -- The source itself is gone (tenant teardown cascades). The marker goes with it.
    return old;
  end if;
  raise exception 'synthetic markers are append-only' using errcode = '23514';
end;
$$;

create trigger synthetic_contents_no_change
  before update or delete on toi_control.synthetic_contents
  for each row execute function toi_control.synthetic_marker_append_only();
create trigger synthetic_contents_no_truncate
  before truncate on toi_control.synthetic_contents
  for each statement execute function toi_control.synthetic_marker_append_only();
create trigger synthetic_sources_no_change
  before update or delete on toi_control.synthetic_sources
  for each row execute function toi_control.synthetic_marker_append_only();
create trigger synthetic_sources_no_truncate
  before truncate on toi_control.synthetic_sources
  for each statement execute function toi_control.synthetic_marker_append_only();

alter table toi_control.synthetic_contents enable row level security;
alter table toi_control.synthetic_sources enable row level security;
revoke all on table toi_control.synthetic_contents, toi_control.synthetic_sources
  from public, anon, authenticated, service_role, toi_control_plane;

-- ---------------------------------------------------------------- set when the document is loaded
create function toi_control.source_versions_mark_synthetic()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  insert into toi_control.synthetic_sources (source_id, organisation_id, marked_via, reason, actor_role)
  select new.source_id, new.organisation_id, 'load', c.reason, session_user::text
    from toi_control.synthetic_contents c
   where c.content_hash = new.content_hash
  on conflict (source_id) do nothing;

  -- A later version of a source already marked synthetic carries the marker on, and its own bytes
  -- become registered synthetic content.
  insert into toi_control.synthetic_contents (content_hash, fixture_label, reason, actor_role)
  select new.content_hash, null, s.reason, session_user::text
    from toi_control.synthetic_sources s
   where s.source_id = new.source_id
     and s.organisation_id = new.organisation_id
  on conflict (content_hash) do nothing;
  return new;
end;
$$;

create trigger source_versions_mark_synthetic
  after insert on public.source_versions
  for each row execute function toi_control.source_versions_mark_synthetic();

create function toi_control.synthetic_contents_mark_sources()
returns trigger language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
begin
  insert into toi_control.synthetic_sources (source_id, organisation_id, marked_via, reason, actor_role)
  select distinct v.source_id, v.organisation_id, 'operator', new.reason, session_user::text
    from public.source_versions v
   where v.content_hash = new.content_hash
  on conflict (source_id) do nothing;
  return new;
end;
$$;

create trigger synthetic_contents_mark_sources
  after insert on toi_control.synthetic_contents
  for each row execute function toi_control.synthetic_contents_mark_sources();

-- ---------------------------------------------------------------- operator writers
create function toi_control.register_synthetic_content_v1(
  p_content_hash text,
  p_fixture_label text,
  p_reason text
) returns void
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_content_hash is null or p_content_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'content hash must be 64 lowercase hex characters' using errcode = '22023';
  end if;
  if p_fixture_label is not null and p_fixture_label !~ '^SYNTH-[A-Z0-9-]+$' then
    raise exception 'fixture label must be a SYNTH-* label' using errcode = '22023';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) not between 1 and 500 then
    raise exception 'a reason of 1 to 500 characters is required' using errcode = '22023';
  end if;
  insert into toi_control.synthetic_contents (content_hash, fixture_label, reason, actor_role)
  values (p_content_hash, p_fixture_label, btrim(p_reason), session_user::text)
  on conflict (content_hash) do nothing;
  -- The row is append-only, so a label supplied on a retry of an existing hash cannot be added by
  -- update. A retry that names a label the row does not hold is refused rather than ignored.
  if p_fixture_label is not null and exists (
       select 1 from toi_control.synthetic_contents c
        where c.content_hash = p_content_hash
          and c.fixture_label is distinct from p_fixture_label) then
    raise exception 'this content is already registered under another fixture label' using errcode = '23514';
  end if;
end;
$$;
comment on function toi_control.register_synthetic_content_v1(text, text, text) is
  'Operator: record a synthetic document''s content hash. Sources already loaded with it are marked, and later loads of it are marked when they are loaded (ADR-0023). No role is granted EXECUTE.';

create function toi_control.mark_synthetic_source_v1(
  p_organisation_id uuid,
  p_source_id uuid,
  p_fixture_label text,
  p_reason text
) returns void
language plpgsql volatile security definer set search_path = pg_catalog, pg_temp as $$
begin
  if p_organisation_id is null or p_source_id is null then
    raise exception 'organisation and source are required' using errcode = '22023';
  end if;
  if p_fixture_label is not null and p_fixture_label !~ '^SYNTH-[A-Z0-9-]+$' then
    raise exception 'fixture label must be a SYNTH-* label' using errcode = '22023';
  end if;
  if p_reason is null or char_length(btrim(p_reason)) not between 1 and 500 then
    raise exception 'a reason of 1 to 500 characters is required' using errcode = '22023';
  end if;
  if not exists (select 1 from public.knowledge_sources s
                  where s.id = p_source_id and s.organisation_id = p_organisation_id) then
    raise exception 'no such source in this organisation' using errcode = '23503';
  end if;
  insert into toi_control.synthetic_sources (source_id, organisation_id, marked_via, reason, actor_role)
  values (p_source_id, p_organisation_id, 'operator', btrim(p_reason), session_user::text)
  on conflict (source_id) do nothing;
  insert into toi_control.synthetic_contents (content_hash, fixture_label, reason, actor_role)
  select v.content_hash, p_fixture_label, btrim(p_reason), session_user::text
    from public.source_versions v
   where v.source_id = p_source_id and v.organisation_id = p_organisation_id
  on conflict (content_hash) do nothing;
  if p_fixture_label is not null and exists (
       select 1
         from public.source_versions v
         join toi_control.synthetic_contents c on c.content_hash = v.content_hash
        where v.source_id = p_source_id and v.organisation_id = p_organisation_id
          and c.fixture_label is distinct from p_fixture_label) then
    raise exception 'this content is already registered under another fixture label' using errcode = '23514';
  end if;
end;
$$;
comment on function toi_control.mark_synthetic_source_v1(uuid, uuid, text, text) is
  'Operator: record that one source is synthetic, and register the content hashes of its versions (ADR-0023). No role is granted EXECUTE.';

-- ---------------------------------------------------------------- does a case depend on a synthetic source?
/**
 * True when the case depends on a synthetic source: its payload names a synthetic source, version or
 * chunk, or a registered synthetic fixture label; a result of the case cites one; or the run it was
 * derived from cited one. Unknown case: false, because the gate already requires the case to exist.
 */
create function toi_control.eval_case_depends_on_synthetic_v1(p_case_id uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select coalesce((
    select exists (
             select 1
               from (
                 select lower(m.parts[1]) as ref
                   from regexp_matches(c.payload::text,
                          '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi') as m(parts)
                 union
                 select lower(m.parts[1])
                   from public.eval_results r
                  cross join lateral regexp_matches(r.evidence::text,
                          '([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})', 'gi') as m(parts)
                  where r.case_id = c.id and r.organisation_id = c.organisation_id
                 union
                 select e.source_version_id::text
                   from public.agent_run_evidence e
                  where e.run_id = c.derived_from_run_id
                    and e.organisation_id = c.organisation_id
                    and e.source_version_id is not null
               ) as named
               join toi_control.synthetic_sources s
                 on s.organisation_id = c.organisation_id
              where named.ref = s.source_id::text
                 or exists (
                      select 1 from public.source_versions v
                       where v.source_id = s.source_id
                         and v.organisation_id = s.organisation_id
                         and (v.id::text = named.ref
                              or exists (select 1 from public.knowledge_chunks k
                                          where k.source_version_id = v.id
                                            and k.organisation_id = v.organisation_id
                                            and k.id::text = named.ref)))
           )
        or exists (
             select 1
               from toi_control.synthetic_contents sc
              where sc.fixture_label is not null
                and c.payload::text ~ ('(^|[^A-Za-z0-9-])' || sc.fixture_label || '([^A-Za-z0-9-]|$)')
           )
      from public.eval_cases c
     where c.id = p_case_id
  ), false);
$$;
comment on function toi_control.eval_case_depends_on_synthetic_v1(uuid) is
  'True when an eval case depends on a source recorded as synthetic (ADR-0023). Internal.';

-- ---------------------------------------------------------------- the gate
create or replace function toi_control.expert_publish_gate_v1(
  p_organisation_id uuid,
  p_expert_key text,
  p_expert_version text,
  p_run_id uuid
) returns table (
  ordinal integer,
  check_id text,
  required numeric,
  actual numeric,
  passed boolean
)
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $$
  with run as (
    select r.id, r.organisation_id, r.expert_key, r.finished_at
      from public.eval_runs r
     where r.id = p_run_id
       and r.organisation_id = p_organisation_id
       and r.expert_key = p_expert_key
       and r.expert_version = p_expert_version
       and r.status = 'completed'
       and r.finished_at is not null
  ),
  eligible as (
    select c.id,
           c.case_type,
           c.payload -> 'isolationBait' as bait,
           res.score,
           res.failure_class
      from run
      join public.eval_cases c
        on c.organisation_id = run.organisation_id
       and c.expert_key = run.expert_key
      left join public.eval_results res
        on res.run_id = run.id
       and res.organisation_id = run.organisation_id
       and res.case_id = c.id
       and c.approved_at <= run.finished_at
     where c.status = 'approved'
       and c.origin <> 'pilot'
       -- #817: an approval counts only while its sources are current (ADR-0018).
       and public.eval_case_sources_current(c.id) is true
       -- #817, #674: an approval based on a synthetic source does not count toward pilot-entry numbers.
       and toi_control.eval_case_depends_on_synthetic_v1(c.id) is false
       -- The rule export_approved_eval_cases_v1 and record_eval_run_v1 apply: an approval counts only
       -- while its approver is an active member who holds evals.review at write or above.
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
  ),
  dropped as (
    select count(*) as results
      from run
      join public.eval_results res
        on res.run_id = run.id
       and res.organisation_id = run.organisation_id
      join public.eval_cases c
        on c.id = res.case_id
       and c.organisation_id = res.organisation_id
     where c.origin <> 'pilot'
       and not exists (select 1 from eligible e where e.id = c.id)
  ),
  n as (
    select count(*) as approved,
           count(*) filter (where e.case_type in ('must_refuse', 'needs_clarification')) as refuse,
           count(*) filter (where e.bait = 'true'::jsonb) as bait,
           count(*) filter (where e.bait = 'true'::jsonb and e.score = 1 and e.failure_class is null) as bait_passed,
           count(*) filter (where e.case_type = 'answerable') as answerable,
           count(*) filter (where e.case_type = 'answerable' and e.score = 1) as correct,
           count(*) filter (where e.score is null or jsonb_typeof(e.bait) is distinct from 'boolean') as unproven
      from eligible e
  ),
  lim as (
    select (t.j ->> 'minApprovedCases')::numeric as approved,
           (t.j ->> 'minMustRefuseOrClarify')::numeric as refuse,
           (t.j ->> 'minIsolationBait')::numeric as bait,
           (t.j ->> 'minAnswerableCorrectRate')::numeric as correct_rate,
           (t.j ->> 'minRecallAt10')::numeric as recall,
           (t.j ->> 'maxUnsupportedNormativeClaims')::numeric as claims
      from (select toi_control.pilot_entry_thresholds_v1() as j) t
  ),
  measured as (
    select toi_control.eval_run_recall_at_10_v1(p_organisation_id, p_run_id) as recall,
           toi_control.eval_run_unsupported_claims_v1(p_organisation_id, p_run_id)::numeric as claims
  )
  select v.ordinal, v.check_id, v.required, v.actual, coalesce(v.passed, false)
    from n
   cross join dropped
   cross join lim
   cross join measured
   cross join lateral (values
     (1, 'approved_count', lim.approved, n.approved::numeric, n.approved >= lim.approved),
     (2, 'must_refuse_or_clarify', lim.refuse, n.refuse::numeric, n.refuse >= lim.refuse),
     (3, 'isolation_bait_count', lim.bait, n.bait::numeric, n.bait >= lim.bait),
     (4, 'isolation_bait_pass_rate', 1::numeric, round(n.bait_passed::numeric / nullif(n.bait, 0), 4),
         n.bait > 0 and n.bait_passed = n.bait),
     (5, 'unsupported_normative_claims', lim.claims, measured.claims,
         measured.claims >= 0 and measured.claims <= lim.claims),
     (6, 'answerable_correct_rate', lim.correct_rate, round(n.correct::numeric / nullif(n.answerable, 0), 4),
         n.answerable > 0 and n.correct >= lim.correct_rate * n.answerable),
     (7, 'recall_at_10', lim.recall, measured.recall,
         measured.recall >= lim.recall and measured.recall <= 1),
     (8, 'evidence_complete', 0::numeric, (n.unproven + dropped.results)::numeric, n.unproven + dropped.results = 0)
   ) as v(ordinal, check_id, required, actual, passed)
$$;
comment on function toi_control.expert_publish_gate_v1(uuid, text, text, uuid) is
  'F36 gate for one run: one row per §14.1 check, computed from stored rows. A case counts only while its sources are current and none of them is synthetic (#817). A null actual means the fact is not recorded, which never passes.';

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function
  toi_control.synthetic_marker_append_only(),
  toi_control.source_versions_mark_synthetic(),
  toi_control.synthetic_contents_mark_sources(),
  toi_control.register_synthetic_content_v1(text, text, text),
  toi_control.mark_synthetic_source_v1(uuid, uuid, text, text),
  toi_control.eval_case_depends_on_synthetic_v1(uuid),
  toi_control.expert_publish_gate_v1(uuid, text, text, uuid)
  from public, anon, authenticated, service_role, toi_control_plane;

commit;

