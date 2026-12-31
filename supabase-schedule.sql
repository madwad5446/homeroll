-- Homeroll: automatic chore reminders. Run after supabase-vacation.sql. Safe to run more than once.
-- In the household's time zone:
--   day     : noon Saturday and Sunday, 4 pm Monday to Friday. Each person gets their unfinished chores.
--   evening : 8:30 pm every day. Each person gets what they still have not done.
--             Heads of Household instead get one list of the whole household's unfinished chores (theirs first).
-- Times are minutes after midnight and must be on the hour or half hour.

create extension if not exists pg_cron;
create extension if not exists pg_net;

alter table public.households add column if not exists timezone text not null default 'America/Chicago';
alter table public.households add column if not exists weekday_min int not null default 960 check (weekday_min between 0 and 1410);
alter table public.households add column if not exists weekend_min int not null default 720 check (weekend_min between 0 and 1410);
alter table public.households add column if not exists evening_min int not null default 1230 check (evening_min between 0 and 1410);

-- One row per household, day and reminder once it went out, so nobody gets the same one twice.
create table if not exists public.digest_log (
  household_id uuid not null references public.households(id) on delete cascade,
  local_date date not null,
  slot text not null default 'day',
  sent_at timestamptz not null default now(),
  primary key (household_id, local_date, slot)
);
alter table public.digest_log enable row level security;
revoke all on public.digest_log from anon, authenticated;
grant all on public.digest_log to service_role;

-- The chores still to do on a day, with whose they are (one-day changes, rotation and vacations included).
create or replace function public.digest_items(p_household uuid, p_date date)
returns table (chore_id uuid, chore_name text, assignee uuid)
language sql stable security definer set search_path = public as $$
  with base as (
    select c.id, c.name, p_date as d
      from chores c
     where c.household_id = p_household
       and chore_matches(c.recurrence, c.start_date, c.end_date, p_date)
       and not exists (select 1 from occurrences o
                        where o.chore_id = c.id and o.date = p_date and (o.skipped or o.moved_to is not null))
    union all
    select c.id, c.name, o.date
      from occurrences o join chores c on c.id = o.chore_id
     where o.household_id = p_household and o.moved_to = p_date and not o.skipped
  )
  select b.id, b.name, chore_assignee(b.id, b.d)
    from base b
   where not household_paused(p_household, p_date)
     and not exists (select 1 from occurrences o
                      where o.chore_id = b.id and o.date = b.d and o.completed_at is not null);
$$;
revoke all on function public.digest_items(uuid, date) from public, anon, authenticated;
grant execute on function public.digest_items(uuid, date) to service_role;

-- A private token so only the scheduler can ask the push function to send the reminders.
insert into public.app_secrets (name, value)
values ('cron', jsonb_build_object('token', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')))
on conflict (name) do nothing;

-- Every half hour, ask the push function to send reminders to any household whose time it is.
select cron.schedule(
  'homeroll-daily-reminders',
  '0,30 * * * *',
  $job$
  select net.http_post(
    url := 'https://vjtgmkhodzknlratxqeh.supabase.co/functions/v1/push',
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-token', (select value->>'token' from public.app_secrets where name = 'cron')),
    body := '{"action":"digest"}'::jsonb,
    timeout_milliseconds := 60000
  );
  $job$
);
