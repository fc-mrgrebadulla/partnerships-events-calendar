// Partnerships Events Calendar: web app entry point.
// Milestone 1: sign-in, role-based menu, live calendar (month grid, filters, coming up, event details).
import { createClient, isAuthRetryableFetchError } from '@supabase/supabase-js';
import QRious from 'qrious';
import { SUPABASE_URL, SUPABASE_KEY, SIGN_IN, COMPANY_DOMAIN, QUEUE_MAX, APP_VERSION } from './config.js';
import './styles.css';

// Coming back from the Google sign-in page (CR-06): take the one-time code out of the address before anything else reads it.
const signInReturn = takeSignInReturn();
const sb = createClient(SUPABASE_URL, SUPABASE_KEY);

// ------------------------------------------------------------------ helpers
const $ = (s) => document.querySelector(s);
function h(tag, a, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(a || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) e.addEventListener(k.slice(2), v);
    else if (k === 'class') e.className = v;
    else if (k === 'value') e.value = v;
    else e.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat(9)) { if (c == null || c === false) continue; e.append(c.nodeType ? c : String(c)); }
  return e;
}
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const pd = (s) => { const [y, m, d] = String(s || '').split('-').map(Number); return y ? new Date(y, m - 1, d || 1) : null; };
const MONFULL = ['January','February','March','April','May','June','July','August','September','October','November','December'];
const MON = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
const DOW = ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const fd = (s) => { const d = pd(s); return d ? DOW[d.getDay()] + ' ' + MON[d.getMonth()] + ' ' + d.getDate() : ''; };
const fdr = (a, b) => (!b || b === a ? fd(a) : fd(a) + ' to ' + fd(b));
// Today in Philippine time (NFR-24), whatever the device's own time zone.
const manilaToday = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date());
const safeUrl = (u) => (/^https:\/\//i.test(String(u || '')) ? String(u) : '');
const AREAS = ['North Luzon','Central Luzon','South Luzon','Western Visayas (Iloilo, Bacolod)','Cebu','Other Visayas','Mindanao'];
const ASKS = [['attend', 'Attend'], ['booth', 'Booth'], ['speaking', 'Speaking slot'], ['collaterals', 'Collaterals or giveaways'], ['sponsorship', 'Sponsorship']];
const RQLABEL = { pending: 'Pending', approved: 'Approved', partial: 'Approved with changes', declined: 'Declined', revise: 'Sent back for changes', dropped: 'Dropped', withdrawn: 'Withdrawn' };
const RQCHIP = { pending: 's-pending', revise: 's-proposed', approved: 's-open', partial: 's-open' };
const peso = (n) => '₱' + Number(n || 0).toLocaleString('en-PH');
const STLABEL = { reserved: 'Partnerships only', open: 'Open', pending: 'Pending', assigned: 'Assigned', proposed: 'Proposed', cancelled: 'Cancelled' };

// Messages survive a page redraw: they live in state and drawMsg() puts them back after render().
let msg = null;
function toast(text, bad) {
  if (!S.session) return; // the sign-in page has its own message
  msg = { text, bad };
  clearTimeout(toast.t); toast.t = setTimeout(() => { msg = null; drawMsg(); }, bad ? 9000 : 4500);
  drawMsg();
}
function drawMsg() {
  const box = $('#msg'); if (!box) return;
  box.replaceChildren(...(msg ? [h('p', { style: msg.bad ? '' : 'background:var(--openbg);color:var(--open)', role: 'status' }, msg.text)] : []));
}

// ------------------------------------------------------------------ state
const S = {
  session: null, profile: null, teams: {}, events: [], creqs: [], reqs: [], decs: {}, decList: [], people: {}, users: [], pre: [], audit: null, auditFilter: { user: '', event: '' }, userSearch: '', ops: {}, photos: [], photoUrls: {}, opsPast: false,
  view: 'calendar', month: null, filter: 'all', region: '', sel: null, openMonths: new Set(), loaded: false,
};
// Role preview (CR-01): an admin can preview as a team lead (of a chosen team) or a viewer.
// The database applies the same preview, so these only decide what the screen offers.
const realAdmin = () => S.profile?.role === 'admin';
const previewing = () => realAdmin() && !!S.profile.preview_role;
const role = () => (previewing() ? S.profile.preview_role : S.profile?.role || 'viewer');
const isAdmin = () => role() === 'admin';
const isTL = () => role() === 'team_lead';
const myTeam = () => (!isTL() ? null : previewing() ? S.profile.preview_team_id : S.profile.team_id);
const teamName = (id) => S.teams[id]?.name || '';

// ------------------------------------------------------------------ data
async function loadProfile() {
  const { data, error } = await sb.from('profiles').select('*').eq('user_id', S.session.user.id).maybeSingle();
  if (error) throw error;
  S.profile = data;
}
async function loadAll() {
  const none = Promise.resolve({ data: [] }), viewer = role() === 'viewer';
  // Full request rows and decisions: Row Level Security returns only the user's own team's (admins: all).
  const [teams, events, creqs, reqs, decs, people, ops, photos, pre, sync, finds, contacts, invites] = await Promise.all([
    sb.from('teams').select('*').order('sort_order'),
    sb.from('events').select('*').order('start_date'),
    viewer ? none : sb.rpc('calendar_requests'),
    viewer ? none : sb.from('requests').select('*').order('created_at'),
    viewer ? none : sb.from('decisions').select('*').order('decided_at'),
    role() === 'admin' ? sb.from('profiles').select('user_id, full_name, email, role, team_id, created_at').order('full_name') : none,
    viewer ? none : sb.from('event_ops').select('*'),
    viewer ? none : sb.from('event_photos').select('*').order('uploaded_at'),
    role() === 'admin' ? sb.from('pre_assignments').select('*').order('created_at') : none,
    role() === 'admin' ? sb.from('audit_log').select('entity_id, action, outcome, details, created_at').eq('entity_type', 'calendar_sync')
      .neq('action', 'calendar_sync.retry').order('created_at', { ascending: false }).limit(1000) : none,
    role() === 'admin' ? sb.from('event_finds').select('*').order('start_date') : none,
    viewer ? none : sb.from('team_contacts').select('*').order('name', { nullsFirst: false }),
    role() === 'admin' ? sb.from('event_invites').select('*').order('requested_at') : none,
  ]);
  for (const r of [teams, events, creqs, reqs, decs, people, ops, photos]) if (r.error) throw r.error;
  S.pre = pre.error ? [] : pre.data || []; // empty until migration 5 is run
  S.finds = finds.error ? [] : finds.data || []; // empty until migration 7 is run (CR-05)
  S.contacts = contacts.error ? [] : contacts.data || []; // empty until migration 8 is run (CR-03)
  S.invites = invites.error ? [] : invites.data || [];
  S.sync = {}; // latest calendar sync result per event (CR-04)
  for (const a of sync.error ? [] : sync.data || []) if (!S.sync[a.entity_id]) S.sync[a.entity_id] = a;
  S.ops = Object.fromEntries((ops.data || []).map((o) => [o.event_id, o]));
  S.photos = photos.data || [];
  S.users = people.data || [];
  S.people = Object.fromEntries(S.users.map((x) => [x.user_id, x.full_name || x.email]));
  S.decList = decs.data || [];
  S.teams = Object.fromEntries(teams.data.map((t) => [t.team_id, t]));
  S.events = events.data;
  S.creqs = creqs.data || [];
  S.reqs = reqs.data || [];
  S.decs = {};
  for (const d of decs.data || []) S.decs[d.request_id] = d; // ordered by time, so the latest wins
  S.loaded = true;
}
let reloadTimer = 0;
function scheduleReload() {
  clearTimeout(reloadTimer);
  reloadTimer = setTimeout(async () => {
    try { await refresh(); } catch (e) { toast(errText(e), 1); }
  }, 300);
}
async function refresh() {
  await loadProfile(); await loadAll(); render();
  if ($('#dlg').open && dlgRedraw) dlgRedraw();
}
let channel = null;
function subscribe() {
  if (channel) return;
  // Live updates (NFR-19): any change the user may see triggers a quiet reload.
  channel = sb.channel('calendar-changes');
  for (const table of ['events', 'requests', 'decisions', 'event_ops', 'profiles', 'teams', 'pre_assignments', 'event_finds', 'team_contacts', 'event_invites']) {
    channel.on('postgres_changes', { event: '*', schema: 'public', table }, scheduleReload);
  }
  channel.subscribe();
}
function errText(e) {
  const m = e?.message || String(e || '');
  if (!S.session && /permission denied|jwt/i.test(m)) return 'Your sign-in ended. Sign in again.';
  if (/fetch|network/i.test(m)) return "Can't reach the server. Check your connection and try again.";
  return m || 'Something went wrong. Try again.';
}

// ------------------------------------------------------------------ keeping what was typed (NFR-31)
// Text typed straight on a page, and photos chosen but not uploaded, stay in place when a live update redraws the page.
const typed = new Map(), picked = new Map(), uploading = new Map();
function keep(key, el) {
  el.dataset.keep = key; el.dataset.was = el.value;
  if (typed.has(key)) el.value = typed.get(key);
  el.addEventListener(el.tagName === 'SELECT' ? 'change' : 'input', () => (el.value === el.dataset.was ? typed.delete(key) : typed.set(key, el.value)));
  return el;
}
// Saved: stop keeping it, unless the person typed more while it was being saved.
const forget = (...saved) => { for (const [el, v] of saved) { el.dataset.was = v; if (el.value === v) typed.delete(el.dataset.keep); } };
// If the sign-in ends while someone is typing, their work is kept on this device for an hour and put back after they sign in.
const DRAFT_KEY = 'pec-draft', DRAFT_MINUTES = 60;
let dlgSpec = null; // how to open the current form again
const fieldsOf = (form) => [...form.querySelectorAll('input,textarea,select')];
function saveDraft() {
  const form = $('#dlg').open && dlgSpec ? $('#dlg form') : null;
  if (!form && !typed.size) return false;
  const values = form && fieldsOf(form).map((f) => (f.type === 'checkbox' ? f.checked : f.value));
  try { localStorage.setItem(DRAFT_KEY, JSON.stringify({ user: S.session.user.id, at: Date.now(), page: S.view, typed: [...typed], form: form && { ...dlgSpec, values } })); return true; } catch { return false; }
}
function restoreDraft() {
  let d = null;
  try { d = JSON.parse(localStorage.getItem(DRAFT_KEY)); } catch { /* not ours */ }
  if (!d || d.user !== S.session.user.id || Date.now() - d.at > DRAFT_MINUTES * 6e4) { localStorage.removeItem(DRAFT_KEY); return false; }
  if (d.typed.length) { if (tabsFor().some(([k]) => k === d.page)) { S.view = d.page; history.replaceState(null, '', '#' + d.page); } for (const [k, v] of d.typed) typed.set(k, v); render(); }
  if (!d.form) { localStorage.removeItem(DRAFT_KEY); toast('What you typed is back. Check it, then save.'); return true; }
  if (REOPEN[d.form.k](d.form) === false) { localStorage.removeItem(DRAFT_KEY); toast('The form you had open can no longer be sent, because the event or request has changed.', 1); return false; }
  const fields = fieldsOf($('#dlg form')); // the draft stays saved until this form is sent or closed
  if (fields.length === d.form.values.length) fields.forEach((f, i) => {
    const v = d.form.values[i], was = f.value;
    if (f.type === 'checkbox') f.checked = v; else { f.value = v; if (f.tagName === 'SELECT' && f.selectedIndex < 0) f.value = was; }
    f.dispatchEvent(new Event('change'));
  });
  $('#dlg form').prepend(h('p', { class: 'small', role: 'status', style: 'margin:0;background:var(--openbg);color:var(--open);padding:8px 12px;border-radius:10px' }, 'What you typed before your sign-in ended is back. Check it, then send it.'));
  (fields.find((f) => f.tagName === 'TEXTAREA') || fields.find((f) => f.type !== 'checkbox'))?.focus(); // not on Close, where Enter would drop it
  return true;
}
const REOPEN = {
  request: (d) => { const event = S.events.find((e) => e.event_id === d.event), edit = S.reqs.find((r) => r.request_id === d.edit);
    if ((d.event && !event) || (d.edit && edit?.status !== 'revise') || !(isTL() || (isAdmin() && d.admin))) return false;
    requestForm({ kind: d.kind, event, edit, admin: d.admin, id: d.id }); },
  event: (d) => { const event = S.events.find((e) => e.event_id === d.event), find = newFinds().find((f) => f.find_id === d.find);
    if (!isAdmin() || (d.event && !event) || (d.find && !find)) return false;
    eventForm({ event, find, id: d.id }); },
  decide: (d) => { const q = S.reqs.find((x) => x.request_id === d.id); if (!isAdmin() || !['pending', 'revise'].includes(q?.status)) return false; decideForm(q); },
  am: (d) => { const c = (S.contacts || []).find((x) => x.contact_id === d.id); if (role() === 'viewer' || !S.teams[d.team] || (d.id && !c)) return false; amForm(d.team, c); },
  pre: (d) => { const x = S.pre.find((y) => y.pre_assignment_id === d.id); if (!isAdmin() || !x) return false; preEdit(x); },
  user: (d) => { const u = S.users.find((y) => y.user_id === d.id); if (!isAdmin() || !u) return false; userForm(u); },
  team: (d) => { if (!isAdmin() || (d.id && !S.teams[d.id])) return false; teamForm(S.teams[d.id]); },
};
// A second click on the same button does nothing while the first one is still being saved.
const running = new Set();
async function once(key, fn) {
  if (running.has(key)) return; running.add(key);
  try { await fn(); } finally { running.delete(key); }
}

// ------------------------------------------------------------------ status logic
const queueOf = (eventId) => S.creqs.filter((r) => r.kind === 'join' && r.event_id === eventId && ['pending', 'revise'].includes(r.status))
  .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
const proposals = () => S.creqs.filter((r) => r.kind === 'propose' && !r.event_id);
function evState(e) {
  if (e.status === 'cancelled') return 'cancelled';
  if (e.partnerships_only) return 'reserved';
  if (e.assigned_team_id) return 'assigned';
  return queueOf(e.event_id).length ? 'pending' : 'open';
}
const pTag = (e) => (e && e.partnerships_attending && !e.partnerships_only ? ' + Partnerships' : '');
const teamOf = (e) => (e.partnerships_only ? 'Partnerships' : e.assigned_team_id ? teamName(e.assigned_team_id) + pTag(e) : e.partnerships_attending ? 'Partnerships' : '');
const inRegion = (r) => !S.region || (S.region === 'Regional' ? r && r !== 'Metro Manila' && r !== 'Online' : r === S.region);

function items() {
  const mine = myTeam();
  const out = [];
  for (const e of S.events) {
    out.push({ kind: 'ev', id: e.event_id, title: e.title, start: e.start_date, end: e.end_date || e.start_date, st: evState(e), region: e.region, ev: e,
      mine: !!mine && (e.assigned_team_id === mine || queueOf(e.event_id).some((r) => r.team_id === mine)) });
  }
  for (const r of proposals()) {
    out.push({ kind: 'prop', id: r.request_id, title: r.proposed_title, start: r.proposed_start, end: r.proposed_end || r.proposed_start, st: 'proposed', region: r.proposed_region, r,
      mine: !!mine && r.team_id === mine });
  }
  return out.filter((i) => i.start && inRegion(i.region))
    .filter((i) => S.filter === 'all' || (S.filter === 'mine' ? i.mine : i.st === S.filter))
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
}
function itemLabel(i) {
  if (i.st === 'reserved') return i.title + ' · Partnerships only';
  if (i.st === 'assigned') return i.title + ' · ' + teamOf(i.ev);
  if (i.st === 'pending') return i.title + ' · ' + queueOf(i.id).length + '/' + QUEUE_MAX + pTag(i.ev);
  if (i.st === 'proposed') return i.title + ' · ' + i.r.team_name;
  return i.title + (i.kind === 'ev' ? pTag(i.ev) : '');
}
function chipOf(i, full) {
  const label = i.st === 'assigned' ? (full ? 'Assigned: ' : '') + teamOf(i.ev)
    : i.st === 'pending' ? 'Pending ' + queueOf(i.id).length + '/' + QUEUE_MAX + pTag(i.ev)
    : STLABEL[i.st] + (i.kind === 'ev' ? pTag(i.ev) : '');
  return h('span', { class: 'chip s-' + i.st + (i.mine ? ' s-mine' : '') }, label);
}
const itemMeta = (i) => [i.kind === 'ev' ? [i.ev.time_text, [i.ev.venue, i.ev.city].filter(Boolean).join(', ')].filter(Boolean).join(' · ')
  : [i.r.proposed_venue, 'proposed by ' + i.r.team_name].filter(Boolean).join(', '), i.region].filter(Boolean).join(' · ');

// ------------------------------------------------------------------ sign-in page (UC 01)
function renderSignIn(note) {
  const email = h('input', { type: 'email', id: 'email', placeholder: 'name@' + COMPANY_DOMAIN, autocomplete: 'email', required: true });
  const err = h('p', { class: 'err', hidden: !note || null, role: 'alert' }, note || '');
  const sent = h('p', { class: 'mut', hidden: true });
  const btn = h('button', { type: 'submit', class: 'pri' }, 'Send sign-in link');
  const form = h('form', { class: 'signin-form', onsubmit: async (e) => {
    e.preventDefault(); err.hidden = true; sent.hidden = true;
    const v = email.value.trim().toLowerCase();
    if (!v.endsWith('@' + COMPANY_DOMAIN)) { err.textContent = 'Sign in with your First Circle account (@' + COMPANY_DOMAIN + ').'; err.hidden = false; return; }
    btn.disabled = true; btn.textContent = 'Sending…';
    const { error } = await sb.auth.signInWithOtp({ email: v, options: { emailRedirectTo: location.origin + location.pathname } });
    btn.disabled = false; btn.textContent = 'Send sign-in link';
    if (error) { err.textContent = signInError(error); err.hidden = false; return; }
    sent.textContent = 'Check your inbox at ' + v + ' and open the sign-in link on this device.'; sent.hidden = false;
  } }, h('label', {}, 'Work email', email), btn, sent);
  const google = h('button', { type: 'button', class: 'pri', onclick: () => {
    if (SIGN_IN.googlePage) { location.assign(SIGN_IN.googlePage + '?state=' + newSignInState()); return; }
    sb.auth.signInWithOAuth({ provider: 'google',
      options: { redirectTo: location.origin + location.pathname, queryParams: { hd: COMPANY_DOMAIN, prompt: 'select_account' } } });
  } }, 'Sign in with Google');
  const showGoogle = SIGN_IN.googlePage || SIGN_IN.google;
  if (showGoogle) btn.classList.remove('pri');
  signInCard(h('h1', {}, 'Sign in'),
    h('p', { class: 'mut' }, 'Use your First Circle account.'),
    err,
    showGoogle ? google : null,
    showGoogle && SIGN_IN.email ? h('p', { class: 'mut small signin-or' }, 'Trouble with Google? Get a sign-in link by email.') : null,
    SIGN_IN.email ? form : null);
}
function signInCard(...kids) {
  $('#app').replaceChildren(h('main', { class: 'signin' },
    h('div', { class: 'signin-card' },
      h('div', { class: 'brand' }, h('img', { class: 'logo', src: import.meta.env.BASE_URL + 'logo.svg', alt: '', width: 30, height: 30 }), h('span', {}, 'Partnerships', h('small', {}, 'Events calendar'))),
      kids,
      h('p', { class: 'version' }, 'Test Build Version ' + APP_VERSION))));
}
// The device is still signed in, but the server can't be reached (FR-62): keep the sign-in and keep trying.
function renderReconnect() {
  signInCard(h('h1', {}, "Can't connect"),
    h('p', { class: 'mut', role: 'status' }, "You're still signed in. The calendar opens as soon as the connection is back."),
    h('button', { type: 'button', class: 'pri', onclick: () => location.reload() }, 'Try again'),
    h('button', { type: 'button', onclick: signOut }, 'Sign out on this device'));
}
// Each Google sign-in gets a random value that only this browser knows. A code that comes back without it is refused,
// so no one can sign this browser in to an account the user did not choose (NFR-39).
const STATE_KEY = 'pec-signin-state', STATE_MINUTES = 15;
function savedSignInState() {
  try { const s = JSON.parse(localStorage.getItem(STATE_KEY)); return s && Date.now() - s.at < STATE_MINUTES * 6e4 ? s.v : null; } catch { return null; }
}
function newSignInState() {
  const v = savedSignInState() || Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, '0')).join('');
  localStorage.setItem(STATE_KEY, JSON.stringify({ v, at: Date.now() }));
  return v;
}
function takeSignInReturn() {
  const p = new URLSearchParams(location.hash.slice(1));
  if (!p.has('signin')) return null;
  history.replaceState(null, '', location.pathname);
  return { code: p.get('signin'), state: p.get('state') };
}
// A link from an email or the shared calendar opens one page. Signing in replaces the address, so the page is remembered
// and opened afterwards (FR-67). A sign-in link by email lasts an hour, so the page is kept that long.
const PAGE_KEY = 'pec-open-after-signin', PAGE_MINUTES = 60;
function rememberPage() {
  const page = location.hash.slice(1);
  if (/^(e-[0-9a-f-]{36}|my|approvals|finds|ops|teams)$/.test(page)) localStorage.setItem(PAGE_KEY, JSON.stringify({ page, at: Date.now() }));
}
function openRememberedPage() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(PAGE_KEY)); } catch { /* not ours */ }
  localStorage.removeItem(PAGE_KEY);
  if (saved && !location.hash.slice(1) && Date.now() - saved.at < PAGE_MINUTES * 6e4) history.replaceState(null, '', '#' + saved.page);
}
async function finishSignIn({ code, state }, current) {
  const expected = savedSignInState();
  localStorage.removeItem(STATE_KEY);
  // A used or unknown code never signs anyone out: a device that is already signed in just carries on.
  const refuse = (why) => (current ? start(current) : renderSignIn(why));
  if (!expected || state !== expected) return refuse('This sign-in was not started in this browser, or took too long. Sign in again.');
  signInCard(h('h1', {}, 'Signing you in…'));
  const { data, error } = await sb.auth.verifyOtp({ token_hash: code, type: 'email' });
  if (!error) return start(data.session);
  refuse(isAuthRetryableFetchError(error) ? "Can't reach the server. Check your connection and sign in again."
    : 'That sign-in has expired or was already used. Sign in again.');
}
function signInError(error) {
  const m = error?.message || '';
  if (/database error|first circle/i.test(m)) return 'Sign in with your First Circle account (@' + COMPANY_DOMAIN + ').';
  if (/rate limit|too many/i.test(m)) return 'Too many sign-in emails. Wait a few minutes and try again.';
  return m || "Couldn't send the link. Try again.";
}

// ------------------------------------------------------------------ shell
const ICONS = { calendar: 'M3 9h18M8 2v4M16 2v4M5 4h14a2 2 0 0 1 2 2v13a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z',
  approvals: 'M9 11l3 3 8-8M20 12v6a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3V6a3 3 0 0 1 3-3h9', ops: 'M4 6h16M4 12h16M4 18h10',
  teams: 'M9 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM2 21a7 7 0 0 1 14 0M16 4a4 4 0 0 1 0 8M22 21a7 7 0 0 0-4-6.3',
  my: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
  finds: 'M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16zM21 21l-4.3-4.3M11 8v6M8 11h6' };
function icon(k) {
  const ns = 'http://www.w3.org/2000/svg', sv = document.createElementNS(ns, 'svg'), pa = document.createElementNS(ns, 'path');
  sv.setAttribute('viewBox', '0 0 24 24'); sv.setAttribute('aria-hidden', 'true'); pa.setAttribute('d', ICONS[k] || ICONS.calendar); sv.append(pa); return sv;
}
// Pages per role (FR-04).
function tabsFor() {
  const t = [['calendar', 'Calendar']];
  if (isTL()) t.push(['my', 'My team']);
  if (isAdmin()) {
    const n = S.reqs.filter((r) => r.status === 'pending').length;
    t.push(['approvals', 'Approvals', n], ['finds', 'New finds', newFinds().length], ['ops', 'Event ops'], ['teams', 'Teams']);
  }
  return t;
}
function roleChip() {
  if (isAdmin()) return 'Admin';
  const label = isTL() ? 'Team lead · ' + teamName(myTeam()) : 'Viewer';
  return previewing() ? 'Previewing: ' + label : label;
}
// Outline around the whole screen, with a 'Previewing as …' label and a Stop button, while an admin previews (FR-49, FR-50).
const previewName = () => (isTL() ? 'Team lead' : 'Viewer');
function previewFrame() {
  if (!previewing()) return null;
  return h('div', { class: 'preview-frame' },
    h('div', { class: 'preview-tag', role: 'status' },
      h('span', {}, h('b', {}, 'Previewing as ' + previewName() + (isTL() ? ' · ' + teamName(myTeam()) : '')),
        h('span', { class: 'small' }, isTL() ? ' Anything you send or change is saved for this team.' : '')),
      h('button', { type: 'button', onclick: () => setPreview(null) }, 'Stop Previewing as ' + previewName())));
}
// Choose a role to preview (FR-47).
function previewForm() {
  const roleSel = h('select', {}, h('option', { value: 'team_lead' }, 'Team lead'), h('option', { value: 'viewer' }, 'Viewer'));
  const teamSel = h('select', {}, h('option', { value: '' }, 'Pick a team'), Object.values(S.teams).map((t) => h('option', { value: t.team_id }, t.name)));
  const teamField = field('Team', teamSel);
  roleSel.addEventListener('change', () => { teamField.hidden = roleSel.value !== 'team_lead'; });
  const err = h('p', { class: 'err', hidden: true, role: 'alert' });
  const go = h('button', { type: 'submit', class: 'pri' }, 'Start preview');
  const form = h('form', { class: 'dlg', style: 'padding:0', novalidate: true, onsubmit: async (e) => {
    e.preventDefault(); err.hidden = true;
    if (roleSel.value === 'team_lead' && !teamSel.value) { err.textContent = 'Pick a team to preview.'; err.hidden = false; return; }
    go.disabled = true;
    const ok = await setPreview(roleSel.value, roleSel.value === 'team_lead' ? Number(teamSel.value) : null);
    go.disabled = false;
    if (ok) $('#dlg').close();
  } },
    h('p', { class: 'mut', style: 'margin:0' }, 'See and use the app exactly as a team lead or a viewer. In a team lead preview, anything you send or change is saved for that team and logged under your name. Your own role does not change.'),
    field('Preview as', roleSel), teamField, err,
    h('div', { class: 'acts' }, go, h('button', { type: 'button', onclick: () => $('#dlg').close() }, 'Cancel')));
  showDlg('Preview as another role', [form]); dlgRedraw = null;
}
async function setPreview(r, teamId) {
  const { error } = r ? await sb.rpc('start_preview', { p_role: r, p_team_id: teamId }) : await sb.rpc('end_preview');
  if (error) { toast(errText(error), 1); return false; }
  S.view = 'calendar'; S.sel = null; S.filter = 'all'; history.replaceState(null, '', '#calendar');
  try { await refresh(); } catch (x) { toast(errText(x), 1); return false; }
  toast(r ? 'Previewing as ' + previewName() + (isTL() ? ' · ' + teamName(myTeam()) : '') + '.' : 'Preview stopped. You are back to your admin view.');
  return true;
}
function render() {
  if (!S.session) return renderSignIn(S.ended);
  const at = document.activeElement?.dataset?.keep, sel = at && [document.activeElement.selectionStart, document.activeElement.selectionEnd];
  if (S.offline) return renderReconnect();
  if (!S.profile) return renderSignIn('Your account could not be set up. Sign in with your First Circle account.');
  const tabs = tabsFor();
  // A page the role cannot see (even from a typed address or a reload) falls back to the Calendar (FR-48).
  if (!tabs.some(([k]) => k === S.view)) { S.view = 'calendar'; if (!location.hash.startsWith('#e-')) history.replaceState(null, '', '#calendar'); }
  const main = h('main', { id: 'main' });
  $('#app').replaceChildren(previewFrame() || '', h('div', { class: 'shell' + (previewing() ? ' previewing' : '') },
    h('aside', { class: 'side', 'aria-label': 'Calendar sections' },
      h('div', { class: 'brand' }, h('img', { class: 'logo', src: import.meta.env.BASE_URL + 'logo.svg', alt: '', width: 30, height: 30 }), h('span', {}, 'Partnerships', h('small', {}, 'Events calendar'))),
      h('nav', { id: 'tabs', 'aria-label': 'Views' }, tabs.map(([k, l, n]) => h('a', { href: '#' + k, 'aria-current': S.view === k ? 'page' : null },
        icon(k), h('span', {}, l), n ? h('span', { class: 'n' }, String(n)) : null))),
      h('div', { class: 'who' }, h('span', { class: 'chip' }, roleChip()), h('span', { class: 'small' }, S.profile.full_name || S.profile.email),
        realAdmin() && !previewing() ? h('button', { type: 'button', onclick: previewForm }, 'Preview as…') : null,
        h('button', { type: 'button', id: 'replay', onclick: () => startTour() }, 'Replay tutorial'),
        h('button', { type: 'button', onclick: signOut }, 'Sign out')),
      h('div', { class: 'version' }, 'Test Build Version ' + APP_VERSION)),
    h('div', { class: 'content' }, h('div', { id: 'msg', 'aria-live': 'polite' }), main)));
  // Keep the preview label from covering the page: reserve its height at the top.
  const tag = $('.preview-tag'); document.documentElement.style.setProperty('--pv-h', tag ? tag.offsetHeight + 16 + 'px' : '0px');
  const view = { calendar: viewCalendar, my: viewMy, approvals: viewApprovals, finds: viewFinds, ops: viewOps, teams: viewTeams }[S.view] || viewCalendar;
  main.replaceChildren(...[view()].flat(9).filter(Boolean));
  const el = at && $('[data-keep="' + CSS.escape(at) + '"]'); // the cursor stays where the person was typing
  if (el) { el.focus({ preventScroll: true }); if (sel[0] != null) el.setSelectionRange(...sel); }
  drawMsg();
}
// My team (UC 06, UC 11, FR-41, FR-42): event packs for the team's events, then its requests and proposals.
function viewMy() {
  const today = manilaToday(), cut = ymd(new Date(pd(today).getTime() - 30 * 864e5));
  const packs = S.events.filter((e) => e.assigned_team_id === myTeam() && e.status !== 'cancelled' && (e.end_date || e.start_date) >= cut)
    .sort((a, b) => (a.start_date < b.start_date ? -1 : 1));
  const mine = S.reqs.filter((r) => r.team_id === myTeam()).sort((a, b) => ((b.updated_at || '') > (a.updated_at || '') ? 1 : -1));
  const evOf = (r) => S.events.find((e) => e.event_id === r.event_id);
  return [h('div', { class: 'bar' }, h('h2', {}, teamName(myTeam()) + ': event packs'),
      h('button', { type: 'button', class: 'pri', onclick: () => requestForm({ kind: 'propose' }) }, 'Propose an event')),
    h('p', { class: 'small mut' }, 'Only your team and Partnerships see these.'),
    packs.length ? packs.map(packCard) : h('div', { class: 'empty' }, 'When Partnerships approves your team for an event, its pack appears here.'),
    h('section', { style: 'margin-top:24px' }, amSection(myTeam(), 'Your account managers get Google Calendar invites when Partnerships sends them for your team\'s events. They do not need to sign in.')),
    h('section', { style: 'margin-top:24px' }, h('h3', {}, 'Your team’s requests'),
    mine.length ? h('ol', { class: 'q' }, mine.map((r) => {
      const ev = evOf(r), title = r.kind === 'join' ? ev?.title : r.proposed_title, dates = r.kind === 'join' ? ev && fdr(ev.start_date, ev.end_date) : fdr(r.proposed_start, r.proposed_end);
      return h('li', {}, h('div', { class: 'hd' }, h('span', {}, (r.kind === 'propose' ? 'Proposal: ' : '') + (title || 'Event')), h('span', { class: 'chip ' + (RQCHIP[r.status] || 's-assigned') }, RQLABEL[r.status])),
        dates ? h('div', { class: 'small mut' }, dates) : null, asksChips(reqAsks(r), decAsks(r)), decNote(r),
        r.drop_asked && ['approved', 'partial'].includes(r.status) ? h('div', { class: 'small mut' }, 'Drop requested. Partnerships will confirm.') : null,
        h('div', { class: 'acts' }, r.event_id ? h('a', { href: '#e-' + r.event_id }, 'Open event') : null,
          r.status === 'revise' ? h('button', { type: 'button', class: 'pri', onclick: () => requestForm(r.kind === 'join' ? { kind: 'join', event: ev, edit: r } : { kind: 'propose', edit: r }) }, 'Edit and resubmit') : null,
          ['pending', 'revise'].includes(r.status) ? h('button', { type: 'button', class: 'warn', onclick: () => withdraw(r) }, 'Withdraw') : null));
    })) : h('div', { class: 'empty' }, 'No requests yet. Open an event on the calendar to request it, or propose one.'))];
}
function packCard(e) {
  const o = S.ops[e.event_id] || {}, ar = S.reqs.find((r) => r.request_id === e.assigned_request_id);
  const done = CHECK.filter(([k]) => o['chk_' + k]).length, qr = safeUrl(o.qr_url);
  const photos = S.photos.filter((p) => p.event_id === e.event_id && p.uploaded_by === S.session.user.id);
  const file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp,image/gif', multiple: true, 'aria-label': 'Choose photos', style: 'max-width:320px', disabled: uploading.has(e.event_id), onchange: () => picked.set(e.event_id, file.files) });
  if (picked.has(e.event_id)) file.files = picked.get(e.event_id);
  const up = h('button', { type: 'button', 'data-up': e.event_id, disabled: uploading.has(e.event_id), onclick: () => uploadPhotos(e, file) }, uploading.get(e.event_id) || 'Upload photos');
  return h('div', { class: 'card' },
    h('h3', {}, h('a', { href: '#e-' + e.event_id }, e.title)),
    h('div', { class: 'meta' }, [fdr(e.start_date, e.end_date), e.time_text, [e.venue, e.city].filter(Boolean).join(', ')].filter(Boolean).join(' · ')),
    ar ? h('div', {}, h('b', {}, 'Approved: '), asksText(decAsks(ar) || {}).join(', ') || '–') : null, ar ? decNote(ar) : null,
    o.brief ? h('p', { style: 'white-space:pre-wrap;margin:8px 0' }, h('b', {}, 'Brief: '), o.brief) : h('p', { class: 'mut small' }, 'Partnerships will add the brief here.'),
    qr ? h('div', { class: 'qrbox' }, qrImg(qr), h('div', {}, h('b', {}, 'QR intake form'), h('br'), h('a', { href: qr, target: '_blank', rel: 'noopener' }, 'Open form'), ' ',
      h('button', { type: 'button', onclick: () => navigator.clipboard?.writeText(qr).then(() => toast('Link copied.'), () => toast('Copy failed. Open the form and copy the link from there.', 1)) }, 'Copy link')))
      : h('p', { class: 'mut small' }, 'Partnerships will add your QR intake form here.'),
    h('div', { class: 'small mut' }, 'Ops checklist: ' + done + ' of ' + CHECK.length + ' done'),
    h('h3', { style: 'font-size:16px;margin-top:12px' }, 'Your photos (' + photos.length + ')'),
    photos.length ? photoGrid(photos) : h('p', { class: 'small mut', style: 'margin:4px 0' }, 'Upload photos after the event for documentation.'),
    h('div', { class: 'acts' }, file, up));
}
function qrImg(url) {
  const c = document.createElement('canvas');
  new QRious({ element: c, value: url, size: 132, level: 'M' });
  c.setAttribute('role', 'img'); c.setAttribute('aria-label', 'QR code for the intake form');
  return c;
}
// Photos are shrunk in the browser before upload (NFR-10): longest side 1600 px, JPEG, about 300 KB.
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], MAX_PX = 1600, TARGET_BYTES = 300 * 1024;
async function shrink(f) {
  const bmp = await createImageBitmap(f).catch(() => { throw new Error('this file cannot be opened as a photo'); });
  let blob;
  // Try 1600 px first; if a photo is still too heavy at the lowest quality, try 1280 px.
  for (const px of [MAX_PX, 1280]) {
    const k = Math.min(1, px / Math.max(bmp.width, bmp.height)), c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    const g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); g.drawImage(bmp, 0, 0, c.width, c.height);
    for (const q of [0.82, 0.72, 0.62, 0.52]) {
      blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', q));
      if (blob && blob.size <= TARGET_BYTES) { bmp.close?.(); return blob; }
    }
  }
  bmp.close?.();
  return blob; // still a little over: upload it anyway, well under the 10 MB limit
}
async function uploadPhotos(e, input) {
  const files = [...input.files];
  if (uploading.has(e.event_id)) return;
  if (!files.length) return toast('Choose one or more photos first.', 1);
  if (files.length > 15) return toast('Upload up to 15 photos at a time.', 1); // FR-42
  const bad = files.filter((f) => !PHOTO_TYPES.includes(f.type));
  if (bad.length) return toast(bad[0].name + ' is not a photo. Use JPEG, PNG, WebP or GIF.', 1);
  input.disabled = true;
  // The page may be redrawn while photos upload, so the button is looked up each time.
  const say = (t) => { t ? uploading.set(e.event_id, t) : uploading.delete(e.event_id); const b = $('[data-up="' + e.event_id + '"]'); if (b) { b.textContent = t || 'Upload photos'; b.disabled = !!t; } };
  let ok = 0; const failed = [];
  for (const [i, f] of files.entries()) {
    say('Uploading ' + (i + 1) + ' of ' + files.length + '…');
    try {
      const blob = await shrink(f);
      if (!blob) throw new Error('could not read the photo');
      const path = e.event_id + '/' + crypto.randomUUID() + '.jpg';
      const { error: upErr } = await sb.storage.from('event-photos').upload(path, blob, { contentType: 'image/jpeg', upsert: false });
      if (upErr) throw upErr;
      const name = f.name.replace(/\.[^.]+$/, '').slice(0, 240) + '.jpg';
      const { error: rowErr } = await sb.from('event_photos').insert({ event_id: e.event_id, uploaded_by: S.session.user.id, storage_path: path, file_name: name, mime_type: 'image/jpeg', size_bytes: blob.size });
      if (rowErr) throw rowErr;
      ok++;
    } catch (x) { failed.push(f.name + ' (' + errText(x) + ')'); }
  }
  say(null); picked.delete(e.event_id); input.disabled = false; input.value = '';
  if (failed.length) toast((ok ? ok + ' uploaded. ' : '') + 'Not uploaded: ' + failed.join('; '), 1);
  else toast(ok + ' photo' + (ok > 1 ? 's' : '') + ' uploaded. Partnerships can see them.');
  await refresh().catch((x) => toast(errText(x), 1));
}
function viewSoon() {
  const names = { my: 'My team', approvals: 'Approvals', ops: 'Event ops', teams: 'Teams' };
  return [h('div', { class: 'bar' }, h('h2', {}, names[S.view])), h('div', { class: 'empty' }, 'This page is being built. It arrives in the next update.')];
}
let leaving = false; // signing out on purpose keeps nothing on this device
function clearSession() {
  S.session = null; S.profile = null; S.loaded = false; S.offline = false;
  if (channel) { sb.removeChannel(channel); channel = null; }
  typed.clear(); picked.clear();
}
async function signOut() {
  leaving = true; localStorage.removeItem(DRAFT_KEY); S.ended = null;
  if (previewing()) await sb.rpc('end_preview'); // signing out ends a preview (FR-50)
  await sb.auth.signOut({ scope: 'local' }); // this device only (FR-02): the user's other devices stay signed in
  leaving = false; clearSession();
  render();
}
function route() {
  const hsh = location.hash.slice(1), was = S.view;
  if (hsh.startsWith('e-')) {
    S.view = 'calendar'; S.sel = { k: 'ev', id: hsh.slice(2) };
    const d = pd(S.events.find((e) => e.event_id === S.sel.id)?.start_date); // show the event's month
    if (d) S.month = new Date(d.getFullYear(), d.getMonth(), 1);
  }
  else S.view = hsh || 'calendar';
  if (S.view !== was) { typed.clear(); picked.clear(); } // leaving a page drops what was not saved
  render();
}
addEventListener('hashchange', route);

// ------------------------------------------------------------------ calendar (UC 03, FR-10 to FR-15)
function viewCalendar() {
  const today = manilaToday();
  if (!S.month) { const d = pd(today); S.month = new Date(d.getFullYear(), d.getMonth(), 1); }
  const m = S.month, list = items();
  const page = h('div', { class: 'ph' }, h('div', {}, h('h1', {}, 'Events calendar'),
    h('p', {}, role() === 'viewer' ? 'Every published event and who has it.' : 'Every event and who has it. Team leads request open events; up to 3 teams can queue.')),
    isTL() ? h('button', { type: 'button', class: 'pri', onclick: () => requestForm({ kind: 'propose' }) }, 'Propose an event')
      : isAdmin() ? h('button', { type: 'button', class: 'pri', onclick: () => eventForm({}) }, 'Add event') : null);
  const head = h('div', { class: 'bar' }, h('h2', {}, MON[m.getMonth()] + ' ' + m.getFullYear()),
    h('div', { class: 'ctl' },
      h('button', { type: 'button', 'aria-label': 'Previous month', onclick: () => { S.month = new Date(m.getFullYear(), m.getMonth() - 1, 1); render(); } }, '‹'),
      h('button', { type: 'button', onclick: () => { const d = pd(manilaToday()); S.month = new Date(d.getFullYear(), d.getMonth(), 1); render(); } }, 'Today'),
      h('button', { type: 'button', 'aria-label': 'Next month', onclick: () => { S.month = new Date(m.getFullYear(), m.getMonth() + 1, 1); render(); } }, '›'),
      h('select', { id: 'region', 'aria-label': 'Region', onchange: (e) => { S.region = e.target.value; render(); } },
        h('option', { value: '' }, 'All regions'),
        h('option', { value: 'Metro Manila', selected: S.region === 'Metro Manila' || null }, 'Metro Manila'),
        h('optgroup', { label: 'Regional' }, h('option', { value: 'Regional', selected: S.region === 'Regional' || null }, 'All regional'),
          AREAS.map((r) => h('option', { value: r, selected: S.region === r || null }, r))),
        h('option', { value: 'Online', selected: S.region === 'Online' || null }, 'Online'))));
  const keyList = [['all', 'All', ''], ['open', 'Open', 's-open'], ['pending', 'Pending', 's-pending'], ['assigned', 'Assigned', 's-assigned']];
  if (isAdmin()) keyList.push(['reserved', 'Partnerships only', 's-reserved']);
  if (role() !== 'viewer') keyList.push(['proposed', 'Proposed', 's-proposed']);
  if (isTL()) keyList.push(['mine', 'My team', 's-mine']);
  const keys = h('div', { class: 'keys', role: 'group', 'aria-label': 'Show' }, keyList.map(([k, l, c]) =>
    h('button', { type: 'button', class: c || '', 'aria-pressed': String(S.filter === k), onclick: () => { S.filter = k; render(); } }, l)));
  const grid = h('div', { class: 'cal' }, DOW.map((d) => h('div', { class: 'dh' }, d)));
  const first = new Date(m.getFullYear(), m.getMonth(), 1 - m.getDay());
  for (let i = 0; i < 42; i++) {
    const d = new Date(first.getFullYear(), first.getMonth(), first.getDate() + i), ds = ymd(d);
    if (i === 35 && d.getMonth() !== m.getMonth()) break;
    const day = list.filter((x) => x.start <= ds && x.end >= ds);
    grid.append(h('div', { class: 'd click' + (d.getMonth() !== m.getMonth() ? ' out' : '') + (ds === today ? ' today' : '') + (day.length ? ' has' : ''),
      role: 'button', tabindex: '0', 'aria-label': 'Events on ' + fd(ds),
      onclick: (e) => { if (!e.target.closest('button')) dayList(ds); },
      onkeydown: (e) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); dayList(ds); } } },
      h('div', { class: 'dn' }, h('b', {}, String(d.getDate())), day.length ? h('span', { class: 'cnt', 'aria-label': day.length + ' event' + (day.length > 1 ? 's' : '') }, String(day.length)) : null),
      day.slice(0, 3).map((x) => h('button', { type: 'button', class: 'ev s-' + x.st + (x.mine ? ' s-mine' : '') + (S.sel && S.sel.id === x.id ? ' sel' : ''), title: itemLabel(x), onclick: () => openItem(x) }, itemLabel(x))),
      day.length > 3 ? h('button', { type: 'button', class: 'more', onclick: () => dayList(ds) }, '+' + (day.length - 3) + ' more') : null));
  }
  const row = (x) => h('div', { class: 'row', tabindex: '0', role: 'button', onclick: () => openItem(x), onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openItem(x); } } },
    h('div', { class: 'dt' }, fd(x.start).slice(4), h('span', {}, fd(x.start).slice(0, 3) + (x.end !== x.start ? ' to ' + fd(x.end).slice(4) : ''))),
    h('div', {}, h('div', { class: 't' }, x.title || 'Untitled'), h('div', { class: 'm' }, itemMeta(x))), chipOf(x));
  // Coming up: the next 12 months, grouped by month (FR-11).
  const now = pd(today), months = [];
  for (let k = 0; k < 12; k++) {
    const a = new Date(now.getFullYear(), now.getMonth() + k, 1), b = new Date(a.getFullYear(), a.getMonth() + 1, 0);
    const ms = k === 0 ? today : ymd(a), me = ymd(b);
    months.push({ key: ymd(a).slice(0, 7), label: MONFULL[a.getMonth()] + ' ' + a.getFullYear(), list: list.filter((x) => x.start <= me && x.end >= ms) });
  }
  const cnt = (n) => n + ' event' + (n === 1 ? '' : 's');
  const body = (mo) => (mo.list.length ? mo.list.map(row) : h('p', { class: 'none' }, 'No events yet.'));
  const [cur, ...rest] = months;
  const agenda = h('section', { class: 'agenda' }, h('h3', {}, 'Coming up'),
    h('div', { class: 'mo fixed' }, h('div', { class: 'mh' }, h('b', {}, cur.label), h('span', {}, cnt(cur.list.length))), body(cur)),
    rest.map((mo) => h('details', { class: 'mo', open: S.openMonths.has(mo.key) || null, ontoggle: (e) => { e.target.open ? S.openMonths.add(mo.key) : S.openMonths.delete(mo.key); } },
      h('summary', { class: 'mh' }, h('b', {}, mo.label), h('span', {}, cnt(mo.list.length))), body(mo))));
  // Test entries notice for admins (FR-22).
  const tests = isAdmin() && S.events.some((e) => e.is_test)
    ? h('div', { class: 'card gcal', style: 'background:var(--propbg);border-color:transparent' }, h('span', { class: 'small' }, 'Test entries are on the calendar so you can check the look and the flow. Clear them before you share the calendar with team leads.'),
      h('button', { type: 'button', class: 'warn', onclick: clearTests }, 'Clear test entries'))
    : null;
  const monthEnd = ymd(new Date(m.getFullYear(), m.getMonth() + 1, 0));
  const counts = ['open', 'pending', 'assigned', 'reserved', 'proposed'].filter((k) => isAdmin() || k !== 'reserved')
    .map((k) => [k, list.filter((x) => x.st === k && x.end >= ymd(m) && x.start <= monthEnd).length]);
  const sel = selectedPanel();
  const panel = h('aside', { class: 'panel', id: 'panel', 'aria-label': 'Selected event' }, sel
    ? [h('div', { class: 'x' }, h('h2', {}, sel.title), h('button', { type: 'button', 'aria-label': 'Close', onclick: () => { S.sel = null; history.replaceState(null, '', '#calendar'); render(); } }, '✕')), ...sel.body]
    : [h('h2', {}, 'Select an event'), h('p', { class: 'mut', style: 'margin:0' }, 'Click any event to see its status, queue and who has it.'),
       h('div', { class: 'stats' }, counts.map(([k, n]) => h('div', {}, h('span', { class: 'chip s-' + k }, STLABEL[k]), h('b', {}, String(n)))))]);
  return [tests, page, keys, h('div', { class: 'calrow' }, h('section', { class: 'calcard' }, head, h('div', { class: 'scroll' }, grid)), panel), agenda];
}

// ------------------------------------------------------------------ event details (FR-14)
const wide = () => matchMedia('(min-width: 1000px)').matches;
function openItem(x) {
  S.sel = { k: x.kind, id: x.id };
  if (x.kind === 'ev') history.replaceState(null, '', '#e-' + x.id);
  if (wide()) { if ($('#dlg').open) $('#dlg').close(); render(); return; }
  const draw = () => { const sel = selectedPanel(); if (sel) showDlg(sel.title, sel.body); else $('#dlg').close(); };
  draw(); dlgRedraw = draw;
}
function selectedPanel() {
  if (!S.sel) return null;
  if (S.sel.k === 'ev') {
    const e = S.events.find((v) => v.event_id === S.sel.id);
    return e ? { title: e.title, body: eventBody(e) } : null;
  }
  const r = proposals().find((v) => v.request_id === S.sel.id);
  return r ? { title: 'Proposed: ' + r.proposed_title, body: proposalBody(r) } : null;
}
function eventBody(e) {
  const st = evState(e), q = queueOf(e.event_id), today = manilaToday();
  const out = [
    h('div', { class: 'meta' }, e.is_test ? h('span', { class: 'chip s-proposed', style: 'margin-right:8px' }, 'Test entry') : null,
      [fdr(e.start_date, e.end_date), e.time_text, [e.venue, e.city].filter(Boolean).join(', '), e.region, e.event_type].filter(Boolean).join(' · ')),
    h('div', {}, h('span', { class: 'chip s-' + st }, st === 'pending' ? 'Pending, ' + q.length + ' of ' + QUEUE_MAX + ' in queue' : st === 'assigned' ? 'Assigned to ' + teamName(e.assigned_team_id) : STLABEL[st]),
      ' ', e.partnerships_attending && !e.partnerships_only ? h('span', { class: 'chip s-reserved' }, 'Partnerships attending') : null,
      ' ', e.status !== 'cancelled' && !e.assigned_team_id && !e.partnerships_only && e.start_date >= today ? h('span', { class: 'small mut' }, 'Team needed by ' + fd(e.assign_by)) : null),
  ];
  if (e.organizer) out.push(h('div', {}, h('b', {}, 'Organizer: '), e.organizer));
  if (e.notes) out.push(notesBlock(e));
  if (safeUrl(e.url)) out.push(h('a', { href: safeUrl(e.url), target: '_blank', rel: 'noopener' }, 'Event page'));
  const mine = myReqFor(e), past = (e.end_date || e.start_date) < today;
  if (isAdmin() && e.assigned_team_id) out.push(inviteBox(e));
  if (isAdmin()) out.push(h('div', { class: 'acts' }, h('button', { type: 'button', onclick: () => eventForm({ event: e }) }, 'Edit event'),
    e.status === 'cancelled' ? h('button', { type: 'button', onclick: () => setCancelled(e, false) }, 'Reopen')
      : h('button', { type: 'button', class: 'warn', onclick: () => setCancelled(e, true) }, 'Mark cancelled')), pshipBox(e, q), gcalBox(e));
  if (e.assigned_team_id) {
    const own = isTL() && e.assigned_team_id === myTeam(), ar = S.reqs.find((r) => r.request_id === e.assigned_request_id);
    if (own || isAdmin()) out.push(h('div', { class: 'card' }, h('b', {}, own ? 'Your team has this event.' : 'Assigned to ' + teamName(e.assigned_team_id)),
      ar ? asksChips(reqAsks(ar), decAsks(ar)) : null, ar && (own || isAdmin()) ? decNote(ar) : null,
      isAdmin() ? h('div', { class: 'acts' }, ar?.drop_asked ? h('span', { class: 'chip s-pending' }, teamName(e.assigned_team_id) + ' asked to be dropped') : null,
        h('button', { type: 'button', class: 'warn', onclick: () => dropTeam(e) }, 'Drop ' + teamName(e.assigned_team_id))) : null,
      own && ar ? h('div', { class: 'acts' }, h('a', { href: '#my' }, 'Open your team page'),
        ar.drop_asked ? h('span', { class: 'mut small' }, 'Drop requested. Partnerships will confirm.') : h('button', { type: 'button', class: 'warn', onclick: () => askDrop(ar) }, 'Ask to drop us')) : null));
  }
  if (e.partnerships_attending && !e.partnerships_only && !isAdmin()) out.push(h('p', { class: 'small mut', style: 'margin:0' }, 'Partnerships is also attending.'));
  if (role() !== 'viewer' && !e.partnerships_only) {
    out.push(h('h3', {}, e.assigned_team_id ? 'Waiting list (' + q.length + ')' : 'Queue (' + q.length + ' of ' + QUEUE_MAX + ')'));
    out.push(q.length && isAdmin() ? h('ol', { class: 'q' }, q.map((r, i) => reqCard(S.reqs.find((x) => x.request_id === r.request_id) || r, i === 0 && !e.assigned_team_id, e)))
      : q.length ? h('ol', { class: 'q' }, q.map((r, i) => h('li', { class: i === 0 && !e.assigned_team_id ? 'top' : '' },
      h('div', { class: 'hd' }, h('span', {}, (i + 1) + '. ' + r.team_name + (r.team_id === myTeam() ? ' (your team)' : '')), h('span', { class: 'chip ' + (r.status === 'revise' ? 's-proposed' : 's-pending') }, r.status === 'revise' ? 'Sent back for changes' : i === 0 ? 'First in line' : 'Waiting')))))
      : h('p', { class: 'mut' }, 'No requests yet.'));
  }
  if (isTL() && !e.partnerships_only && !e.assigned_team_id) {
    if (mine) {
      const st = mine.status;
      out.push(h('div', { class: 'card' }, h('b', {}, 'Your request: ' + RQLABEL[st]), decNote(mine), asksChips(reqAsks(mine)),
        h('div', { class: 'acts' }, st === 'revise' ? h('button', { type: 'button', class: 'pri', onclick: () => requestForm({ kind: 'join', event: e, edit: mine }) }, 'Edit and resubmit') : null,
          h('button', { type: 'button', class: 'warn', onclick: () => withdraw(mine) }, 'Withdraw'))));
    } else if (e.status === 'cancelled' || past) out.push(h('p', { class: 'mut' }, 'This event is closed for requests.'));
    else if (q.length >= QUEUE_MAX) out.push(h('p', { class: 'mut' }, 'The queue is full (' + QUEUE_MAX + ' teams). Check back: if a team drops out, a spot opens.'));
    else out.push(h('div', { class: 'acts' }, h('button', { type: 'button', class: 'pri', onclick: () => requestForm({ kind: 'join', event: e }) },
      q.length ? 'Join the queue (you would be #' + (q.length + 1) + ')' : 'Request this event')));
  }
  if (isAdmin() && !e.partnerships_only && !e.assigned_team_id && e.status !== 'cancelled' && !past && q.length < QUEUE_MAX)
    out.push(h('div', { class: 'acts' }, h('button', { type: 'button', onclick: () => requestForm({ kind: 'join', event: e, admin: true }) }, 'Add a request for a team')));
  if (role() === 'viewer' && !e.partnerships_only && !e.assigned_team_id) out.push(h('p', { class: 'small mut' }, 'Your team lead sends requests for your team.'));
  return out;
}
// ------------------------------------------------------------------ add, edit, cancel and clear events (UC 09, FR-16 to FR-19, FR-22)
const EVTYPES = ['Public', 'Member', 'Partner', 'Proposed by team'];
// id: made once per form, so sending it again after a lost reply never adds the event twice (NFR-31).
function eventForm({ event: e, date, find, id: newId = crypto.randomUUID() }) {
  const E = e || find || {}, inp = (v, at) => h('input', { value: v ?? '', ...at });
  const F = { title: inp(E.title, { required: true, maxlength: 200, placeholder: 'Event name' }),
    start_date: inp(E.start_date || date, { type: 'date', required: true }),
    end_date: inp(E.end_date, { type: 'date' }),
    time_text: inp(E.time_text, { maxlength: 60, placeholder: 'e.g. 9:00 AM to 5:00 PM' }),
    region: h('select', {}, find && !find.region ? h('option', { value: '' }, 'Pick a region') : null, regionOpts(E.region || (find ? '' : 'Metro Manila'))),
    event_type: h('select', {}, EVTYPES.map((t) => h('option', { value: t, selected: t === (E.event_type || 'Public') || null }, t))),
    venue: inp(E.venue, { maxlength: 150, placeholder: 'Venue' }),
    city: inp(E.city, { maxlength: 80, placeholder: 'City' }),
    organizer: inp(E.organizer, { maxlength: 150, placeholder: 'Association or organizer' }),
    url: inp(E.url, { type: 'url', maxlength: 500, placeholder: 'https://' }),
    notes: h('textarea', { rows: '3', placeholder: 'What teams should know: audience, why it is worth attending, costs' }, E.notes || '') };
  const err = h('p', { class: 'err', hidden: true, role: 'alert' });
  const label = e ? 'Save changes' : find ? 'Publish' : 'Add event', save = h('button', { type: 'submit', class: 'pri' }, label);
  const fail = (m) => { err.textContent = m; err.hidden = false; save.disabled = false; save.textContent = label; };
  const form = h('form', { class: 'dlg', style: 'padding:0', novalidate: true, onsubmit: async (ev) => {
    ev.preventDefault(); err.hidden = true;
    const row = {};
    for (const [k, el] of Object.entries(F)) row[k] = el.value.trim() || null;
    if (!row.title || !row.start_date) return fail('Add the name and date.');
    if (!row.region) return fail('Pick a region.');
    if (row.end_date && row.end_date < row.start_date) return fail('The end date is before the start date.');
    if (row.end_date === row.start_date) row.end_date = null;
    if (row.url && !safeUrl(row.url)) return fail('The link must start with https://');
    if (e) { // only send what changed, so the change history stays readable
      for (const k of Object.keys(row)) if ((row[k] ?? null) === (e[k] ?? null)) delete row[k];
      if (!Object.keys(row).length) { $('#dlg').close(); return; }
    } else if (!find) { row.event_id = newId; row.created_by = S.session.user.id; }
    save.disabled = true; save.textContent = 'Saving…';
    let id = e?.event_id || row.event_id, error;
    if (find) ({ data: id, error } = await sb.rpc('publish_find', { p_find_id: find.find_id, p: row }));
    else ({ error } = e ? await sb.from('events').update(row).eq('event_id', e.event_id) : await sb.from('events').insert(row));
    if (error?.code === '23505' && row.event_id) { // the first try did arrive: keep that event, with what the form says now
      const { event_id, created_by, ...now } = row; ({ error } = await sb.from('events').update(now).eq('event_id', newId));
    }
    if (error) return fail(errText(error));
    $('#dlg').close();
    toast(e ? 'Saved. The shared calendar updates within 5 minutes.' : find ? 'Published as Open. The calendar entry is now the event\'s; it updates within 5 minutes.'
      : 'Event added as Open. It goes on the shared calendar within 5 minutes.');
    await refresh().catch((x) => toast(errText(x), 1));
    location.hash = '#e-' + id;
  } },
    field('Event name', F.title),
    h('div', { class: 'f2' }, field('Start date', F.start_date), field('End date (if more than one day)', F.end_date)),
    h('div', { class: 'f2' }, field('Time', F.time_text), field('Region', F.region)),
    h('div', { class: 'f2' }, field('Venue', F.venue), field('City', F.city)),
    h('div', { class: 'f2' }, field('Type', F.event_type), field('Organizer', F.organizer)),
    field('Link', F.url), field('Notes for teams', F.notes),
    e ? null : h('p', { class: 'small mut', style: 'margin:0' }, (find ? 'Publishing takes over the entry in the ' + CALNAME[find.gcal_calendar] + ' calendar, so it is not listed twice. ' : '')
      + 'New events start as Open. Teams must be assigned by the Monday of the week before the event.'),
    err, h('div', { class: 'acts' }, save, h('button', { type: 'button', onclick: () => $('#dlg').close() }, 'Cancel')));
  showDlg(e ? 'Edit event' : find ? 'Review and publish' : 'Add event', [form], { k: 'event', event: e?.event_id, find: find?.find_id, id: newId });
  dlgRedraw = null; // a form is open: live updates must not wipe what the user typed
  F.title.focus();
}
const setCancelled = (e, cancel) => once('cancel' + e.event_id, () => setCancelledNow(e, cancel));
async function setCancelledNow(e, cancel) {
  if (cancel && !confirm('Mark "' + e.title + '" cancelled? It stays on the calendar crossed out, closes to requests, and is removed from the shared calendar within 5 minutes.')) return;
  const { error } = await sb.from('events').update({ status: cancel ? 'cancelled' : 'open' }).eq('event_id', e.event_id);
  if (error) return toast(errText(error), 1);
  toast(cancel ? 'Marked cancelled.' : 'Reopened. It goes back on the shared calendar within 5 minutes.');
  await refresh().catch((x) => toast(errText(x), 1));
}
async function clearTests() {
  const n = S.events.filter((x) => x.is_test).length;
  if (!confirm('Delete all ' + n + ' test events, with their requests, decisions, ops cards and photos? This cannot be undone.')) return;
  const { data, error } = await sb.rpc('clear_test_entries');
  if (error) return toast(errText(error), 1);
  S.sel = null;
  toast('Cleared ' + data.events_deleted + ' test events and ' + data.proposals_deleted + ' test proposals.');
  await refresh().catch((x) => toast(errText(x), 1));
}

// ------------------------------------------------------------------ account managers and invites (CR-03, UC 17, FR-54 to FR-57)
function amSection(teamId, intro) {
  const list = (S.contacts || []).filter((c) => c.team_id === teamId);
  return h('div', { class: 'am' }, h('div', { class: 'hd2' }, h('h4', {}, 'Account managers (' + list.length + ')'),
      h('button', { type: 'button', class: 'linkish', 'aria-label': 'Add an account manager to ' + teamName(teamId), onclick: () => amForm(teamId) }, 'Add')),
    intro ? h('p', { class: 'small mut', style: 'margin:0 0 6px' }, intro) : null,
    list.length ? list.map((c) => h('div', { class: 'urow' }, h('div', { class: 'who2' }, h('b', {}, c.name || c.email), h('span', { class: 'small mut' }, c.name ? c.email : '')),
      h('button', { type: 'button', class: 'linkish', 'aria-label': 'Change ' + c.email, onclick: () => amForm(teamId, c) }, 'Change'),
      h('button', { type: 'button', class: 'linkish', 'aria-label': 'Remove ' + c.email, onclick: () => amRemove(c) }, 'Remove')))
      : h('p', { class: 'small mut', style: 'margin:0' }, 'No account managers yet.'));
}
function amForm(teamId, c) {
  const name = h('input', { value: c?.name || '', maxlength: 80, placeholder: 'Full name (optional)' });
  const email = h('input', { type: 'email', value: c?.email || '', maxlength: 254, required: true, placeholder: 'name@firstcircle.com', autocomplete: 'off' });
  const err = h('p', { class: 'err', hidden: true, role: 'alert' }), save = h('button', { type: 'submit', class: 'pri' }, c ? 'Save' : 'Add');
  const fail = (m) => { err.textContent = m; err.hidden = false; save.disabled = false; };
  const form = h('form', { class: 'dlg', style: 'padding:0', novalidate: true, onsubmit: async (ev) => {
    ev.preventDefault(); err.hidden = true;
    const row = { name: name.value.trim() || null, email: email.value.trim().toLowerCase() };
    if (!/^[a-z0-9._%+-]+@firstcircle\.com$/.test(row.email)) return fail('Enter a @firstcircle.com email.');
    if ((S.contacts || []).some((x) => x.team_id === teamId && x.email === row.email && x.contact_id !== c?.contact_id)) return fail('This person is already on the list.');
    save.disabled = true;
    const { error } = c ? await sb.from('team_contacts').update(row).eq('contact_id', c.contact_id) : await sb.from('team_contacts').insert({ ...row, team_id: teamId });
    if (error) return fail(errText(error));
    $('#dlg').close(); toast(c ? 'Saved.' : 'Added to ' + teamName(teamId) + '.');
    await refresh().catch((x) => toast(errText(x), 1));
  } },
    h('p', { class: 'mut', style: 'margin:0' }, teamName(teamId) + '. Account managers can get Google Calendar invites for the team\'s events. They do not need to sign in.'),
    field('Name', name), field('Email', email), err,
    h('div', { class: 'acts' }, save, h('button', { type: 'button', onclick: () => $('#dlg').close() }, 'Cancel')));
  showDlg(c ? 'Change account manager' : 'Add an account manager', [form], { k: 'am', team: teamId, id: c?.contact_id }); dlgRedraw = null; email.focus();
}
const amRemove = (c) => once('amRemove' + c.contact_id, () => amRemoveNow(c));
async function amRemoveNow(c) {
  if (!confirm('Remove ' + (c.name || c.email) + ' from ' + teamName(c.team_id) + '? Invites already sent are not cancelled.')) return;
  const { error } = await sb.from('team_contacts').delete().eq('contact_id', c.contact_id);
  if (error) return toast(errText(error), 1);
  toast('Removed.'); await refresh().catch((x) => toast(errText(x), 1));
}
const INVITE = { queued: ['Queued', 's-pending'], sent: ['Sent', 's-open'], failed: ['Failed', 's-proposed'], removing: ['Being removed', 's-pending'], removed: ['Removed', 's-assigned'] };
function inviteBox(e) {
  const list = (S.invites || []).filter((i) => i.event_id === e.event_id && (i.team_id === e.assigned_team_id || i.status !== 'removed'));
  const can = e.status === 'open' && !e.partnerships_only && !e.is_test, inCal = !!e.gcal_event_id;
  const active = list.filter((i) => ['queued', 'sent'].includes(i.status));
  return h('div', { class: 'card invites' }, h('div', { class: 'hd2' }, h('b', {}, 'Calendar invites'),
      can && inCal ? h('button', { type: 'button', onclick: () => inviteForm(e) }, active.length ? 'Send again' : 'Send invites') : null),
    !can ? h('p', { class: 'small mut', style: 'margin:0' }, e.is_test ? 'Test entries never send invites.' : 'This event does not send invites.')
      : !inCal ? h('p', { class: 'small mut', style: 'margin:0' }, 'Available once the event is in the shared calendar. The sync runs every 5 minutes.') : null,
    list.length ? list.map((i) => h('div', { class: 'urow' }, h('div', { class: 'who2' }, h('b', {}, i.name || i.email),
        h('span', { class: 'small mut' }, (i.name ? i.email + ' · ' : '') + (i.recipient === 'team_lead' ? 'Team lead' : 'Account manager') + ' · sent by ' + (S.people[i.sent_by] || 'an admin') + ', ' + when(i.requested_at)
          + (i.error && i.status === 'failed' ? ' · ' + i.error : ''))),
      h('span', { class: 'chip ' + INVITE[i.status][1] }, INVITE[i.status][0])))
      : can && inCal ? h('p', { class: 'small mut', style: 'margin:0' }, 'No invites sent yet.') : null);
}
function inviteForm(e) {
  const done = new Set((S.invites || []).filter((i) => i.event_id === e.event_id && ['queued', 'sent'].includes(i.status)).map((i) => i.email));
  const ams = (S.contacts || []).filter((c) => c.team_id === e.assigned_team_id).map((c) => ({ email: c.email, name: c.name }));
  const leads = S.users.filter((u) => u.role === 'team_lead' && u.team_id === e.assigned_team_id).map((u) => ({ email: u.email.toLowerCase(), name: u.full_name }));
  const boxes = [];
  const group = (title, people, empty) => {
    const items = people.map((x) => { const cb = h('input', { type: 'checkbox', checked: true, disabled: done.has(x.email) || null }); cb.dataset.email = x.email; if (!done.has(x.email)) boxes.push(cb);
      return h('label', { class: 'pick' }, cb, h('span', {}, (x.name || x.email) + (x.name ? ' · ' + x.email : '') + (done.has(x.email) ? ' (invited)' : ''))); });
    const mine = items.map((l) => l.querySelector('input')).filter((cb) => !cb.disabled);
    return h('fieldset', {}, h('legend', {}, title), mine.length > 1 ? h('div', { class: 'acts', style: 'margin:0 0 4px' },
        h('button', { type: 'button', class: 'linkish', onclick: () => mine.forEach((cb) => { cb.checked = true; }) }, 'All'),
        h('button', { type: 'button', class: 'linkish', onclick: () => mine.forEach((cb) => { cb.checked = false; }) }, 'None')) : null,
      items.length ? items : h('p', { class: 'small mut', style: 'margin:0' }, empty));
  };
  const err = h('p', { class: 'err', hidden: true, role: 'alert' }), send = h('button', { type: 'submit', class: 'pri' }, 'Send');
  const form = h('form', { class: 'dlg', style: 'padding:0', onsubmit: async (ev) => {
    ev.preventDefault(); err.hidden = true;
    const emails = boxes.filter((cb) => cb.checked).map((cb) => cb.dataset.email);
    if (!emails.length) { err.textContent = 'Tick at least one person.'; err.hidden = false; return; }
    send.disabled = true;
    const { data, error } = await sb.rpc('send_invites', { p_event_id: e.event_id, p_emails: emails });
    if (error) { err.textContent = errText(error); err.hidden = false; send.disabled = false; return; }
    $('#dlg').close(); toast(data + ' invite' + (data === 1 ? '' : 's') + ' queued. Google emails them within 5 minutes.');
    await refresh().catch((x) => toast(errText(x), 1));
  } },
    h('p', { class: 'mut', style: 'margin:0' }, e.title + ' · ' + fdr(e.start_date, e.end_date) + ' · ' + teamName(e.assigned_team_id)),
    group('Account managers', ams, 'No account managers yet. Add them on the Teams page.'),
    group('Team lead', leads, 'This team has no team lead yet.'),
    h('p', { class: 'small mut', style: 'margin:0' }, 'They are added as guests to the event in the ' + CALNAME[e.gcal_calendar] + ' calendar. Guests cannot see each other.'),
    err, h('div', { class: 'acts' }, boxes.length ? send : null, h('button', { type: 'button', onclick: () => $('#dlg').close() }, boxes.length ? 'Cancel' : 'Close')));
  showDlg('Send invites', [form]); dlgRedraw = null;
}

// ------------------------------------------------------------------ New finds from the shared calendars (CR-05, UC 18, FR-58 to FR-61)
const findEnd = (f) => f.end_date || f.start_date;
const newFinds = () => (S.finds || []).filter((f) => f.status === 'new' && findEnd(f) >= manilaToday());
const words = (t) => new Set(String(t || '').toLowerCase().replace(/\[[^\]]*\]/g, ' ').replace(/\b20\d\d\b/g, ' ').split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !['the', 'and', 'for', 'with'].includes(w)));
function dupOf(f) { // same start date and a similar name (FR-61)
  const a = words(f.title);
  return S.events.find((e) => e.start_date === f.start_date && (() => {
    const b = words(e.title); let n = 0; for (const w of a) if (b.has(w)) n++;
    return n && n / Math.min(a.size, b.size) >= 0.5;
  })());
}
function findCard(f) {
  const dup = f.status === 'new' ? dupOf(f) : null;
  return h('div', { class: 'card find' },
    h('div', { class: 'hd' }, h('b', {}, f.title), h('span', { class: 'chip s-assigned' }, CALNAME[f.gcal_calendar] + ' calendar')),
    h('div', { class: 'small' }, [fdr(f.start_date, f.end_date), f.time_text, [f.venue, f.city].filter(Boolean).join(', ')].filter(Boolean).join(' · ')),
    h('div', { class: 'small mut' }, 'Suggested: ' + (f.region || 'no region (pick one)') + ' · ' + f.event_type + ' · found ' + when(f.found_at)),
    safeUrl(f.url) ? h('a', { href: safeUrl(f.url), target: '_blank', rel: 'noopener', class: 'small' }, 'Event page') : null,
    f.notes ? h('details', {}, h('summary', { class: 'small' }, 'Description from the calendar'), h('p', { class: 'small', style: 'white-space:pre-wrap;margin:6px 0 0' }, f.notes)) : null,
    dup ? h('p', { class: 'small', style: 'margin:0;color:var(--pend)' }, 'Possible duplicate of ', h('a', { href: '#e-' + dup.event_id }, dup.title),
      '. If it is the same event, dismiss this find and delete the extra entry in Google Calendar.') : null,
    h('div', { class: 'acts' }, f.status === 'new'
      ? [h('button', { type: 'button', class: 'pri', onclick: () => eventForm({ find: f }) }, 'Review and publish'), h('button', { type: 'button', onclick: (ev) => findAction('dismiss_find', f, ev.currentTarget) }, 'Dismiss')]
      : h('button', { type: 'button', onclick: (ev) => findAction('restore_find', f, ev.currentTarget) }, 'Restore')));
}
async function findAction(fn, f, btn) {
  btn.disabled = true;
  const { error } = await sb.rpc(fn, { p_find_id: f.find_id });
  if (error) { btn.disabled = false; return toast(errText(error), 1); }
  toast(fn === 'dismiss_find' ? 'Dismissed. It will not be listed again; the entry stays in Google Calendar.' : 'Restored to New finds.');
  await refresh().catch((x) => toast(errText(x), 1));
}
function viewFinds() {
  const list = newFinds(), gone = (S.finds || []).filter((f) => f.status === 'dismissed' && findEnd(f) >= manilaToday());
  return [h('div', { class: 'ph' }, h('div', {}, h('h1', {}, 'New finds'),
      h('p', {}, 'Events in the shared Google Calendars that are not in the app yet, such as those added by hand or by the events scout. Publish them so teams can request them, or dismiss them.'))),
    list.length ? h('div', { class: 'stack2' }, list.map(findCard))
      : h('div', { class: 'empty' }, (S.finds || []).length ? 'No new finds. The calendars are checked every 5 minutes.' : 'No finds yet. Once the calendar sync runs, entries added to the shared calendars outside the app show here.'),
    gone.length ? h('details', { class: 'mo', style: 'margin-top:20px' }, h('summary', { class: 'mh' }, h('b', {}, 'Dismissed'), h('span', {}, String(gone.length))), h('div', { class: 'stack2' }, gone.map(findCard))) : null];
}

// Shared Google Calendar status for admins (CR-04, UC 15, FR-46).
const CALNAME = { metro_manila: 'Metro Manila', regional: 'Regional' };
const syncFailed = () => S.events.filter((e) => S.sync?.[e.event_id]?.outcome === 'failed' && e.gcal_synced_at && e.updated_at <= e.gcal_synced_at);
function gcalBox(e) {
  const last = S.sync?.[e.event_id], due = !e.gcal_synced_at || e.updated_at > e.gcal_synced_at;
  const publish = e.status === 'open' && !e.partnerships_only && !e.is_test;
  const why = e.is_test ? 'a test entry' : e.partnerships_only ? 'Partnerships only' : 'cancelled';
  let text, chip = 's-assigned', retry = false;
  if (!publish && !e.gcal_event_id) text = 'Not in the shared calendars (' + why + ').';
  else if (!publish) { text = 'Being removed from the ' + CALNAME[e.gcal_calendar] + ' calendar at the next sync.'; chip = 's-pending'; }
  else if (!due && last?.outcome === 'failed') { text = 'Sync failed: ' + (last.details?.error || 'unknown error'); chip = 's-proposed'; retry = true; }
  else if (!due && e.gcal_event_id) text = 'In the ' + CALNAME[e.gcal_calendar] + ' calendar' + (last ? '. Synced ' + when(last.created_at) + '.' : '.');
  else { text = 'Waiting for the next sync. It runs every 5 minutes.'; chip = 's-pending'; }
  return h('div', { class: 'gcal' }, h('span', { class: 'chip ' + chip }, 'Google Calendar'), h('span', { class: 'small' }, ' ' + text),
    retry ? h('button', { type: 'button', onclick: (ev) => retrySync(e.event_id, ev.currentTarget) }, 'Retry sync') : null);
}
async function retrySync(eventId, btn) {
  if (btn) btn.disabled = true;
  const { data, error } = await sb.rpc('retry_calendar_sync', { p_event_id: eventId || null });
  if (error) { toast(errText(error), 1); if (btn) btn.disabled = false; return; }
  toast(data ? (eventId ? 'The event will sync again within 5 minutes.' : data + ' event' + (data === 1 ? '' : 's') + ' will sync again within 5 minutes.') : 'Nothing to retry.');
  await refresh();
}
// Long notes start folded, with a preview and Show more (1.10.0). The choice is kept while the page updates live.
function notesBlock(e) {
  const t = e.notes, long = t.length > 220 || t.split('\n').length > 4;
  if (!long) return h('p', { style: 'margin:0;white-space:pre-wrap' }, t);
  const pv = t.replace(/\s+/g, ' ').slice(0, 160).replace(/\s+\S*$/, '') + '…';
  return h('details', { class: 'notes', open: S.notesOpen?.has(e.event_id) || null,
      ontoggle: (ev) => { S.notesOpen = S.notesOpen || new Set(); ev.target.open ? S.notesOpen.add(e.event_id) : S.notesOpen.delete(e.event_id); } },
    h('summary', {}, h('span', { class: 'pv' }, pv + ' '), h('span', { class: 'tg' })), h('p', { class: 'full' }, t));
}
function proposalBody(r) {
  const out = [h('div', { class: 'meta' }, [fdr(r.proposed_start, r.proposed_end), r.proposed_time, [r.proposed_venue, r.proposed_city].filter(Boolean).join(', '), r.proposed_region].filter(Boolean).join(' · ')),
    h('div', {}, h('span', { class: 'chip s-proposed' }, 'Proposed by ' + r.team_name + ' · ' + RQLABEL[r.status]))];
  const full = S.reqs.find((x) => x.request_id === r.request_id); // own team's (or admin's) full row
  if (full) {
    out.push(asksChips(reqAsks(full)), decNote(full));
    if (full.proposed_organizer) out.push(h('div', {}, h('b', {}, 'Organizer: '), full.proposed_organizer));
    if (safeUrl(full.proposed_url)) out.push(h('a', { href: safeUrl(full.proposed_url), target: '_blank', rel: 'noopener' }, 'Event page'));
    if (full.note) out.push(h('p', { style: 'white-space:pre-wrap;margin:0' }, full.note));
    if (isAdmin()) {
      out.push(h('div', { class: 'small mut' }, 'Sent by ' + (S.people[full.submitted_by] || 'a team lead') + ' · ' + when(full.updated_at || full.created_at) + (full.headcount ? ' · ' + full.headcount + ' attending' : '')));
      if (full.people) out.push(h('div', { class: 'small' }, h('b', {}, 'People: '), full.people));
      if (full.status === 'pending') out.push(h('div', { class: 'acts' }, h('button', { type: 'button', class: 'pri', onclick: () => decideForm(full) }, 'Review and decide')));
    }
    if (isTL() && full.team_id === myTeam()) out.push(h('div', { class: 'acts' },
      full.status === 'revise' ? h('button', { type: 'button', class: 'pri', onclick: () => requestForm({ kind: 'propose', edit: full }) }, 'Edit and resubmit') : null,
      h('button', { type: 'button', class: 'warn', onclick: () => withdraw(full) }, 'Withdraw')));
  }
  return out;
}

// ------------------------------------------------------------------ approvals (UC 08, UC 09, FR-30 to FR-36)
const when = (ts) => new Date(ts).toLocaleString('en-PH', { timeZone: 'Asia/Manila', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const evOfReq = (r) => (r.event_id ? S.events.find((e) => e.event_id === r.event_id) : null);
const reqTitle = (r) => (r.kind === 'join' ? evOfReq(r)?.title || 'Event' : r.proposed_title || 'Proposal');
const asksText = (a) => ASKS.filter(([k]) => a?.[k]).map(([k, l]) => (k === 'sponsorship' ? 'Sponsorship ' + peso(a.sponsorship_amount) : l));
// One request with everything an admin needs to decide (FR-30).
function reqCard(r, top, ev) {
  const showEv = !ev && r.kind === 'join';
  return h('li', { class: top ? 'top' : '' },
    h('div', { class: 'hd' }, h('span', {}, teamName(r.team_id) + (r.kind === 'propose' ? ' proposes: ' + (r.proposed_title || '') : showEv ? ': ' + reqTitle(r) : '')),
      h('span', { class: 'chip ' + (RQCHIP[r.status] || 's-assigned') }, RQLABEL[r.status])),
    h('div', { class: 'small mut' }, 'By ' + (S.people[r.submitted_by] || 'a team lead') + ' · ' + when(r.updated_at || r.created_at) + (r.headcount ? ' · ' + r.headcount + ' attending' : '')),
    r.kind === 'propose' ? h('div', { class: 'small' }, [fdr(r.proposed_start, r.proposed_end), r.proposed_time, [r.proposed_venue, r.proposed_city].filter(Boolean).join(', '), r.proposed_region, r.proposed_organizer].filter(Boolean).join(' · '),
      safeUrl(r.proposed_url) ? [' · ', h('a', { href: safeUrl(r.proposed_url), target: '_blank', rel: 'noopener' }, 'link')] : null) : null,
    asksChips(reqAsks(r)), r.sponsorship_note ? h('div', { class: 'small' }, h('b', {}, 'Sponsorship covers: '), r.sponsorship_note) : null,
    r.people ? h('div', { class: 'small' }, h('b', {}, 'People: '), r.people) : null,
    r.note ? h('div', { class: 'small', style: 'white-space:pre-wrap' }, h('b', {}, 'Note: '), r.note) : null,
    r.status === 'revise' ? decNote(r) : null,
    r.status === 'pending' ? h('div', { class: 'acts' }, h('button', { type: 'button', class: 'pri', onclick: () => decideForm(r) }, 'Review and decide')) : null);
}
function viewApprovals() {
  const today = manilaToday(), start = (r) => (r.kind === 'join' ? evOfReq(r)?.start_date : r.proposed_start) || '';
  const pend = S.reqs.filter((r) => r.status === 'pending').sort((a, b) => (start(a) < start(b) ? -1 : start(a) > start(b) ? 1 : 0));
  const drops = S.reqs.filter((r) => r.drop_asked && ['approved', 'partial'].includes(r.status));
  const late = S.events.filter((e) => e.status !== 'cancelled' && !e.assigned_team_id && !e.partnerships_only && e.start_date >= today && e.assign_by <= today);
  const reqById = Object.fromEntries(S.reqs.map((r) => [r.request_id, r]));
  const recent = [...S.decList].reverse().slice(0, 12).filter((d) => reqById[d.request_id]);
  return [h('div', { class: 'bar' }, h('h2', {}, pend.length ? pend.length + ' request' + (pend.length > 1 ? 's' : '') + ' waiting' : 'Nothing waiting')),
    drops.length ? h('section', {}, h('h3', {}, 'Teams asking to drop'), h('ol', { class: 'q' }, drops.map((r) => h('li', { class: 'top' },
      h('div', { class: 'hd' }, teamName(r.team_id) + ': ' + reqTitle(r)), h('div', { class: 'small mut' }, 'Asked ' + when(r.drop_asked_at)),
      h('div', { class: 'acts' }, h('a', { href: '#e-' + r.event_id }, 'Open event'), h('button', { type: 'button', class: 'warn', onclick: () => dropTeam(evOfReq(r)) }, 'Drop ' + teamName(r.team_id))))))) : null,
    late.length ? h('section', { style: 'margin:16px 0' }, h('h3', {}, 'Past the assign-by Monday with no team'), h('ol', { class: 'q' }, late.map((e) => h('li', {},
      h('div', { class: 'hd' }, h('a', { href: '#e-' + e.event_id }, e.title), h('span', { class: 'small mut' }, fd(e.start_date) + ' · needed by ' + fd(e.assign_by))))))) : null,
    pend.length ? h('ol', { class: 'q' }, pend.map((r) => {
      const ev = evOfReq(r), q = ev ? queueOf(ev.event_id) : [];
      return [h('div', { class: 'small mut', style: 'margin-top:8px' }, r.kind === 'join' ? fdr(ev?.start_date, ev?.end_date) + ' · position ' + (q.findIndex((x) => x.request_id === r.request_id) + 1) + ' of ' + q.length + (ev?.assigned_team_id ? ' · ' + teamName(ev.assigned_team_id) + ' already has it' : '') : 'New event proposal'),
        reqCard(r, false), ev ? h('a', { href: '#e-' + ev.event_id, class: 'small' }, 'Open event') : null];
    })) : h('div', { class: 'empty' }, 'New requests and proposals show up here.'),
    recent.length ? h('section', { style: 'margin-top:24px' }, h('h3', {}, 'Recent decisions'), h('div', { class: 'scroll' }, h('table', { class: 'stack' },
      h('thead', {}, h('tr', {}, ['Team', 'Event', 'Decision', 'Approved', 'When'].map((t) => h('th', {}, t)))),
      h('tbody', {}, recent.map((d) => { const r = reqById[d.request_id]; return h('tr', {},
        h('td', { 'data-l': 'Team' }, teamName(r.team_id)), h('td', { 'data-l': 'Event' }, reqTitle(r)), h('td', { 'data-l': 'Decision' }, RQLABEL[d.outcome] || d.outcome),
        h('td', { 'data-l': 'Approved' }, asksText({ attend: d.ok_attend, booth: d.ok_booth, speaking: d.ok_speaking, collaterals: d.ok_collaterals, sponsorship: d.ok_sponsorship, sponsorship_amount: d.ok_sponsorship_amount }).join(', ') || '–'),
        h('td', { 'data-l': 'When' }, when(d.decided_at))); }))))) : null];
}
// Decide on a request (UC 08): approve all or part of it, send it back, or decline.
function decideForm(r) {
  const a = reqAsks(r), asked = ASKS.filter(([k]) => a[k]);
  const ok = Object.fromEntries(asked.map(([k]) => [k, h('input', { type: 'checkbox', checked: true })]));
  const amt = h('input', { type: 'number', min: '1', max: String(Number(r.sponsorship_amount)), step: '500', value: a.sponsorship ? Number(r.sponsorship_amount) : '', inputmode: 'numeric' });
  // While another team has the event, this request can only be sent back or declined.
  const holder = r.kind === 'join' && evOfReq(r)?.assigned_team_id;
  const mode = h('select', {}, holder ? null : h('option', { value: 'approve' }, 'Approve (with the items ticked above)'), h('option', { value: 'revise' }, 'Send back for changes'), h('option', { value: 'decline', selected: holder ? true : null }, 'Decline'));
  const note = h('textarea', { rows: '3', placeholder: 'Shown to the team. For example: attend only, no sponsorship this time.' });
  const asksBox = h('fieldset', {}, h('legend', {}, 'Approve these'), h('div', { class: 'chk' }, asked.map(([k, l]) => h('label', {}, ok[k], k === 'sponsorship' ? 'Sponsorship (asked ' + peso(r.sponsorship_amount) + ')' : l))),
    a.sponsorship ? field('Approved sponsorship amount', amt) : null);
  mode.addEventListener('change', () => { asksBox.hidden = mode.value !== 'approve'; go.textContent = { approve: 'Approve', revise: 'Send back', decline: 'Decline' }[mode.value]; });
  const err = h('p', { class: 'err', hidden: true, role: 'alert' }), go = h('button', { type: 'submit', class: 'pri' }, holder ? 'Decline' : 'Approve');
  if (holder) asksBox.hidden = true;
  const fail = (m) => { err.textContent = m; err.hidden = false; go.disabled = false; };
  const form = h('form', { class: 'dlg', style: 'padding:0', novalidate: true, onsubmit: async (x) => {
    x.preventDefault(); err.hidden = true;
    let asks = null;
    if (mode.value === 'approve') {
      asks = Object.fromEntries(asked.map(([k]) => ['ok_' + k, ok[k].checked]));
      if (!asked.some(([k]) => ok[k].checked)) return fail('Tick at least one item to approve, or choose Decline.');
      if (asks.ok_sponsorship) {
        const v = Number(amt.value || 0);
        if (!(v > 0) || v > Number(r.sponsorship_amount)) return fail('The approved amount must be more than 0 and no more than ' + peso(r.sponsorship_amount) + '.');
        asks.ok_sponsorship_amount = v;
      }
    } else if (!note.value.trim() && mode.value === 'revise') return fail('Add a note so the team knows what to change.');
    go.disabled = true;
    const { data, error } = await sb.rpc('decide_request', { p_request_id: r.request_id, p_action: mode.value, p_asks: asks, p_note: note.value.trim() || null });
    if (error) return fail(errText(error));
    $('#dlg').close();
    const t = teamName(r.team_id);
    toast(data.status === 'revise' ? 'Sent back to ' + t + '.' : data.status === 'declined' ? 'Declined.' : t + ' approved' + (data.status === 'partial' ? ' with changes' : '') + '. It is now in Event ops.');
    await refresh().catch((y) => toast(errText(y), 1));
  } },
    h('p', { class: 'mut', style: 'margin:0' }, teamName(r.team_id) + ' · ' + reqTitle(r)),
    h('p', { style: 'margin:0' }, 'They asked for: ' + (asksText(a).join(', ') || 'nothing listed')),
    holder ? h('p', { class: 'small', style: 'margin:0' }, teamName(holder) + ' has this event. To approve this team, drop ' + teamName(holder) + ' first.')
      : h('p', { class: 'small mut', style: 'margin:0' }, 'Untick anything you are not approving, or lower the sponsorship amount. The team sees exactly what was approved.'),
    field('Decision', mode), asksBox, field('Note to the team', note), err,
    h('div', { class: 'acts' }, go, h('button', { type: 'button', onclick: () => $('#dlg').close() }, 'Cancel')));
  showDlg('Decide', [form], { k: 'decide', id: r.request_id }); dlgRedraw = null;
}
const dropTeam = (e) => once('dropTeam' + e?.event_id, () => dropTeamNow(e));
async function dropTeamNow(e) {
  if (!e) return;
  const t = teamName(e.assigned_team_id), next = queueOf(e.event_id)[0];
  if (!confirm('Drop ' + t + ' from ' + e.title + '? ' + (next ? next.team_name + ' is next in line and can then be approved.' : 'The event opens to teams again.'))) return;
  const { error } = await sb.rpc('drop_team', { p_event_id: e.event_id, p_note: null });
  if (error) return toast(errText(error), 1);
  try { await refresh(); } catch (x) { return toast(errText(x), 1); }
  const now = queueOf(e.event_id)[0]; // read after saving: the queue may have changed in the meantime
  toast(t + ' dropped. ' + (now ? now.team_name + ' is next in line.' : 'The event is open again.'));
}
// Partnerships only and Partnerships attending (UC 09, FR-35, FR-36).
function pshipBox(e, q) {
  const reserve = h('button', { type: 'button', class: e.partnerships_only ? '' : 'pri', onclick: async () => {
    const on = !e.partnerships_only;
    if (on) {
      const parts = [e.assigned_team_id ? 'drops ' + teamName(e.assigned_team_id) : '', q.length ? 'declines ' + q.length + ' request' + (q.length > 1 ? 's' : '') : ''].filter(Boolean);
      if (!confirm('Set ' + e.title + ' to Partnerships only? It is hidden from team leads, viewers and the shared calendars' + (parts.length ? ', and ' + parts.join(' and ') : '') + '.')) return;
    }
    reserve.disabled = true;
    const { data, error } = await sb.rpc('set_partnerships_only', { p_event_id: e.event_id, p_on: on });
    if (error) { reserve.disabled = false; return toast(errText(error), 1); }
    toast(on ? 'Partnerships only.' + (data.declined ? ' ' + data.declined + ' request' + (data.declined > 1 ? 's' : '') + ' declined.' : '') : 'Open to teams again.');
    await refresh().catch((y) => toast(errText(y), 1));
  } }, e.partnerships_only ? 'Open to teams' : 'Partnerships only');
  const att = h('input', { type: 'checkbox', checked: !!(e.partnerships_attending || e.partnerships_only), disabled: e.partnerships_only || null, onchange: async (x) => {
    const v = x.target.checked;
    const { error } = await sb.from('events').update({ partnerships_attending: v }).eq('event_id', e.event_id);
    if (error) { x.target.checked = !v; return toast(errText(error), 1); }
    toast(v ? 'Partnerships attending. It is now in Event ops.' : 'Partnerships no longer attending.');
    await refresh().catch((y) => toast(errText(y), 1));
  } });
  return h('div', { class: 'card', style: 'background:var(--soft)' }, h('b', {}, 'Partnerships'),
    h('div', { class: 'small mut', style: 'margin:2px 0 8px' }, e.partnerships_only ? 'Only Partnerships attends. Team leads and viewers don’t see this event.' : 'Keep this event for Partnerships only, or join whichever team has it.'),
    h('div', { class: 'acts', style: 'margin-top:0;align-items:center' }, reserve, h('label', { style: 'display:flex;gap:8px;align-items:center;font-weight:500' }, att, 'Partnerships attending')));
}

// ------------------------------------------------------------------ event ops (UC 10, FR-37 to FR-40)
const CHECK = [['venue', 'Venue requirements and permits'], ['ingress', 'Ingress and egress schedule'], ['materials', 'Booth, collaterals and giveaways ready'],
  ['qr', 'QR intake form made and shared'], ['brief', 'Team briefed'], ['posting', 'Postings done (before and after, #fc-shoutout)'],
  ['photos', 'Photos collected'], ['closed', 'Attendance closed in Partnerships Ops']];
function viewOps() {
  const today = manilaToday(), cut = ymd(new Date(pd(today).getTime() - 30 * 864e5));
  const all = S.events.filter((e) => S.ops[e.event_id] && e.status !== 'cancelled').sort((a, b) => (a.start_date < b.start_date ? -1 : 1));
  const upcoming = all.filter((e) => (e.end_date || e.start_date) >= today), past = all.filter((e) => (e.end_date || e.start_date) < today && (e.end_date || e.start_date) >= cut).reverse();
  const list = S.opsPast ? past : upcoming;
  return [h('div', { class: 'bar' }, h('h2', {}, 'Event ops'), h('span', { class: 'mut small' }, 'Only admins see this page.')),
    h('div', { class: 'keys', role: 'group', 'aria-label': 'Show' },
      h('button', { type: 'button', 'aria-pressed': String(!S.opsPast), onclick: () => { S.opsPast = false; render(); } }, 'Coming up (' + upcoming.length + ')'),
      h('button', { type: 'button', 'aria-pressed': String(S.opsPast), onclick: () => { S.opsPast = true; render(); } }, 'Last 30 days (' + past.length + ')')),
    list.length ? list.map(opsCard) : h('div', { class: 'empty' }, S.opsPast ? 'No events in the last 30 days.' : 'Approved events, and events Partnerships attends, show up here with their checklist.')];
}
function opsCard(e) {
  const o = S.ops[e.event_id], done = CHECK.filter(([k]) => o['chk_' + k]).length;
  const ar = S.reqs.find((r) => r.request_id === e.assigned_request_id), photos = S.photos.filter((p) => p.event_id === e.event_id);
  const who = e.partnerships_only ? 'Partnerships only' : e.assigned_team_id ? teamName(e.assigned_team_id) + pTag(e) : 'Partnerships (no team yet)';
  const prog = h('div', { class: 'prog', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(CHECK.length), 'aria-valuenow': String(done), 'aria-label': 'Checklist' },
    h('i', { style: 'width:' + Math.round(done / CHECK.length * 100) + '%' }));
  const count = h('div', { class: 'small mut' }, done + ' of ' + CHECK.length + ' done');
  const qr = keep('qr-' + e.event_id, h('input', { type: 'url', maxlength: 500, value: o.qr_url || '', placeholder: 'https://' }));
  const brief = keep('brief-' + e.event_id, h('textarea', { rows: '4', placeholder: 'Call time, booth number, ingress gate, dress code, contact on site' }, o.brief || ''));
  const saveB = h('button', { type: 'button', onclick: async () => {
    const u = qr.value.trim();
    if (u && !safeUrl(u)) return toast('The QR link must start with https://', 1);
    saveB.disabled = true;
    const now = [[qr, qr.value], [brief, brief.value]];
    const ok = await saveOps(e.event_id, { qr_url: u || null, brief: brief.value.trim() || null });
    saveB.disabled = false;
    if (ok) { forget(...now); toast('Saved.'); }
  } }, 'Save link and brief');
  return h('div', { class: 'card' },
    h('h3', {}, h('a', { href: '#e-' + e.event_id }, e.title)),
    h('div', { class: 'meta' }, [fdr(e.start_date, e.end_date), who, [e.venue, e.city].filter(Boolean).join(', '), e.region].filter(Boolean).join(' · ')),
    ar ? asksChips(reqAsks(ar), decAsks(ar)) : null,
    prog, count,
    h('div', { class: 'chk' }, CHECK.map(([k, l]) => h('label', {}, h('input', { type: 'checkbox', checked: o['chk_' + k] || null, onchange: async (x) => {
      const v = x.target.checked;
      if (!(await saveOps(e.event_id, { ['chk_' + k]: v }))) x.target.checked = !v;
    } }), l))),
    h('div', { class: 'grid2' }, field('QR intake link for the team', qr), field('Brief for the team', brief)),
    h('div', { class: 'acts' }, saveB, o.updated_by ? h('span', { class: 'small mut', style: 'align-self:center' }, 'Last change ' + when(o.updated_at) + (S.people[o.updated_by] ? ' by ' + S.people[o.updated_by] : '')) : null),
    h('h3', { style: 'font-size:16px;margin-top:14px' }, 'Photos from the team (' + photos.length + ')'),
    photos.length ? photoGrid(photos) : h('p', { class: 'small mut', style: 'margin:4px 0' }, 'None yet. The team uploads them from My team after the event.'));
}
// Saves part of an ops record. The checklist redraws on the next live update; returns false on failure.
async function saveOps(id, patch) {
  const { error } = await sb.from('event_ops').update({ ...patch, updated_by: S.session.user.id }).eq('event_id', id);
  if (error) { toast(errText(error), 1); return false; }
  Object.assign(S.ops[id], patch, { updated_at: new Date().toISOString(), updated_by: S.session.user.id });
  if (S.view === 'ops' && !Object.keys(patch).some((k) => k === 'qr_url' || k === 'brief')) render();
  return true;
}
// Photos are private: show them through short-lived signed links (NFR-12).
function photoGrid(list) {
  const grid = h('div', { class: 'photos' }, list.map((p) => {
    const img = h('img', { alt: p.file_name, loading: 'lazy' }), a = h('a', { target: '_blank', rel: 'noopener' }, img);
    const u = S.photoUrls[p.storage_path];
    if (u && u.until > Date.now()) { img.src = u.url; a.href = u.url; }
    return h('figure', { 'data-path': p.storage_path }, a, h('figcaption', {}, S.people[p.uploaded_by] || p.file_name));
  }));
  const need = list.map((p) => p.storage_path).filter((x) => !(S.photoUrls[x]?.until > Date.now()));
  if (need.length) sb.storage.from('event-photos').createSignedUrls(need, 3600).then(({ data }) => {
    for (const d of data || []) {
      if (!d.signedUrl) continue;
      S.photoUrls[d.path] = { url: d.signedUrl, until: Date.now() + 50 * 60e3 };
      const f = grid.querySelector('figure[data-path="' + CSS.escape(d.path) + '"]');
      if (f) { f.querySelector('img').src = d.signedUrl; f.querySelector('a').href = d.signedUrl; }
    }
  });
  return grid;
}

// ------------------------------------------------------------------ teams and people (UC 14, FR-05 to FR-07)
const ROLELABEL = { admin: 'Admin', team_lead: 'Team lead', viewer: 'Viewer' };
function viewTeams() {
  const today = manilaToday(), q = S.userSearch.trim().toLowerCase();
  const match = (u) => !q || (u.full_name || '').toLowerCase().includes(q) || u.email.toLowerCase().includes(q);
  const users = S.users.filter(match);
  const row = (u) => h('div', { class: 'urow' },
    h('div', { class: 'who2' }, h('b', {}, (u.full_name || u.email) + (u.user_id === S.session.user.id ? ' (you)' : '')), u.full_name ? h('span', { class: 'small mut' }, u.email) : null),
    h('span', { class: 'chip' + (u.role === 'admin' ? ' s-reserved' : u.role === 'team_lead' ? ' s-open' : '') }, ROLELABEL[u.role]),
    h('button', { type: 'button', 'aria-label': 'Change role or team for ' + (u.full_name || u.email), onclick: () => userForm(u) }, 'Change'));
  const teams = Object.values(S.teams);
  const upcoming = (id) => S.events.filter((e) => e.assigned_team_id === id && (e.end_date || e.start_date) >= today && e.status !== 'cancelled').length;
  const noLead = teams.filter((t) => !S.users.some((u) => u.role === 'team_lead' && u.team_id === t.team_id));
  const search = h('input', { type: 'search', placeholder: 'Find a person by name or email', 'aria-label': 'Find a person', value: S.userSearch,
    oninput: (e) => { S.userSearch = e.target.value; const pos = e.target.selectionStart; render(); const el = $('#usersearch'); if (el) { el.focus(); el.setSelectionRange(pos, pos); } } });
  search.id = 'usersearch';
  const admins = users.filter((u) => u.role === 'admin'), viewers = users.filter((u) => u.role === 'viewer');
  if (S.audit === null) loadAudit();
  return [h('div', { class: 'bar' }, h('h2', {}, 'Teams and people'),
      h('button', { type: 'button', class: 'pri', onclick: () => teamForm() }, 'Add a team')),
    h('p', { class: 'small mut' }, 'People appear here after they sign in for the first time. New people start as viewers. A role change applies the next time they load the page.'),
    noLead.length ? h('div', { class: 'card', style: 'background:var(--pendbg);border-color:transparent' }, 'No team lead yet: ' + noLead.map((t) => t.name + (S.pre.some((x) => x.role === 'team_lead' && x.team_id === t.team_id) ? ' (pre-assigned)' : '')).join(', ') + '.') : null,
    preSection(),
    h('div', { style: 'max-width:420px;margin:8px 0 16px' }, search),
    h('div', { class: 'grid2' },
      h('div', { class: 'card' }, h('h3', {}, 'Admins (' + admins.length + ')'), admins.length ? admins.map(row) : h('p', { class: 'small mut' }, 'No match.')),
      teams.map((t) => { const leads = users.filter((u) => u.role === 'team_lead' && u.team_id === t.team_id);
        return h('div', { class: 'card' }, h('div', { class: 'hd2' }, h('h3', {}, t.name),
            h('button', { type: 'button', class: 'linkish', 'aria-label': 'Rename ' + t.name, onclick: () => teamForm(t) }, 'Rename')),
          h('div', { class: 'small mut' }, leads.length + ' team lead' + (leads.length === 1 ? '' : 's') + ' · ' + upcoming(t.team_id) + ' upcoming event' + (upcoming(t.team_id) === 1 ? '' : 's')),
          leads.map(row),
          S.pre.filter((x) => x.role === 'team_lead' && x.team_id === t.team_id).map((x) => h('div', { class: 'urow' },
            h('div', { class: 'who2' }, h('b', {}, x.email), h('span', { class: 'small mut' }, 'Pre-assigned · not signed in yet')), h('span', { class: 'chip s-pending' }, 'Pending'))),
          amSection(t.team_id)); }),
      h('div', { class: 'card' }, h('h3', {}, 'Viewers (' + viewers.length + ')'), viewers.length ? viewers.map(row) : h('p', { class: 'small mut' }, q ? 'No match.' : 'No viewers yet.'))),
    auditSection()];
}
// Pre-assign a role by email before a person's first sign-in (CR-02: FR-51 to FR-53).
const APP_URL = 'https://fc-partnerships.github.io/partnerships-events-calendar/';
const preLabel = (x) => (x.role === 'admin' ? 'Admin' : 'Team lead · ' + teamName(x.team_id));
function roleTeamFields(roleVal, teamVal) {
  const roleSel = h('select', {}, h('option', { value: 'team_lead', selected: roleVal === 'team_lead' || null }, 'Team lead'), h('option', { value: 'admin', selected: roleVal === 'admin' || null }, 'Admin'));
  const teamSel = h('select', {}, h('option', { value: '' }, 'Pick a team'), Object.values(S.teams).map((t) => h('option', { value: t.team_id, selected: teamVal === t.team_id || null }, t.name)));
  const teamField = field('Team', teamSel);
  const sync = () => { teamField.hidden = roleSel.value !== 'team_lead'; };
  roleSel.addEventListener('change', sync); sync();
  return { roleSel, teamSel, roleField: field('Role', roleSel), teamField, read: () => ({ role: roleSel.value, team: roleSel.value === 'team_lead' ? Number(teamSel.value) || null : null }) };
}
function preSection() {
  const email = keep('pre-email', h('input', { type: 'email', maxlength: 254, placeholder: 'name@' + COMPANY_DOMAIN, 'aria-label': 'Email to pre-assign' }));
  const pname = keep('pre-name', h('input', { maxlength: 100, placeholder: 'Full name (optional)', 'aria-label': 'Name (optional)' }));
  const f = roleTeamFields('team_lead', null);
  keep('pre-role', f.roleSel); keep('pre-team', f.teamSel); f.roleSel.dispatchEvent(new Event('change'));
  const err = h('p', { class: 'err', hidden: true, role: 'alert' }), go = h('button', { type: 'submit', class: 'pri' }, 'Pre-assign');
  const form = h('form', { class: 'f2', style: 'align-items:end', novalidate: true, onsubmit: async (e) => {
    e.preventDefault(); err.hidden = true;
    const v = email.value.trim().toLowerCase(), { role: r, team } = f.read();
    if (!new RegExp('^[a-z0-9._%+-]+@' + COMPANY_DOMAIN.replace('.', '\\.') + '$').test(v)) { err.textContent = 'Enter a @' + COMPANY_DOMAIN + ' email address.'; err.hidden = false; return; }
    if (r === 'team_lead' && !team) { err.textContent = 'Pick a team for the team lead.'; err.hidden = false; return; }
    go.disabled = true;
    const { data, error } = await sb.rpc('preassign_role', { p_email: v, p_role: r, p_team_id: team, p_name: pname.value.trim() || null });
    go.disabled = false;
    if (error) { err.textContent = errText(error); err.hidden = false; return; }
    forget(...[email, pname, f.roleSel, f.teamSel].map((el) => [el, el.value]));
    const what = r === 'admin' ? 'an admin' : 'team lead of ' + teamName(team);
    toast(data.applied ? v + ' already has an account, so they are now ' + what + '.'
      : 'Pre-assigned. Ask ' + v + ' to sign in at ' + APP_URL + ' with this email. They become ' + what + ' when they do.');
    S.audit = null; await refresh().catch((x) => toast(errText(x), 1));
  } }, field('Email', email), field('Name (optional)', pname), f.roleField, f.teamField, h('div', {}, go));
  return h('section', { class: 'card', style: 'margin:12px 0' }, h('h3', {}, 'Pre-assign by email'),
    h('p', { class: 'small mut', style: 'margin:0 0 8px' }, 'Set someone up before they sign in for the first time. When they sign in with this email, they get this role straight away. No email is sent: tell them to open the app and sign in.'),
    form, err,
    h('h3', { style: 'font-size:15px;margin-top:14px' }, 'Pending (' + S.pre.length + ')'),
    S.pre.length ? h('div', { class: 'scroll' }, h('table', { class: 'stack' },
      h('thead', {}, h('tr', {}, ['Email', 'Role', 'Added', ''].map((x) => h('th', {}, x)))),
      h('tbody', {}, S.pre.map((x) => h('tr', {},
        h('td', { 'data-l': 'Email' }, x.full_name ? [h('b', {}, x.full_name), h('br'), x.email] : x.email), h('td', { 'data-l': 'Role' }, preLabel(x)),
        h('td', { 'data-l': 'Added', class: 'small' }, when(x.created_at) + (x.added_by && S.people[x.added_by] ? ' by ' + S.people[x.added_by] : '')),
        h('td', {}, h('div', { class: 'acts', style: 'margin:0' },
          h('button', { type: 'button', 'aria-label': 'Change pre-assignment for ' + x.email, onclick: () => preEdit(x) }, 'Change'),
          h('button', { type: 'button', class: 'warn', 'aria-label': 'Remove pre-assignment for ' + x.email, onclick: () => preRemove(x) }, 'Remove')))))))) :
      h('p', { class: 'small mut', style: 'margin:0' }, 'Nobody is waiting to sign in.'));
}
function preEdit(x) {
  const f = roleTeamFields(x.role, x.team_id);
  const pname = h('input', { value: x.full_name || '', maxlength: 100, placeholder: 'Full name (optional)' });
  const err = h('p', { class: 'err', hidden: true, role: 'alert' }), go = h('button', { type: 'submit', class: 'pri' }, 'Save');
  const form = h('form', { class: 'dlg', style: 'padding:0', novalidate: true, onsubmit: async (e) => {
    e.preventDefault(); err.hidden = true;
    const { role: r, team } = f.read();
    if (r === 'team_lead' && !team) { err.textContent = 'Pick a team for the team lead.'; err.hidden = false; return; }
    go.disabled = true;
    const { error } = await sb.from('pre_assignments').update({ role: r, team_id: team, added_by: S.session.user.id, full_name: pname.value.trim() || null }).eq('pre_assignment_id', x.pre_assignment_id);
    go.disabled = false;
    if (error) { err.textContent = errText(error); err.hidden = false; return; }
    $('#dlg').close(); toast('Saved. ' + x.email + ' will be ' + (r === 'admin' ? 'an admin' : 'team lead of ' + teamName(team)) + ' at first sign-in.');
    S.audit = null; await refresh().catch((y) => toast(errText(y), 1));
  } }, h('p', { class: 'mut', style: 'margin:0' }, x.email), field('Name (optional)', pname), f.roleField, f.teamField, err,
    h('div', { class: 'acts' }, go, h('button', { type: 'button', onclick: () => $('#dlg').close() }, 'Cancel')));
  showDlg('Change pre-assignment', [form], { k: 'pre', id: x.pre_assignment_id }); dlgRedraw = null;
}
const preRemove = (x) => once('preRemove' + x.pre_assignment_id, () => preRemoveNow(x));
async function preRemoveNow(x) {
  if (!confirm('Remove the pre-assignment for ' + x.email + '? If they sign in later, they start as a viewer.')) return;
  const { error } = await sb.from('pre_assignments').delete().eq('pre_assignment_id', x.pre_assignment_id);
  if (error) return toast(errText(error), 1);
  toast('Removed.'); S.audit = null; await refresh().catch((y) => toast(errText(y), 1));
}
// Change a person's role and team (FR-05).
function userForm(u) {
  const nameIn = h('input', { value: u.full_name || '', maxlength: 100, placeholder: 'Full name (optional)' });
  const roleSel = h('select', {}, Object.entries(ROLELABEL).map(([k, l]) => h('option', { value: k, selected: u.role === k || null }, l)));
  const teamSel = h('select', {}, h('option', { value: '' }, 'Pick a team'), Object.values(S.teams).map((t) => h('option', { value: t.team_id, selected: u.team_id === t.team_id || null }, t.name)));
  const teamField = field('Team', teamSel);
  const sync = () => { teamField.hidden = roleSel.value !== 'team_lead'; };
  roleSel.addEventListener('change', sync); sync();
  const err = h('p', { class: 'err', hidden: true, role: 'alert' }), go = h('button', { type: 'submit', class: 'pri' }, 'Save');
  const form = h('form', { class: 'dlg', style: 'padding:0', novalidate: true, onsubmit: async (e) => {
    e.preventDefault(); err.hidden = true;
    const r = roleSel.value, team = r === 'team_lead' ? Number(teamSel.value) || null : null;
    if (r === 'team_lead' && !team) { err.textContent = 'Pick a team for the team lead.'; err.hidden = false; return; }
    if (u.user_id === S.session.user.id && r !== 'admin' && !confirm('Remove your own admin role? You will lose access to Approvals, Event ops and Teams.')) return;
    go.disabled = true;
    const nm = nameIn.value.trim();
    if (nm !== (u.full_name || '')) {
      const { error: ne } = await sb.rpc('admin_set_name', { p_user_id: u.user_id, p_name: nm || null });
      if (ne) { go.disabled = false; err.textContent = errText(ne); err.hidden = false; return; }
    }
    const { error } = await sb.rpc('admin_set_user', { p_user_id: u.user_id, p_role: r, p_team_id: team });
    go.disabled = false;
    if (error) { err.textContent = errText(error); err.hidden = false; return; }
    $('#dlg').close();
    toast((nm || u.email) + ' is now ' + (r === 'team_lead' ? 'team lead of ' + teamName(team) : r === 'admin' ? 'an admin' : 'a viewer') + '.');
    S.audit = null; await refresh().catch((x) => toast(errText(x), 1));
  } },
    h('p', { class: 'mut', style: 'margin:0' }, u.email), field('Name', nameIn), field('Role', roleSel), teamField,
    h('p', { class: 'small mut', style: 'margin:0' }, 'Admins approve requests and run event ops. Team leads request events for their team. Viewers see the calendar only.'),
    err, h('div', { class: 'acts' }, go, h('button', { type: 'button', onclick: () => $('#dlg').close() }, 'Cancel')));
  showDlg('Change name, role or team', [form], { k: 'user', id: u.user_id }); dlgRedraw = null;
}
// Add or rename a team (FR-06).
function teamForm(t) {
  const name = h('input', { maxlength: 40, value: t?.name || '', placeholder: 'e.g. Expanding 8', required: true });
  const err = h('p', { class: 'err', hidden: true, role: 'alert' }), go = h('button', { type: 'submit', class: 'pri' }, t ? 'Rename' : 'Add team');
  const form = h('form', { class: 'dlg', style: 'padding:0', novalidate: true, onsubmit: async (e) => {
    e.preventDefault(); err.hidden = true;
    const v = name.value.trim().replace(/\s+/g, ' ');
    if (!v) { err.textContent = 'Enter a team name.'; err.hidden = false; return; }
    if (Object.values(S.teams).some((x) => x.name.toLowerCase() === v.toLowerCase() && x.team_id !== t?.team_id)) { err.textContent = 'A team with this name already exists.'; err.hidden = false; return; }
    go.disabled = true;
    const sort = Math.max(0, ...Object.values(S.teams).map((x) => x.sort_order || 0)) + 1;
    const { error } = t ? await sb.from('teams').update({ name: v }).eq('team_id', t.team_id) : await sb.from('teams').insert({ name: v, sort_order: sort });
    go.disabled = false;
    if (error) { err.textContent = /duplicate|unique/i.test(error.message) ? 'A team with this name already exists.' : errText(error); err.hidden = false; return; }
    $('#dlg').close(); toast(t ? 'Renamed to ' + v + '.' : v + ' added.');
    S.audit = null; await refresh().catch((x) => toast(errText(x), 1));
  } },
    field('Team name', name), err, h('div', { class: 'acts' }, go, h('button', { type: 'button', onclick: () => $('#dlg').close() }, 'Cancel')));
  showDlg(t ? 'Rename ' + t.name : 'Add a team', [form], { k: 'team', id: t?.team_id }); dlgRedraw = null;
  setTimeout(() => name.focus(), 0);
}
// Change history (FR-07): the latest 100 audit entries, filtered by person or event.
let auditLoading = false;
async function loadAudit() {
  if (auditLoading) return; auditLoading = true;
  let qy = sb.from('audit_log').select('*').order('created_at', { ascending: false }).limit(100);
  if (S.auditFilter.user) qy = qy.eq('actor_id', S.auditFilter.user);
  if (S.auditFilter.event) qy = qy.eq('event_id', S.auditFilter.event);
  const { data, error } = await qy;
  auditLoading = false;
  S.audit = error ? [] : data;
  if (error) toast(errText(error), 1);
  if (S.view === 'teams') render();
}
const ENTITY = { event: 'Event', request: 'Request', decision: 'Decision', profile: 'Person', team: 'Team', event_ops: 'Event ops', calendar_sync: 'Calendar sync', pre_assignment: 'Pre-assignment', event_find: 'New find', team_contact: 'Account manager', event_invite: 'Invite', backup: 'Backup', email_notification: 'Email' };
const MAILKIND = { new_request: 'New request', new_proposal: 'New proposal', resubmitted: 'Resubmitted request', drop_asked: 'Drop request', withdrawn: 'Withdrawn request',
  approved: 'Approved', approved_changes: 'Approved with changes', declined: 'Declined', sent_back: 'Sent back for changes', team_dropped: 'Team dropped', event_cancelled: 'Event cancelled' };
const VERB = { insert: 'added', update: 'changed', delete: 'deleted' };
function auditWhat(a) {
  const [ent, op] = a.action.split('.'), d = a.details || {};
  let name = '';
  if (a.event_id) name = S.events.find((e) => e.event_id === a.event_id)?.title || '';
  if (ent === 'profile') name = S.people[a.entity_id] || d.email || '';
  if (ent === 'team') name = S.teams[a.entity_id]?.name || d.name?.new || d.name || '';
  if (ent === 'pre_assignment') { name = d.email || ''; if (op === 'delete' && !a.actor_id) return 'Pre-assignment used at first sign-in' + (name ? ': ' + name : ''); }
  if (ent === 'request' && !name) name = d.proposed_title?.new || d.proposed_title || '';
  if (ent === 'team_contact') {
    const em = d.email?.new || d.email || '', tn = teamName(d.team_id) || '';
    return 'Account manager ' + (op === 'insert' ? 'added' : op === 'delete' ? 'removed' : 'changed') + (em ? ': ' + em : '') + (tn ? ' (' + tn + ')' : '');
  }
  if (ent === 'event_invite') {
    const st = op === 'insert' ? 'queued' : d.status?.new, em = d.email || '';
    const w = { queued: 'Invite queued', sent: 'Invite sent', failed: 'Invite failed', removing: 'Invite being removed', removed: 'Invite removed' }[st] || 'Invite changed';
    return w + (em ? ': ' + em : '') + (name ? ' · ' + name : '');
  }
  if (ent === 'event_find') {
    const f = (S.finds || []).find((x) => x.find_id === a.entity_id), t = d.title?.new || d.title || f?.title || '';
    const st = d.status?.new;
    const what = op === 'insert' ? 'Found in the ' + (CALNAME[d.gcal_calendar] || 'shared') + ' calendar' : op === 'delete' ? 'Find removed (deleted in Google Calendar)'
      : st === 'published' ? 'Find published' : st === 'dismissed' ? 'Find dismissed' : st === 'new' ? 'Find restored' : 'Find updated from the calendar';
    return what + (t ? ': ' + t : '');
  }
  if (ent === 'calendar_sync') {
    if (op === 'retry') return 'Calendar sync retry asked' + (name ? ': ' + name : d.events ? ' for ' + d.events + ' event' + (d.events === 1 ? '' : 's') : '');
    const cal = CALNAME[d.calendar] ? 'the ' + CALNAME[d.calendar] + ' calendar' : 'the shared calendar';
    name = name || d.title || '';
    return (a.outcome === 'failed' ? 'Calendar sync failed' : op === 'create' ? 'Added to ' + cal : op === 'remove' ? 'Removed from ' + cal : 'Updated in ' + cal) + (name ? ': ' + name : '');
  }
  if (ent === 'email_notification') return 'Email failed: ' + (MAILKIND[d.kind] || 'notification') + (d.email ? ' to ' + d.email : '') + (name || d.title ? ' · ' + (name || d.title) : '');
  if (ent === 'backup') return a.outcome === 'failed' ? 'Weekly backup failed' : 'Weekly backup saved to Google Drive';
  return (ENTITY[ent] || ent) + ' ' + (VERB[op] || op) + (name ? ': ' + name : '');
}
function auditDetails(a) {
  const d = { ...(a.details || {}) }, prev = d.preview; delete d.preview;
  for (const k of ['assigned_request_id', 'updated_by', 'created_by', 'submitted_by', 'decided_by', 'assigned_at', 'user_id', 'created_at']) delete d[k]; // internal IDs and times
  if (a.entity_type === 'event_invite' || a.entity_type === 'team_contact') {
    if (d.error?.new) return 'Error: ' + d.error.new;
    for (const k of ['event_id', 'sent_by', 'added_by', 'requested_at', 'sent_at', 'invite_id', 'contact_id', 'team_id', 'email', 'status', 'error', 'recipient', 'updated_at']) delete d[k];
  }
  if (a.entity_type === 'event_find') for (const k of ['event_id', 'decided_at', 'gcal_updated_at', 'found_at', 'notes', 'find_id', 'gcal_event_id']) delete d[k];
  const TEAMCOLS = ['team_id', 'assigned_team_id', 'preview_team_id', 'proposed_by_team_id'];
  const show = (v, k) => (v === null || v === undefined || v === '' ? '–' : TEAMCOLS.includes(k) ? teamName(v) || String(v)
    : (k === 'role' || k === 'preview_role') ? ROLELABEL[v] || v : typeof v === 'object' ? JSON.stringify(v) : String(v));
  const label = (k) => k.replace(/_id$/, '').replace(/_/g, ' ');
  let txt;
  if (a.action.endsWith('.update')) txt = Object.entries(d).filter(([, v]) => v && typeof v === 'object' && 'new' in v)
    .map(([k, v]) => label(k) + ': ' + show(v.old, k) + ' → ' + show(v.new, k)).join('; ');
  else if (a.entity_type === 'calendar_sync' || a.entity_type === 'email_notification') txt = d.error || '';
  else if (a.entity_type === 'backup') txt = d.error || [d.file, d.events != null ? d.events + ' events' : '', d.requests != null ? d.requests + ' requests' : ''].filter(Boolean).join(' · ');
  else if (a.entity_type === 'event_find') txt = [fdr(d.start_date, d.end_date), d.venue].filter(Boolean).join(' · ');
  else txt = ['status', 'outcome', 'role', 'team_id', 'kind', 'title', 'name'].filter((k) => d[k] !== undefined && d[k] !== null).map((k) => label(k) + ': ' + show(d[k], k)).join('; ');
  if (prev) txt = '[In preview as ' + (prev.role === 'team_lead' ? 'team lead of ' + teamName(prev.team_id) : 'viewer') + '] ' + txt;
  return txt.length > 220 ? txt.slice(0, 220) + '…' : txt;
}
function auditSection() {
  const userSel = h('select', { 'aria-label': 'Filter by person', onchange: (e) => { S.auditFilter.user = e.target.value; S.audit = null; render(); } },
    h('option', { value: '' }, 'Everyone'), S.users.map((u) => h('option', { value: u.user_id, selected: S.auditFilter.user === u.user_id || null }, u.full_name || u.email)));
  const evSel = h('select', { 'aria-label': 'Filter by event', onchange: (e) => { S.auditFilter.event = e.target.value; S.audit = null; render(); } },
    h('option', { value: '' }, 'All events'), [...S.events].sort((a, b) => (a.start_date < b.start_date ? 1 : -1)).map((e) => h('option', { value: e.event_id, selected: S.auditFilter.event === e.event_id || null }, fd(e.start_date) + ' · ' + e.title)));
  const list = S.audit;
  const failed = syncFailed();
  return h('section', { style: 'margin-top:28px' }, h('h3', {}, 'Change history'),
    failed.length ? h('div', { class: 'card gcal', style: 'margin-bottom:12px' }, h('span', { class: 'chip s-proposed' }, 'Google Calendar'),
      h('span', { class: 'small' }, ' ' + failed.length + ' event' + (failed.length === 1 ? '' : 's') + ' failed to sync: ' + failed.slice(0, 3).map((e) => e.title).join(', ') + (failed.length > 3 ? ' and more' : '') + '.'),
      h('button', { type: 'button', onclick: (ev) => retrySync(null, ev.currentTarget) }, 'Retry all')) : null,
    h('div', { class: 'f2', style: 'max-width:720px;margin-bottom:10px' }, field('Who', userSel), field('Event', evSel)),
    list === null ? h('p', { class: 'mut' }, 'Loading…') : !list.length ? h('div', { class: 'empty' }, 'No changes match.') :
      h('div', { class: 'scroll' }, h('table', { class: 'stack' },
        h('thead', {}, h('tr', {}, ['When', 'Who', 'What', 'Details'].map((x) => h('th', {}, x)))),
        h('tbody', {}, list.slice(0, S.auditMore ? 100 : 25).map((a) => h('tr', {},
          h('td', { 'data-l': 'When' }, when(a.created_at)), h('td', { 'data-l': 'Who' }, a.actor_id ? S.people[a.actor_id] || 'Someone' : 'System'),
          h('td', { 'data-l': 'What' }, auditWhat(a) + (a.outcome === 'failed' && !['calendar_sync', 'backup', 'email_notification'].includes(a.entity_type) ? ' (failed)' : '')), h('td', { 'data-l': 'Details', class: 'small' }, auditDetails(a))))))),
    list && list.length > 25 && !S.auditMore ? h('div', { class: 'acts' }, h('button', { type: 'button', onclick: () => { S.auditMore = true; render(); } }, 'Show more (' + list.length + ')')) : null,
    list && list.length === 100 && S.auditMore ? h('p', { class: 'small mut' }, 'Showing the latest 100 changes. Filter by person or event to see older ones.') : null);
}

// ------------------------------------------------------------------ requests (UC 04 to UC 07, FR-20 to FR-29)
const ACTIVE = ['pending', 'revise', 'approved', 'partial'];
const myReqFor = (e) => (isTL() ? S.reqs.find((r) => r.event_id === e.event_id && r.team_id === myTeam() && ACTIVE.includes(r.status)) : null);
const reqAsks = (r) => ({ attend: r.ask_attend, booth: r.ask_booth, speaking: r.ask_speaking, collaterals: r.ask_collaterals, sponsorship: r.ask_sponsorship, sponsorship_amount: r.sponsorship_amount, sponsorship_note: r.sponsorship_note });
function decAsks(r) {
  const d = S.decs[r.request_id];
  return d && ['approved', 'partial'].includes(d.outcome)
    ? { attend: d.ok_attend, booth: d.ok_booth, speaking: d.ok_speaking, collaterals: d.ok_collaterals, sponsorship: d.ok_sponsorship, sponsorship_amount: d.ok_sponsorship_amount } : null;
}
// Asked-for items as chips; with a decision, items that were not approved are struck through.
function asksChips(asked, ok) {
  return h('div', { class: 'asks' }, ASKS.filter(([k]) => asked?.[k]).map(([k, l]) => {
    const yes = !ok || ok[k];
    return h('span', { class: 'chip' + (yes ? '' : ' no') }, k === 'sponsorship' ? 'Sponsorship ' + peso((ok && ok[k] ? ok : asked).sponsorship_amount) : l);
  }));
}
function decNote(r) {
  const d = S.decs[r.request_id];
  return d?.note && d.decided_at >= (r.created_at || '') ? h('p', { style: 'margin:6px 0;white-space:pre-wrap' }, h('b', {}, 'Partnerships: '), d.note) : null;
}
function field(label, el) { return h('label', {}, label, el); }
function regionOpts(sel) {
  return ['Metro Manila', ...AREAS, 'Online'].map((r) => h('option', { value: r, selected: r === sel || null }, r));
}
function requestForm({ kind, event: e, date, edit, admin, id = crypto.randomUUID() }) {
  let firstTry = null;
  const today = manilaToday(), a = edit ? reqAsks(edit) : { attend: true };
  const inp = (v, at) => h('input', { value: v ?? '', ...at });
  const teamSel = h('select', { required: true }, h('option', { value: '' }, 'Pick a team'),
    Object.values(S.teams).filter((t) => t.is_active !== false).map((t) => h('option', { value: t.team_id }, t.name)));
  const P = edit || {};
  const F = { proposed_title: inp(P.proposed_title, { required: true, maxlength: 200, placeholder: 'Event name' }),
    proposed_start: inp(P.proposed_start || date, { type: 'date', required: true, min: today }),
    proposed_end: inp(P.proposed_end, { type: 'date', min: today }),
    proposed_time: inp(P.proposed_time, { maxlength: 60, placeholder: 'e.g. 9 AM to 5 PM' }),
    proposed_region: h('select', {}, regionOpts(P.proposed_region || 'Metro Manila')),
    proposed_venue: inp(P.proposed_venue, { maxlength: 150, placeholder: 'Venue' }),
    proposed_city: inp(P.proposed_city, { maxlength: 80, placeholder: 'City' }),
    proposed_organizer: inp(P.proposed_organizer, { maxlength: 150, placeholder: 'Association or organizer' }),
    proposed_url: inp(P.proposed_url, { type: 'url', maxlength: 500, placeholder: 'https://' }) };
  const chk = Object.fromEntries(ASKS.map(([k]) => [k, h('input', { type: 'checkbox', checked: !!a[k] || null })]));
  const amt = inp(a.sponsorship ? Number(a.sponsorship_amount) : '', { type: 'number', min: '0', step: '500', inputmode: 'numeric', placeholder: 'Amount in pesos' });
  const snote = inp(a.sponsorship_note, { maxlength: 300, placeholder: 'What the sponsorship covers' });
  const sponsorBox = h('div', { class: 'f2' }, field('Sponsorship amount', amt), field('Sponsorship details', snote));
  const showSponsor = () => { sponsorBox.hidden = !chk.sponsorship.checked; };
  chk.sponsorship.addEventListener('change', showSponsor); showSponsor();
  const head = inp(edit?.headcount, { type: 'number', min: '1', max: '999', inputmode: 'numeric' });
  const people = inp(edit?.people, { maxlength: 500, placeholder: 'Names of who will go' });
  const note = h('textarea', { rows: '3', placeholder: kind === 'propose' ? 'Why this event, expected leads, anything Partnerships should know' : 'Anything Partnerships should know' }, edit?.note || '');
  const err = h('p', { class: 'err', hidden: true, role: 'alert' });
  const save = h('button', { type: 'submit', class: 'pri' }, edit ? 'Resubmit' : kind === 'propose' ? 'Send proposal' : 'Send request');
  const fail = (m) => { err.textContent = m; err.hidden = false; save.disabled = false; save.textContent = edit ? 'Resubmit' : kind === 'propose' ? 'Send proposal' : 'Send request'; };
  const form = h('form', { class: 'dlg', style: 'padding:0', novalidate: true, onsubmit: async (ev) => {
    ev.preventDefault(); err.hidden = true;
    const p = { kind };
    if (admin) { if (!teamSel.value) return fail('Pick a team.'); p.team_id = Number(teamSel.value); }
    for (const [k] of ASKS) p['ask_' + k] = chk[k].checked;
    if (!ASKS.some(([k]) => p['ask_' + k])) return fail('Tick at least one thing you need.');
    p.sponsorship_amount = p.ask_sponsorship ? Number(amt.value || 0) : 0;
    if (p.ask_sponsorship && !(p.sponsorship_amount > 0)) return fail('Add the sponsorship amount.');
    p.sponsorship_note = p.ask_sponsorship ? snote.value.trim() : '';
    if (head.value && !(Number(head.value) >= 1 && Number(head.value) <= 999)) return fail('How many will attend: enter a number from 1 to 999.');
    p.headcount = head.value ? Number(head.value) : null;
    p.people = people.value.trim(); p.note = note.value.trim();
    if (kind === 'propose') {
      for (const [k, el] of Object.entries(F)) p[k] = el.value.trim() || null;
      if (!p.proposed_title || !p.proposed_start) return fail('Add the event name and start date.');
      if (p.proposed_start < today) return fail('The start date is in the past.');
      if (p.proposed_end && p.proposed_end < p.proposed_start) return fail('The end date is before the start date.');
      if (p.proposed_url && !safeUrl(p.proposed_url)) return fail('The link must start with https://');
    } else p.event_id = e.event_id;
    save.disabled = true; save.textContent = 'Sending…';
    const says = JSON.stringify(p); firstTry ??= says; if (!edit) p.request_id = id; // one ID per form: a repeat is saved once (NFR-31)
    const { data, error } = edit ? await sb.rpc('resubmit_request', { p_request_id: edit.request_id, p }) : await sb.rpc('submit_request', { p });
    if (error) return fail(errText(error));
    $('#dlg').close();
    if (data.repeat && says !== firstTry) toast('Your first try had already arrived, so that one was kept without your last changes. To change it, withdraw it and send a new one.', 1);
    else toast(edit ? 'Resubmitted. Partnerships will review it again.' : kind === 'propose' ? 'Proposal sent to Partnerships.'
      : 'Request sent.' + (data.position ? ' ' + (admin ? 'The team is' : 'You are') + ' #' + data.position + ' in the queue.' : ''));
    await refresh().catch((x) => toast(errText(x), 1));
  } },
    kind === 'join' ? h('p', { class: 'mut', style: 'margin:0' }, e.title + ' · ' + fdr(e.start_date, e.end_date))
      : h('p', { class: 'mut', style: 'margin:0' }, 'Partnerships approves or declines each part. Approved proposals go on the calendar under your team.'),
    admin ? field('Team', teamSel) : null,
    kind === 'propose' ? [field('Event name', F.proposed_title),
      h('div', { class: 'f2' }, field('Start date', F.proposed_start), field('End date (if more than one day)', F.proposed_end)),
      h('div', { class: 'f2' }, field('Time', F.proposed_time), field('Region', F.proposed_region)),
      h('div', { class: 'f2' }, field('Venue', F.proposed_venue), field('City', F.proposed_city)),
      h('div', { class: 'f2' }, field('Organizer', F.proposed_organizer), field('Link', F.proposed_url))] : null,
    h('fieldset', {}, h('legend', {}, 'What you need'), h('div', { class: 'chk' }, ASKS.map(([k, l]) => h('label', {}, chk[k], l))), sponsorBox),
    h('div', { class: 'f2' }, field('How many will attend', head), field('Who', people)),
    field('Notes', note), err,
    h('div', { class: 'acts' }, save, h('button', { type: 'button', onclick: () => $('#dlg').close() }, 'Cancel')));
  showDlg(edit ? 'Edit request' : kind === 'propose' ? 'Propose an event' : admin ? 'Add a request for a team' : 'Request this event', [form], { k: 'request', kind, event: kind === 'join' ? e.event_id : null, edit: edit?.request_id, admin: !!admin, id });
  dlgRedraw = null; // a form is open: live updates must not wipe what the user typed
}
const withdraw = (r) => once('withdraw' + r.request_id, () => withdrawNow(r));
async function withdrawNow(r) {
  if (!confirm('Withdraw this request? Your team leaves the queue.')) return;
  const { error } = await sb.rpc('withdraw_request', { p_request_id: r.request_id });
  if (error) return toast(errText(error), 1);
  toast('Withdrawn.'); await refresh().catch((x) => toast(errText(x), 1));
}
const askDrop = (r) => once('askDrop' + r.request_id, () => askDropNow(r));
async function askDropNow(r) {
  if (!confirm('Ask Partnerships to drop your team from this event? Your team keeps it until they confirm.')) return;
  const { error } = await sb.rpc('ask_drop', { p_request_id: r.request_id });
  if (error) return toast(errText(error), 1);
  toast('Partnerships will see your drop request.'); await refresh().catch((x) => toast(errText(x), 1));
}
let dlgRedraw = null;
// again: how to open this form again if the sign-in ends while it is open.
function showDlg(title, body, again = null) {
  const dlg = $('#dlg'); dlgSpec = again;
  $('#dlgbody').replaceChildren(h('div', { class: 'x' }, h('h2', {}, title), h('button', { type: 'button', 'aria-label': 'Close', onclick: () => dlg.close() }, '✕')), ...body);
  if (!dlg.open) dlg.showModal();
}
$('#dlg').addEventListener('close', () => { if (dlgSpec) { dlgSpec = null; localStorage.removeItem(DRAFT_KEY); } }); // sent or cancelled
function dayList(ds) {
  const l = items().filter((x) => x.start <= ds && x.end >= ds);
  dlgRedraw = () => dayList(ds);
  showDlg(fd(ds), [isTL() && ds >= manilaToday() ? h('div', { class: 'acts', style: 'margin:0' }, h('button', { type: 'button', onclick: () => requestForm({ kind: 'propose', date: ds }) }, 'Propose an event on this day')) : null,
    isAdmin() ? h('div', { class: 'acts', style: 'margin:0' }, h('button', { type: 'button', onclick: () => eventForm({ date: ds }) }, 'Add an event on this day')) : null,l.length ? h('div', {}, l.map((x) => h('button', { type: 'button', class: 'dayrow', onclick: () => { $('#dlg').close(); openItem(x); } },
    h('span', {}, h('span', { class: 't' }, x.title || 'Untitled'), h('span', { class: 'm' }, itemMeta(x))), chipOf(x, 1))))
    : h('p', { class: 'mut' }, 'No events yet.')].filter(Boolean));
}

// ------------------------------------------------------------------ guided tutorial (UC 02, FR-08, FR-09)
// Each step can open a page, then highlights one part of it. Steps depend on the role being used (a preview uses the previewed role).
function tourSteps() {
  const s = [
    { title: 'Welcome', body: 'This short tour shows the pages and actions you can use. It takes about a minute. You can skip it now and replay it any time from the menu.' },
    { view: 'calendar', sel: '#tabs', title: 'Your pages', body: isAdmin() ? 'Calendar for everyone, Approvals to decide on requests, Event ops to prepare approved events, and Teams to manage people.' : isTL() ? 'Calendar shows every event. My team holds your event packs and your team’s requests.' : 'Calendar shows every published event and who has it.' },
    { view: 'calendar', sel: '.keys', title: 'Filter by status', body: 'Show only open events, pending ones with a queue, or those already assigned.' + (isTL() ? ' My team shows only events your team is part of.' : '') },
    { view: 'calendar', sel: '#region', title: 'Filter by region', body: 'Pick Metro Manila, a regional area, all regional events, or online events.' },
    { view: 'calendar', sel: '.calcard', title: 'Month view', body: 'Click an event to see its details. Click a day to see all of its events. Use the arrows or Today to move between months.' },
    { view: 'calendar', sel: '#panel', title: 'Event details', body: isTL() ? 'Shows the status, the queue and who has the event. On an open event, click Request this event: up to 3 teams can queue, first come, first served.' : isAdmin() ? 'Shows the status, the full queue with every team’s asks, and buttons to decide, drop a team or keep the event for Partnerships.' : 'Shows the date, venue, status and who has the event.' },
    { view: 'calendar', sel: '.agenda', title: 'Coming up', body: 'Every event in the next 12 months, grouped by month.' },
  ];
  if (isTL()) s.push(
    { view: 'calendar', sel: '.ph button.pri', title: 'Propose an event', body: 'Found an event that is not on the calendar? Propose it. Partnerships approves or declines each part.' },
    { view: 'my', sel: '#main', title: 'My team', body: 'Event packs for your team’s events: what was approved, the brief, the QR intake form and photo upload. Below them, your account managers, who can get calendar invites, and your team’s requests.' });
  if (isAdmin()) s.push(
    { view: 'calendar', sel: '.ph button.pri', title: 'Add an event', body: 'Add events here. Open any event to edit it, mark it cancelled or reopen it. Published events go to the shared Google Calendars within 5 minutes.' },
    { view: 'finds', sel: '#main', title: 'New finds', body: 'Events found in the shared Google Calendars that are not in the app yet. Review and publish them, or dismiss them.' },
    { view: 'approvals', sel: '#main', title: 'Approvals', body: 'Waiting requests by event date. Approve all or part of a request, send it back with a note, or decline. Teams asking to drop and late events show here too.' },
    { view: 'ops', sel: '#main', title: 'Event ops', body: 'A checklist for each approved event, plus the QR intake link and the brief that the team sees in its pack.' },
    { view: 'teams', sel: '#main', title: 'Teams and people', body: 'Change roles and teams, pre-assign team leads and admins by email, keep each team’s account managers, and read the change history.' },
    { view: 'calendar', sel: '.who', title: 'Preview as another role', body: 'Preview as… shows the app exactly as a team lead or viewer sees it.' });
  s.push({ view: S.view === 'calendar' ? null : 'calendar', sel: '#replay', title: 'That’s it', body: 'Replay this tour any time with Replay tutorial.' });
  return s;
}
let tour = null;
function startTour() {
  if ($('#dlg').open) $('#dlg').close();
  tour = { steps: tourSteps(), i: 0 };
  drawTour();
}
async function endTour() {
  tour = null; document.querySelector('.tour')?.remove(); removeEventListener('resize', drawTour);
  if (S.profile && !S.profile.tutorial_completed) {
    S.profile.tutorial_completed = true; // FR-09: remember it, so it does not start again
    await sb.from('profiles').update({ tutorial_completed: true, tutorial_completed_at: new Date().toISOString() }).eq('user_id', S.session.user.id);
  }
}
function drawTour() {
  if (!tour) return;
  const st = tour.steps[tour.i], last = tour.i === tour.steps.length - 1;
  if (st.view && S.view !== st.view) { location.hash = '#' + st.view; setTimeout(drawTour, 350); return; } // the page re-renders, then the step is drawn
  document.querySelector('.tour')?.remove();
  const target = st.sel ? document.querySelector(st.sel) : null;
  if (target) target.scrollIntoView({ block: 'center' });
  const card = h('div', { class: 'tour-card', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'tour-t' },
    h('div', { class: 'small mut' }, 'Step ' + (tour.i + 1) + ' of ' + tour.steps.length),
    h('h2', { id: 'tour-t' }, st.title), h('p', {}, st.body),
    h('div', { class: 'acts' },
      tour.i ? h('button', { type: 'button', onclick: () => { tour.i--; drawTour(); } }, 'Back') : null,
      h('button', { type: 'button', class: 'pri', onclick: () => { if (last) endTour(); else { tour.i++; drawTour(); } } }, last ? 'Done' : 'Next'),
      last ? null : h('button', { type: 'button', class: 'linkish', onclick: endTour }, 'Skip tutorial')));
  const spot = h('div', { class: 'tour-spot' + (target ? '' : ' none') });
  const wrap = h('div', { class: 'tour', onkeydown: (e) => { if (e.key === 'Escape') endTour(); } }, spot, card);
  document.body.append(wrap);
  requestAnimationFrame(() => {
    const W = innerWidth, H = innerHeight, cw = card.offsetWidth, ch = card.offsetHeight;
    if (target) {
      const r = target.getBoundingClientRect(), pad = 6;
      const top = Math.max(4, r.top - pad), left = Math.max(4, r.left - pad), bottom = Math.min(H - 4, r.bottom + pad), right = Math.min(W - 4, r.right + pad);
      Object.assign(spot.style, { top: top + 'px', left: left + 'px', width: right - left + 'px', height: bottom - top + 'px' });
      // Card below the spotlight if it fits, else above, else at the bottom of the screen.
      let y = bottom + 12; if (y + ch > H - 8) y = top - ch - 12; if (y < 8) y = H - ch - 12;
      const x = Math.min(Math.max(12, left), W - cw - 12);
      Object.assign(card.style, { top: y + 'px', left: x + 'px' });
    } else Object.assign(card.style, { top: (H - ch) / 2 + 'px', left: (W - cw) / 2 + 'px' });
    card.querySelector('button.pri').focus();
  });
  removeEventListener('resize', drawTour); addEventListener('resize', drawTour);
}

// ------------------------------------------------------------------ boot
async function start(session) {
  S.session = session; S.offline = false; if (session) S.ended = null;
  if (!session) { rememberPage(); render(); return; }
  openRememberedPage();
  try {
    await loadProfile();
    if (S.profile) { await loadAll(); subscribe(); }
  } catch (e) {
    // A lost connection never sends a signed-in user to the sign-in page (FR-62).
    if (!S.profile || (!S.loaded && /fetch|network/i.test(e?.message || ''))) { S.offline = true; retryWhenBack(); }
    else toast(errText(e), 1);
  }
  route();
  const back = S.profile && !S.offline && S.loaded && restoreDraft();
  // The tutorial starts on its own once per user (FR-08), never during a role preview.
  if (S.profile && !S.offline && !S.profile.tutorial_completed && !previewing() && !back) setTimeout(startTour, 400);
}
// Still signed in but no connection: try again when the network returns, and every 30 seconds.
let retrying = false;
function retryWhenBack() {
  if (retrying) return; retrying = true;
  const again = () => { if (S.offline) location.reload(); };
  addEventListener('online', again); setInterval(() => { if (navigator.onLine) again(); }, 30000);
}
let booted = false; // events during start-up are handled by boot() itself
sb.auth.onAuthStateChange((event, session) => {
  if (event === 'SIGNED_OUT') {
    if (!S.session) return;
    if (!leaving) { // the sign-in ended by itself: keep the page and anything typed, and say so in plain words
      const kept = saveDraft(); rememberPage();
      S.ended = 'Your sign-in ended. Sign in again to go on.' + (kept ? ' What you typed is kept on this device for an hour and comes back after you sign in.' : '');
      dlgSpec = null; if ($('#dlg').open) $('#dlg').close();
    }
    clearSession(); if (booted) render(); return;
  }
  if (!booted || !session || !['SIGNED_IN', 'TOKEN_REFRESHED'].includes(event)) return;
  if (!S.session || S.offline) start(session);
  else if (session.user.id !== S.session.user.id) location.reload(); // another tab signed in to a different account
});
async function boot() {
  // The client may retry a lost connection for up to 30 seconds: say so instead of showing "Loading" all that time.
  const slow = setTimeout(() => signInCard(h('h1', {}, 'Connecting…'), h('p', { class: 'mut', role: 'status' }, 'This is taking longer than usual.')), 5000);
  const { data, error } = await sb.auth.getSession();
  clearTimeout(slow);
  if (signInReturn) { await finishSignIn(signInReturn, data.session); booted = true; return; }
  booted = true;
  if (!data.session && error && isAuthRetryableFetchError(error)) { S.offline = true; retryWhenBack(); renderReconnect(); return; }
  // A failed first sign-in (for example a non-company account) comes back with an error in the address.
  const hashErr = new URLSearchParams(location.hash.slice(1)).get('error_description') || new URLSearchParams(location.search).get('error_description');
  if (hashErr && !data.session) { history.replaceState(null, '', location.pathname); renderSignIn(signInError({ message: hashErr })); }
  else start(data.session);
}
boot();
