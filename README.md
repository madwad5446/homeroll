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
