// Homeroll app
const SUPABASE_URL = 'https://vjtgmkhodzknlratxqeh.supabase.co';
const SUPABASE_KEY = 'sb_publishable_VAlzjIziwFSaCkABAnp-1w_Y2hrTKas';
const APP_URL = location.origin + location.pathname.replace(/index\.html$/, '');
const PALETTE = ['#2E86AB', '#E76F51', '#2A9D8F', '#9B5DE5', '#F4A261', '#E63973', '#3A86FF', '#6A994E', '#6D597A', '#B08968'];
const DL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MN = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const R = window.Recur;

const sb = supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, storageKey: 'homeroll-auth' }
});

const S = {
  uid: null, memberships: [], hid: null, household: null, me: null,
  members: [], chores: [], occ: [], idx: {},
  week: null, mine: false, tab: 'cal', channel: null,
  form: null, pickColor: null, join: null, sheetKey: null,
  pushMembers: new Set(),
  groups: [], groupMembers: [], overrides: [], rotCache: {},
  vacations: [], vacationMembers: [], awayCache: {}
};

// ---------- small helpers ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const today = () => R.ymd(new Date());
const isAdmin = () => !!(S.me && S.me.role === 'admin');
const memberById = id => S.members.find(m => m.id === id);
const initial = n => esc((n || '?').trim().charAt(0).toUpperCase());
const clampInt = (v, lo = 1, hi = 365) => Math.min(hi, Math.max(lo, parseInt(v, 10) || 1));
const store = (k, v) => { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v); } catch (e) { } };
const load = k => { try { return localStorage.getItem(k); } catch (e) { return null; } };
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = () => window.navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
function errMsg(e) { return (e && (e.message || e.error_description || e.details)) || String(e); }
function toast(msg, bad) {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'show' + (bad ? ' bad' : '');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.className = ''; }, 3000);
}
function fmtShort(s) { const [, m, d] = s.split('-').map(Number); return MN[m - 1] + ' ' + d; }
function fmtLong(s) { return DL[R.dow(s)] + ', ' + fmtShort(s); }
function weekLabel(ws) {
  const we = R.addDays(ws, 6);
  const [, m1, d1] = ws.split('-').map(Number);
  const [, m2, d2] = we.split('-').map(Number);
  return m1 === m2 ? MN[m1 - 1] + ' ' + d1 + ' – ' + d2 : MN[m1 - 1] + ' ' + d1 + ' – ' + MN[m2 - 1] + ' ' + d2;
}
function nextColor() { const used = new Set(S.members.map(m => m.color)); return PALETTE.find(c => !used.has(c)) || PALETTE[0]; }
function palette(sel) {
  return '<div class="palette">' + PALETTE.map(c =>
    `<button type="button" class="sw ${c === sel ? 'on' : ''}" style="background:${c}" data-act="color" data-c="${c}" aria-label="Color"></button>`).join('') + '</div>';
}

// ---------- sheets ----------
function openSheet(html, key) {
  S.sheetKey = key || null;
  $('#sheet-root').innerHTML = `<div class="scrim" data-act="close"></div><div class="sheet" role="dialog">${html}</div>`;
  document.body.classList.add('sheet-open');
}
function closeSheet() {
  S.sheetKey = null;
  $('#sheet-root').innerHTML = '';
  document.body.classList.remove('sheet-open');
}

// ---------- data ----------
async function loadMemberships() {
  const { data, error } = await sb.from('members')
    .select('id,role,name,color,household_id,households(id,name)')
    .eq('user_id', S.uid);
  if (error) throw error;
  S.memberships = (data || []).filter(m => m.households)
    .sort((a, b) => a.households.name.localeCompare(b.households.name));
}

async function loadHousehold() {
  const hid = S.hid;
  const ws = S.week, we = R.addDays(ws, 6);
  const [h, m, c, o, p, ...rest] = await Promise.all([
    sb.from('households').select('*').eq('id', hid).maybeSingle(),
    sb.from('members').select('*').eq('household_id', hid).order('created_at'),
    sb.from('chores').select('*').eq('household_id', hid).order('name'),
    sb.from('occurrences').select('*').eq('household_id', hid)
      .or(`and(date.gte.${ws},date.lte.${we}),and(moved_to.gte.${ws},moved_to.lte.${we})`),
    sb.from('push_subscriptions').select('member_id').eq('household_id', hid),
    sb.from('groups').select('*').eq('household_id', hid).order('name'),
    sb.from('group_members').select('*').eq('household_id', hid).order('position'),
    sb.from('occurrences').select('chore_id,date,assignee_set,assignee_id,skipped').eq('household_id', hid)
      .lte('date', we).or('assignee_set.eq.true,skipped.eq.true'),
    sb.from('vacations').select('*').eq('household_id', hid).order('start_date'),
    sb.from('vacation_members').select('*').eq('household_id', hid)
  ]);
  const [g, gm, ov, vac, vm] = rest;
  S.pushMembers = new Set(p.error ? [] : (p.data || []).map(x => x.member_id));
  for (const r of [h, m, c, o]) if (r.error) throw r.error;
  if (hid !== S.hid) return; // switched while loading
  S.household = h.data;
  S.members = m.data || [];
  S.chores = c.data || [];
  S.occ = o.data || [];
  S.groups = g.error ? [] : (g.data || []);
  S.groupMembers = gm.error ? [] : (gm.data || []);
  S.overrides = ov.error ? [] : (ov.data || []);
  S.rotCache = {};
  S.vacations = vac.error ? [] : (vac.data || []);
  S.vacationMembers = vm.error ? [] : (vm.data || []);
  S.awayCache = {};
  S.me = S.members.find(x => x.user_id === S.uid) || null;
}

async function openHousehold(hid) {
  S.hid = hid;
  store('hr-hid', hid);
  if (!S.week) S.week = R.weekStart(today());
  await loadHousehold();
  if (!S.me || !S.household) { await lostHousehold(); return; }
  subscribe();
  S.tab = 'cal';
  renderMain();
  scrollToToday();
  syncPush();
}

// Open on today: scroll the calendar so today's chores sit right under the header.
function scrollToToday() {
  requestAnimationFrame(() => {
    const el = document.querySelector('.day.today');
    if (!el) return;
    const head = document.querySelector('.top');
    const top = el.getBoundingClientRect().top + window.scrollY - (head ? head.offsetHeight : 0) - 8;
    window.scrollTo({ top: Math.max(0, top), behavior: 'auto' });
  });
}
// Coming back to the app after a while (or on a new day) also goes to this week and today.
async function backToToday() {
  S.week = R.weekStart(today());
  S.tab = 'cal';
  closeSheet();
  await loadHousehold();
  if (!S.me || !S.household) { await lostHousehold(); return; }
  renderMain();
  scrollToToday();
}

// ---------- push notifications ----------
const pushSupported = () => 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
const pushOnHere = () => pushSupported() && Notification.permission === 'granted' && load('hr-push') === '1';
function b64ToBytes(s) {
  s = s.replace(/-/g, '+').replace(/_/g, '/');
  s += '='.repeat((4 - s.length % 4) % 4);
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}
async function fnError(error) {
  try { const b = await error.context.json(); if (b && b.error) return new Error(b.error); } catch (e) { }
  return error;
}
async function vapidKey() {
  const k = load('hr-vapid');
  if (k) return k;
  const { data, error } = await sb.functions.invoke('push', { body: { action: 'publicKey' } });
  if (error) throw await fnError(error);
  store('hr-vapid', data.publicKey);
  return data.publicKey;
}
// Save this phone's push address for every household you are in.
async function savePushSub(sub) {
  const j = sub.toJSON();
  const rows = S.memberships.map(m => ({ household_id: m.household_id, member_id: m.id, endpoint: j.endpoint, p256dh: j.keys.p256dh, auth: j.keys.auth }));
  if (!rows.length) return;
  const { error } = await sb.from('push_subscriptions').upsert(rows, { onConflict: 'member_id,endpoint' });
  if (error) throw error;
}
async function syncPush() {
  if (!pushOnHere()) return;
  try {
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(await vapidKey()) });
    await savePushSub(sub);
  } catch (e) { console.warn('push sync', e); }
}
async function enablePush() {
  if (isIOS() && !isStandalone()) return toast('Add Homeroll to your Home Screen first, then turn on notifications from there', true);
  if (!pushSupported()) return toast('This browser cannot get notifications', true);
  const perm = await Notification.requestPermission();
  if (perm !== 'granted') return toast('Notifications are blocked. Allow them for Homeroll in your phone settings.', true);
  const reg = await navigator.serviceWorker.ready;
  let sub = await reg.pushManager.getSubscription();
  if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(await vapidKey()) });
  await savePushSub(sub);
  store('hr-push', '1');
  await loadHousehold();
  renderMain();
  toast('Notifications are on for this phone');
}
async function disablePush() {
  store('hr-push', null);
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) {
      await sb.from('push_subscriptions').delete().eq('endpoint', sub.endpoint).eq('user_id', S.uid);
      await sub.unsubscribe();
    }
  } catch (e) { console.warn(e); }
  await loadHousehold();
  renderMain();
  toast('Notifications are off for this phone');
}
function pushCardHtml() {
  let body;
  if (pushOnHere()) {
    body = '<p>On for this phone. You get your unfinished chores at noon on weekends and 4 pm on weekdays, and again at 8:30 pm if any are still not done. Heads of Household get the whole household&#39;s list at 8:30 pm. Plus any reminder a Head of Household sends you.</p><button class="btn" data-act="pushoff">Turn off</button>';
  } else if (isIOS() && !isStandalone()) {
    body = '<p>On iPhone, add Homeroll to your Home Screen first (Share, then Add to Home Screen). Then open it from there and turn notifications on.</p>';
  } else if (!pushSupported()) {
    body = '<p>This browser cannot get notifications.</p>';
  } else {
    body = '<p>Get your unfinished chores at noon on weekends, 4 pm on weekdays and 8:30 pm, plus reminders a Head of Household sends you.</p><button class="btn primary" data-act="pushon">Turn on notifications</button>';
  }
  return `<div class="card"><h2>Notifications</h2>${body}</div>`;
}

async function lostHousehold() {
  if (S.channel) { sb.removeChannel(S.channel); S.channel = null; }
  S.hid = null; S.me = null;
  await loadMemberships();
  closeSheet();
  if (S.memberships.length) { toast('You are no longer in that household'); await openHousehold(S.memberships[0].household_id); }
  else renderWelcome();
}

function subscribe() {
  if (S.channel) { sb.removeChannel(S.channel); S.channel = null; }
  const hid = S.hid;
  const ch = sb.channel('hh-' + hid);
  ['members', 'chores', 'occurrences', 'groups', 'group_members', 'vacations', 'vacation_members'].forEach(t =>
    ch.on('postgres_changes', { event: '*', schema: 'public', table: t, filter: `household_id=eq.${hid}` }, queueRefresh));
  ch.on('postgres_changes', { event: '*', schema: 'public', table: 'households', filter: `id=eq.${hid}` }, queueRefresh);
  ch.subscribe();
  S.channel = ch;
}

let refreshTimer;
function queueRefresh() { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 350); }
async function refresh() {
  if (!S.hid) return;
  try {
    await loadHousehold();
    if (!S.me || !S.household) { await lostHousehold(); return; }
    renderMain();
    if (S.sheetKey && S.sheetKey.startsWith('occ:')) {
      const k = S.sheetKey.slice(4);
      if (S.idx[k]) openOccSheet(k); else closeSheet();
    }
  } catch (e) { console.warn(e); }
}

// ---------- rotation groups ----------
const groupById = id => S.groups.find(g => g.id === id);
function groupOrder(gid) {
  return S.groupMembers.filter(x => x.group_id === gid)
    .sort((a, b) => (a.position - b.position) || (a.member_id < b.member_id ? -1 : 1))
    .map(x => x.member_id);
}
function groupNames(gid) { return groupOrder(gid).map(id => (memberById(id) || {}).name).filter(Boolean); }
// ---------- vacations ----------
// A vacation runs from start_date up to (not including) end_date, the day people are back.
const vacationsOn = d => S.vacations.filter(v => d >= v.start_date && d < v.end_date);
const hhPaused = d => vacationsOn(d).some(v => v.everyone);
function awaySet(d) {
  if (S.awayCache[d]) return S.awayCache[d];
  const s = new Set();
  for (const v of vacationsOn(d)) {
    if (v.everyone) S.members.forEach(m => s.add(m.id));
    else S.vacationMembers.filter(x => x.vacation_id === v.id).forEach(x => s.add(x.member_id));
  }
  S.awayCache[d] = s;
  return s;
}

// Whose turn it is on each day a group chore comes up, through `upTo` (null: whole group away).
// Turns go in order. People who are away are skipped to the next person home. A day given to
// someone else (or removed) does not use up the skipped person's turn.
// Must match chore_assignee() in supabase-vacation.sql.
function rotationTurns(c, upTo) {
  const cached = S.rotCache[c.id];
  if (cached && cached.upTo >= upTo) return cached.turns;
  const ids = groupOrder(c.assignee_group);
  const n = ids.length;
  const turns = {};
  if (n) {
    const ov = new Map(S.overrides.filter(o => o.chore_id === c.id).map(o => [o.date, o]));
    let idx = 0;
    for (let d = c.start_date; d <= upTo; d = R.addDays(d, 1)) {
      if (!R.matches(c, d)) continue;
      const away = awaySet(d);
      let k = 0;
      while (k < n && away.has(ids[(idx + k) % n])) k++;
      if (k === n) { turns[d] = null; continue; }
      const p = (idx + k) % n;
      turns[d] = ids[p];
      const o = ov.get(d);
      if (o && (o.skipped || (o.assignee_set && o.assignee_id !== ids[p]))) { idx = p; continue; }
      idx = p + 1;
    }
  }
  S.rotCache[c.id] = { upTo, turns };
  return turns;
}
// Who a chore belongs to on a day: { id, away (the person away), groupAway }.
function assigneeInfo(c, date, o) {
  if (hhPaused(date)) return { id: null };
  const away = awaySet(date);
  if (o && o.assignee_set) {
    return o.assignee_id && away.has(o.assignee_id) ? { id: null, away: o.assignee_id } : { id: o.assignee_id };
  }
  if (!c.assignee_group) {
    return c.default_assignee && away.has(c.default_assignee) ? { id: null, away: c.default_assignee } : { id: c.default_assignee };
  }
  const we = R.addDays(S.week, 6);
  const t = rotationTurns(c, we > date ? we : date)[date];
  return t ? { id: t } : { id: null, groupAway: t === null };
}

// ---------- week items ----------
function weekItems() {
  const ws = S.week;
  const dates = [...Array(7)].map((_, i) => R.addDays(ws, i));
  const we = dates[6];
  const occMap = new Map(S.occ.map(o => [o.chore_id + '|' + o.date, o]));
  const choreMap = new Map(S.chores.map(c => [c.id, c]));
  const items = [];
  const mk = (c, date, show, o) => {
    const info = assigneeInfo(c, date, o);
    return {
    key: c.id + '|' + date, chore: c, date, show, o,
    assignee: info.id, awayId: info.away || null, groupAway: !!info.groupAway,
    paused: hhPaused(show),
    rotating: !!c.assignee_group && !(o && o.assignee_set),
    done: !!(o && o.completed_at),
    moved: !!(o && o.moved_to && o.moved_to !== o.date)
    };
  };
  for (const c of S.chores) {
    for (const d of dates) {
      if (!R.matches(c, d)) continue;
      const o = occMap.get(c.id + '|' + d);
      if (o && (o.skipped || o.moved_to)) continue;
      items.push(mk(c, d, d, o));
    }
  }
  for (const o of S.occ) {
    if (!o.moved_to || o.skipped || o.moved_to < ws || o.moved_to > we) continue;
    const c = choreMap.get(o.chore_id);
    if (c) items.push(mk(c, o.date, o.moved_to, o));
  }
  S.idx = {};
  items.forEach(it => { S.idx[it.key] = it; });
  return { dates, items };
}
const canCheck = it => isAdmin() || (S.me && it.assignee === S.me.id);

// ---------- rendering ----------
function renderMain() {
  if (!S.me) return;
  const view = S.tab === 'chores' && isAdmin() ? choresView()
    : S.tab === 'family' ? familyView()
    : S.tab === 'more' ? moreView()
    : calView();
  if (S.tab === 'chores' && !isAdmin()) S.tab = 'cal';
  $('#app').innerHTML = `
    <header class="top">
      <button class="hh" data-act="tab" data-tab="more">
        <span class="hh-name">${esc(S.household.name)}</span>
        ${S.memberships.length > 1 ? '<span class="caret">▾</span>' : ''}
      </button>
      <span class="me" style="background:${esc(S.me.color)}" title="${esc(S.me.name)}">${initial(S.me.name)}</span>
    </header>
    <main id="view" class="view-${S.tab}">${view}</main>
    <nav class="tabs">
      ${tabBtn('cal', 'Calendar', icoCal)}
      ${isAdmin() ? tabBtn('chores', 'Chores', icoList) : ''}
      ${tabBtn('family', 'Family', icoPeople)}
      ${tabBtn('more', 'More', icoMore)}
    </nav>`;
}
const icoCal = '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/></svg>';
const icoList = '<svg viewBox="0 0 24 24"><path d="M9 6h11M9 12h11M9 18h11"/><path d="M4 6l1 1 2-2M4 12l1 1 2-2M4 18l1 1 2-2"/></svg>';
const icoPeople = '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.5"/><path d="M2.5 20c.8-3.6 3.4-5.5 6.5-5.5s5.7 1.9 6.5 5.5"/><circle cx="17" cy="9" r="2.6"/><path d="M16.5 14.6c2.6.1 4.4 1.7 5 4.4"/></svg>';
const icoMore = '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';
function tabBtn(t, label, ico) {
  return `<button class="tab ${S.tab === t ? 'on' : ''}" data-act="tab" data-tab="${t}">${ico}<span>${label}</span></button>`;
}

function calView() {
  const { dates, items } = weekItems();
  const t = today();
  const days = dates.map(d => {
    const vacs = vacationsOn(d);
    const paused = vacs.find(v => v.everyone);
    let list = paused ? [] : items.filter(it => it.show === d);
    if (S.mine) list = list.filter(it => it.assignee === S.me.id);
    list.sort((a, b) => (a.done - b.done) || a.chore.name.localeCompare(b.chore.name));
    const chips = list.map(it => chipHtml(it, t)).join('');
    return `
      <section class="day ${d === t ? 'today' : ''} ${d < t ? 'past' : ''}">
        <div class="dhead">
          <div><span class="dname">${DL[R.dow(d)]}</span><span class="ddate">${fmtShort(d)}</span>${d === t ? '<span class="badge">Today</span>' : ''}</div>
          ${isAdmin() ? `<button class="add" data-act="addchore" data-date="${d}" aria-label="Add chore">+</button>` : ''}
        </div>
        ${vacationBanner(d, vacs)}
        ${paused ? '' : chips || `<div class="empty">${S.mine ? 'Nothing for you' : 'No chores'}</div>`}
      </section>`;
  }).join('');
  const thisWeek = S.week === R.weekStart(t);
  return `
    <div class="weekbar">
      <button class="nav" data-act="prev" aria-label="Previous week">‹</button>
      <div class="wk">
        <div class="wk-range">${weekLabel(S.week)}</div>
        ${thisWeek ? '<div class="wk-sub">This week</div>' : '<button class="link" data-act="thisweek">Back to this week</button>'}
      </div>
      <button class="nav" data-act="next" aria-label="Next week">›</button>
    </div>
    <div class="seg">
      <button class="${S.mine ? '' : 'on'}" data-act="mine" data-v="0">Everyone</button>
      <button class="${S.mine ? 'on' : ''}" data-act="mine" data-v="1">My chores</button>
    </div>
    <div class="days" id="days">${days}</div>
    ${!S.chores.length && isAdmin() ? '<p class="hint">Tap <b>+</b> on any day, or open the <b>Chores</b> tab, to add your first chore.</p>' : ''}`;
}

function vacationBanner(d, vacs) {
  if (!vacs.length) return '';
  const whole = vacs.find(v => v.everyone);
  if (whole) return `<div class="vac">🏖 ${esc(whole.name || 'Vacation')} · chores paused</div>`;
  const names = [...awaySet(d)].map(id => (memberById(id) || {}).name).filter(Boolean);
  return names.length ? `<div class="vac sm">🏖 Away: ${names.map(esc).join(', ')}</div>` : '';
}

function chipHtml(it, t) {
  const a = memberById(it.assignee);
  const missed = !it.done && it.show < t;
  const color = a ? a.color : '#B8B2A7';
  const meta = [(a ? esc(a.name) : 'Unassigned') + (it.rotating ? ' ↻' : '')];
  if (it.awayId) meta.push(esc((memberById(it.awayId) || {}).name || 'Someone') + ' away');
  else if (it.groupAway) meta.push('everyone away');
  if (it.chore.category) meta.push(esc(it.chore.category));
  if (it.moved) meta.push('moved');
  return `
    <div class="chip ${it.done ? 'done' : ''} ${missed ? 'missed' : ''}" style="--c:${esc(color)}" data-act="occ" data-key="${it.key}">
      <button class="check ${canCheck(it) ? '' : 'locked'}" data-act="toggle" data-key="${it.key}" aria-label="${it.done ? 'Mark not done' : 'Mark done'}">
        <svg viewBox="0 0 24 24"><path d="M5 12.5l4.2 4.2L19 7"/></svg>
      </button>
      <div class="cbody">
        <div class="cname">${esc(it.chore.name)}</div>
        <div class="cmeta">${meta.join(' · ')}${missed ? ' · <b>missed</b>' : ''}</div>
      </div>
    </div>`;
}

function choresView() {
  const rows = S.chores.map(c => {
    const a = c.assignee_group ? null : memberById(c.default_assignee);
    const grp = c.assignee_group ? groupById(c.assignee_group) : null;
    return `
      <button class="li" data-act="editchore" data-id="${c.id}">
        <span class="bar" style="background:${grp ? 'var(--teal2)' : a ? esc(a.color) : '#B8B2A7'}"></span>
        <span class="li-main">
          <span class="li-title">${esc(c.name)}</span>
          <span class="li-sub">${esc(R.label(c.recurrence))}${c.recurrence && c.recurrence.type === 'once' ? ' · ' + fmtShort(c.start_date) : ''} · ${grp ? '↻ ' + esc(grp.name) : a ? esc(a.name) : 'Unassigned'}${c.category ? ' · ' + esc(c.category) : ''}</span>
        </span>
        <span class="chev">›</span>
      </button>`;
  }).join('');
  return `
    <div class="pagehead"><h1>Chores</h1><button class="btn primary sm" data-act="addchore">+ New chore</button></div>
    ${rows ? `<div class="list">${rows}</div>` : '<p class="hint">No chores yet. Add one and it shows up on the calendar on every day it repeats.</p>'}`;
}

function familyView() {
  const admin = isAdmin();
  const rows = S.members.map(m => `
    <button class="li" data-act="member" data-id="${m.id}">
      <span class="av" style="background:${esc(m.color)}">${initial(m.name)}</span>
      <span class="li-main">
        <span class="li-title">${esc(m.name)}${m.id === S.me.id ? ' <span class="you">you</span>' : ''}</span>
        <span class="li-sub">${m.role === 'admin' ? 'Head of Household' : 'Member'} · ${!m.user_id ? 'No phone linked' : admin ? (S.pushMembers.has(m.id) ? 'Notifications on' : 'Notifications off') : 'Uses the app'}</span>
      </span>
      ${admin ? '<span class="chev">›</span>' : ''}
    </button>`).join('');
  return `
    <div class="pagehead"><h1>Family</h1></div>
    ${admin ? `
      <div class="card">
        <h2>Invite someone</h2>
        <p>They scan the QR code with their phone camera or type the PIN into Homeroll. Each code works one time.</p>
        <div class="btnrow">
          <button class="btn primary" data-act="invite" data-role="member">Invite a family member</button>
          <button class="btn" data-act="invite" data-role="admin">Add a Head of Household</button>
        </div>
      </div>` : ''}
    <div class="list">${rows}</div>
    ${admin ? '<button class="btn ghost full" data-act="addmember">+ Add someone without a phone</button>' : ''}
    ${groupsSection(admin)}
    ${vacationsSection(admin)}`;
}

function vacationsSection(admin) {
  const t = today();
  const list = S.vacations.filter(v => v.end_date > t);
  const rows = list.map(v => {
    const who = v.everyone ? 'Everyone · all chores paused'
      : S.vacationMembers.filter(x => x.vacation_id === v.id).map(x => (memberById(x.member_id) || {}).name).filter(Boolean).map(esc).join(', ') + ' away';
    const when = v.start_date <= t ? `Now · back ${fmtShort(v.end_date)}` : `${fmtShort(v.start_date)} · back ${fmtShort(v.end_date)}`;
    return `
      <button class="li" data-act="vacation" data-id="${v.id}">
        <span class="av vac-av">🏖</span>
        <span class="li-main"><span class="li-title">${esc(v.name || 'Vacation')}</span>
        <span class="li-sub">${when} · ${who}</span></span>
        ${admin ? '<span class="chev">›</span>' : ''}
      </button>`;
  }).join('');
  if (!admin && !rows) return '';
  return `
    <h2 class="sec">Vacations</h2>
    ${rows ? `<div class="list">${rows}</div>` : '<p class="fine">Going away? A vacation pauses chores until the day you are back, for the whole household or just the people who are away.</p>'}
    ${admin ? '<button class="btn ghost full" data-act="addvacation">+ Schedule a vacation</button>' : ''}`;
}

function openVacationSheet(id) {
  const v = id ? S.vacations.find(x => x.id === id) : null;
  S.vac = {
    everyone: v ? v.everyone : true,
    members: new Set(v ? S.vacationMembers.filter(x => x.vacation_id === v.id).map(x => x.member_id) : [])
  };
  const start = v ? v.start_date : today();
  const end = v ? v.end_date : R.addDays(today(), 7);
  openSheet(`
    <div class="sh-head"><h2>${v ? 'Edit vacation' : 'Schedule a vacation'}</h2><button class="x" data-act="close" aria-label="Close">✕</button></div>
    <p class="sh-sub">Chores are paused from the day you leave. They start again on the day you are back.</p>
    <label>Name <span class="opt">optional</span><input id="vName" maxlength="40" value="${esc(v ? v.name : '')}" placeholder="Florida trip" autocomplete="off"></label>
    <label>Leave on<input type="date" id="vStart" value="${start}"></label>
    <label>Back on<input type="date" id="vEnd" value="${end}"></label>
    <h3>Who is away</h3>
    <div class="people" id="vPeople">${vacationPickHtml()}</div>
    <p class="fine" id="vHint">${vacationHint()}</p>
    <button class="btn primary full" data-act="savevacation" data-id="${id || ''}">Save vacation</button>
    ${v ? `<button class="btn ghost full danger-t" data-act="delvacation" data-id="${id}">${v.start_date <= today() ? 'End vacation now' : 'Cancel vacation'}</button>` : ''}
  `, 'vacation');
}
function vacationPickHtml() {
  return `<button type="button" class="person grp ${S.vac.everyone ? 'on' : ''}" data-act="vpick" data-m="">🏖 Everyone</button>` +
    S.members.map(m => `<button type="button" class="person ${!S.vac.everyone && S.vac.members.has(m.id) ? 'on' : ''}" style="--c:${esc(m.color)}" data-act="vpick" data-m="${m.id}"><span class="dot"></span>${esc(m.name)}</button>`).join('');
}
function vacationHint() {
  return S.vac.everyone
    ? 'Every chore in the household is paused. No reminders are sent.'
    : 'Only these people are away. Their turns in a rotation go to the next person home. Chores that are only theirs stay on the calendar with nobody assigned, so you can hand them off.';
}

function groupsSection(admin) {
  if (!admin && !S.groups.length) return '';
  const rows = S.groups.map(g => {
    const names = groupNames(g.id);
    const uses = S.chores.filter(c => c.assignee_group === g.id).length;
    return `
      <button class="li" data-act="group" data-id="${g.id}">
        <span class="av grp-av">↻</span>
        <span class="li-main"><span class="li-title">${esc(g.name)}</span>
        <span class="li-sub">${names.map(esc).join(' → ') || 'No one yet'}${uses ? ' · ' + uses + ' chore' + (uses === 1 ? '' : 's') : ''}</span></span>
        ${admin ? '<span class="chev">›</span>' : ''}
      </button>`;
  }).join('');
  return `
    <h2 class="sec">Rotation groups</h2>
    ${rows ? `<div class="list">${rows}</div>` : '<p class="fine">A rotation group is a set of people who take turns on a chore, like "Kids" for taking out the trash.</p>'}
    ${admin ? '<button class="btn ghost full" data-act="addgroup">+ New rotation group</button>' : ''}`;
}

function openGroupSheet(id) {
  const g = id ? groupById(id) : null;
  S.gpick = g ? groupOrder(g.id) : [];
  openSheet(`
    <div class="sh-head"><h2>${g ? 'Edit group' : 'New rotation group'}</h2><button class="x" data-act="close" aria-label="Close">✕</button></div>
    <p class="sh-sub">Tap people in the order they take turns. Tap again to take someone out.</p>
    <label>Group name<input id="gName" maxlength="40" value="${esc(g ? g.name : '')}" placeholder="Kids" autocomplete="off"></label>
    <h3>Who takes turns</h3>
    <div class="people" id="gPeople">${groupPickHtml()}</div>
    <button class="btn primary full" data-act="savegroup" data-id="${id || ''}">Save group</button>
    ${g ? `<button class="btn ghost full danger-t" data-act="delgroup" data-id="${id}">Delete group</button>` : ''}
  `, 'group');
}
function groupPickHtml() {
  return S.members.map(m => {
    const pos = S.gpick.indexOf(m.id);
    return `<button type="button" class="person ${pos >= 0 ? 'on' : ''}" style="--c:${esc(m.color)}" data-act="gpick" data-m="${m.id}">
      ${pos >= 0 ? `<span class="num">${pos + 1}</span>` : '<span class="dot"></span>'}${esc(m.name)}</button>`;
  }).join('');
}

function moreView() {
  const hh = S.memberships.map(m => `
    <button class="li" data-act="switch" data-id="${m.household_id}">
      <span class="av" style="background:${esc(m.color)}">${initial(m.households.name)}</span>
      <span class="li-main"><span class="li-title">${esc(m.households.name)}</span>
      <span class="li-sub">${m.role === 'admin' ? 'Head of Household' : 'Member'} · you are ${esc(m.name)}</span></span>
      ${m.household_id === S.hid ? '<span class="on-mark">✓</span>' : ''}
    </button>`).join('');
  return `
    <div class="pagehead"><h1>More</h1></div>
    <h2 class="sec">Your households</h2>
    <div class="list">${hh}</div>
    <div class="btnrow">
      <button class="btn" data-act="joinflow">Join with a code</button>
      <button class="btn" data-act="newhh">Start a household</button>
    </div>
    <h2 class="sec">${esc(S.household.name)}</h2>
    <div class="list">
      ${isAdmin() ? '<button class="li" data-act="renamehh"><span class="li-main"><span class="li-title">Rename household</span></span><span class="chev">›</span></button>' : ''}
      <button class="li" data-act="leave"><span class="li-main"><span class="li-title danger-t">Leave this household</span></span></button>
    </div>
    ${pushCardHtml()}
    ${installHtml()}
    <p class="fine">This phone is linked to <b>${esc(S.me.name)}</b> with no password. If you delete the app or clear its data, ask a Head of Household to tap your name, choose <b>Unlink phone</b>, and send you a new code.</p>`;
}

let deferredInstall = null;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredInstall = e; });
function installHtml() {
  if (isStandalone()) return '';
  if (deferredInstall) return '<div class="card"><h2>Install Homeroll</h2><p>Add it to your home screen so it opens like an app.</p><button class="btn primary" data-act="install">Install</button></div>';
  if (isIOS()) return '<div class="card"><h2>Install Homeroll</h2><p>In Safari, tap <b>Share</b>, then <b>Add to Home Screen</b>.</p></div>';
  return '<div class="card"><h2>Install Homeroll</h2><p>Open your browser menu and choose <b>Install app</b> or <b>Add to Home screen</b>.</p></div>';
}

function renderWelcome() {
  if (S.channel) { sb.removeChannel(S.channel); S.channel = null; }
  $('#app').innerHTML = `
    <div class="welcome">
      <img src="icons/icon-192.png" class="logo" alt="">
      <h1>Homeroll</h1>
      <p>Your household's chores on one shared calendar.</p>
      <button class="btn primary big" data-act="newhh">Start a household</button>
      <button class="btn big" data-act="joinflow">Join with a code</button>
      ${installHtml()}
    </div>`;
}

function renderInstallFirst(code) {
  $('#app').innerHTML = `
    <div class="welcome">
      <img src="icons/icon-192.png" class="logo" alt="">
      <h1>You're invited</h1>
      <p>First, add Homeroll to your Home Screen so it works like an app:</p>
      <ol class="steps">
        <li>Tap the <b>Share</b> button at the bottom of Safari (the square with an arrow).</li>
        <li>Tap <b>Add to Home Screen</b>, then <b>Add</b>.</li>
        <li>Open Homeroll from your Home Screen, tap <b>Join with a code</b>, and enter this PIN.</li>
      </ol>
      <div class="pinbox"><div class="pinlabel">Your PIN</div><div class="pin">${esc(code.slice(0, 3))} ${esc(code.slice(3))}</div></div>
      <button class="btn ghost" data-act="browserok" data-code="${esc(code)}">Use it in Safari instead</button>
    </div>`;
}

function renderFatal(msg) {
  $('#app').innerHTML = `<div class="welcome"><img src="icons/icon-192.png" class="logo" alt=""><h1>Can't connect</h1><p>${esc(msg)}</p><button class="btn primary" data-act="reload">Try again</button></div>`;
}

// ---------- sheets: occurrence ----------
function openOccSheet(key) {
  const it = S.idx[key];
  if (!it) return;
  const c = it.chore;
  const a = memberById(it.assignee);
  const missed = !it.done && it.show < today();
  const doneBy = it.done && it.o ? memberById(it.o.completed_by) : null;
  const admin = isAdmin();
  openSheet(`
    <div class="sh-head"><h2>${esc(c.name)}</h2><button class="x" data-act="close" aria-label="Close">✕</button></div>
    <div class="sh-sub">${fmtLong(it.show)}${it.moved ? ' · moved from ' + fmtShort(it.date) : ''} · ${esc(R.label(c.recurrence))}</div>
    ${c.category ? `<span class="tag">${esc(c.category)}</span>` : ''}
    ${c.notes ? `<p class="notes">${esc(c.notes)}</p>` : ''}
    <div class="status ${it.done ? 'ok' : missed ? 'bad' : ''}">${it.done ? 'Done' + (doneBy ? ' by ' + esc(doneBy.name) : '') : missed ? 'Missed' : 'Not done yet'}</div>
    ${canCheck(it) ? `<button class="btn ${it.done ? '' : 'primary'} full" data-act="toggle" data-key="${key}" data-close="1">${it.done ? 'Mark not done' : 'Mark done'}</button>` : ''}
    ${admin ? `
      <h3>Assigned to <span class="opt">this day only</span></h3>
      <div class="people">
        ${S.members.map(m => `<button class="person ${m.id === it.assignee ? 'on' : ''}" style="--c:${esc(m.color)}" data-act="assign" data-key="${key}" data-m="${m.id}"><span class="dot"></span>${esc(m.name)}</button>`).join('')}
        <button class="person ${!it.assignee && !it.rotating ? 'on' : ''}" data-act="assign" data-key="${key}" data-m=""><span class="dot none"></span>Nobody</button>
        ${c.assignee_group && !it.rotating ? `<button class="person grp" data-act="assign" data-key="${key}" data-m="__rot">↻ Back to rotation</button>` : ''}
      </div>
      ${awayNote(it)}
      ${rotationNote(it)}
      ${reminderHtml(it, a, key)}
      <h3>Move to another day <span class="opt">this day only</span></h3>
      <div class="inrow"><input type="date" id="moveDate" value="${it.show}"><button class="btn" data-act="move" data-key="${key}">Move</button></div>
      <div class="btnrow">
        <button class="btn ghost" data-act="skip" data-key="${key}">Remove from this day</button>
        <button class="btn ghost" data-act="editchore" data-id="${c.id}">Edit the whole chore</button>
      </div>` : `<p class="who">Assigned to <b>${a ? esc(a.name) : 'nobody'}</b>.</p>${rotationNote(it)}`}
  `, 'occ:' + key);
}

function awayNote(it) {
  if (it.awayId) {
    const n = esc((memberById(it.awayId) || {}).name || 'They');
    return `<p class="fine">🏖 ${n} is away on vacation, so nobody has this day. Tap someone above to hand it off.</p>`;
  }
  if (it.groupAway) return '<p class="fine">🏖 Everyone in this rotation is away, so nobody has this day. Tap someone above to hand it off.</p>';
  return '';
}

function rotationNote(it) {
  const c = it.chore;
  if (!c.assignee_group) return '';
  const grp = groupById(c.assignee_group);
  const names = groupNames(c.assignee_group);
  if (!grp) return '';
  const base = `Rotates through <b>${esc(grp.name)}</b>: ${names.map(esc).join(' → ') || 'nobody yet'}.`;
  return `<p class="fine">${base}${it.rotating ? '' : ' This day was given to someone else, so the person it skipped takes the next turn.'}</p>`;
}

function reminderHtml(it, a, key) {
  if (!a) return '';
  let inner;
  if (!a.user_id) inner = `<p class="fine">${esc(a.name)} does not have the app on a phone, so they cannot get reminders.</p>`;
  else if (!S.pushMembers.has(a.id)) inner = `<p class="fine">${esc(a.name)} has not turned on notifications yet. They can do it in <b>More → Notifications</b> on their phone.</p>`;
  else inner = `
    <input id="pushNote" maxlength="140" placeholder="Add a note (optional)" autocomplete="off">
    <button class="btn full" data-act="sendpush" data-key="${key}">🔔 Send reminder to ${esc(a.name)}</button>`;
  return `<h3>Remind ${esc(a.name)}</h3>${inner}`;
}

async function upsertOcc(it, fields) {
  const { error } = await sb.from('occurrences').upsert(
    { household_id: S.hid, chore_id: it.chore.id, date: it.date, ...fields },
    { onConflict: 'chore_id,date' });
  if (error) throw error;
  await loadHousehold();
  renderMain();
}

// ---------- sheets: chore form ----------
function openChoreForm(id, date) {
  const c = id ? S.chores.find(x => x.id === id) : null;
  const r = (c && c.recurrence) || { type: 'once' };
  const start = (c && c.start_date) || date || today();
  const cats = [...new Set(S.chores.map(x => x.category).filter(Boolean))].sort();
  S.form = {
    type: r.type || 'once',
    days: new Set(r.type === 'weekdays' ? (r.days || []) : [R.dow(start)]),
    assignee: c && !c.assignee_group ? c.default_assignee : null,
    group: c ? c.assignee_group : null
  };
  openSheet(`
    <div class="sh-head"><h2>${c ? 'Edit chore' : 'New chore'}</h2><button class="x" data-act="close" aria-label="Close">✕</button></div>
    ${c ? '<p class="sh-sub">Changes here apply to every day this chore repeats.</p>' : ''}
    <label>Chore<input id="fName" maxlength="80" value="${esc(c ? c.name : '')}" placeholder="Take out the trash" autocomplete="off"></label>
    <label>Room or category <span class="opt">optional</span><input id="fCat" maxlength="40" list="catList" value="${esc(c ? c.category : '')}" placeholder="Kitchen" autocomplete="off"></label>
    <datalist id="catList">${cats.map(x => `<option value="${esc(x)}">`).join('')}</datalist>
    <label>Notes <span class="opt">optional</span><textarea id="fNotes" rows="2" maxlength="500">${esc(c ? c.notes : '')}</textarea></label>
    <label><span id="startLabel">Date</span><input type="date" id="fStart" value="${start}"></label>
    <h3>Repeats</h3>
    <div class="seg" id="repSeg">
      <button type="button" data-act="rep" data-v="once">Never</button>
      <button type="button" data-act="rep" data-v="interval">Every few…</button>
      <button type="button" data-act="rep" data-v="weekdays">Days of week</button>
    </div>
    <div id="repInterval" class="rep">
      Every <input type="number" id="fEvery" inputmode="numeric" min="1" max="365" value="${r.type === 'interval' ? (r.every || 1) : 1}">
      <select id="fUnit">
        <option value="day">day(s)</option><option value="week">week(s)</option><option value="month">month(s)</option>
      </select>
    </div>
    <div id="repWeekdays" class="rep">
      <div class="dow">${['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'].map((n, i) => `<button type="button" data-act="dow" data-i="${i}" class="${S.form.days.has(i) ? 'on' : ''}">${n}</button>`).join('')}</div>
      <div>Every <input type="number" id="fWeekEvery" inputmode="numeric" min="1" max="52" value="${r.type === 'weekdays' ? (r.every || 1) : 1}"> week(s)</div>
    </div>
    <label id="endWrap">Stop repeating after <span class="opt">optional</span><input type="date" id="fEnd" value="${c && c.end_date ? c.end_date : ''}"></label>
    <h3>Usually done by</h3>
    <div class="people" id="fPeople">
      ${S.groups.map(g => `<button type="button" class="person grp ${g.id === S.form.group ? 'on' : ''}" data-act="fassign" data-g="${g.id}">↻ ${esc(g.name)}</button>`).join('')}
      ${S.members.map(m => `<button type="button" class="person ${m.id === S.form.assignee ? 'on' : ''}" style="--c:${esc(m.color)}" data-act="fassign" data-m="${m.id}"><span class="dot"></span>${esc(m.name)}</button>`).join('')}
      <button type="button" class="person ${!S.form.assignee && !S.form.group ? 'on' : ''}" data-act="fassign" data-m=""><span class="dot none"></span>Nobody</button>
    </div>
    <p class="fine" id="fGroupHint">${S.groups.length ? 'Pick a ↻ group to take turns.' : 'To have people take turns, make a rotation group in the Family tab.'}</p>
    <div>
    </div>
    <button class="btn primary full" data-act="savechore" data-id="${id || ''}">Save chore</button>
    ${c ? `<button class="btn ghost full danger-t" data-act="delchore" data-id="${id}">Delete chore</button>` : ''}
  `, 'chore');
  $('#fUnit').value = r.type === 'interval' ? (r.unit || 'day') : 'week';
  syncRepUI();
}
function syncRepUI() {
  const t = S.form.type;
  document.querySelectorAll('#repSeg button').forEach(b => b.classList.toggle('on', b.dataset.v === t));
  $('#repInterval').style.display = t === 'interval' ? '' : 'none';
  $('#repWeekdays').style.display = t === 'weekdays' ? '' : 'none';
  $('#endWrap').style.display = t === 'once' ? 'none' : '';
  $('#startLabel').textContent = t === 'once' ? 'Date' : 'Starts';
}

// ---------- sheets: members ----------
function openMemberSheet(id) {
  const m = id ? memberById(id) : null;
  S.pickColor = m ? m.color : nextColor();
  const admins = S.members.filter(x => x.role === 'admin').length;
  openSheet(`
    <div class="sh-head"><h2>${m ? esc(m.name) : 'Add someone'}</h2><button class="x" data-act="close" aria-label="Close">✕</button></div>
    ${m ? '' : '<p class="sh-sub">For family members who will not use the app, like young kids. You can still assign them chores. If they get a phone later, send them a code and they can pick their name.</p>'}
    <label>Name<input id="mName" maxlength="40" value="${esc(m ? m.name : '')}" autocomplete="off"></label>
    <h3>Color</h3>
    ${palette(S.pickColor)}
    ${m ? `
      <h3>Role</h3>
      <div class="seg" id="roleSeg">
        <button type="button" class="${m.role === 'member' ? 'on' : ''}" data-act="role" data-v="member">Member</button>
        <button type="button" class="${m.role === 'admin' ? 'on' : ''}" data-act="role" data-v="admin">Head of Household</button>
      </div>
      ${m.role === 'admin' && admins === 1 ? '<p class="fine">Every household needs at least one Head of Household.</p>' : ''}` : ''}
    <button class="btn primary full" data-act="savemember" data-id="${id || ''}" data-role="${m ? m.role : 'member'}">Save</button>
    ${m && m.user_id ? `<button class="btn ghost full" data-act="unlink" data-id="${id}">Unlink phone</button><p class="fine">Unlink if they lost their phone or cleared the app. Then send a new code so they can pick their name again.</p>` : ''}
    ${m && m.id !== S.me.id ? `<button class="btn ghost full danger-t" data-act="delmember" data-id="${id}">Remove from household</button>` : ''}
  `, 'member');
}

// ---------- sheets: households and joining ----------
function openNewHousehold() {
  S.pickColor = PALETTE[0];
  const myName = S.me ? S.me.name : '';
  openSheet(`
    <div class="sh-head"><h2>Start a household</h2><button class="x" data-act="close" aria-label="Close">✕</button></div>
    <p class="sh-sub">You will be its Head of Household.</p>
    <label>Household name<input id="hName" maxlength="60" placeholder="The Mader House" autocomplete="off"></label>
    <label>Your name<input id="hMe" maxlength="40" value="${esc(myName)}" placeholder="Paul" autocomplete="off"></label>
    <h3>Your color</h3>
    ${palette(S.pickColor)}
    <button class="btn primary full" data-act="createhh">Create household</button>
  `, 'newhh');
}

function openJoinCode(prefill) {
  openSheet(`
    <div class="sh-head"><h2>Join with a code</h2><button class="x" data-act="close" aria-label="Close">✕</button></div>
    <p class="sh-sub">Ask a Head of Household for a PIN.</p>
    <input id="jCode" class="pininput" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="000000" value="${esc(prefill || '')}">
    <button class="btn primary full" data-act="joinlookup">Continue</button>
  `, 'join');
  setTimeout(() => { const i = $('#jCode'); if (i) i.focus(); }, 50);
}

async function startJoin(code) {
  const { data, error } = await sb.rpc('preview_invite', { p_code: code });
  if (error) { toast(errMsg(error), true); openJoinCode(code); return; }
  S.join = { code, info: data };
  const info = data;
  if (info.already_member) {
    if (info.role === 'admin') {
      openSheet(`
        <div class="sh-head"><h2>${esc(info.household_name)}</h2><button class="x" data-act="close" aria-label="Close">✕</button></div>
        <p class="sh-sub">This code makes you a Head of Household.</p>
        <button class="btn primary full" data-act="redeem" data-m="">Accept</button>`, 'join');
    } else {
      closeSheet();
      toast('You are already in ' + info.household_name);
      await openHousehold(info.household_id);
    }
    return;
  }
  S.pickColor = PALETTE[0];
  const open = info.open_profiles || [];
  openSheet(`
    <div class="sh-head"><h2>Join ${esc(info.household_name)}</h2><button class="x" data-act="close" aria-label="Close">✕</button></div>
    ${info.role === 'admin' ? '<p class="sh-sub">You will join as a Head of Household.</p>' : ''}
    ${open.length ? `
      <h3>Are you one of these?</h3>
      <div class="list">${open.map(p => `
        <button class="li" data-act="redeem" data-m="${p.id}">
          <span class="av" style="background:${esc(p.color)}">${initial(p.name)}</span>
          <span class="li-main"><span class="li-title">${esc(p.name)}</span></span><span class="chev">›</span>
        </button>`).join('')}</div>
      <h3>Or join as someone new</h3>` : ''}
    <label>Your name<input id="jName" maxlength="40" autocomplete="off"></label>
    <h3>Your color</h3>
    ${palette(S.pickColor)}
    <button class="btn primary full" data-act="redeem" data-m="" data-new="1">Join</button>
  `, 'join');
}

// ---------- actions ----------
const ACT = {
  reload() { location.reload(); },
  close() { closeSheet(); },
  tab(el) { S.tab = el.dataset.tab; renderMain(); window.scrollTo(0, 0); },
  async prev() { S.week = R.addDays(S.week, -7); await loadHousehold(); renderMain(); },
  async next() { S.week = R.addDays(S.week, 7); await loadHousehold(); renderMain(); },
  async thisweek() { S.week = R.weekStart(today()); await loadHousehold(); renderMain(); scrollToToday(); },
  mine(el) { S.mine = el.dataset.v === '1'; renderMain(); },
  occ(el) { openOccSheet(el.dataset.key); },

  async toggle(el) {
    const it = S.idx[el.dataset.key];
    if (!it) return;
    if (!canCheck(it)) {
      const a = memberById(it.assignee);
      toast(a ? 'Only ' + a.name + ' or a Head of Household can check this off' : 'Only a Head of Household can check off unassigned chores', true);
      return;
    }
    const done = !it.done;
    // show it right away, then save
    let o = S.occ.find(x => x.chore_id === it.chore.id && x.date === it.date);
    if (!o) { o = { chore_id: it.chore.id, date: it.date, household_id: S.hid }; S.occ.push(o); }
    o.completed_at = done ? new Date().toISOString() : null;
    o.completed_by = done ? S.me.id : null;
    if (el.dataset.close) closeSheet();
    renderMain();
    if (S.sheetKey) openOccSheet(it.key);
    const { error } = await sb.rpc('set_complete', { p_chore: it.chore.id, p_date: it.date, p_done: done });
    if (error) { toast(errMsg(error), true); }
    queueRefresh();
  },

  pushon() { return enablePush(); },
  pushoff() { return disablePush(); },
  async sendpush(el) {
    const it = S.idx[el.dataset.key];
    const a = memberById(it.assignee);
    const note = ($('#pushNote') && $('#pushNote').value.trim()) || '';
    el.disabled = true;
    el.textContent = 'Sending…';
    const { data, error } = await sb.functions.invoke('push', { body: { action: 'send', chore_id: it.chore.id, date: it.date, note } });
    el.disabled = false;
    el.textContent = '🔔 Send reminder to ' + (a ? a.name : '');
    if (error) throw await fnError(error);
    if (data.sent > 0) { toast('Reminder sent to ' + data.name); closeSheet(); }
    else { toast((data.name || 'They') + ' has no phone with notifications on', true); queueRefresh(); }
  },

  async assign(el) {
    const it = S.idx[el.dataset.key];
    if (el.dataset.m === '__rot') {
      await upsertOcc(it, { assignee_id: null, assignee_set: false });
      openOccSheet(it.key);
      toast('Back to the rotation');
      return;
    }
    const m = el.dataset.m || null;
    await upsertOcc(it, { assignee_id: m, assignee_set: true });
    openOccSheet(it.key);
    toast(m ? 'Assigned to ' + memberById(m).name : 'Unassigned');
  },
  async move(el) {
    const it = S.idx[el.dataset.key];
    const v = $('#moveDate').value;
    if (!v) return toast('Pick a date', true);
    await upsertOcc(it, { moved_to: v === it.date ? null : v });
    closeSheet();
    toast('Moved to ' + fmtLong(v));
  },
  async skip(el) {
    const it = S.idx[el.dataset.key];
    if (!confirm('Remove "' + it.chore.name + '" from ' + fmtLong(it.show) + '? Other days are not changed.')) return;
    await upsertOcc(it, { skipped: true });
    closeSheet();
    toast('Removed from that day');
  },

  addchore(el) { openChoreForm(null, el.dataset.date); },
  editchore(el) { openChoreForm(el.dataset.id); },
  rep(el) {
    S.form.type = el.dataset.v;
    syncRepUI();
  },
  dow(el) {
    const i = +el.dataset.i;
    S.form.days.has(i) ? S.form.days.delete(i) : S.form.days.add(i);
    el.classList.toggle('on', S.form.days.has(i));
  },
  fassign(el) {
    S.form.group = el.dataset.g || null;
    S.form.assignee = el.dataset.g ? null : (el.dataset.m || null);
    document.querySelectorAll('#fPeople .person').forEach(b => b.classList.toggle('on', b === el));
  },
  async savechore(el) {
    const id = el.dataset.id;
    const name = $('#fName').value.trim();
    if (!name) return toast('Give the chore a name', true);
    const start = $('#fStart').value || today();
    let rec;
    if (S.form.type === 'interval') {
      rec = { type: 'interval', every: clampInt($('#fEvery').value), unit: $('#fUnit').value };
    } else if (S.form.type === 'weekdays') {
      const days = [...S.form.days].sort((a, b) => a - b);
      if (!days.length) return toast('Pick at least one day of the week', true);
      rec = { type: 'weekdays', days, every: clampInt($('#fWeekEvery').value, 1, 52) };
    } else rec = { type: 'once' };
    const end = rec.type === 'once' ? null : ($('#fEnd').value || null);
    if (end && end < start) return toast('The stop date is before the start date', true);
    const row = {
      household_id: S.hid, name,
      category: $('#fCat').value.trim() || null,
      notes: $('#fNotes').value.trim() || null,
      start_date: start, end_date: end, recurrence: rec,
      default_assignee: S.form.group ? null : S.form.assignee,
      assignee_group: S.form.group || null
    };
    el.disabled = true;
    const { error } = id
      ? await sb.from('chores').update(row).eq('id', id)
      : await sb.from('chores').insert(row);
    el.disabled = false;
    if (error) throw error;
    closeSheet();
    await loadHousehold();
    renderMain();
    toast(id ? 'Chore updated' : 'Chore added');
  },
  async delchore(el) {
    const c = S.chores.find(x => x.id === el.dataset.id);
    if (!confirm('Delete "' + c.name + '" from every day? This cannot be undone.')) return;
    const { error } = await sb.from('chores').delete().eq('id', c.id);
    if (error) throw error;
    closeSheet();
    await loadHousehold();
    renderMain();
    toast('Chore deleted');
  },

  member(el) { if (isAdmin()) openMemberSheet(el.dataset.id); },
  group(el) { if (isAdmin()) openGroupSheet(el.dataset.id); },
  vacation(el) { if (isAdmin()) openVacationSheet(el.dataset.id); },
  addvacation() { openVacationSheet(null); },
  vpick(el) {
    const id = el.dataset.m;
    if (!id) { S.vac.everyone = true; S.vac.members.clear(); }
    else {
      S.vac.everyone = false;
      S.vac.members.has(id) ? S.vac.members.delete(id) : S.vac.members.add(id);
    }
    $('#vPeople').innerHTML = vacationPickHtml();
    $('#vHint').textContent = vacationHint();
  },
  async savevacation(el) {
    const id = el.dataset.id;
    const start = $('#vStart').value, end = $('#vEnd').value;
    if (!start || !end) return toast('Pick both dates', true);
    if (end <= start) return toast('The back date must be after the leave date', true);
    if (!S.vac.everyone && !S.vac.members.size) return toast('Pick who is away, or Everyone', true);
    if (!S.vac.everyone && S.vac.members.size === S.members.length) { S.vac.everyone = true; S.vac.members.clear(); }
    const row = { household_id: S.hid, name: $('#vName').value.trim() || null, start_date: start, end_date: end, everyone: S.vac.everyone };
    el.disabled = true;
    try {
      let vid = id;
      if (id) {
        const { error } = await sb.from('vacations').update(row).eq('id', id);
        if (error) throw error;
        const { error: de } = await sb.from('vacation_members').delete().eq('vacation_id', id);
        if (de) throw de;
      } else {
        const { data, error } = await sb.from('vacations').insert(row).select().single();
        if (error) throw error;
        vid = data.id;
      }
      if (!S.vac.everyone) {
        const rows = [...S.vac.members].map(m => ({ vacation_id: vid, member_id: m, household_id: S.hid }));
        const { error: ie } = await sb.from('vacation_members').insert(rows);
        if (ie) throw ie;
      }
    } finally { el.disabled = false; }
    closeSheet();
    await loadHousehold();
    renderMain();
    toast(id ? 'Vacation updated' : 'Vacation scheduled');
  },
  async delvacation(el) {
    const v = S.vacations.find(x => x.id === el.dataset.id);
    const t = today();
    if (v.start_date <= t) {
      if (!confirm('End this vacation now? Chores start again today.')) return;
      if (t <= v.start_date) {
        const { error } = await sb.from('vacations').delete().eq('id', v.id);
        if (error) throw error;
      } else {
        const { error } = await sb.from('vacations').update({ end_date: t }).eq('id', v.id);
        if (error) throw error;
      }
    } else {
      if (!confirm('Cancel this vacation?')) return;
      const { error } = await sb.from('vacations').delete().eq('id', v.id);
      if (error) throw error;
    }
    closeSheet();
    await loadHousehold();
    renderMain();
    toast('Vacation ' + (v.start_date <= t ? 'ended' : 'cancelled'));
  },
  addgroup() { openGroupSheet(null); },
  gpick(el) {
    const id = el.dataset.m;
    const i = S.gpick.indexOf(id);
    if (i >= 0) S.gpick.splice(i, 1); else S.gpick.push(id);
    $('#gPeople').innerHTML = groupPickHtml();
  },
  async savegroup(el) {
    const id = el.dataset.id;
    const name = $('#gName').value.trim();
    if (!name) return toast('Name the group', true);
    if (S.gpick.length < 2) return toast('Pick at least two people to take turns', true);
    el.disabled = true;
    try {
      let gid = id;
      if (id) {
        const { error } = await sb.from('groups').update({ name }).eq('id', id);
        if (error) throw error;
        const { error: de } = await sb.from('group_members').delete().eq('group_id', id);
        if (de) throw de;
      } else {
        const { data, error } = await sb.from('groups').insert({ household_id: S.hid, name }).select().single();
        if (error) throw error;
        gid = data.id;
      }
      const rows = S.gpick.map((m, i) => ({ group_id: gid, member_id: m, household_id: S.hid, position: i }));
      const { error: ie } = await sb.from('group_members').insert(rows);
      if (ie) throw ie;
    } finally { el.disabled = false; }
    closeSheet();
    await loadHousehold();
    renderMain();
    toast(id ? 'Group updated' : 'Group created');
  },
  async delgroup(el) {
    const g = groupById(el.dataset.id);
    const uses = S.chores.filter(c => c.assignee_group === g.id).length;
    if (!confirm('Delete "' + g.name + '"?' + (uses ? ' ' + uses + ' chore' + (uses === 1 ? '' : 's') + ' using it will become unassigned.' : ''))) return;
    const { error } = await sb.from('groups').delete().eq('id', g.id);
    if (error) throw error;
    closeSheet();
    await loadHousehold();
    renderMain();
    toast('Group deleted');
  },
  addmember() { openMemberSheet(null); },
  color(el) {
    S.pickColor = el.dataset.c;
    el.parentElement.querySelectorAll('.sw').forEach(b => b.classList.toggle('on', b === el));
  },
  role(el) {
    const btn = $('[data-act="savemember"]');
    const m = memberById(btn.dataset.id);
    const admins = S.members.filter(x => x.role === 'admin').length;
    if (el.dataset.v === 'member' && m.role === 'admin' && admins === 1) return toast('Make someone else a Head of Household first', true);
    btn.dataset.role = el.dataset.v;
    document.querySelectorAll('#roleSeg button').forEach(b => b.classList.toggle('on', b === el));
  },
  async savemember(el) {
    const id = el.dataset.id;
    const name = $('#mName').value.trim();
    if (!name) return toast('Enter a name', true);
    const row = { name, color: S.pickColor, role: el.dataset.role || 'member' };
    const { error } = id
      ? await sb.from('members').update(row).eq('id', id)
      : await sb.from('members').insert({ ...row, household_id: S.hid, role: 'member' });
    if (error) throw error;
    closeSheet();
    await loadHousehold();
    await loadMemberships();
    renderMain();
    toast('Saved');
  },
  async unlink(el) {
    const m = memberById(el.dataset.id);
    const self = m.id === S.me.id;
    if (!confirm(self ? 'Unlink this phone from your name? You will need a new code to get back in.' : 'Unlink ' + m.name + "'s phone? They will need a new code to get back in.")) return;
    if (self && m.role === 'admin' && S.members.filter(x => x.role === 'admin' && x.user_id).length === 1)
      return toast('Make someone else a Head of Household first', true);
    const { error } = await sb.from('members').update({ user_id: null }).eq('id', m.id);
    if (error) throw error;
    closeSheet();
    if (self) { await lostHousehold(); return; }
    await loadHousehold(); renderMain(); toast('Phone unlinked');
  },
  async delmember(el) {
    const m = memberById(el.dataset.id);
    if (!confirm('Remove ' + m.name + ' from the household? Their chores become unassigned.')) return;
    const { error } = await sb.from('members').delete().eq('id', m.id);
    if (error) throw error;
    closeSheet(); await loadHousehold(); renderMain(); toast('Removed');
  },

  async invite(el) {
    const role = el.dataset.role;
    const { data: code, error } = await sb.rpc('create_invite', { p_household: S.hid, p_role: role });
    if (error) throw error;
    const url = APP_URL + '?join=' + code;
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    const svg = qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
    S.lastInvite = { code, url, role };
    openSheet(`
      <div class="sh-head"><h2>${role === 'admin' ? 'Add a Head of Household' : 'Invite a family member'}</h2><button class="x" data-act="close" aria-label="Close">✕</button></div>
      <p class="sh-sub">${role === 'admin' ? 'This code joins them as a Head of Household, or upgrades someone already in the household.' : 'They point their phone camera at the code, or type the PIN into Homeroll.'}</p>
      <div class="qr">${svg}</div>
      <div class="pinbox"><div class="pinlabel">PIN</div><div class="pin">${code.slice(0, 3)} ${code.slice(3)}</div></div>
      <p class="fine center">Works one time.</p>
      ${navigator.share ? '<button class="btn full" data-act="shareinvite">Send as a text</button>' : ''}
      <button class="btn primary full" data-act="close">Done</button>
    `, 'invite');
  },
  async shareinvite() {
    const i = S.lastInvite;
    try { await navigator.share({ title: 'Homeroll', text: `Join ${S.household.name} on Homeroll. PIN: ${i.code}`, url: i.url }); } catch (e) { }
  },

  async switch(el) {
    if (el.dataset.id === S.hid) { S.tab = 'cal'; renderMain(); return; }
    await openHousehold(el.dataset.id);
  },
  joinflow() { openJoinCode(); },
  async joinlookup() {
    const code = ($('#jCode').value || '').replace(/\D/g, '');
    if (code.length !== 6) return toast('The PIN has 6 numbers', true);
    await startJoin(code);
  },
  async redeem(el) {
    const j = S.join;
    const memberId = el.dataset.m || null;
    let name = null;
    if (el.dataset.new) {
      name = ($('#jName').value || '').trim();
      if (!name) return toast('Enter your name', true);
    }
    el.disabled = true;
    const { data: hid, error } = await sb.rpc('redeem_invite', { p_code: j.code, p_member_id: memberId, p_name: name, p_color: S.pickColor });
    el.disabled = false;
    if (error) throw error;
    closeSheet();
    await loadMemberships();
    await openHousehold(hid);
    toast('Welcome to ' + j.info.household_name);
  },
  newhh() { openNewHousehold(); },
  async createhh(el) {
    const name = $('#hName').value.trim();
    const me = $('#hMe').value.trim();
    if (!name) return toast('Name your household', true);
    if (!me) return toast('Enter your name', true);
    el.disabled = true;
    const { data: hid, error } = await sb.rpc('create_household', { p_name: name, p_member_name: me, p_color: S.pickColor });
    el.disabled = false;
    if (error) throw error;
    // Daily reminders follow this phone's time zone.
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (tz) await sb.from('households').update({ timezone: tz }).eq('id', hid);
    } catch (e) { console.warn(e); }
    closeSheet();
    await loadMemberships();
    await openHousehold(hid);
    toast('Household created');
  },
  async renamehh() {
    const n = prompt('Household name', S.household.name);
    if (!n || !n.trim()) return;
    const { error } = await sb.from('households').update({ name: n.trim() }).eq('id', S.hid);
    if (error) throw error;
    await loadHousehold(); await loadMemberships(); renderMain();
  },
  async leave() {
    const alone = S.members.length === 1;
    if (!confirm(alone ? 'You are the only one here. Leaving deletes ' + S.household.name + ' and all its chores. Continue?' : 'Leave ' + S.household.name + '? You will need a new code to come back.')) return;
    const { error } = await sb.rpc('leave_household', { p_household: S.hid });
    if (error) throw error;
    store('hr-hid', null);
    await lostHousehold();
  },
  async install() {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    await deferredInstall.userChoice;
    deferredInstall = null;
    renderMain();
  },
  browserok(el) {
    try { sessionStorage.setItem('hr-browser-ok', '1'); } catch (e) { }
    boot(el.dataset.code);
  }
};

document.addEventListener('click', async e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const fn = ACT[el.dataset.act];
  if (!fn) return;
  e.preventDefault();
  e.stopPropagation();
  try { await fn(el, e); }
  catch (err) { console.error(err); toast(errMsg(err), true); }
});
document.addEventListener('keydown', e => {
  if (e.key === 'Enter' && e.target.id === 'jCode') ACT.joinlookup().catch(err => toast(errMsg(err), true));
  if (e.key === 'Escape') closeSheet();
});

// swipe between weeks
let touch = null;
document.addEventListener('touchstart', e => {
  if (S.tab !== 'cal' || !e.target.closest('#days') || document.body.classList.contains('sheet-open')) { touch = null; return; }
  touch = { x: e.touches[0].clientX, y: e.touches[0].clientY };
}, { passive: true });
document.addEventListener('touchend', e => {
  if (!touch) return;
  const dx = e.changedTouches[0].clientX - touch.x, dy = e.changedTouches[0].clientY - touch.y;
  touch = null;
  if (Math.abs(dx) > 70 && Math.abs(dx) > 2 * Math.abs(dy)) (dx < 0 ? ACT.next() : ACT.prev()).catch(console.warn);
}, { passive: true });

let hiddenAt = 0, hiddenDay = '';
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { hiddenAt = Date.now(); hiddenDay = today(); return; }
  if (!S.hid) return;
  if (hiddenAt && (Date.now() - hiddenAt > 30 * 60 * 1000 || hiddenDay !== today())) {
    backToToday().catch(e => console.warn(e));
  } else {
    queueRefresh();
  }
});

// ---------- start ----------
async function boot(joinCode) {
  const params = new URLSearchParams(location.search);
  const join = joinCode || (params.get('join') || '').replace(/\D/g, '');
  if (params.has('join')) history.replaceState(null, '', location.pathname);

  let browserOk = false;
  try { browserOk = !!sessionStorage.getItem('hr-browser-ok'); } catch (e) { }
  if (join && isIOS() && !isStandalone() && !browserOk) { renderInstallFirst(join); return; }

  try {
    let { data: { session } } = await sb.auth.getSession();
    if (!session) {
      const { data, error } = await sb.auth.signInAnonymously();
      if (error) throw error;
      session = data.session;
    }
    S.uid = session.user.id;
    await loadMemberships();
    if (S.memberships.length) {
      const saved = load('hr-hid');
      await openHousehold(S.memberships.some(m => m.household_id === saved) ? saved : S.memberships[0].household_id);
    } else {
      renderWelcome();
    }
    if (join) await startJoin(join);
  } catch (e) {
    console.error(e);
    renderFatal(errMsg(e));
  }
}

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => { }));
}
boot();
