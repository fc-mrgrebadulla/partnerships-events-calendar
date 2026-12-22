/**
 * Partnerships Events Calendar: shared calendar sync (CR-04, UC 15, FR-43 to FR-46).
 *
 * Runs every 5 minutes under the First Circle account that owns this script. It asks the web app's database
 * which events changed (gcal_feed), writes them to the Metro Manila or Regional Google Calendar, then reports
 * each result back (gcal_report). The database decides what to publish; this script only does what it is told.
 *
 * Invites (CR-03, UC 17): guests an admin invites are added to the event's entry, and Google emails them. Guests whose
 * team was dropped, or whose event was cancelled, are taken off and Google sends the cancellations.
 *
 * New finds (CR-05, UC 18): it then reads the upcoming entries in both calendars that it did not create, such as
 * events added by hand or by the events scout, and sends them to the database (gcal_import) for admins to review.
 *
 * Script Properties (Project Settings > Script Properties), see README.md:
 *   SUPABASE_URL   https://<project>.supabase.co
 *   SUPABASE_KEY   the Supabase publishable (anon) key, the same one the web app uses
 *   SYNC_TOKEN     from: select public.new_sync_token();   Never share it or put it in the repository.
 *   CAL_METRO      Calendar ID of the Metro Manila calendar (Metro Manila and Online events)
 *   CAL_REGIONAL   Calendar ID of the Regional calendar (every other region)
 *   APP_URL        https://fc-partnerships.github.io/partnerships-events-calendar/
 */

var APP_TAG = 'partnerships-events-calendar';
var REQUIRED = ['SUPABASE_URL', 'SUPABASE_KEY', 'SYNC_TOKEN', 'CAL_METRO', 'CAL_REGIONAL', 'APP_URL'];

/** The 5-minute trigger calls this. */
function syncCalendars() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // a run is still going
  try {
    var c = config_();
    var feed = rpc_(c, 'gcal_feed', { p_token: c.SYNC_TOKEN });
    var results = [];
    (feed.events || []).forEach(function (e) { results.push(syncEvent_(c, e)); });
    (feed.removals || []).forEach(function (r) { results.push(removeDeleted_(c, r)); });
    if (results.length) rpc_(c, 'gcal_report', { p_token: c.SYNC_TOKEN, p_results: results });
    console.log('Synced ' + results.length + ' item(s): ' + results.filter(function (r) { return !r.ok; }).length + ' failed.');
    var found = importFinds_(c);
    console.log('New finds: ' + found.added + ' added, ' + found.updated + ' updated, ' + found.removed + ' removed.');
  } finally {
    lock.releaseLock();
  }
}

/** Run once by hand after setting the Script Properties: checks everything, then adds the 5-minute trigger. */
function setup() {
  checkSetup();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncCalendars') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('syncCalendars').timeBased().everyMinutes(5).create();
  console.log('Done. The sync now runs every 5 minutes. Run syncCalendars once to sync right away.');
}

/** Checks the Script Properties, access to both calendars and the sync token, without changing anything. */
function checkSetup() {
  var c = config_();
  [['CAL_METRO', 'Metro Manila'], ['CAL_REGIONAL', 'Regional']].forEach(function (p) {
    var entry;
    try { entry = Calendar.CalendarList.get(c[p[0]]); }
    catch (err) { throw new Error(p[1] + ' calendar: cannot open it with this account. Check ' + p[0] + '. ' + msg_(err)); }
    if (['owner', 'writer'].indexOf(entry.accessRole) < 0)
      throw new Error(p[1] + ' calendar: this account can only see it. It needs "Make changes to events".');
    console.log(p[1] + ' calendar OK: ' + entry.summary + ' (' + entry.accessRole + ')');
  });
  var feed = rpc_(c, 'gcal_feed', { p_token: c.SYNC_TOKEN });
  console.log('Database OK. Waiting to sync: ' + feed.events.length + ' event(s), ' + feed.removals.length + ' removal(s).');
  if (feed.events.length && !('notes' in feed.events[0])) console.log('Note: run migration 20261222000007_event_finds.sql for New finds.');
}

/** Removes the 5-minute trigger. Entries already in the calendars stay. */
function stopSync() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'syncCalendars') ScriptApp.deleteTrigger(t);
  });
  console.log('Stopped. Run setup to start again.');
}

// ---------------------------------------------------------------- one event

function syncEvent_(c, e) {
  var base = { kind: 'event', event_id: e.event_id, seen: e.updated_at, title: e.title };
  var action = !e.publish ? 'remove' : e.gcal_event_id ? 'update' : 'create';
  var g = e.guests || [], add = g.filter(function (x) { return x.status === 'queued'; }), rem = g.filter(function (x) { return x.status === 'removing'; });
  var keep = g.filter(function (x) { return x.status === 'queued' || x.status === 'sent'; });
  var guests = function (ok, err) { // what happened to each invite that was waiting (CR-03)
    return add.map(function (x) { return { email: x.email, result: ok ? (e.publish ? 'added' : 'removed') : 'failed', error: err }; })
      .concat(rem.map(function (x) { return { email: x.email, result: ok ? 'removed' : 'failed', error: err }; }));
  };
  try {
    if (!e.publish) { // Partnerships-only, cancelled or a test entry (FR-44)
      if (e.gcal_event_id) remove_(calId_(c, e.gcal_calendar), e.gcal_event_id);
      return merge_(base, { action: 'remove', ok: true, calendar: e.gcal_calendar, guests: guests(true) });
    }
    var cal = calId_(c, e.target), body = entry_(c, e), id = e.gcal_event_id;
    if (id && e.gcal_calendar && e.gcal_calendar !== e.target) { // region moved to the other calendar
      remove_(calId_(c, e.gcal_calendar), id);
      id = null;
    }
    if (!id) id = findTagged_(cal, e.event_id); // an entry made by an earlier run whose report was lost
    if (id) {
      try {
        if (add.length || rem.length) body.attendees = mergeGuests_(Calendar.Events.get(cal, id).attendees, keep, rem);
        Calendar.Events.patch(body, cal, id, { sendUpdates: 'all' });
        return merge_(base, { action: 'update', ok: true, calendar: e.target, gcal_event_id: id, guests: guests(true) });
      } catch (err) {
        if (!gone_(err)) throw err; // deleted by hand in Google Calendar: make it again
      }
    }
    body.attendees = mergeGuests_([], keep, []);
    if (!body.attendees.length) delete body.attendees;
    var made = Calendar.Events.insert(body, cal, { sendUpdates: 'all' });
    return merge_(base, { action: 'create', ok: true, calendar: e.target, gcal_event_id: made.id, guests: guests(true) });
  } catch (err) {
    return merge_(base, { action: action, ok: false, calendar: e.target, error: msg_(err), guests: guests(false, msg_(err)) });
  }
}

function removeDeleted_(c, r) {
  var base = { kind: 'removal', event_id: r.event_id, title: r.title, action: 'remove', calendar: r.gcal_calendar };
  try {
    remove_(calId_(c, r.gcal_calendar), r.gcal_event_id);
    return merge_(base, { ok: true });
  } catch (err) {
    return merge_(base, { ok: false, error: msg_(err) });
  }
}

/** The calendar entry: title, dates, time, venue, region and a link back (FR-45). Never queues, asks or amounts. */
function entry_(c, e) {
  var link = c.APP_URL.replace(/\/+$/, '') + '/#e-' + e.event_id;
  var lines = [];
  if (e.notes) lines.push(e.notes, ''); // FR-45 (CR-05): entries taken over from the calendars keep their details
  if (e.time_text) lines.push('Time: ' + e.time_text);
  lines.push('Region: ' + e.region);
  if (/^https:\/\//i.test(e.url || '')) lines.push('Event page: ' + e.url);
  lines.push('', 'Details and team requests: ' + link);
  var end = e.end_date || e.start_date, t = parseTime_(e.time_text);
  var body = {
    summary: e.title,
    location: [e.venue, e.city].filter(function (x) { return x; }).join(', '),
    description: lines.join('\n'),
    status: 'confirmed',
    guestsCanSeeOtherGuests: false, // NFR-37
    guestsCanInviteOthers: false,
    extendedProperties: { private: { pecEventId: e.event_id, pecApp: APP_TAG } },
    source: { title: 'Partnerships Events Calendar', url: link }
  };
  if (t && end === e.start_date) {
    body.start = { dateTime: e.start_date + 'T' + t[0] + ':00+08:00', timeZone: 'Asia/Manila' };
    body.end = { dateTime: e.start_date + 'T' + t[1] + ':00+08:00', timeZone: 'Asia/Manila' };
  } else {
    body.start = { date: e.start_date };
    body.end = { date: addDays_(end, 1) }; // all-day end dates are exclusive
  }
  return body;
}

/** The entry's guest list: guests added by hand stay, guests being removed go, invited guests are added once. */
function mergeGuests_(current, keep, remove) {
  var low = function (x) { return String(x || '').toLowerCase(); };
  var gone = {}; remove.forEach(function (x) { gone[low(x.email)] = 1; });
  var list = (current || []).filter(function (a) { return !gone[low(a.email)]; });
  var have = {}; list.forEach(function (a) { have[low(a.email)] = 1; });
  keep.forEach(function (x) { if (!have[low(x.email)]) list.push(x.name ? { email: x.email, displayName: x.name } : { email: x.email }); });
  return list;
}

// ---------------------------------------------------------------- new finds (CR-05)

/** Reads upcoming entries this script did not create, in both calendars, and sends them to the database. */
function importFinds_(c) {
  var read = [], entries = [], now = new Date().toISOString();
  [['metro_manila', c.CAL_METRO], ['regional', c.CAL_REGIONAL]].forEach(function (cal) {
    try {
      var items = [], token = null;
      do {
        var page = Calendar.Events.list(cal[1], { timeMin: now, singleEvents: true, showDeleted: false, maxResults: 250, pageToken: token });
        items = items.concat(page.items || []); token = page.nextPageToken;
      } while (token);
      items.forEach(function (it) {
        var mine = it.extendedProperties && it.extendedProperties.private && it.extendedProperties.private.pecApp === APP_TAG;
        if (!mine && it.status !== 'cancelled' && it.start) entries.push(findOf_(cal[0], it));
      });
      read.push(cal[0]); // only a calendar read in full can have its deleted entries removed
    } catch (err) {
      console.log('Could not read the ' + cal[0] + ' calendar for new finds: ' + msg_(err));
    }
  });
  if (!read.length) return { added: 0, updated: 0, removed: 0 };
  return rpc_(c, 'gcal_import', { p_token: c.SYNC_TOKEN, p_calendars: read, p_entries: entries });
}

/** A calendar entry as a find: dates in Manila time, suggested region and type, first https link, plain-text notes. */
function findOf_(calendar, it) {
  var title = String(it.summary || '').trim(), where = String(it.location || '').trim(), notes = plain_(it.description || '');
  var start, end, time = null;
  if (it.start.date) { start = it.start.date; end = addDays_(it.end && it.end.date || it.start.date, -1); }
  else {
    var a = manila_(it.start.dateTime), b = manila_(it.end && it.end.dateTime || it.start.dateTime);
    start = a.date; end = b.date; time = a.time + ' to ' + b.time;
  }
  var parts = where.split(',').map(function (x) { return x.trim(); }).filter(function (x) { return x; });
  var link = /https:\/\/[^\s<>"')\]]+/i.exec((it.description || '') + ' ' + where);
  return {
    calendar: calendar, gcal_event_id: it.id, title: title.slice(0, 200), start_date: start,
    end_date: end > start ? end : null, time_text: time,
    venue: (parts.length > 1 ? parts.slice(0, -1).join(', ') : where).slice(0, 150) || null,
    city: parts.length > 1 ? parts[parts.length - 1].slice(0, 80) : null,
    region: regionOf_(calendar, title + ' ' + where),
    event_type: /\[member\]/i.test(title) ? 'Member' : 'Public',
    url: link ? link[0].replace(/[.,;:]+$/, '').slice(0, 500) : null,
    notes: notes ? notes.slice(0, 2000) : null,
    gcal_updated_at: it.updated
  };
}

var REGION_WORDS = [
  ['Mindanao', /cagayan de oro|\bcdo\b|davao|general santos|gensan|zamboanga|butuan|iligan|mindanao|cotabato|surigao/i],
  ['Cebu', /cebu|mandaue|lapu-?lapu/i],
  ['Western Visayas (Iloilo, Bacolod)', /iloilo|bacolod|negros occidental|capiz|aklan|antique/i],
  ['Other Visayas', /tacloban|leyte|samar|bohol|tagbilaran|dumaguete|negros oriental|visayas/i],
  ['Central Luzon', /pampanga|clark|angeles|bulacan|malolos|tarlac|nueva ecija|cabanatuan|zambales|subic|olongapo|bataan/i],
  ['North Luzon', /baguio|benguet|ilocos|laoag|vigan|la union|pangasinan|dagupan|isabela|tuguegarao|cagayan|nueva vizcaya/i],
  ['South Luzon', /batangas|lipa|laguna|calamba|santa rosa|cavite|quezon province|lucena|naga|legazpi|albay|bicol|palawan|puerto princesa|mindoro/i]
];
function regionOf_(calendar, text) {
  if (/\bonline\b|zoom|webinar|virtual/i.test(text)) return 'Online';
  if (calendar === 'metro_manila') return 'Metro Manila';
  for (var i = 0; i < REGION_WORDS.length; i++) if (REGION_WORDS[i][1].test(text)) return REGION_WORDS[i][0];
  return null; // the admin picks the region when publishing
}

/** "2027-01-15T13:30:00+08:00" -> {date: "2027-01-15", time: "1:30 PM"} in Manila time (no daylight saving). */
function manila_(dt) {
  var d = new Date(new Date(dt).getTime() + 8 * 3600 * 1000), h = d.getUTCHours(), m = d.getUTCMinutes();
  return { date: d.toISOString().slice(0, 10), time: (h % 12 || 12) + ':' + (m < 10 ? '0' : '') + m + (h < 12 ? ' AM' : ' PM') };
}

/** Calendar descriptions can hold simple HTML: keep the text only. */
function plain_(html) {
  return String(html).replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\n{3,}/g, '\n\n').trim();
}

// ---------------------------------------------------------------- helpers

function config_() {
  var p = PropertiesService.getScriptProperties().getProperties();
  var missing = REQUIRED.filter(function (k) { return !p[k]; });
  if (missing.length) throw new Error('Missing Script Properties: ' + missing.join(', '));
  return p;
}

function rpc_(c, fn, body) {
  var res = UrlFetchApp.fetch(c.SUPABASE_URL.replace(/\/+$/, '') + '/rest/v1/rpc/' + fn, {
    method: 'post',
    contentType: 'application/json',
    headers: { apikey: c.SUPABASE_KEY, Authorization: 'Bearer ' + c.SUPABASE_KEY },
    payload: JSON.stringify(body),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode(), text = res.getContentText();
  if (code >= 300) {
    if (/Not allowed/.test(text)) throw new Error(fn + ': the database refused the SYNC_TOKEN. Make a new one and update the Script Property.');
    throw new Error(fn + ' failed (HTTP ' + code + '): ' + text.slice(0, 300));
  }
  return text ? JSON.parse(text) : null;
}

function calId_(c, target) {
  if (target === 'metro_manila') return c.CAL_METRO;
  if (target === 'regional') return c.CAL_REGIONAL;
  throw new Error('Unknown calendar: ' + target);
}

function findTagged_(cal, eventId) {
  var found = Calendar.Events.list(cal, { privateExtendedProperty: 'pecEventId=' + eventId, maxResults: 5, showDeleted: false });
  return found.items && found.items.length ? found.items[0].id : null;
}

function remove_(cal, id) {
  try { Calendar.Events.remove(cal, id, { sendUpdates: 'all' }); }
  catch (err) { if (!gone_(err)) throw err; } // already gone
}

function gone_(err) { return /404|410|not found|deleted/i.test(msg_(err)); }

function msg_(err) { return String((err && err.message) || err).slice(0, 480); }

function merge_(a, b) { var o = {}, k; for (k in a) o[k] = a[k]; for (k in b) o[k] = b[k]; return o; }

function addDays_(ymd, n) {
  var p = ymd.split('-').map(Number), d = new Date(Date.UTC(p[0], p[1] - 1, p[2] + n));
  return d.toISOString().slice(0, 10);
}

/** "9:00 AM to 5:00 PM", "10 AM - 7 PM", "1:30pm–5pm" -> ["09:00", "17:00"]; anything else -> null (all-day). */
function parseTime_(s) {
  var m = /^\s*(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?\s*(?:-|–|—|to)\s*(\d{1,2})(?::(\d{2}))?\s*([ap])\.?\s*m\.?\s*$/i.exec(s || '');
  if (!m) return null;
  var hm = function (h, min, ap) {
    h = Number(h) % 12 + (ap.toLowerCase() === 'p' ? 12 : 0);
    return (h < 10 ? '0' : '') + h + ':' + (min || '00');
  };
  var a = hm(m[1], m[2], m[3]), b = hm(m[4], m[5], m[6]);
  return Number(m[1]) <= 12 && Number(m[4]) <= 12 && a < b ? [a, b] : null;
}
