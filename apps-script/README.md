# Shared calendar sync (CR-04)

This Google Apps Script writes published events from the web app to the **Metro Manila** and **Regional**
Partnerships and Events Calendars in Google Calendar. It runs every 5 minutes under the First Circle account
that installs it, so that account must be able to **make changes to events** in both calendars.

- Metro Manila and Online events go to the Metro Manila calendar. Every other region goes to Regional.
- Partnerships-only, cancelled, test and deleted events are removed from the calendars, or never added.
- Each entry has the title, dates, time, venue, region and a link back to the event. Never queues, asks or amounts.
- Every sync is in the web app's change history (Teams page). A failed sync shows on the event with **Retry sync**.
- **Invites (CR-03):** when an admin sends invites from an event, the next run adds the chosen account managers and
  team lead as guests to the event's entry, and Google emails the invites. If the team is dropped or the event is
  cancelled, the guests are taken off and Google sends cancellations. Guests added by hand in Google Calendar stay.
- **New finds (CR-05):** each run also reads the upcoming entries in both calendars that the script did not create,
  such as events added by hand or by the events scout, and lists them on the web app's **New finds** page.
  Publishing a find takes over its entry, so it never shows twice. Entries also carry the event's notes.

The script never sees the Supabase secret key. It uses its own **sync token**, which can only read the events to
publish and report the results. The database keeps only a fingerprint of the token.

## Install (about 15 minutes, once)

1. **Database.** In the Supabase SQL Editor, run `supabase/migrations/20261222000006_calendar_sync.sql`.
   Then run this and copy the result (a long string of letters and numbers):
   ```sql
   select public.new_sync_token();
   ```
   Keep it to yourself: don't paste it in chat, email or the repository. You will paste it into the script in step 4.
   If it says `schema "vault" does not exist`, turn on **Database → Extensions → supabase_vault**, then run it again.
2. **Calendar IDs.** In Google Calendar, open each shared calendar's **Settings and sharing**. Under
   **Integrate calendar**, copy the **Calendar ID** (it ends in `@group.calendar.google.com`).
   Under **Share with specific people or groups**, check your account has **Make changes to events**.
3. **Script project.** Go to https://script.google.com and click **New project**. Name it
   `Partnerships Events Calendar sync`.
   - Open **Project Settings** (gear icon) and tick **Show "appsscript.json" manifest file in editor**.
   - In the editor, replace the contents of `appsscript.json` with the file of the same name in this folder,
     and the contents of `Code.gs` with `Code.gs` from this folder. Save.
4. **Script Properties.** In **Project Settings → Script Properties**, add:

   | Property | Value |
   | --- | --- |
   | `SUPABASE_URL` | `https://xwsyopnrlkojrhkntens.supabase.co` |
   | `SUPABASE_KEY` | the publishable key from `src/config.js` |
   | `SYNC_TOKEN` | the token from step 1 |
   | `CAL_METRO` | the Metro Manila Calendar ID |
   | `CAL_REGIONAL` | the Regional Calendar ID |
   | `APP_URL` | `https://fc-partnerships.github.io/partnerships-events-calendar/` |

5. **Start it.** In the editor, pick the function `setup` and click **Run**. Google asks you to allow the script
   to manage your calendars, connect to an external service and run on a schedule: click **Allow**.
   The log should show both calendars and "Database OK". `setup` then adds the 5-minute trigger.
6. **First sync.** Pick `syncCalendars` and click **Run**, or wait 5 minutes. Check the events in Google Calendar
   and the **Google Calendar** line on an event in the web app.

Add Gab as an editor of the script project (**Share** button) so someone else can manage it (OQ-05).

## Updating the script

When a new version of `Code.gs` comes out (for example with CR-05, New finds), open the script project, replace the
contents of `Code.gs` with the new file, save, and run the database migration that comes with it. The Script Properties
and the 5-minute trigger stay as they are.

## Day to day

| To | Do |
| --- | --- |
| Check the setup | Run `checkSetup`. It changes nothing. |
| Sync now | Run `syncCalendars`. |
| Pause the sync | Run `stopSync`. Entries already in the calendars stay. Run `setup` to start again. |
| See runs and errors | **Executions** in the left menu of the script editor. |
| Retry a failed event | **Retry sync** on the event in the web app, or **Retry all** on the Teams page. |
| Change the token | Run `select public.new_sync_token();` again and update `SYNC_TOKEN`. The old token stops working. |

If the token is ever shared by mistake, make a new one straight away (last row above).

## Notes

- An entry made by the script is tagged with the event's ID, so it is never made twice, even if a run stops halfway.
- If someone deletes an entry by hand in Google Calendar, the next change to that event makes it again.
- An event with one start and end time on a single day (for example `9:00 AM to 5:00 PM`) becomes a timed entry.
  Anything else becomes an all-day entry, with the time in the description.
- Only the code here is tested, with Google Calendar faked. The real calendars are tested once you install it.
