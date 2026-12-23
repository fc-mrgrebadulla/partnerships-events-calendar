/**
 * Partnerships Events Calendar: email notifications (CR-07, UC 19).
 *
 * When a team lead sends, changes or withdraws a request, or an admin decides on one, the database queues an email for
 * each person to be told. Every 5 minutes this script takes the queued emails, sends them one by one from the account
 * that owns the script, and reports each result. The database decides who gets what; this script writes and sends it.
 *
 * It can only send email. It cannot read the mailbox. Its only secret, EMAIL_TOKEN, is in Script Properties: never share
 * it or put it in the repository.
 *
 * Run in this order: sendTestEmail (only you get it), then turnOn. turnOff stops the emails.
 */

const SUPABASE_URL = 'https://xwsyopnrlkojrhkntens.supabase.co';
const SUPABASE_KEY = 'sb_publishable_hu3t8a9ZXUn5H2W5gOcoBw_C74CkdlS'; // public, the same one the web app uses
const APP_URL = 'https://fc-partnerships.github.io/partnerships-events-calendar/';
const SENDER_NAME = 'Partnerships Events Calendar';
const COMPANY_EMAIL = /^[a-z0-9._%+-]+@firstcircle\.com$/i;
const RUN_LIMIT_MS = 4 * 60 * 1000; // Google stops a run after 6 minutes; stop well before that

// ---------------------------------------------------------------- run these by hand

/** Sends one sample email to you, and only to you. It also checks the token. */
function sendTestEmail() {
  const me = Session.getEffectiveUser().getEmail();
  rpc_('email_status', { p_token: token_() });
  const m = compose_({ kind: 'approved_changes', name: '', details: {
    title: 'Sample Business Expo (test email)', event_id: null, start: '2027-01-21', end: '2027-01-22', time: '9:00 AM to 5:00 PM',
    venue: 'SMX Convention Center', city: 'Pasay', region: 'Metro Manila', team: 'Emerging 1', by: 'Partnerships',
    asks: { attend: true, booth: true, speaking: true, collaterals: false, sponsorship: true, amount: 20000 },
    approved: { attend: true, booth: true, speaking: false, collaterals: false, sponsorship: true, amount: 15000 },
    admin_note: 'This is a sample. No one else received it.' } });
  MailApp.sendEmail({ to: me, subject: '[Test] ' + m.subject, body: m.text, htmlBody: m.html, name: SENDER_NAME });
  console.log('Test email sent to ' + me + '. If it looks right, run turnOn.');
}

/** Switches the emails on. What happened before this moment sends no emails. */
function turnOn() {
  if (triggers_().length) { console.log('The emails are already on.'); return; }
  const skipped = rpc_('email_start', { p_token: token_() });
  ScriptApp.newTrigger('sendEmails').timeBased().everyMinutes(5).create();
  console.log('The emails are on and go out every 5 minutes. Skipped from before: ' + skipped + '.');
}

/** Switches the emails off. Nothing is sent until you run turnOn again. */
function turnOff() {
  triggers_().forEach(function (t) { ScriptApp.deleteTrigger(t); });
  console.log('The emails are off.');
}

/** Shows whether the emails are on, and how many were sent, are waiting or failed. Changes nothing. */
function checkStatus() {
  console.log('Emails are ' + (triggers_().length ? 'ON' : 'OFF') + '. ' + JSON.stringify(rpc_('email_status', { p_token: token_() }))
    + ' Emails Google still lets this account send today: ' + MailApp.getRemainingDailyQuota() + '.');
}

// ---------------------------------------------------------------- the 5-minute trigger calls this

function sendEmails() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return; // a run is still going
  try {
    const started = Date.now();
    let sent = 0, failed = 0;
    while (Date.now() - started < RUN_LIMIT_MS) {
      if (MailApp.getRemainingDailyQuota() < 1) { console.log('Google\'s daily email limit is reached. The rest waits.'); break; }
      const n = rpc_('email_next', { p_token: token_() }); // one at a time: if a run stops halfway, at most one email is unsure
      if (!n) break;
      let error = null;
      try {
        if (!COMPANY_EMAIL.test(n.to || '')) throw new Error('Not a First Circle address.');
        const m = compose_(n);
        MailApp.sendEmail({ to: n.to, subject: m.subject, body: m.text, htmlBody: m.html, name: SENDER_NAME });
      } catch (err) { error = String(err.message || err); }
      report_(n.id, error);
      if (error) failed++; else sent++;
    }
    if (sent || failed) console.log('Sent ' + sent + ', failed ' + failed + '.');
  } finally {
    lock.releaseLock();
  }
}

/** The result must reach the database, or the email would be listed as unsure: try three times. */
function report_(id, error) {
  for (let i = 1; ; i++) {
    try { rpc_('email_report', { p_token: token_(), p_id: id, p_ok: !error, p_error: error }); return; }
    catch (err) { if (i === 3) throw err; Utilities.sleep(2000 * i); }
  }
}

// ---------------------------------------------------------------- what the emails say

const KINDS = {
  // Admins
  new_request:      { subject: 'New request: {team} for {event}',            lead: '{team} requested this event.',                                         open: 'approvals', button: 'Review the request' },
  new_proposal:     { subject: 'New proposal: {event} ({team})',             lead: '{team} proposed a new event.',                                         open: 'approvals', button: 'Review the proposal' },
  resubmitted:      { subject: 'Resubmitted: {team} for {event}',            lead: '{team} made the changes you asked for and sent the request again.',     open: 'approvals', button: 'Review the request' },
  drop_asked:       { subject: 'Asks to be dropped: {team} from {event}',    lead: '{team} can no longer attend and asks to be dropped. The team stays assigned until an admin drops it.', open: 'event', button: 'Open the event' },
  withdrawn:        { subject: 'Withdrawn: {team} for {event}',              lead: '{team} withdrew this request. You don\'t need to do anything.',         open: 'event', button: 'Open the calendar' },
  // Team leads
  approved:         { subject: 'Approved: {event}',                          lead: 'Your request was approved. {team} is assigned to this event.',          open: 'event', button: 'Open the event' },
  approved_changes: { subject: 'Approved with changes: {event}',             lead: 'Your request was approved with changes. {team} is assigned to this event.', open: 'event', button: 'Open the event' },
  declined:         { subject: 'Declined: {event}',                          lead: 'Your request was declined.',                                           open: 'my', button: 'Open My team' },
  sent_back:        { subject: 'Sent back for changes: {event}',             lead: 'Partnerships needs changes before deciding. Edit your request and send it again.', open: 'my', button: 'Edit the request' },
  team_dropped:     { subject: 'Dropped: {team} from {event}',               lead: '{team} is no longer assigned to this event.',                           open: 'my', button: 'Open My team' },
  event_cancelled:  { subject: 'Event cancelled: {event}',                   lead: 'This event was cancelled. It stays on the calendar, crossed out, and is closed to requests.', open: 'event', button: 'Open the event' },
};
const FOR_ADMINS = ['new_request', 'new_proposal', 'resubmitted', 'drop_asked', 'withdrawn'];
const ASKS = [['attend', 'Attend'], ['booth', 'Booth'], ['speaking', 'Speaking slot'], ['collaterals', 'Collaterals or giveaways'], ['sponsorship', 'Sponsorship']];

/** Builds the subject and the text and HTML versions. Everything people typed goes in as plain text (NFR-41). */
function compose_(n) {
  const k = KINDS[n.kind], d = n.details || {};
  if (!k) throw new Error('Unknown kind of email: ' + n.kind);
  const put = function (s) { return s.replace('{team}', function () { return d.team || 'A team'; }).replace('{event}', function () { return d.title || 'an event'; }); };
  const admin = FOR_ADMINS.indexOf(n.kind) >= 0;
  const list = function (a) {
    return ASKS.filter(function (x) { return a && a[x[0]]; })
      .map(function (x) { return x[1] + (x[0] === 'sponsorship' && a.amount ? ' ' + peso_(a.amount) : ''); }).join(', ');
  };
  const rows = [['Event', d.title], ['Date', dates_(d.start, d.end) + (d.time ? ', ' + d.time : '')],
    ['Venue', [d.venue, d.city].filter(Boolean).join(', ') || d.region], ['Team', d.team]];
  if (d.approved) {
    const no = ASKS.filter(function (x) { return d.asks && d.asks[x[0]] && !d.approved[x[0]]; }).map(function (x) { return x[1]; }).join(', ');
    const less = d.approved.sponsorship && Number(d.approved.amount) < Number(d.asks && d.asks.amount);
    rows.push(['Approved', list(d.approved) + (less ? ' (you asked for ' + peso_(d.asks.amount) + ')' : '')], ['Not approved', no]);
  } else {
    rows.push([admin ? 'Asks for' : 'You asked for', list(d.asks)]);
  }
  if (admin) rows.push(['Sponsorship details', d.asks && d.asks.sponsorship ? d.sponsorship_note : ''], ['Headcount', d.headcount], ['Who will go', d.people], ['Note from the team', d.team_note]);
  else rows.push(['Note from Partnerships', d.admin_note]);
  rows.push([admin ? 'Sent by' : 'Decided by', n.kind === 'event_cancelled' ? '' : d.by], ['Cancelled by', n.kind === 'event_cancelled' ? d.by : '']);
  const shown = rows.filter(function (r) { return r[1] != null && String(r[1]).trim() !== ''; }).map(function (r) { return [r[0], String(r[1]).trim()]; });

  const link = APP_URL + '#' + (k.open !== 'event' ? k.open : d.event_id ? 'e-' + d.event_id : 'calendar');
  const lead = put(k.lead), hello = 'Hi' + (n.name ? ' ' + String(n.name).trim().split(/\s+/)[0] : '') + ',';
  const why = admin ? 'You get this because you are an admin of the Partnerships Events Calendar.' : 'You get this because you or your team requested this event.';
  const subject = put(k.subject).replace(/\s+/g, ' ').trim().slice(0, 200);

  const text = hello + '\n\n' + lead + '\n\n' + shown.map(function (r) { return r[0] + ': ' + r[1]; }).join('\n') + '\n\n' + k.button + ': ' + link + '\n\n' + why + ' Reply to this email to reach Partnerships.\n';
  const td = 'padding:8px 0;border-top:1px solid #e2eded;vertical-align:top;font-size:14px;line-height:1.5;';
  const html = '<div style="background:#f6f8f8;padding:24px 12px;font-family:Arial,Helvetica,sans-serif;color:#111928">'
    + '<div style="max-width:520px;margin:0 auto;background:#ffffff;border-radius:12px;padding:24px">'
    + '<div style="font-size:13px;color:#66787c;padding-bottom:12px">Partnerships Events Calendar</div>'
    + '<p style="margin:0 0 8px;font-size:15px;line-height:1.5">' + esc_(hello) + '</p>'
    + '<p style="margin:0 0 16px;font-size:15px;line-height:1.5"><b>' + esc_(lead) + '</b></p>'
    + '<table role="presentation" cellpadding="0" cellspacing="0" style="width:100%;border-collapse:collapse">'
    + shown.map(function (r) {
      return '<tr><td style="' + td + 'width:120px;padding-right:12px;color:#66787c">' + esc_(r[0]) + '</td><td style="' + td + 'word-break:break-word">' + esc_(r[1]).replace(/\r?\n/g, '<br>') + '</td></tr>';
    }).join('') + '</table>'
    + '<p style="margin:20px 0"><a href="' + esc_(link) + '" style="display:inline-block;background:#023844;color:#ffffff;text-decoration:none;font-weight:bold;font-size:15px;padding:12px 20px;border-radius:8px">' + esc_(k.button) + '</a></p>'
    + '<p style="margin:0;font-size:12px;line-height:1.5;color:#66787c">' + esc_(why) + ' Reply to this email to reach Partnerships.</p></div></div>';
  return { subject: subject, text: text, html: html };
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
}

function peso_(n) {
  const p = Number(n).toFixed(2).split('.');
  return '₱' + p[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',') + (p[1] === '00' ? '' : '.' + p[1]);
}

/** 2027-01-21 as "Thu, Jan 21, 2027", worked out from the text so no time zone can move it. */
function dates_(a, b) {
  const one = function (s) {
    const p = String(s).split('-').map(Number), t = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][t.getUTCDay()] + ', '
      + ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][p[1] - 1] + ' ' + p[2] + ', ' + p[0];
  };
  return !a ? '' : !b || b === a ? one(a) : one(a) + ' to ' + one(b);
}

// ---------------------------------------------------------------- helpers

function triggers_() { return ScriptApp.getProjectTriggers().filter(function (t) { return t.getHandlerFunction() === 'sendEmails'; }); }

function token_() {
  const t = (PropertiesService.getScriptProperties().getProperty('EMAIL_TOKEN') || '').trim();
  if (!t) throw new Error('EMAIL_TOKEN is missing in Script Properties.');
  return t;
}

function rpc_(fn, body) {
  const r = UrlFetchApp.fetch(SUPABASE_URL + '/rest/v1/rpc/' + fn, {
    method: 'post', contentType: 'application/json', headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY },
    payload: JSON.stringify(body), muteHttpExceptions: true,
  });
  const status = r.getResponseCode(), text = r.getContentText();
  if (status >= 300) {
    let m = ''; try { m = JSON.parse(text).message; } catch (err) { /* not JSON */ }
    if (m === 'Not allowed.') m = 'The email token is wrong. Run select public.new_email_token(); in Supabase and update EMAIL_TOKEN.';
    throw new Error('Supabase answered ' + status + ': ' + (m || 'no details'));
  }
  return text ? JSON.parse(text) : null;
}
