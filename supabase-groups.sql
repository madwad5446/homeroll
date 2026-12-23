-- Homeroll: rotation groups. Run after supabase-setup.sql and supabase-push.sql. Safe to run more than once.

create table if not exists public.groups (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 40),
  created_at timestamptz not null default now()
);

create table if not exists public.group_members (
  group_id uuid not null references public.groups(id) on delete cascade,
  member_id uuid not null references public.members(id) on delete cascade,
  household_id uuid not null references public.households(id) on delete cascade,
  position int not null default 0,
  primary key (group_id, member_id)
);

alter table public.chores add column if not exists assignee_group uuid references public.groups(id) on delete set null;

alter table public.groups enable row level security;
alter table public.group_members enable row level security;

drop policy if exists g_select on public.groups;
drop policy if exists g_write on public.groups;
create policy g_select on public.groups for select using (is_member(household_id));
create policy g_write on public.groups for all using (is_admin(household_id)) with check (is_admin(household_id));

drop policy if exists gm_select on public.group_members;
drop policy if exists gm_write on public.group_members;
create policy gm_select on public.group_members for select using (is_member(household_id));
create policy gm_write on public.group_members for all using (is_admin(household_id))
  with check (
    is_admin(household_id)
    and exists (select 1 from public.groups g where g.id = group_id and g.household_id = group_members.household_id)
    and exists (select 1 from public.members m where m.id = member_id and m.household_id = group_members.household_id)
  );

grant select, insert, update, delete on public.groups, public.group_members to authenticated;
grant all on public.groups, public.group_members to service_role;

-- Same repeat rules as recur.js in the app.
create or replace function public.chore_matches(r jsonb, start_d date, end_d date, d date)
returns boolean language plpgsql immutable as $$
declare
  t text := coalesce(r->>'type', 'once');
  e int := greatest(coalesce(nullif(r->>'every', '')::int, 1), 1);
  diff int; md int; sd int; last_day int;
begin
  if d < start_d or (end_d is not null and d > end_d) then return false; end if;
  diff := d - start_d;
  if t = 'interval' then
    if r->>'unit' = 'day' then return diff % e = 0;
    elsif r->>'unit' = 'week' then return diff % (7 * e) = 0;
    elsif r->>'unit' = 'month' then
      md := (extract(year from d)::int - extract(year from start_d)::int) * 12
          + (extract(month from d)::int - extract(month from start_d)::int);
      if md < 0 or md % e <> 0 then return false; end if;
      sd := extract(day from start_d)::int;
      last_day := extract(day from (date_trunc('month', d) + interval '1 month - 1 day'))::int;
      return extract(day from d)::int = least(sd, last_day);
    end if;
    return false;
  elsif t = 'weekdays' then
    if not coalesce(r->'days', '[]'::jsonb) @> to_jsonb(extract(dow from d)::int) then return false; end if;
    if e = 1 then return true; end if;
    return (((d - extract(dow from d)::int) - (start_d - extract(dow from start_d)::int)) / 7) % e = 0;
  end if;
  return d = start_d;
end $$;

-- Who a chore belongs to on a given day.
-- A one-day reassignment wins. For a group chore, turns go in order each time the chore comes up;
-- when a day was given to someone else (or removed), the person it skipped takes the next turn.
create or replace function public.chore_assignee(p_chore uuid, p_date date)
returns uuid language plpgsql stable security definer set search_path = public as $$
declare
  ch chores; occ occurrences; ids uuid[]; n int; idx int := 0; d date; o record;
begin
  select * into ch from chores where id = p_chore;
  if not found then return null; end if;
  if auth.uid() is not null and not is_member(ch.household_id) then return null; end if;
  select * into occ from occurrences where chore_id = p_chore and date = p_date;
  if found and occ.assignee_set then return occ.assignee_id; end if;
  if ch.assignee_group is null then return ch.default_assignee; end if;
  select array_agg(member_id order by position, member_id) into ids
    from group_members where group_id = ch.assignee_group;
  n := coalesce(array_length(ids, 1), 0);
  if n = 0 then return null; end if;
  for d in select g::date from generate_series(ch.start_date, p_date - 1, interval '1 day') g loop
    if chore_matches(ch.recurrence, ch.start_date, ch.end_date, d) then
      select x.skipped, x.assignee_set, x.assignee_id into o
        from occurrences x where x.chore_id = p_chore and x.date = d;
      if found and (o.skipped or (o.assignee_set and o.assignee_id is distinct from ids[(idx % n) + 1])) then
        continue;
      end if;
      idx := idx + 1;
    end if;
  end loop;
  return ids[(idx % n) + 1];
end $$;

revoke all on function public.chore_assignee(uuid, date) from public, anon;
grant execute on function public.chore_assignee(uuid, date) to authenticated, service_role;
grant execute on function public.chore_matches(jsonb, date, date, date) to authenticated, service_role;

-- Check off / un-check, now rotation aware.
create or replace function public.set_complete(p_chore uuid, p_date date, p_done boolean)
returns void language plpgsql security definer set search_path = public as $$
declare ch chores; me members; assignee uuid;
begin
  select * into ch from chores where id = p_chore;
  if not found then raise exception 'Chore not found'; end if;
  select * into me from members where household_id = ch.household_id and user_id = auth.uid();
  if not found then raise exception 'Not in this household'; end if;
  assignee := chore_assignee(p_chore, p_date);
  if me.role <> 'admin' and (assignee is null or assignee <> me.id) then
    raise exception 'Only the person assigned or a Head of Household can check this off';
  end if;
  insert into occurrences(household_id, chore_id, date, completed_at, completed_by)
    values (ch.household_id, p_chore, p_date,
            case when p_done then now() end, case when p_done then me.id end)
  on conflict (chore_id, date) do update
    set completed_at = excluded.completed_at, completed_by = excluded.completed_by;
end $$;

do $$
declare t text;
begin
  foreach t in array array['groups','group_members'] loop
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
