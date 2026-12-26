-- Bulk moderation triage RPC (#128): approve or request changes on multiple submitted proposals
-- in one request while reusing public.workspace_transition for every RBAC, version, and
-- independent-reviewer check.

create or replace function public.workspace_bulk_transition(
  items jsonb,
  action_input text,
  note_input text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := auth.uid();
  actor_role text;
  review_note text := btrim(coalesce(note_input, ''));
  entry jsonb;
  proposal_id uuid;
  expected_version integer;
  updated_count integer := 0;
  skipped_count integer := 0;
  results jsonb := '[]'::jsonb;
begin
  if actor is null then
    raise exception 'Sign in required';
  end if;

  select case when role = 'master_admin' then 'admin' else role end
    into actor_role
    from public.workspace_members
    where id = actor;
  if actor_role is null or actor_role not in ('moderator', 'reviewer', 'admin') then
    raise exception 'Only a reviewer, moderator, or admin can bulk-triage submissions';
  end if;

  if action_input is null or action_input not in ('approve', 'request_changes') then
    raise exception 'Bulk action must be approve or request_changes';
  end if;

  if char_length(review_note) < 10 then
    raise exception 'Add a review note of at least 10 characters';
  end if;

  if jsonb_typeof(items) is distinct from 'array' or jsonb_array_length(items) = 0 then
    raise exception 'Select at least one submitted proposal';
  end if;

  if jsonb_array_length(items) > 50 then
    raise exception 'Bulk triage supports at most 50 proposals at a time';
  end if;

  for entry in select value from jsonb_array_elements(items)
  loop
    begin
      proposal_id := (entry ->> 'id')::uuid;
      expected_version := (entry ->> 'expected_version')::integer;
      perform public.workspace_transition(proposal_id, expected_version, action_input, review_note);
      updated_count := updated_count + 1;
      results := results || jsonb_build_object(
        'id', proposal_id,
        'status', 'updated'
      );
    exception
      when raise_exception or invalid_text_representation or numeric_value_out_of_range then
        skipped_count := skipped_count + 1;
        results := results || jsonb_build_object(
          'id', coalesce(entry ->> 'id', ''),
          'status', 'skipped',
          'error', sqlerrm
        );
    end;
  end loop;

  return jsonb_build_object(
    'updated_count', updated_count,
    'skipped_count', skipped_count,
    'results', results
  );
end $$;

revoke all on function public.workspace_bulk_transition(jsonb, text, text) from public, anon, authenticated;
grant execute on function public.workspace_bulk_transition(jsonb, text, text) to authenticated;
