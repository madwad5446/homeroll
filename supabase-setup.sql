-- Homeroll: Supabase setup
-- Paste this whole file into Supabase > SQL Editor > New query, then press Run.
-- Safe to run more than once.

create extension if not exists pgcrypto;

-- ---------- Tables ----------

create table if not exists public.households (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 60),
  created_by uuid not null default auth.uid(),
  created_at timestamptz not null default now()
);

create table if not exists public.members (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid,                       -- null = profile without a phone (or unlinked)
  name text not null check (char_length(name) between 1 and 40),
  color text not null default '#2E86AB',
  role text not null default 'member' check (role in ('admin','member')),
  created_at timestamptz not null default now()
);
create unique index if not exists members_household_user_uniq
  on public.members(household_id, user_id) where user_id is not null;

create table if not exists public.invites (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  code text not null unique,
  role text not null default 'member' check (role in ('admin','member')),
  created_by uuid not null,
  created_at timestamptz not null default now(),
  used_at timestamptz,
  used_by uuid
);

create table if not exists public.chores (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  notes text,
  category text,
  recurrence jsonb not null default '{"type":"once"}'::jsonb,
  start_date date not null,
  end_date date,
  default_assignee uuid references public.members(id) on delete set null,
  created_at timestamptz not null default now()
);

-- One row per changed occurrence (assigned, moved, completed, skipped).
create table if not exists public.occurrences (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  chore_id uuid not null references public.chores(id) on delete cascade,
  date date not null,                 -- the originally scheduled date
  moved_to date,                      -- set when an admin moves it to another day
  assignee_id uuid references public.members(id) on delete set null,
  assignee_set boolean not null default false,  -- true = overrides the chore's default assignee
  completed_at timestamptz,
  completed_by uuid references public.members(id) on delete set null,
  skipped boolean not null default false,
  unique (chore_id, date)
);

-- ---------- Table access (row level security below still decides which rows) ----------
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.households, public.members, public.chores, public.occurrences to authenticated;
revoke all on public.invites from anon, authenticated;

-- ---------- Helper functions ----------

create or replace function public.is_member(hid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from members where household_id = hid and user_id = auth.uid());
$$;

create or replace function public.is_admin(hid uuid) returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from members where household_id = hid and user_id = auth.uid() and role = 'admin');
$$;

-- ---------- Row level security ----------

alter table public.households enable row level security;
alter table public.members     enable row level security;
alter table public.invites     enable row level security;
alter table public.chores      enable row level security;
alter table public.occurrences enable row level security;

drop policy if exists hh_select on public.households;
drop policy if exists hh_update on public.households;
drop policy if exists hh_delete on public.households;
create policy hh_select on public.households for select using (is_member(id));
create policy hh_update on public.households for update using (is_admin(id)) with check (is_admin(id));
create policy hh_delete on public.households for delete using (is_admin(id));

drop policy if exists m_select on public.members;
drop policy if exists m_insert on public.members;
drop policy if exists m_update on public.members;
drop policy if exists m_delete on public.members;
create policy m_select on public.members for select using (is_member(household_id));
create policy m_insert on public.members for insert with check (is_admin(household_id) and user_id is null);
create policy m_update on public.members for update using (is_admin(household_id)) with check (is_admin(household_id));
create policy m_delete on public.members for delete using (is_admin(household_id));

-- invites: no direct access; only through the functions below.

drop policy if exists c_select on public.chores;
drop policy if exists c_write on public.chores;
create policy c_select on public.chores for select using (is_member(household_id));
create policy c_write on public.chores for all using (is_admin(household_id)) with check (is_admin(household_id));

drop policy if exists o_select on public.occurrences;
drop policy if exists o_write on public.occurrences;
create policy o_select on public.occurrences for select using (is_member(household_id));
create policy o_write on public.occurrences for all using (is_admin(household_id)) with check (is_admin(household_id));

-- Keep a member from changing their own user link (stops role or account games through updates).
create or replace function public.members_guard() returns trigger
language plpgsql as $$
begin
  if new.household_id <> old.household_id then
    raise exception 'Cannot move a member to another household';
  end if;
  -- an admin may unlink a device (set user_id null) but not attach a different account
  if new.user_id is not null and new.user_id is distinct from old.user_id
     and current_setting('homeroll.allow_link', true) is distinct from 'on' then
    raise exception 'Use a join code to link a device';
  end if;
  return new;
end $$;
drop trigger if exists members_guard_trg on public.members;
create trigger members_guard_trg before update on public.members
  for each row execute function public.members_guard();

-- ---------- RPC functions ----------

create or replace function public.create_household(p_name text, p_member_name text, p_color text)
returns uuid language plpgsql security definer set search_path = public as $$
declare hid uuid;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  insert into households(name, created_by) values (trim(p_name), auth.uid()) returning id into hid;
  insert into members(household_id, user_id, name, color, role)
    values (hid, auth.uid(), trim(p_member_name), coalesce(p_color, '#2E86AB'), 'admin');
  return hid;
end $$;

create or replace function public.create_invite(p_household uuid, p_role text)
returns text language plpgsql security definer set search_path = public as $$
declare c text; tries int := 0;
begin
  if not is_admin(p_household) then raise exception 'Only a Head of Household can make codes'; end if;
  if p_role not in ('admin','member') then raise exception 'Bad role'; end if;
  loop
    c := lpad((floor(random() * 1000000))::int::text, 6, '0');
    begin
      insert into invites(household_id, code, role, created_by) values (p_household, c, p_role, auth.uid());
      return c;
    exception when unique_violation then
      tries := tries + 1;
      if tries > 20 then raise exception 'Could not make a code, try again'; end if;
    end;
  end loop;
end $$;

-- Look at an unused code before joining: household name, role, and profiles nobody has claimed.
create or replace function public.preview_invite(p_code text)
returns json language plpgsql security definer set search_path = public as $$
declare inv invites; hh households; already boolean;
begin
  select * into inv from invites where code = trim(p_code) and used_at is null;
  if not found then raise exception 'That code is not valid or was already used'; end if;
  select * into hh from households where id = inv.household_id;
  select exists(select 1 from members where household_id = hh.id and user_id = auth.uid()) into already;
  return json_build_object(
    'household_id', hh.id,
    'household_name', hh.name,
    'role', inv.role,
    'already_member', already,
    'open_profiles', coalesce((select json_agg(json_build_object('id', m.id, 'name', m.name, 'color', m.color) order by m.name)
                      from members m where m.household_id = hh.id and m.user_id is null), '[]'::json)
  );
end $$;

create or replace function public.redeem_invite(p_code text, p_member_id uuid, p_name text, p_color text)
returns uuid language plpgsql security definer set search_path = public as $$
declare inv invites; mine members;
begin
  if auth.uid() is null then raise exception 'Not signed in'; end if;
  select * into inv from invites where code = trim(p_code) and used_at is null for update;
  if not found then raise exception 'That code is not valid or was already used'; end if;

  perform set_config('homeroll.allow_link', 'on', true);
  select * into mine from members where household_id = inv.household_id and user_id = auth.uid();

  if found then
    -- already in this household: an admin code upgrades them
    if inv.role = 'admin' then update members set role = 'admin' where id = mine.id; end if;
  elsif p_member_id is not null then
    update members set user_id = auth.uid(),
           role = case when inv.role = 'admin' then 'admin' else role end
     where id = p_member_id and household_id = inv.household_id and user_id is null;
    if not found then raise exception 'That profile was already claimed'; end if;
  else
    if coalesce(trim(p_name), '') = '' then raise exception 'Enter your name'; end if;
    insert into members(household_id, user_id, name, color, role)
      values (inv.household_id, auth.uid(), trim(p_name), coalesce(p_color, '#2E86AB'), inv.role);
  end if;

  update invites set used_at = now(), used_by = auth.uid() where id = inv.id;
  return inv.household_id;
end $$;

-- Check off / un-check a chore occurrence. Allowed for admins and for the person assigned.
create or replace function public.set_complete(p_chore uuid, p_date date, p_done boolean)
returns void language plpgsql security definer set search_path = public as $$
declare ch chores; occ occurrences; me members; assignee uuid;
begin
  select * into ch from chores where id = p_chore;
  if not found then raise exception 'Chore not found'; end if;
  select * into me from members where household_id = ch.household_id and user_id = auth.uid();
  if not found then raise exception 'Not in this household'; end if;
  select * into occ from occurrences where chore_id = p_chore and date = p_date;
  assignee := case when occ.id is not null and occ.assignee_set then occ.assignee_id else ch.default_assignee end;
  if me.role <> 'admin' and (assignee is null or assignee <> me.id) then
    raise exception 'Only the person assigned or a Head of Household can check this off';
  end if;
  insert into occurrences(household_id, chore_id, date, completed_at, completed_by)
    values (ch.household_id, p_chore, p_date,
            case when p_done then now() end, case when p_done then me.id end)
  on conflict (chore_id, date) do update
    set completed_at = excluded.completed_at, completed_by = excluded.completed_by;
end $$;

-- Leave a household (an admin cannot leave if they are the last admin).
create or replace function public.leave_household(p_household uuid)
returns void language plpgsql security definer set search_path = public as $$
declare me members;
begin
  select * into me from members where household_id = p_household and user_id = auth.uid();
  if not found then return; end if;
  if me.role = 'admin' and (select count(*) from members where household_id = p_household and role = 'admin') = 1
     and (select count(*) from members where household_id = p_household) > 1 then
    raise exception 'Make someone else a Head of Household before you leave';
  end if;
  if (select count(*) from members where household_id = p_household) = 1 then
    delete from households where id = p_household;
  else
    update members set user_id = null where id = me.id;
  end if;
end $$;

revoke all on function public.create_household(text, text, text) from public, anon;
revoke all on function public.create_invite(uuid, text) from public, anon;
revoke all on function public.preview_invite(text) from public, anon;
revoke all on function public.redeem_invite(text, uuid, text, text) from public, anon;
revoke all on function public.set_complete(uuid, date, boolean) from public, anon;
revoke all on function public.leave_household(uuid) from public, anon;
grant execute on function public.create_household(text, text, text) to authenticated;
grant execute on function public.create_invite(uuid, text) to authenticated;
grant execute on function public.preview_invite(text) to authenticated;
grant execute on function public.redeem_invite(text, uuid, text, text) to authenticated;
grant execute on function public.set_complete(uuid, date, boolean) to authenticated;
grant execute on function public.leave_household(uuid) to authenticated;

-- ---------- Live updates ----------
do $$
declare t text;
begin
  foreach t in array array['households','members','chores','occurrences'] loop
    if not exists (select 1 from pg_publication_tables
                   where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
      execute format('alter publication supabase_realtime add table public.%I', t);
    end if;
  end loop;
end $$;
