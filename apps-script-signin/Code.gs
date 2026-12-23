/**
 * Partnerships Events Calendar: Google sign-in page (CR-06).
 *
 * The web app's "Sign in with Google" button opens this page. Google lets only First Circle accounts in and tells
 * the script which account it is. The script asks Supabase for a one-time code for that account, and Continue
 * takes the user back to the web app with the code.
 *
 * Keep this project separate from the calendar sync, with as few editors as possible: anyone who can edit it could
 * sign in as someone else (NFR-40). Its only secret, SIGNIN_SECRET, is in Script Properties, never in this file.
 */

// Codes are only ever sent to this address. It is fixed here on purpose and never taken from the request (NFR-39).
const APP_URL = 'https://fc-partnerships.github.io/partnerships-events-calendar/';
const CODE_URL = 'https://xwsyopnrlkojrhkntens.supabase.co/functions/v1/signin-code';
const COMPANY_EMAIL = /^[a-z0-9._%+-]+@firstcircle\.com$/;

function doGet(e) {
  // The web app makes a random value for each sign-in and checks it when the user comes back.
  const state = String((e && e.parameter && e.parameter.state) || '');
  if (!/^[A-Za-z0-9_-]{32,64}$/.test(state)) {
    return page_('Start from the calendar', 'Open the events calendar and click Sign in with Google.', APP_URL, 'Open the events calendar');
  }
  const email = String(Session.getActiveUser().getEmail() || '').trim().toLowerCase();
  if (!COMPANY_EMAIL.test(email)) {
    return page_('First Circle accounts only', 'Go back and sign in with your @firstcircle.com account.', APP_URL, 'Back to the events calendar');
  }
  try {
    const code = askSupabase_({ email: email }).code;
    if (!/^[A-Za-z0-9_-]{20,200}$/.test(code || '')) throw new Error('No code came back.');
    return page_('Sign in as', email, APP_URL + '#signin=' + code + '&state=' + state, 'Continue', 'Not you? Go back and use the sign-in link by email instead.');
  } catch (err) {
    console.error(err.message);
    return page_('Google sign-in is not working right now', 'Go back and use the sign-in link by email instead.', APP_URL, 'Back to the events calendar');
  }
}

/** Run this once after setting up. It checks the secret and the connection without signing anyone in. */
function checkSetup() {
  const email = Session.getActiveUser().getEmail();
  if (!COMPANY_EMAIL.test(String(email).toLowerCase())) throw new Error('Run this with a @firstcircle.com account.');
  if (askSupabase_({ check: true }).ok !== true) throw new Error('Supabase answered, but not as expected. Check the function code.');
  console.log('Everything works. The sign-in secret matches and Supabase is ready.');
}

function askSupabase_(body) {
  const secret = PropertiesService.getScriptProperties().getProperty('SIGNIN_SECRET');
  if (!secret) throw new Error('SIGNIN_SECRET is missing in Script Properties.');
  const r = UrlFetchApp.fetch(CODE_URL, {
    method: 'post', contentType: 'application/json', headers: { 'x-signin-secret': secret.trim() },
    payload: JSON.stringify(body), muteHttpExceptions: true, followRedirects: false,
  });
  const status = r.getResponseCode();
  let data = {};
  try { data = JSON.parse(r.getContentText()) || {}; } catch (err) { /* handled below */ }
  if (status !== 200) throw new Error('Supabase answered ' + status + ': ' + (data.error || data.message || data.msg || 'no details'));
  return data;
}

function esc_(s) {
  return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; });
}

function page_(title, text, url, button, note) {
  // Google only lets a page like this leave when the user clicks, so Continue is a link, not an automatic redirect.
  const html = '<!DOCTYPE html><html lang="en"><head><base target="_top"><style>'
    + 'body{margin:0;min-height:100vh;display:grid;place-items:center;background:#023844;font:16px/1.5 "Plus Jakarta Sans",system-ui,sans-serif;color:#111928}'
    + 'main{box-sizing:border-box;width:calc(100% - 48px);max-width:400px;margin:24px;background:#fff;border-radius:16px;padding:32px;display:grid;gap:14px}'
    + 'small,p{color:#405d63}h1{margin:0;font-size:24px;line-height:1.25}p{margin:0;overflow-wrap:anywhere}'
    + 'a{display:block;text-align:center;padding:12px 16px;border-radius:10px;background:#023844;color:#fff;font-weight:700;text-decoration:none}'
    + 'a:focus-visible{outline:3px solid #00a5a6;outline-offset:2px}</style></head><body><main>'
    + '<small>Partnerships events calendar</small><h1>' + esc_(title) + '</h1><p>' + esc_(text) + '</p>'
    + '<a href="' + esc_(url) + '" target="_top" rel="noreferrer">' + esc_(button) + '</a>'
    + (note ? '<small>' + esc_(note) + '</small>' : '') + '</main></body></html>';
  return HtmlService.createHtmlOutput(html).setTitle('Sign in: Partnerships Events Calendar')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}
