-- T-301 (#686, owner decision 2026-12-24): the database refuses every form template that the app refuses.
--
-- Until now a template could be stored and then fail to load, and a template with no project could
-- point at a project's collection, which showed that project's form to the whole organization. The
-- cause of the first: a schema with no root type made the check compare with null, and "if not null"
-- does not refuse.
--
-- The three functions below replace the ones from 20261120213000_forms.sql. Their signatures, and so
-- their revoked grants, stay. Where SQL was stricter than the app, it still is.
-- pgTAP 170 and src/platform/forms/template-guard.test.ts run one shared list through both sides.

begin;

create or replace function public.form_template_value_is_safe(p_value jsonb) returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  -- One recursive UNION ALL only; see 20261120213000_forms.sql for why.
  with recursive node (key, value, depth) as (
    select null::text, p_value, 0
    union all
    select child.key, child.value, n.depth + 1
      from node n
      cross join lateral (
        select f.key, f.value
          from jsonb_each(case when jsonb_typeof(n.value) = 'object' then n.value
                               else '{}'::jsonb end) as f(key, value)
        union all
        select null::text, e.item
          from jsonb_array_elements(case when jsonb_typeof(n.value) = 'array' then n.value
                                         else '[]'::jsonb end) as e(item)
      ) as child(key, value)
     where n.depth <= 100
  )
  select not exists (
    select 1
      from node
     -- The app's parser recurses and runs out of stack on a very deep value. A real template nests
     -- about four levels.
     where depth > 100
        -- Key shapes mirror UNSAFE_KEY in contracts/form-template.ts.
        or key ~* '^on(click|change|input|submit|focus|blur|load|error|mouse|key|wheel|toggle)[a-z]*$'
        or key ~* '^(script|style|html|css|src|href|url|action|iframe|embed|import|require)$'
        or key ~* '[-_$.](script|style|html|css|src|href|url|action|iframe|embed|ref)$'
        or case jsonb_typeof(value)
             -- The first pattern is REMOTE_OR_INLINE in contracts/form-template.ts. The other two are
             -- stricter than the app: an address after // with any host, and a tag that a renderer
             -- could execute. A lone '<' stays legal, so "wind < 5 m/s" is a valid answer.
             when 'string' then
               value #>> '{}' ~* '(https?://|ftp://|file://|data:|javascript:|vbscript:|//[a-z0-9.-]+/)'
               or value #>> '{}' ~* '(^|[^a-z0-9])//[^ ]+/'
               or value #>> '{}' ~* '</?(script|style|iframe|embed|object|link|meta|form|svg|img)[ >/]'
             -- JavaScript reads a larger number as Infinity, which the app refuses.
             when 'number' then abs(value::numeric) > 1.7976931348623157e308
             else false
           end
  );
$$;
comment on function public.form_template_value_is_safe(jsonb) is
  'Recursive guard for template JSON: no handler or style/script/url keys, no $ref, no remote or inlined resource, no markup, no number or nesting that the app cannot read. Refuses all that contracts/form-template.ts containsUnsafeFormContent refuses, and is stricter on string values.';

-- Every part returns true or false for any JSON, so no part can be passed by comparing with null.
create or replace function public.form_template_is_wellformed(p_json_schema jsonb, p_ui_hints jsonb)
returns boolean
language sql stable security definer set search_path = public, pg_temp
as $$
  select p_json_schema ->> 'type' is not distinct from 'object'
     -- An absent properties map is legal JSON Schema; save_form_draft_v1 then refuses every value.
     and coalesce(jsonb_typeof(p_json_schema -> 'properties'), 'object') = 'object'
     and coalesce(jsonb_typeof(p_json_schema -> 'required'), 'array') = 'array'
     -- The four types that the platform can show and check.
     and not exists (
       select 1
         from jsonb_each(case when jsonb_typeof(p_json_schema -> 'properties') = 'object'
                              then p_json_schema -> 'properties' else '{}' end) as f
        where (f.value ->> 'type' in ('string', 'number', 'integer', 'boolean')) is not true)
     and not exists (
       select 1
         from jsonb_array_elements(case when jsonb_typeof(p_json_schema -> 'required') = 'array'
                                        then p_json_schema -> 'required' else '[]' end) as r(item)
        where jsonb_typeof(r.item) <> 'string'
           or (p_json_schema -> 'properties' ? (r.item #>> '{}')) is not true)
     -- FormFieldUiHint is a strictObject: unknown keys are rejected at the boundary, and a hint key
     -- like "css" or "href" is exactly how a template would inject a stylesheet, so enforce it here.
     and not exists (
       select 1
         from jsonb_each(case when jsonb_typeof(p_ui_hints) = 'object' then p_ui_hints else '{}' end) as f
        where f.key !~ '^[a-z0-9_][a-z0-9_.]{0,127}$'
           or jsonb_typeof(f.value) <> 'object'
           or exists (
                select 1
                  from jsonb_each(case when jsonb_typeof(f.value) = 'object' then f.value else '{}' end) as g
                 where case
                         when g.key = 'order' and jsonb_typeof(g.value) = 'number'
                           then g.value::numeric between 0 and 999 and g.value::numeric = trunc(g.value::numeric)
                         when g.key = 'placeholder' and jsonb_typeof(g.value) = 'string'
                           then char_length(g.value #>> '{}') <= 120
                         when g.key = 'helpText' and jsonb_typeof(g.value) = 'string'
                           then char_length(g.value #>> '{}') <= 500
                         when g.key = 'unit' and jsonb_typeof(g.value) = 'string'
                           then char_length(g.value #>> '{}') <= 30
                         else false
                       end is not true));
$$;
comment on function public.form_template_is_wellformed(jsonb, jsonb) is
  'The schema root is an object, each field is a string, number, integer or boolean, required names declared fields, and each UI hint has only the FormFieldUiHint keys (order, placeholder, helpText, unit) with their types and limits.';

create or replace function public.form_templates_guard() returns trigger
language plpgsql security definer set search_path = public, pg_temp
as $$
begin
  -- "is not true", not "not (...)": a check that cannot decide returns null, and null has to refuse.
  if (public.form_template_value_is_safe(new.json_schema)
      and public.form_template_value_is_safe(new.ui_hints)) is not true then
    raise exception 'a form template cannot contain scripts, styles, remote urls or $ref'
      using errcode = '23514';
  end if;
  if public.form_template_is_wellformed(new.json_schema, '{}') is not true then
    raise exception 'a form template schema must be an object whose fields are string, number, integer or boolean, with only declared fields required'
      using errcode = '23514';
  end if;
  if public.form_template_is_wellformed(new.json_schema, new.ui_hints) is not true then
    raise exception 'form template ui hints must be whitelisted and within their limits'
      using errcode = '23514';
  end if;
  -- The app reads every id as an RFC 9562 uuid and the publish date as an ISO date with a
  -- four-digit year, so a row outside those would be stored and never load.
  if ((new.id::text || new.organisation_id::text || new.default_collection_id::text || coalesce(new.project_id::text, ''))
       ~ '^([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})+$') is not true then
    raise exception 'form template ids must be RFC 9562 uuids' using errcode = '23514';
  end if;
  if new.published_at < '0001-01-01T00:00:00Z' or new.published_at >= '10000-01-01T00:00:00Z' then
    raise exception 'a form template publish date must have a four-digit year' using errcode = '23514';
  end if;
  -- A template with no project needs a collection with no project: otherwise a project's form shows
  -- to the whole organization. A collection that does not exist is left to the foreign key.
  if new.project_id is distinct from (
       select kc.project_id
         from public.knowledge_collections kc
        where kc.id = new.default_collection_id
          and kc.organisation_id = new.organisation_id) then
    raise exception 'a form template project audience must match its default collection'
      using errcode = '23514';
  end if;
  -- §6.2 / AGENTS.md §4.4: submit_form_v1 stamps the collection's class, so a template may not
  -- declare a higher class than its default collection or the higher class is dropped at capture.
  if public.data_class_rank(new.data_class) >
     (select public.data_class_rank(kc.data_class)
        from public.knowledge_collections kc
       where kc.id = new.default_collection_id
         and kc.organisation_id = new.organisation_id) then
    raise exception 'a form template data class cannot exceed its default collection'
      using errcode = '23514';
  end if;
  if tg_op = 'UPDATE' then
    -- Published content is frozen: re-validating an existing submission against edited fields is
    -- exactly the silent re-validation section 16 forbids. Retiring is allowed, editing is not.
    if old.status = 'published' and (
         new.json_schema is distinct from old.json_schema
         or new.ui_hints is distinct from old.ui_hints
         or new.version is distinct from old.version
         or new.service_key is distinct from old.service_key
         or new.default_collection_id is distinct from old.default_collection_id
         or new.project_id is distinct from old.project_id
         or new.scope is distinct from old.scope) then
      raise exception 'a published form template version is immutable; publish a new version instead'
        using errcode = '23514';
    end if;
    if new.status <> 'draft' and old.status = 'retired' then
      raise exception 'a retired form template cannot be revived' using errcode = '23514';
    end if;
    if new.status = 'published' and old.status <> 'published' then
      new.published_at := coalesce(new.published_at, now());
    elsif new.status = 'published' then
      new.published_at := old.published_at;
    elsif new.status = 'retired' then
      -- form_templates_published_marker: published_at is only legal while status = published.
      new.published_at := null;
    end if;
  end if;
  return new;
end;
$$;
comment on function public.form_templates_guard() is
  'Refuses at write time every template that the app refuses, keeps project_id and data_class aligned with the default collection (CHECK cannot express those subqueries), and freezes a published version''s content; only lifecycle fields may change afterwards.';

-- Stored templates that break a rule stop the migration; none is changed. Each row goes through the
-- guard itself, as an insert into a temporary copy, so the two cannot differ. The error holds rule
-- names, counts and ids, and no template text. pgTAP 170 runs this same text.
do $check$
declare
  v_template public.form_templates;
  v_problem text;
begin
  lock table public.form_templates in share row exclusive mode;
  create temp table template_check (like public.form_templates);
  create trigger template_check before insert on pg_temp.template_check
    for each row execute function public.form_templates_guard();
  create temp table template_problem (id uuid, rule text);
  for v_template in select * from public.form_templates loop
    begin
      insert into pg_temp.template_check select v_template.*;
    exception when check_violation then
      insert into pg_temp.template_problem values (v_template.id, sqlerrm);
    end;
  end loop;
  select string_agg(format('%s: %s (%s)', p.total, p.rule, p.ids), '; ' order by p.rule) into v_problem
    from (select rule, count(*) as total, string_agg(id::text, ', ' order by id) as ids
            from pg_temp.template_problem group by rule) p;
  if v_problem is not null then
    raise exception '% stored form templates break a rule, and none was changed. %',
      (select count(*) from pg_temp.template_problem), v_problem using errcode = '23514';
  end if;
  drop table pg_temp.template_check, pg_temp.template_problem;
end;
$check$;

commit;
