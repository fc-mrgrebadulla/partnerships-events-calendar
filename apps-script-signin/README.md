# Google sign-in page (CR-06)

This Google Apps Script web app is behind the **Sign in with Google** button. Only First Circle accounts can open it.

1. The button opens this page with a random value that only the user's browser knows.
2. Google tells the script which account opened it. The script sends that email, with its own secret, to the
   `signin-code` Edge Function in Supabase.
3. The function creates a one-time code for that account. The code works once and expires within an hour.
4. **Continue** takes the user back to the web app, which checks the random value and swaps the code for a normal sign-in.

The Supabase service key never leaves Supabase. The script holds only its own secret.

**Anyone who can edit this script could sign in as someone else.** Keep it separate from the calendar sync and share it
with one backup admin at most (NFR-40). The script runs as the account that deploys it, so if that account is closed,
only the email link works until someone else deploys it (OQ-12).

## Set up (about 20 minutes, once)

1. **Database.** In the Supabase SQL Editor, run `supabase/migrations/20261223000010_end_unused_sign_ins.sql`.
   The last result should show one row with `active` = `true`.
2. **Make the secret.** In the SQL Editor, run this and copy the result. Don't paste it in chat, email or the repository.
   ```sql
   select replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '');
   ```
3. **Save the secret in Supabase.** Open **Edge Functions → Secrets** and add `SIGNIN_SECRET` with that value.
4. **Add the function.** Open **Edge Functions**, deploy a new function using the editor in the browser, and name it
   exactly `signin-code`. Replace all of its code with `supabase/functions/signin-code/index.ts`, then deploy.
5. **Turn off the JWT check.** In the function's settings, turn **off** the "Verify JWT" option and save. The function
   checks its own secret instead.
6. **Make the script.** Go to https://script.google.com, click **New project** and name it
   `Partnerships Events Calendar sign-in`.
   - In **Project Settings**, tick **Show "appsscript.json" manifest file in editor**.
   - Replace `appsscript.json` and `Code.gs` with the files in this folder. Save.
   - In **Project Settings → Script Properties**, add `SIGNIN_SECRET` with the same value as step 3.
7. **Check it.** In the editor, pick `checkSetup` and click **Run**. Allow the access Google asks for. The log should say
   "Everything works".
8. **Deploy it.** Click **Deploy → New deployment**, choose type **Web app**, and set:
   - Execute as: **Me**
   - Who has access: **Anyone within First Circle**. Never choose "Anyone".

   Copy the **Web app URL** (it ends in `/exec`). It is not a secret. It goes in `googlePage` in `src/config.js`,
   and the button appears with the next release.

## If something goes wrong

| What you see | What to do |
| --- | --- |
| `Supabase answered 401: Wrong sign-in secret.` | The two copies of `SIGNIN_SECRET` differ. The SQL in step 2 gives a new value every time it runs, so run it once and paste that one result in both places. |
| `Supabase answered 401` with other text | "Verify JWT" is still on (step 5). |
| `Supabase answered 404` | The function's name is not exactly `signin-code`. |
| `Supabase answered 500` | `SIGNIN_SECRET` is missing in Supabase or too short (step 3). |
| `Supabase answered 502` | Open **Edge Functions → signin-code → Logs** in Supabase. |
| A Google error page instead of the sign-in page | Usually several Google accounts in one browser. Use the email link, or a browser profile with only the First Circle account. |

## Changing it later

- **New code:** paste it, save, then **Deploy → Manage deployments → Edit → New version**. This keeps the same address.
  A *new* deployment gets a new address, which must be updated in `src/config.js`.
- **New secret:** repeat steps 2 and 3, and update the Script Property. The old secret stops working at once.
- **Turn Google sign-in off:** archive the deployment. The email link keeps working.
