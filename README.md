# Homeroll

A shared household chore calendar. Install it from the browser to your home screen (it's a PWA). Data lives in Supabase, so everyone in the household sees the same chores.

## Setup

1. In Supabase, open **SQL Editor → New query**, paste in `supabase-setup.sql` and press **Run**.
2. In Supabase, check that **Authentication → Sign In / Providers → Allow anonymous sign-ins** is on.
3. Turn on GitHub Pages: **Settings → Pages → Deploy from a branch → main / (root)**.

## Push reminders

- **Setup:** run `supabase-push.sql`, then deploy `supabase/functions/push/index.ts` as an Edge Function named `push`, with JWT verification off. The function checks who is signing in itself. The push signing keys are made on first use and kept in the private `app_secrets` table.
- **Turning on notifications:** each person goes to **More → Notifications → Turn on notifications**. On iPhone this only works after adding Homeroll to the Home Screen (iOS 16.4 or later).
- **Sending a reminder:** a HoH taps a chore on the calendar, adds an optional note, and taps **Send reminder**. It goes to every phone the assigned person has turned notifications on for.

## Automatic reminders

- **Setup:** run `supabase-vacation.sql` and then `supabase-schedule.sql`, and redeploy the `push` function.
- **Daytime:** at noon on Saturday and Sunday and 4 pm Monday to Friday, each person gets their unfinished chores for the day.
- **8:30 pm every day:** each person gets what they still haven't done. Heads of Household instead get one list of the whole household's unfinished chores, with their own first. People with nothing left get nothing.
- **How it runs:** a `pg_cron` job calls the `push` function every half hour with a private token kept in `app_secrets`. The times are in `households` (`weekday_min`, `weekend_min`, `evening_min`, in minutes after midnight, on the hour or half hour) and `timezone`. `digest_log` makes sure each reminder goes out only once a day.

## Vacation mode

- **Who controls it:** Heads of Household schedule vacations from the Family tab. A vacation pauses chores from the day you leave until the day you're back.
- **Everyone:** every chore is paused, nothing shows as missed, and no reminders are sent.
- **Some people:** pick just the people who are away.
  - In a rotation, an away person's turn goes to the next person home.
  - Chores that are only theirs stay on the calendar with nobody assigned, so a HoH can hand them off.
- **Keeping things in step:** the rules are in both `app.js` (`assigneeInfo`, `rotationTurns`) and the database (`chore_assignee` in `supabase-vacation.sql`).

## Rotation groups

- **Setup:** run `supabase-groups.sql`.
- **Making a group:** a HoH creates a group in the Family tab (for example "Kids") and taps people in the order they take turns.
- **Using it:** in a chore's **Usually done by**, pick the ↻ group. Each time the chore comes up, it goes to the next person.
- **Reassigning a day:** if a HoH gives one day to someone else, or removes that day, the person it skipped takes the next turn. **Back to rotation** undoes a one-day change.
- **Keeping things in step:** the turn logic is in both `app.js` (`rotationTurns`) and the database (`chore_assignee`), so check-offs and reminders always agree with the calendar.

## How it works

- **Starting a household:** whoever starts one becomes its Head of Household (HoH).
- **Invites:** from the Family tab, a HoH can make a single-use QR code or 6-digit PIN. One kind adds a member; the other adds or upgrades someone to HoH.
- **Joining:** people join with a code and pick their name. No password. The phone remembers them.
- **Chores:** a chore can happen once, every X days, weeks or months, or on set days of the week (optionally every N weeks).
- **Calendar changes:** assigning, moving or removing a chore from the calendar changes that one day only. Editing a chore from the Chores tab changes every day it repeats.
- **Missed chores:** these stay on their day, marked as missed. A HoH can move one to a different day.

## Files

- `index.html`: page and styles
- `app.js`: the app
- `recur.js`: date and repeat rules
- `sw.js`: offline cache
- `manifest.webmanifest`: install settings
- `icons/`: app icons
- `supabase-setup.sql`: database tables, security rules and functions
