# Weekly database backup (NFR-16)

This Google Apps Script saves a backup of the whole database to a private Google Drive folder every Sunday between 9 and
10 PM, Manila time, and keeps the last four. If a Sunday backup fails, it tries again the next day.

- **What is in it:** one `.sql` file, zipped, with every row of every table and the list of sign-in accounts. Passwords and
  sign-in codes are left out. Together with the files in `supabase/migrations` it rebuilds the database.
- **What is not in it:** photos (collect them from the web app into the event's Drive folder) and the secrets and tokens.
- **Who can see it:** only the people the folder is shared with. It holds names, work emails and event records, so share it
  with admins only. The script stops if the folder is open to the company, a group or anyone with the link.
- **How you know it works:** each backup, or failure, is in the change history on the Teams page. Google emails the owner of
  the script when a run fails, and the **Keep Supabase awake** job on GitHub fails if no backup was saved for 9 days.

The script can only see files it made itself, nothing else in your Drive.

## Set up (about 10 minutes, once)

1. **Database.** In the Supabase SQL Editor, run `supabase/migrations/20261223000011_backups.sql`. The last result should be
   `{"awake": true, "backup": "none"}`.
2. **Token.** Run this **once** and copy the result. It can read the whole database, so treat it like a password: don't paste
   it in chat, email or the repository.
   ```sql
   select public.new_backup_token();
   ```
3. **Script.** Go to https://script.google.com, click **New project** and name it `Partnerships Events Calendar backup`.
   - In **Project Settings**, tick **Show "appsscript.json" manifest file in editor**.
   - Replace `appsscript.json` and `Code.gs` with the files in this folder. Save.
   - In **Project Settings → Script Properties**, add `BACKUP_TOKEN` with the token from step 2.
4. **Start it.** In the editor, pick `setup` and click **Run**. Allow the access Google asks for. The log should say
   "Saved events-calendar-backup-…" and then "Done", with a link to the folder.
5. **Share the folder** with one other admin, as **Viewer**. Leave General access on **Restricted**.

| To | Do |
| --- | --- |
| Save a backup now | Run `backupNow`. A second backup on the same day replaces the first. |
| Stop the backups | Run `stopBackups`. Run `setup` to start again. |
| Change the token | Run the SQL in step 2 again and update `BACKUP_TOKEN`. The old token stops working. |

## Restoring

**Get a few things back** (an event deleted by mistake): unzip the latest backup, open the `.sql` file in a text editor and
search for the title. Each row is on its own line. Add it again from the web app.

**Restore test, or a new project** (once a month in the first quarter):

1. Create a spare Supabase project, and run every file in `supabase/migrations` in order.
2. Unzip the backup and run the whole `.sql` file in the SQL Editor. If it is too long for the editor, use
   `psql "<connection string>" -f <file>`.
3. The last result lists each table with two numbers, in the backup and in the project. They should match.
4. Delete the spare project when you are done. It holds real names and emails.

If the new project will replace the live one, also: put its address and publishable key in `src/config.js` and in the three
Apps Scripts, add the `signin-code` function and its secret, make a new sync token and backup token, set the sign-in
addresses (**Authentication → URL Configuration**) and email sending, and turn off the old project. Everyone signs in again.

**Replace everything in the live project** (last resort: all changes since the backup are lost):

1. In the calendar sync script, run `stopSync`. In this script, run `backupNow` first if the current data still has any value,
   and keep a copy of the older backup you want to restore.
2. In the `.sql` file, find the line that starts with `-- set local backup.replace` and remove its first two dashes.
3. Run the whole file in the SQL Editor. If anything goes wrong, nothing changes.
4. Check the calendar in the web app, then run `setup` in the calendar sync script. Entries of events added after the backup
   stay in Google Calendar and must be deleted by hand.
