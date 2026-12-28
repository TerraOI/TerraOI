-- T-301 (#686): the database refuses every form template that the app refuses.
-- pgTAP slot 170. The two lists below are shared: src/platform/forms/template-guard.test.ts reads them
-- from this file and runs them through the app's parser, so a case added here is checked on both sides.
-- They live here because pgTAP in CI reads only .sql files.
--
-- A case sets columns of a valid template. "fill" and "times" replace ~ by that many copies.

begin;
create extension if not exists pgtap with schema extensions;
select plan(106);

create temp table template_case as
select 'bad' as kind, l.position, l.item from jsonb_array_elements($bad$[
  {"name":"root type missing","set":{"json_schema":{"properties":{"note":{"type":"string"}}}}},
  {"name":"root type null","set":{"json_schema":{"type":null,"properties":{"note":{"type":"string"}}}}},
  {"name":"root type array","set":{"json_schema":{"type":"array"}}},
  {"name":"root type in a list","set":{"json_schema":{"type":["object"],"properties":{"note":{"type":"string"}}}}},
  {"name":"schema is a list","set":{"json_schema":["object"]}},
  {"name":"properties null","set":{"json_schema":{"type":"object","properties":null}}},
  {"name":"properties a list","set":{"json_schema":{"type":"object","properties":["note"]}}},
  {"name":"field declaration null","set":{"json_schema":{"type":"object","properties":{"note":null}}}},
  {"name":"field declaration a string","set":{"json_schema":{"type":"object","properties":{"note":"string"}}}},
  {"name":"field type missing","set":{"json_schema":{"type":"object","properties":{"note":{"maxLength":5}}}}},
  {"name":"field type null","set":{"json_schema":{"type":"object","properties":{"note":{"type":null}}}}},
  {"name":"field type object","set":{"json_schema":{"type":"object","properties":{"note":{"type":"object"}}}}},
  {"name":"field type array","set":{"json_schema":{"type":"object","properties":{"note":{"type":"array"}}}}},
  {"name":"field type list","set":{"json_schema":{"type":"object","properties":{"note":{"type":["string","null"]}}}}},
  {"name":"field type capitalised","set":{"json_schema":{"type":"object","properties":{"note":{"type":"String"}}}}},
  {"name":"maxLength 0","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","maxLength":0}}}}},
  {"name":"maxLength below 0","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","maxLength":-1}}}}},
  {"name":"maxLength 1.5","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","maxLength":1.5}}}}},
  {"name":"maxLength 100001","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","maxLength":100001}}}}},
  {"name":"maxLength beyond an integer","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","maxLength":3000000000}}}}},
  {"name":"maxLength null","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","maxLength":null}}}}},
  {"name":"maxLength a string","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","maxLength":"100"}}}}},
  {"name":"maxLength 0 on a number field","set":{"json_schema":{"type":"object","properties":{"note":{"type":"number","maxLength":0}}}}},
  {"name":"required null","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string"}},"required":null}}},
  {"name":"required a string","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string"}},"required":"note"}}},
  {"name":"required holds a number","set":{"json_schema":{"type":"object","properties":{"1":{"type":"string"}},"required":[1]}}},
  {"name":"required holds null","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string"}},"required":[null]}}},
  {"name":"data: value","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","default":"data:text/html,x"}}}}},
  {"name":"data: value in capitals","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","default":"DATA:,x"}}}}},
  {"name":"data: value after a space and before one","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","default":"see data: x"}}}}},
  {"name":"data: value after a line break","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","default":"a\ndata:x"}}}}},
  {"name":"javascript: value","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","default":"javascript:alert(1)"}}}}},
  {"name":"vbscript: value","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","default":"vbscript:x"}}}}},
  {"name":"https:// with no host","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","default":"https://"}}}}},
  {"name":"ftp:// before a non-ASCII host","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","default":"ftp://é"}}}}},
  {"name":"scheme-relative address inside a word","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","default":"a//host.example/"}}}}},
  {"name":"data: value in an enum","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","enum":["a","data:x"]}}}}},
  {"name":"unsafe key deep in a field","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","x":[{"onClick":1}]}}}}},
  {"name":"$ref in capitals","set":{"json_schema":{"type":"object","$REF":"x"}}},
  {"name":"unsafe field name","set":{"json_schema":{"type":"object","properties":{"site-url":{"type":"string"}}}}},
  {"name":"number beyond a double","set":{"json_schema":{"type":"object","properties":{"note":{"type":"number","maximum":1e400}}}}},
  {"name":"unsafe hint name","set":{"ui_hints":{"href":{"order":1}}}},
  {"name":"unsafe hint name ending","set":{"ui_hints":{"site.url":{"order":1}}}},
  {"name":"hint name of 129 characters","set":{"ui_hints":{"~":{}}},"fill":"a","times":129},
  {"name":"hint name empty","set":{"ui_hints":{"":{}}}},
  {"name":"hint null","set":{"ui_hints":{"note":null}}},
  {"name":"hint a list","set":{"ui_hints":{"note":[]}}},
  {"name":"hint key unknown","set":{"ui_hints":{"note":{"colour":"red"}}}},
  {"name":"hints a list","set":{"ui_hints":[]}},
  {"name":"order below 0","set":{"ui_hints":{"note":{"order":-1}}}},
  {"name":"order 1000","set":{"ui_hints":{"note":{"order":1000}}}},
  {"name":"order 999.5","set":{"ui_hints":{"note":{"order":999.5}}}},
  {"name":"order 0.5","set":{"ui_hints":{"note":{"order":0.5}}}},
  {"name":"order a string","set":{"ui_hints":{"note":{"order":"1"}}}},
  {"name":"order null","set":{"ui_hints":{"note":{"order":null}}}},
  {"name":"placeholder null","set":{"ui_hints":{"note":{"placeholder":null}}}},
  {"name":"placeholder a number","set":{"ui_hints":{"note":{"placeholder":1}}}},
  {"name":"placeholder data: value","set":{"ui_hints":{"note":{"placeholder":"Data:x"}}}},
  {"name":"placeholder of 121","set":{"ui_hints":{"note":{"placeholder":"~"}}},"fill":"x","times":121},
  {"name":"placeholder of 121 emoji","set":{"ui_hints":{"note":{"placeholder":"~"}}},"fill":"😀","times":121},
  {"name":"helpText of 501","set":{"ui_hints":{"note":{"helpText":"~"}}},"fill":"x","times":501},
  {"name":"unit of 31","set":{"ui_hints":{"note":{"unit":"~"}}},"fill":"é","times":31},
  {"name":"unit a list","set":{"ui_hints":{"note":{"unit":["m"]}}}},
  {"name":"name of 201","set":{"name":"~"},"fill":"é","times":201},
  {"name":"description of 2001","set":{"description":"~"},"fill":"x","times":2001},
  {"name":"id outside RFC 9562","set":{"id":"80000000-0000-0000-0000-000000000686"}},
  {"name":"publish date infinity","set":{"published_at":"infinity"}},
  {"name":"class restricted","set":{"data_class":"restricted"}}
]$bad$::jsonb) with ordinality as l(item, position)
union all
select 'good', l.position, l.item from jsonb_array_elements($good$[
  {"name":"the unchanged base","set":{}},
  {"name":"no properties","set":{"json_schema":{"type":"object"}}},
  {"name":"all four field types","set":{"json_schema":{"type":"object","properties":{"a":{"type":"string"},"b":{"type":"number"},"c":{"type":"integer"},"d":{"type":"boolean"}}}}},
  {"name":"maxLength 1","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","maxLength":1}}}}},
  {"name":"maxLength 100000","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","maxLength":100000}}}}},
  {"name":"maxLength 5.0","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","maxLength":5.0}}}}},
  {"name":"required names a field twice","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string"}},"required":["note","note"]}}},
  {"name":"harmless text","set":{"json_schema":{"type":"object","properties":{"note":{"type":"string","default":"wind < 5 m/s, 3 // 4, updated: daily"}}}}},
  {"name":"order 0","set":{"ui_hints":{"note":{"order":0}}}},
  {"name":"order 999","set":{"ui_hints":{"note":{"order":999}}}},
  {"name":"order 1.0","set":{"ui_hints":{"note":{"order":1.0}}}},
  {"name":"order 1e2","set":{"ui_hints":{"note":{"order":1e2}}}},
  {"name":"empty hint","set":{"ui_hints":{"note":{}}}},
  {"name":"placeholder of 120","set":{"ui_hints":{"note":{"placeholder":"~"}}},"fill":"é","times":120},
  {"name":"placeholder of 120 emoji","set":{"ui_hints":{"note":{"placeholder":"~"}}},"fill":"😀","times":120},
  {"name":"helpText of 500","set":{"ui_hints":{"note":{"helpText":"~"}}},"fill":"x","times":500},
  {"name":"hint name of 128 characters","set":{"ui_hints":{"~":{}}},"fill":"a","times":128},
  {"name":"unit of 30","set":{"ui_hints":{"note":{"unit":"~"}}},"fill":"é","times":30},
  {"name":"name of 200 emoji","set":{"name":"~"},"fill":"😀","times":200},
  {"name":"no description, no publish date","set":{"description":null,"published_at":null}}
]$good$::jsonb) with ordinality as l(item, position);

-- Company1, tenant-wide public collection, no project: the first seeded template with one field.
create function pg_temp.try_template(p_set jsonb) returns text language plpgsql as $fn$
declare
  v_row public.form_templates;
begin
  select * into strict v_row from public.form_templates where id = '80000000-0000-4000-8000-000000000001';
  v_row := jsonb_populate_record(v_row, '{"id": "80000000-0000-4000-8000-000000000686", "name": "Template guard (synthetic)",
    "json_schema": {"type": "object", "properties": {"note": {"type": "string"}}}, "ui_hints": {}}'::jsonb || p_set);
  insert into public.form_templates select v_row.*;
  delete from public.form_templates where id = v_row.id;
  return 'stored';
exception when others then
  return sqlstate;
end;
$fn$;
create function pg_temp.case_set(p_case jsonb) returns jsonb language sql as $fn$
  select coalesce(replace((p_case -> 'set')::text, '~', repeat(p_case ->> 'fill', (p_case ->> 'times')::int))::jsonb,
                  p_case -> 'set');
$fn$;

-- ---------------------------------------------------------------- the shared lists
select is(pg_temp.try_template(pg_temp.case_set(item)), '23514', 'refused: ' || (item ->> 'name'))
  from template_case where kind = 'bad' order by position;
select is(pg_temp.try_template(pg_temp.case_set(item)), 'stored', 'accepted: ' || (item ->> 'name'))
  from template_case where kind = 'good' order by position;

-- Too long to write out: the app's parser runs out of stack somewhere above 1000 levels.
create function pg_temp.nested(p_levels int) returns jsonb language sql as $fn$
  select jsonb_build_object('json_schema',
    jsonb_build_object('type', 'object', 'x', (repeat('[', p_levels) || repeat(']', p_levels))::jsonb));
$fn$;
select is(pg_temp.try_template(pg_temp.nested(2000)), '23514', 'refused: a schema nested 2000 levels deep');
select is(pg_temp.try_template(pg_temp.nested(50)), 'stored', 'accepted: a schema nested 50 levels deep');

-- ---------------------------------------------------------------- 1.0 is the number 1 (#1037)
select is(public.form_submission_body_text('{"second": {"order": 1.0}, "first": {"order": 2}}', '{"first": "a", "second": "b"}'),
  E'second: b\nfirst: a', 'a field with order 1.0 comes first in the stored text, as on the form');
select is(public.form_submission_body_text('{"zulu": {"order": 1}}', '{"alpha": "a", "zulu": "z"}'),
  E'zulu: z\nalpha: a', 'and a field with no order comes last');
select is(public.form_values_reject_reason('{"properties": {"note": {"type": "string", "maxLength": 5.0}}}', '{"note": "123456"}'),
  'a value is longer than the template allows', 'a maxLength of 5.0 is enforced');
select is(public.form_values_reject_reason('{"properties": {"note": {"type": "string", "maxLength": 5.0}}}', '{"note": "12345"}'),
  null, 'and a value of that length is accepted');

-- ---------------------------------------------------------------- rules only the database has
select is(pg_temp.try_template('{"json_schema": {"type": "object", "properties": {"note": {"type": "string"}},
                                 "required": ["note", "other"]}}'), '23514',
  'a required name that is not a declared field is refused');
select is(pg_temp.try_template('{"default_collection_id": "51000000-0000-4000-8000-000000000002"}'), '23514',
  'a template with no project cannot use a project''s collection');
select is(pg_temp.try_template('{"project_id": "41000000-0000-4000-8000-000000000001"}'), '23514',
  'a project template cannot use a collection with no project');
select is(pg_temp.try_template('{"project_id": "41000000-0000-4000-8000-000000000001",
                                 "default_collection_id": "51000000-0000-4000-8000-000000000002"}'), 'stored',
  'a project template can use its own project''s collection');

-- ---------------------------------------------------------------- the check that the migration runs first
-- The same text as in 20261226000000_form_template_guard.sql; the unit test keeps the two equal.
create function pg_temp.check_stored_templates() returns void language plpgsql as $check$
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

select lives_ok('select pg_temp.check_stored_templates()', 'the seeded templates pass the migration''s check');

alter table public.form_templates disable trigger form_templates_guard;
insert into public.form_templates (id, organisation_id, scope, service_key, name, version, json_schema,
                                   default_collection_id, data_class, status)
select v.id::uuid, '11111111-1111-4111-8111-111111111111', 'tenant', 'uav-compliance', 'secret-marker ' || v.id, 'v1',
       v.json_schema::jsonb, v.collection::uuid, 'public', v.status
  from (values
    ('80000000-0000-4000-8000-0000000006a1', '{"title": "secret-marker"}', '51000000-0000-4000-8000-000000000001', 'draft'),
    ('80000000-0000-4000-8000-0000000006a2', '{"type": "array"}', '51000000-0000-4000-8000-000000000001', 'retired'),
    ('80000000-0000-4000-8000-0000000006a3', '{"type": "object"}', '51000000-0000-4000-8000-000000000002', 'published')
  ) as v(id, json_schema, collection, status);
alter table public.form_templates enable trigger form_templates_guard;
create temp table before_check as select t.id, t::text as whole, t.xmin::text as written from public.form_templates t;

create function pg_temp.check_message() returns text language plpgsql as $fn$
begin
  perform pg_temp.check_stored_templates();
  return 'passed';
exception when check_violation then
  return sqlerrm;
end;
$fn$;
select is(pg_temp.check_message(),
  '3 stored form templates break a rule, and none was changed. '
  || '1: a form template project audience must match its default collection (80000000-0000-4000-8000-0000000006a3); '
  || '2: a form template schema must be an object whose fields are string, number, integer or boolean, with only declared fields required '
  || '(80000000-0000-4000-8000-0000000006a1, 80000000-0000-4000-8000-0000000006a2)',
  'stored templates that break a rule stop the migration: how many, which rule and which ids, retired ones too, no template text');
select is_empty($q$select id from before_check b
                    where not exists (select 1 from public.form_templates t
                                       where t.id = b.id and t::text = b.whole and t.xmin::text = b.written)$q$,
  'and the check changed no template');

-- ---------------------------------------------------------------- updates
create function pg_temp.try_update(p_id uuid, p_column text, p_value text) returns text language plpgsql as $fn$
begin
  execute format('update public.form_templates set %I = %L where id = %L', p_column, p_value, p_id);
  return 'stored';
exception when others then
  return sqlstate;
end;
$fn$;
insert into public.form_templates (id, organisation_id, scope, service_key, name, version, json_schema,
                                   default_collection_id, data_class, status)
values ('80000000-0000-4000-8000-0000000006b1', '11111111-1111-4111-8111-111111111111', 'tenant', 'uav-compliance',
        'Guarded draft (synthetic)', 'v1', '{"type": "object", "properties": {"note": {"type": "string"}}}',
        '51000000-0000-4000-8000-000000000001', 'public', 'draft');
select is(pg_temp.try_update('80000000-0000-4000-8000-0000000006b1', 'json_schema', '{"properties": {}}'), '23514',
  'a draft cannot be changed into a schema with no type');
select is(pg_temp.try_update('80000000-0000-4000-8000-0000000006b1', 'default_collection_id',
                             '51000000-0000-4000-8000-000000000002'), '23514',
  'nor moved to a project''s collection while it has no project');
select is(pg_temp.try_update('80000000-0000-4000-8000-0000000006b1', 'status', 'published')
          || '/' || pg_temp.try_update('80000000-0000-4000-8000-0000000006b1', 'status', 'retired'), 'stored/stored',
  'a valid template can be published and then retired');
select is((select string_agg(pg_temp.try_update(id, 'status', 'retired'), ',') from public.form_templates
            where id in ('80000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000002',
                         '80000000-0000-4000-8000-000000000003')), 'stored,stored,stored',
  'and so can the three seeded templates');

-- ---------------------------------------------------------------- the grants stay closed
select ok(not has_function_privilege('authenticated', 'public.form_template_is_wellformed(jsonb, jsonb)', 'execute')
          and not has_function_privilege('anon', 'public.form_template_value_is_safe(jsonb)', 'execute')
          and not has_function_privilege('authenticated', 'public.form_template_value_is_safe(jsonb)', 'execute')
          and not has_function_privilege('authenticated', 'public.form_templates_guard()', 'execute'),
  'no request role can execute the guard or its helpers');

select * from finish();
rollback;
