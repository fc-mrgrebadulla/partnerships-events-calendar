# Partnerships Events Calendar

A web app where First Circle teams see partner events, request to attend, and where Partnerships approves and runs them.
Front end: Vite (plain JavaScript) on GitHub Pages. Back end: Supabase (Postgres, sign-in, storage, live updates).

## Folders

| Path | What it holds |
| --- | --- |
| `src/` | The web app: `main.js` (screens and logic), `styles.css`, `config.js` (public settings) |
| `supabase/migrations/` | Database files. Run them in order in the Supabase SQL Editor |
| `supabase/seed/test_entries.sql` | Test entries copied from the original artifact |
| `apps-script/` | The Google Apps Script that syncs events to the shared Google Calendars (CR-04). See `apps-script/README.md` |
| `apps-script-signin/` | The Google Apps Script behind **Sign in with Google** (CR-06). See `apps-script-signin/README.md` |
| `apps-script-backup/` | The Google Apps Script that saves a weekly database backup to Google Drive, and how to restore one. See `apps-script-backup/README.md` |
| `apps-script-email/` | The Google Apps Script that emails admins and team leads about requests and decisions (CR-07). See `apps-script-email/README.md` |
| `supabase/functions/signin-code/` | The Supabase Edge Function that issues one-time sign-in codes (CR-06) |
| `docs/` | Diagrams and screenshots used in the system documentation |

`src/config.js` holds only the Supabase project URL and the **publishable** key, which are safe to make public.
Never put the secret key, the service_role key, the database password, the calendar sync token, the backup token, the email token or the sign-in secret in this repository.

## Setting up Supabase (once)

1. In the SQL Editor, run each file in `supabase/migrations/` in order, then `supabase/seed/test_entries.sql`.
2. **Authentication → Sign In / Providers → Email**: turn it on.
3. **Authentication → URL Configuration**:
   - Site URL: `https://fc-partnerships.github.io/partnerships-events-calendar/`
   - Redirect URLs: add the Site URL, and `http://localhost:5173/**` for local work.
4. Sign in once, then make yourself an admin in the SQL Editor:
   ```sql
   update public.profiles set role = 'admin' where email = 'your-name@firstcircle.com';
   ```

Only `@firstcircle.com` addresses can sign in; the database refuses any other address.

## Working on it locally

```bash
npm install
```

```bash
npm run dev
```

Then open http://localhost:5173/partnerships-events-calendar/.

## Publishing

Every push to `main` builds the app and publishes it to GitHub Pages (`.github/workflows/deploy.yml`).
One-time setting: **Settings → Pages → Source: GitHub Actions**.
