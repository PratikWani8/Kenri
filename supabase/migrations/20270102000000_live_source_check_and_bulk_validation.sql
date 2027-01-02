-- Issue #647: enforce HTTPS source URLs on workspace_live_programs and add
-- explicit JSON object / required-field validation to workspace_bulk_submit.

alter table public.workspace_live_programs
  drop constraint if exists workspace_live_programs_source_check,
  add constraint workspace_live_programs_source_check check (
    char_length(source) <= 800
    and source ~ '^https://[[:alnum:]][[:alnum:].-]*\.[[:alpha:]]{2,}([/?#][^[:space:][:cntrl:]]*)?$'
  ) not valid;

alter table public.workspace_live_programs
  validate constraint workspace_live_programs_source_check;

create or replace function public.workspace_bulk_submit(items jsonb, submit_immediately boolean default true)
returns integer
language plpgsql security definer set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  actor_role text;
  created_count integer := 0;
  elem jsonb;
  elem_index integer := 0;
  req_field text;
  req_val text;
  opt_slug text;
  opt_questions jsonb;
  opt_rulepack jsonb;
  inserted_id uuid;
  initial_status text := case when coalesce(submit_immediately, false) then 'submitted' else 'draft' end;
begin
  select case role when 'master_admin' then 'admin' when 'user' then null else role end
    into actor_role from public.workspace_members where id = actor for share;
  if actor_role is null then raise exception 'Join the workspace first'; end if;

  if items is null or jsonb_typeof(items) is distinct from 'array' then
    raise exception 'Bulk batch must be a JSON array containing 1 to 200 objects';
  end if;
  if jsonb_array_length(items) not between 1 and 200 then
    raise exception 'Bulk batch must contain 1 to 200 items';
  end if;

  for elem in select value from jsonb_array_elements(items)
  loop
    elem_index := elem_index + 1;
    if jsonb_typeof(elem) is distinct from 'object' then
      raise exception 'Item % must be a JSON object', elem_index;
    end if;

    foreach req_field in array array['title', 'region', 'category', 'authority', 'description', 'source', 'evidence']
    loop
      if not (elem ? req_field) then
        raise exception 'Item % is missing required field "%"', elem_index, req_field;
      end if;
      if jsonb_typeof(elem -> req_field) is distinct from 'string' then
        raise exception 'Item % field "%" must be a string', elem_index, req_field;
      end if;
      req_val := btrim(elem ->> req_field);
      if req_val !~ '[^[:space:]]' then
        raise exception 'Item % field "%" must not be empty', elem_index, req_field;
      end if;
    end loop;

    if elem ? 'slug' and jsonb_typeof(elem -> 'slug') is distinct from 'null' then
      if jsonb_typeof(elem -> 'slug') is distinct from 'string' then
        raise exception 'Item % field "slug" must be a string', elem_index;
      end if;
      opt_slug := nullif(btrim(elem ->> 'slug'), '');
    else
      opt_slug := null;
    end if;

    if elem ? 'questions_spec' and jsonb_typeof(elem -> 'questions_spec') is distinct from 'null' then
      if jsonb_typeof(elem -> 'questions_spec') is distinct from 'object' then
        raise exception 'Item % field "questions_spec" must be a JSON object', elem_index;
      end if;
      opt_questions := elem -> 'questions_spec';
    else
      opt_questions := '{}'::jsonb;
    end if;

    if elem ? 'rulepack_spec' and jsonb_typeof(elem -> 'rulepack_spec') is distinct from 'null' then
      if jsonb_typeof(elem -> 'rulepack_spec') is distinct from 'object' then
        raise exception 'Item % field "rulepack_spec" must be a JSON object', elem_index;
      end if;
      opt_rulepack := elem -> 'rulepack_spec';
    else
      opt_rulepack := '{}'::jsonb;
    end if;

    insert into public.workspace_proposals (
      author_id, slug, title, region, category, authority, description, source, evidence, status, questions_spec, rulepack_spec
    )
    values (
      actor,
      opt_slug,
      btrim(elem ->> 'title'),
      btrim(elem ->> 'region'),
      btrim(elem ->> 'category'),
      btrim(elem ->> 'authority'),
      btrim(elem ->> 'description'),
      regexp_replace(btrim(elem ->> 'source'), '^([^?#]*?)/+([?#].*)?$', '\1\2'),
      btrim(elem ->> 'evidence'),
      initial_status,
      opt_questions,
      opt_rulepack
    )
    returning id into inserted_id;

    insert into public.workspace_events (proposal_id, actor_id, action, note)
    values (inserted_id, actor, case when coalesce(submit_immediately, false) then 'submit' else 'bulk_draft' end, 'Bulk workspace import');
    created_count := created_count + 1;
  end loop;

  return created_count;
end $$;

revoke all on function public.workspace_bulk_submit(jsonb, boolean) from public, anon;
grant execute on function public.workspace_bulk_submit(jsonb, boolean) to authenticated;
