// Homeroll push: chore reminders sent by a Head of Household, plus the automatic daily reminders.
// The push signing keys are made on first use and kept in the private app_secrets table.
import { createClient } from "npm:@supabase/supabase-js@2";
import * as webpush from "jsr:@negrel/webpush@0.5.0";

const APP_URL = "https://madwad5446.github.io/homeroll/";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });

// Server key: the legacy service role key, or the new secret key, whichever this project provides.
function serverKey(): string {
  const legacy = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (legacy) return legacy;
  const raw = Deno.env.get("SUPABASE_SECRET_KEYS");
  if (raw) {
    try {
      const o = JSON.parse(raw);
      const v = o && typeof o === "object" ? (o.default ?? Object.values(o)[0]) : null;
      if (typeof v === "string") return v;
    } catch (_) { /* fall through */ }
  }
  throw new Error("No server key available to the function");
}

const db = createClient(Deno.env.get("SUPABASE_URL")!, serverKey(), {
  auth: { persistSession: false, autoRefreshToken: false },
});

let server: webpush.ApplicationServer | null = null;
let publicKey = "";

async function setup() {
  if (server) return;
  const { data, error } = await db.from("app_secrets").select("value").eq("name", "vapid").maybeSingle();
  if (error) throw error;
  let exported = data?.value;
  if (!exported) {
    const fresh = await webpush.generateVapidKeys({ extractable: true });
    exported = await webpush.exportVapidKeys(fresh);
    const ins = await db.from("app_secrets").insert({ name: "vapid", value: exported });
    if (ins.error) {
      // another request made the keys at the same moment; use theirs
      const again = await db.from("app_secrets").select("value").eq("name", "vapid").single();
      if (again.error) throw again.error;
      exported = again.data.value;
    }
  }
  const keys = await webpush.importVapidKeys(exported, { extractable: true });
  publicKey = await webpush.exportApplicationServerKey(keys);
  server = await webpush.ApplicationServer.new({ contactInformation: APP_URL, vapidKeys: keys });
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
function fmt(s: string) {
  const [y, m, d] = s.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return `${DAYS[t.getUTCDay()]}, ${MONTHS[m - 1]} ${d}`;
}

// Send one message to a list of phones. Phones that are gone are removed. Returns how many got it.
async function pushAll(subs: any[], payload: string): Promise<number> {
  let sent = 0;
  for (const s of subs) {
    try {
      await server!.subscribe({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } } as any)
        .pushTextMessage(payload, { ttl: 86400, urgency: webpush.Urgency.High } as any);
      sent++;
    } catch (e) {
      if (e instanceof webpush.PushMessageError && e.isGone()) {
        await db.from("push_subscriptions").delete().eq("id", s.id);
      } else {
        console.error("push failed", String(e));
      }
    }
  }
  return sent;
}

// Local date, minutes after midnight and weekday in a time zone.
function localNow(tz: string) {
  const parts: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat("en-US", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short",
  }).formatToParts(new Date())) parts[p.type] = p.value;
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    minutes: (parseInt(parts.hour, 10) % 24) * 60 + parseInt(parts.minute, 10),
    weekend: parts.weekday === "Sat" || parts.weekday === "Sun",
  };
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Automatic reminders, called every half hour by the scheduler (pg_cron) with the private cron token.
//  day     (noon weekends, 4 pm weekdays): each person gets their unfinished chores for today.
//  evening (8:30 pm every day): each person gets what they still have not done; Heads of Household
//          instead get one list of the whole household's unfinished chores, their own first.
async function digest(req: Request, body: any) {
  const { data: tokRow } = await db.from("app_secrets").select("value").eq("name", "cron").maybeSingle();
  const want = tokRow?.value?.token;
  if (!want || req.headers.get("x-cron-token") !== want) return json({ error: "Not allowed" }, 401);
  await setup();
  const { data: households, error } = await db.from("households")
    .select("id,timezone,weekday_min,weekend_min,evening_min");
  if (error) throw error;
  const results = [];
  for (const h of households || []) {
    const now = localNow(h.timezone || "America/Chicago");
    const forced = body.force_household === h.id;
    let slot: string | null = null;
    if (forced) slot = body.force_slot === "day" ? "day" : "evening";
    else {
      const half = now.minutes - (now.minutes % 30);
      if (half === (now.weekend ? h.weekend_min : h.weekday_min)) slot = "day";
      else if (half === h.evening_min) slot = "evening";
    }
    if (!slot) continue;
    if (!forced) {
      const ins = await db.from("digest_log").insert({ household_id: h.id, local_date: now.date, slot });
      if (ins.error) continue; // already sent
    }
    const { data: items, error: ie } = await db.rpc("digest_items", { p_household: h.id, p_date: now.date });
    if (ie) { console.error("digest items", ie); continue; }
    const list = (items || []) as { chore_name: string; assignee: string | null }[];
    const { data: members } = await db.from("members").select("id,name,role").eq("household_id", h.id);
    const nameOf = new Map((members || []).map((m: any) => [m.id, m.name]));
    const admins = new Set((members || []).filter((m: any) => m.role === "admin").map((m: any) => m.id));

    const byPerson = new Map<string, string[]>();
    for (const it of list) {
      if (!it.assignee) continue;
      if (!byPerson.has(it.assignee)) byPerson.set(it.assignee, []);
      byPerson.get(it.assignee)!.push(it.chore_name);
    }

    let sent = 0;
    // Each person's own list (in the evening, Heads of Household get the household list instead).
    for (const [memberId, names] of byPerson) {
      if (slot === "evening" && admins.has(memberId)) continue;
      const { data: subs } = await db.from("push_subscriptions").select("*").eq("member_id", memberId);
      if (!subs || !subs.length) continue;
      names.sort((a, b) => a.localeCompare(b));
      sent += await pushAll(subs, JSON.stringify({
        title: slot === "evening" ? `Still to do today: ${plural(names.length, "chore")}` : `${plural(names.length, "chore")} left today`,
        body: names.join(", "),
        url: APP_URL,
        tag: `${slot}|${now.date}`,
      }));
    }

    // 8:30 pm household list for Heads of Household.
    if (slot === "evening" && list.length) {
      for (const adminId of admins) {
        const { data: subs } = await db.from("push_subscriptions").select("*").eq("member_id", adminId);
        if (!subs || !subs.length) continue;
        const groups = new Map<string, string[]>();
        const label = (id: string | null) => !id ? "Nobody" : id === adminId ? "You" : (nameOf.get(id) || "Someone");
        for (const it of list) {
          const k = label(it.assignee);
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k)!.push(it.chore_name);
        }
        const order = [...groups.keys()].sort((a, b) =>
          (a === "You" ? -1 : b === "You" ? 1 : a === "Nobody" ? 1 : b === "Nobody" ? -1 : a.localeCompare(b)));
        sent += await pushAll(subs, JSON.stringify({
          title: `Household: ${plural(list.length, "chore")} not done`,
          body: order.map(k => `${k}: ${groups.get(k)!.sort((a, b) => a.localeCompare(b)).join(", ")}`).join(" · "),
          url: APP_URL,
          tag: `household|${now.date}`,
        }));
      }
    }
    results.push({ household: h.id, date: now.date, slot, chores: list.length, people: byPerson.size, sent });
  }
  return json({ ok: true, results });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const body = await req.json().catch(() => ({}));
    if (body.action === "digest") return await digest(req, body);

    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u, error: ue } = await db.auth.getUser(token);
    if (ue || !u?.user) return json({ error: "Not signed in" }, 401);
    const uid = u.user.id;
    await setup();

    if (body.action === "publicKey") return json({ publicKey });
    if (body.action !== "send") return json({ error: "Unknown action" }, 400);

    const choreId = String(body.chore_id || "");
    const date = String(body.date || "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: "Bad date" }, 400);
    const note = String(body.note || "").trim().slice(0, 140);

    const { data: chore } = await db.from("chores").select("*").eq("id", choreId).maybeSingle();
    if (!chore) return json({ error: "Chore not found" }, 404);
    const { data: me } = await db.from("members").select("*")
      .eq("household_id", chore.household_id).eq("user_id", uid).maybeSingle();
    if (!me || me.role !== "admin") return json({ error: "Only a Head of Household can send reminders" }, 403);

    const { data: occ } = await db.from("occurrences").select("*")
      .eq("chore_id", choreId).eq("date", date).maybeSingle();
    // Who it belongs to that day: a one-day reassignment, the rotation group's turn, or the usual person.
    const { data: assigneeId, error: ae } = await db.rpc("chore_assignee", { p_chore: choreId, p_date: date });
    if (ae) throw ae;
    if (!assigneeId) return json({ error: "Nobody is assigned to this chore" }, 400);
    const { data: who } = await db.from("members").select("name").eq("id", assigneeId).maybeSingle();
    const { data: subs } = await db.from("push_subscriptions").select("*").eq("member_id", assigneeId);
    if (!subs || !subs.length) return json({ sent: 0, name: who?.name });

    const day = (occ && occ.moved_to) || date;
    const payload = JSON.stringify({
      title: `${chore.name} · ${fmt(day)}`,
      body: note ? `${me.name}: ${note}` : `Reminder from ${me.name}`,
      url: APP_URL,
      tag: `${choreId}|${date}`,
    });

    const sent = await pushAll(subs, payload);
    return json({ sent, name: who?.name });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
