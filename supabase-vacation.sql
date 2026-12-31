-- Homeroll: vacation mode. Run after supabase-groups.sql. Safe to run more than once.
-- A vacation runs from start_date up to (not including) end_date, the day people are back.
-- everyone = true pauses every chore in the household. Otherwise only the listed members are away:
--   a chore assigned to someone away has nobody that day, and a rotation skips them to the next person home.

create table if not exists public.vacations (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  name text check (name is null or char_length(name) <= 40),
  start_date date not null,
  end_date date not null,
  everyone boolean not null default true,
  created_at timestamptz not null default now(),
  check (end_date > start_date)
);

create table if not exists public.vacation_members (
  vacation_id uuid not null references public.vacations(id) on delete cascade,
  member_id uuid not null references public.members(id) on delete cascade,
  household_id uuid not null references public.households(id) on delete cascade,
  primary key (vacation_id, member_id)
);

alter table public.vacations enable row level security;
alter table public.vacation_members enable row level security;

drop policy if exists v_select on public.vacations;
drop policy if exists v_write on public.vacations;
create policy v_select on public.vacations for select using (is_member(household_id));
create policy v_write on public.vacations for all using (is_admin(household_id)) with check (is_admin(household_id));

drop policy if exists vm_select on public.vacation_members;
drop policy if exists vm_write on public.vacation_members;
create policy vm_select on public.vacation_members for select using (is_member(household_id));
create policy vm_write on public.vacation_members for all using (is_admin(household_id))
  with check (
    is_admin(household_id)
    and exists (select 1 from public.vacations v where v.id = vacation_id and v.household_id = vacation_members.household_id)
    and exists (select 1 from public.members m where m.id = member_id and m.household_id = vacation_members.household_id)
  );

grant select, insert, update, delete on public.vacations, public.vacation_members to authenticated;
grant all on public.vacations, public.vacation_members to service_role;

-- Is the whole household on vacation that day?
create or replace function public.household_paused(p_household uuid, p_date date)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from vacations v
                  where v.household_id = p_household and v.everyone
                    and p_date >= v.start_date and p_date < v.end_date);
$$;

-- Is this person away that day (on their own vacation or a whole-household one)?
create or replace function public.is_away(p_member uuid, p_date date)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from vacations v join members m on m.household_id = v.household_id
     where m.id = p_member and p_date >= v.start_date and p_date < v.end_date
       and (v.everyone or exists (select 1 from vacation_members vm
                                   where vm.vacation_id = v.id and vm.member_id = p_member)));
$$;

revoke all on function public.household_paused(uuid, date) from public, anon;
revoke all on function public.is_away(uuid, date) from public, anon;
grant execute on function public.household_paused(uuid, date) to authenticated, service_role;
grant execute on function public.is_away(uuid, date) to authenticated, service_role;

-- Who a chore belongs to on a given day. Must match assigneeInfo() / rotationTurns() in app.js.
--  * Whole household on vacation: nobody.
--  * A one-day reassignment wins, unless that person is away (then nobody).
--  * A chore for one person: that person, unless they are away (then nobody).
--  * A rotation: turns go in order each time the chore comes up. People who are away are skipped
--    to the next person home. When a day was given to someone else or removed, the person it
--    skipped takes the next turn. If the whole group is away: nobody, and no turn is used.
create or replace function public.chore_assignee(p_chore uuid, p_date date)
returns uuid language plpgsql stable security definer set search_path = public as $$
declare
  ch chores; occ occurrences; ids uuid[]; n int; idx int := 0; k int; p int; d date; o record;
begin
  select * into ch from chores where id = p_chore;
  if not found then return null; end if;
  if auth.uid() is not null and not is_member(ch.household_id) then return null; end if;
  if household_paused(ch.household_id, p_date) then return null; end if;

  select * into occ from occurrences where chore_id = p_chore and date = p_date;
  if found and occ.assignee_set then
    if occ.assignee_id is not null and is_away(occ.assignee_id, p_date) then return null; end if;
    return occ.assignee_id;
  end if;

  if ch.assignee_group is null then
    if ch.default_assignee is not null and is_away(ch.default_assignee, p_date) then return null; end if;
    return ch.default_assignee;
  end if;

  select array_agg(member_id order by position, member_id) into ids
    from group_members where group_id = ch.assignee_group;
  n := coalesce(array_length(ids, 1), 0);
  if n = 0 then return null; end if;

  for d in select g::date from generate_series(ch.start_date, p_date, interval '1 day') g loop
    if chore_matches(ch.recurrence, ch.start_date, ch.end_date, d) then
      k := 0;
      while k < n and is_away(ids[((idx + k) % n) + 1], d) loop k := k + 1; end loop;
      if d = p_date then
        if k = n then return null; end if;
        return ids[((idx + k) % n) + 1];
      end if;
      if k = n then continue; end if;
      p := (idx + k) % n;
      select x.skipped, x.assignee_set, x.assignee_id into o
        from occurrences x where x.chore_id = p_chore and x.date = d;
      if found and (o.skipped or (o.assignee_set and o.assignee_id is distinct from ids[p + 1])) then
        idx := p;
        continue;
      end if;
      idx := p + 1;
    end if;
  end loop;
  return null;
end $$;

revoke all on function public.chore_assignee(uuid, date) from public, anon;
grant execute on function public.chore_assignee(uuid, date) to authenticated, service_role;

do $$
declare t text;
begin
  foreach t in array array['vacations','vacation_members'] loop
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
