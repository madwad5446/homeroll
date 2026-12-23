// Homeroll push: sends a chore reminder to the phones of the person assigned.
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u, error: ue } = await db.auth.getUser(token);
    if (ue || !u?.user) return json({ error: "Not signed in" }, 401);
    const uid = u.user.id;
    const body = await req.json().catch(() => ({}));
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
    return json({ sent, name: who?.name });
  } catch (e) {
    console.error(e);
    return json({ error: String((e as Error)?.message || e) }, 500);
  }
});
