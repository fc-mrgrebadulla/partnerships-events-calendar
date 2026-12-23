/**
 * Partnerships Events Calendar: weekly database backup (NFR-16).
 *
 * Every Sunday night this script asks the database for a backup file, zips it and saves it to a private Google Drive
 * folder that it makes itself. It keeps the last four backups. The file holds names, work emails and event records, so
 * the folder must be shared only with admins, and the script stops if the folder is open to anyone else.
 *
 * It can only see files it made itself (drive.file), nothing else in your Drive. Its only secret, BACKUP_TOKEN, is in
 * Script Properties. The token can read the whole database: never share it or put it in the repository.
 */

const SUPABASE_URL = 'https://xwsyopnrlkojrhkntens.supabase.co';
const SUPABASE_KEY = 'sb_publishable_hu3t8a9ZXUn5H2W5gOcoBw_C74CkdlS'; // public, the same one the web app uses
const FOLDER_NAME = 'Partnerships Events Calendar backups (admins only)';
const KEEP = 4;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Run once by hand after adding BACKUP_TOKEN: makes the folder, saves a first backup and starts the weekly schedule. */
function setup() {
  backupNow();
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'weeklyBackup') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('weeklyBackup').timeBased().everyDays(1).atHour(21).inTimezone('Asia/Manila').create();
  console.log('Done. A backup is now saved every Sunday between 9 and 10 PM. Folder: https://drive.google.com/drive/folders/' + prop_('FOLDER_ID'));
}

/** The daily trigger calls this. It saves a backup on Sundays, or on any other day if the last one is over a week old. */
function weeklyBackup() {
  const sunday = Utilities.formatDate(new Date(), 'Asia/Manila', 'u') === '7';
  const last = Number(prop_('LAST_BACKUP') || 0);
  if (sunday || Date.now() - last > 7 * DAY_MS) backupNow();
}

/** Saves a backup right away. Safe to run at any time; a second backup on the same day replaces the first. */
function backupNow() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) throw new Error('A backup is already running.');
  try {
    const folder = folder_();
    const out = rpc_('backup_export', { p_token: token_() });
    if (!out.file || !/\ncommit;\n/.test(out.file)) throw new Error('The backup file from the database is not complete.');

    const day = Utilities.formatDate(new Date(), 'Asia/Manila', 'yyyy-MM-dd'), base = 'events-calendar-backup-' + day;
    const zip = Utilities.zip([Utilities.newBlob(out.file, 'application/sql', base + '.sql')], base + '.zip');
    const saved = Drive.Files.create({ name: base + '.zip', parents: [folder], appProperties: { pecBackup: day } }, zip,
      { fields: 'id,md5Checksum', ignoreDefaultVisibility: true });

    // Read back what Drive stored. Old backups are only removed once the new one is known to be good.
    const sum = Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, zip.getBytes())
      .map(function (b) { return ('0' + (b & 255).toString(16)).slice(-2); }).join('');
    if (saved.md5Checksum !== sum) {
      Drive.Files.update({ trashed: true }, saved.id);
      throw new Error('Google Drive did not store the backup correctly.');
    }
    checkPrivate_(saved.id, 'backup file');

    PropertiesService.getScriptProperties().setProperty('LAST_BACKUP', String(Date.now()));
    const removed = prune_(folder);
    const n = out.counts || {};
    rpc_('backup_report', { p_token: token_(), p_ok: true, p_details: { file: base + '.zip', bytes: zip.getBytes().length, events: n.events, requests: n.requests } });
    console.log('Saved ' + base + '.zip: ' + n.events + ' events, ' + n.requests + ' requests, ' + n.profiles + ' people. Old backups moved to the trash: ' + removed + '.');
  } catch (err) {
    // The change history shows the failure, and Google emails the owner of this script because the run fails.
    try { rpc_('backup_report', { p_token: token_(), p_ok: false, p_details: { error: err.message } }); } catch (e) { /* the database may be the problem */ }
    throw err;
  } finally {
    lock.releaseLock();
  }
}

/** Stops the weekly backups. Backups already saved stay. Run setup to start again. */
function stopBackups() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'weeklyBackup') ScriptApp.deleteTrigger(t);
  });
  console.log('Stopped. Run setup to start again.');
}

// ---------------------------------------------------------------- Google Drive

/** The backup folder: made on the first run, and made again if someone deleted it. */
function folder_() {
  let id = prop_('FOLDER_ID');
  if (id) {
    try { if (Drive.Files.get(id, { fields: 'trashed' }).trashed) id = null; }
    catch (err) { if (/not found/i.test(err.message)) id = null; else throw err; }
  }
  if (!id) {
    id = Drive.Files.create({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }, null, { fields: 'id', ignoreDefaultVisibility: true }).id;
    PropertiesService.getScriptProperties().setProperty('FOLDER_ID', id);
  }
  checkPrivate_(id, 'backup folder');
  return id;
}

/** Stops if a file is open to a whole company, a group or anyone with the link, instead of to named people. */
function checkPrivate_(id, what) {
  const open = (Drive.Permissions.list(id, { fields: 'permissions(type)' }).permissions || []).filter(function (p) { return p.type !== 'user'; });
  if (open.length) throw new Error('The ' + what + ' is shared more widely than named people. Open it in Google Drive, click Share, and set General access to Restricted.');
}

/** Keeps the newest backup of each of the last four backup days and moves the rest to the trash. */
function prune_(folder) {
  const files = Drive.Files.list({ q: "'" + folder + "' in parents and trashed = false", orderBy: 'createdTime desc', pageSize: 100, fields: 'files(id,appProperties)' }).files || [];
  const days = {}; let removed = 0;
  files.forEach(function (f) {
    const day = f.appProperties && f.appProperties.pecBackup;
    if (!day) return; // not a backup made by this script
    if (!days[day] && Object.keys(days).length < KEEP) { days[day] = true; return; }
    Drive.Files.update({ trashed: true }, f.id); removed++;
  });
  return removed;
}

// ---------------------------------------------------------------- helpers

function rpc_(fn, body) {
  const r = UrlFetchApp.fetch(SUPABASE_URL + '/rest/v1/rpc/' + fn, {
    method: 'post', contentType: 'application/json', headers: { apikey: SUPABASE_KEY, Authorization: 'Bearer ' + SUPABASE_KEY }, payload: JSON.stringify(body), muteHttpExceptions: true,
  });
  const status = r.getResponseCode(), text = r.getContentText();
  if (status >= 300) {
    let m = ''; try { m = JSON.parse(text).message; } catch (err) { /* not JSON */ }
    if (m === 'Not allowed.') m = 'The backup token is wrong. Run select public.new_backup_token(); in Supabase and update BACKUP_TOKEN.';
    throw new Error('Supabase answered ' + status + ': ' + (m || 'no details'));
  }
  return text ? JSON.parse(text) : null;
}

function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k); }

function token_() {
  const t = (prop_('BACKUP_TOKEN') || '').trim();
  if (!t) throw new Error('BACKUP_TOKEN is missing in Script Properties.');
  return t;
}
