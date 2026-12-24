-- Extend workspace_editorial_summary() with overdue_count and missing_review_count,
-- and make public.workspace_legacy_repairs append-only via immutability triggers.

create or replace function public.workspace_editorial_summary() returns jsonb
language plpgsql stable security invoker set search_path = ''
as $$
declare
  actor_role text;
  today date := (now() at time zone 'utc')::date;
begin
  actor_role := public.workspace_role();
  if coalesce(actor_role, '') not in ('moderator', 'reviewer', 'admin') then
    raise exception 'Editorial summary is restricted to reviewers, moderators, and admins';
  end if;

  return jsonb_build_object(
    'live_total', (select count(*) from public.workspace_live_programs),
    'awaiting_review', (select count(*) from public.workspace_proposals where status = 'submitted'),
    'overdue_count', (
      select count(*)
      from public.workspace_live_programs
      where public.workspace_parse_review_date(rulepack_spec) is not null
        and public.workspace_parse_review_date(rulepack_spec) < today
    ),
    'missing_review_count', (
      select count(*)
      from public.workspace_live_programs
      where public.workspace_parse_review_date(rulepack_spec) is null
    ),
    'by_region', coalesce((
      select jsonb_agg(jsonb_build_object('name', region, 'total', total) order by total desc, region asc)
      from (
        select region, count(*)::bigint as total
        from public.workspace_live_programs
        group by region
      ) r
    ), '[]'::jsonb),
    'by_category', coalesce((
      select jsonb_agg(jsonb_build_object('name', category, 'total', total) order by total desc, category asc)
      from (
        select category, count(*)::bigint as total
        from public.workspace_live_programs
        group by category
      ) c
    ), '[]'::jsonb),
    'approaching_review', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', id,
        'slug', slug,
        'title', title,
        'region', region,
        'category', category,
        'review_by', to_char(review_date, 'YYYY-MM-DD'),
        'days_remaining', (review_date - today)
      ) order by review_date asc, title asc)
      from (
        select
          id,
          slug,
          title,
          region,
          category,
          public.workspace_parse_review_date(rulepack_spec) as review_date
        from public.workspace_live_programs
      ) p
      where review_date is not null and review_date <= (today + 30)
    ), '[]'::jsonb)
  );
end;
$$;
revoke execute on function public.workspace_editorial_summary() from public, anon, authenticated;
grant execute on function public.workspace_editorial_summary() to authenticated;

create or replace function public.workspace_legacy_repairs_immutable() returns trigger
language plpgsql set search_path = ''
as $$
begin
  raise exception 'Workspace legacy repairs are append-only';
end;
$$;
revoke all on function public.workspace_legacy_repairs_immutable() from public, anon, authenticated;

drop trigger if exists workspace_legacy_repairs_no_update_delete on public.workspace_legacy_repairs;
create trigger workspace_legacy_repairs_no_update_delete
  before update or delete on public.workspace_legacy_repairs
  for each row execute function public.workspace_legacy_repairs_immutable();

drop trigger if exists workspace_legacy_repairs_no_truncate on public.workspace_legacy_repairs;
create trigger workspace_legacy_repairs_no_truncate
  before truncate on public.workspace_legacy_repairs
  for each statement execute function public.workspace_legacy_repairs_immutable();
