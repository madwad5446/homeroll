-- Homeroll: push notification tables. Run after supabase-setup.sql. Safe to run more than once.

create table if not exists public.push_subscriptions (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households(id) on delete cascade,
  member_id uuid not null references public.members(id) on delete cascade,
  user_id uuid not null default auth.uid(),
  endpoint text not null,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now(),
  unique (member_id, endpoint)
);
alter table public.push_subscriptions enable row level security;

drop policy if exists ps_select on public.push_subscriptions;
drop policy if exists ps_insert on public.push_subscriptions;
drop policy if exists ps_update on public.push_subscriptions;
drop policy if exists ps_delete on public.push_subscriptions;
-- You see your own phones; a Head of Household sees who has notifications on.
create policy ps_select on public.push_subscriptions for select
  using (user_id = auth.uid() or is_admin(household_id));
create policy ps_insert on public.push_subscriptions for insert
  with check (user_id = auth.uid() and exists (
    select 1 from public.members m where m.id = member_id and m.household_id = push_subscriptions.household_id and m.user_id = auth.uid()));
create policy ps_update on public.push_subscriptions for update
  using (user_id = auth.uid())
  with check (user_id = auth.uid() and exists (
    select 1 from public.members m where m.id = member_id and m.household_id = push_subscriptions.household_id and m.user_id = auth.uid()));
create policy ps_delete on public.push_subscriptions for delete
  using (user_id = auth.uid() or is_admin(household_id));
grant select, insert, update, delete on public.push_subscriptions to authenticated;

-- Server-only settings (the push signing keys live here). No app user can read it.
create table if not exists public.app_secrets (
  name text primary key,
  value jsonb not null
);
alter table public.app_secrets enable row level security;
revoke all on public.app_secrets from anon, authenticated;

-- The push server function reads these with the server role.
grant usage on schema public to service_role;
grant all on public.app_secrets, public.households, public.members, public.chores,
  public.occurrences, public.push_subscriptions, public.invites to service_role;

-- When a phone is unlinked from a person, stop sending that person's reminders to the old phone.
create or replace function public.members_push_cleanup() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.user_id is distinct from old.user_id then
    delete from push_subscriptions where member_id = new.id and user_id is distinct from new.user_id;
  end if;
  return new;
end $$;
drop trigger if exists members_push_cleanup_trg on public.members;
create trigger members_push_cleanup_trg after update on public.members
  for each row execute function public.members_push_cleanup();
