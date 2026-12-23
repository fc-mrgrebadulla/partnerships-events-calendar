# Email notifications (CR-07)

This Google Apps Script emails people about requests and decisions, within about 5 minutes.

| Who | Gets an email when |
| --- | --- |
| Every admin | A team lead requests an event, proposes one, resubmits a request, asks to be dropped, or withdraws |
| The team lead who submitted | An admin approves, approves with changes, declines, sends back or drops, or the event is cancelled |

- The database queues the emails when the action is saved. A problem with an email never stops the action.
- If the person who submitted is not a team lead of that team (for example when an admin sent the request for the team),
  the team's current team leads get the email.
- Making an event Partnerships-only drops the team and declines open requests, so those team leads get an email too.
- Requests for events marked as test send no emails.
- The emails come from the account that owns this script, with the name **Partnerships Events Calendar**. Replies go to it.
- The script can only send email. It cannot read the mailbox.

## Set up (about 10 minutes, once)

1. **Database.** In the Supabase SQL Editor, run `supabase/migrations/20261223000012_email_notifications.sql`. The last result
   should list three triggers.
2. **Token.** Run this **once** and copy the result. Don't paste it in chat, email or the repository.
   ```sql
   select public.new_email_token();
   ```
3. **Script.** Go to https://script.google.com, click **New project** and name it `Partnerships Events Calendar emails`.
   - In **Project Settings**, tick **Show "appsscript.json" manifest file in editor**.
   - Replace `appsscript.json` and `Code.gs` with the files in this folder. Save.
   - In **Project Settings → Script Properties**, add `EMAIL_TOKEN` with the token from step 2.
4. **Test.** In the editor, pick `sendTestEmail` and click **Run**. Allow the access Google asks for. One sample email arrives
   in your inbox. No one else gets it.
5. **Switch on.** When the test looks right, pick `turnOn` and click **Run**. Actions saved before that send no emails.

## Day to day

| To | Do |
| --- | --- |
| Stop all emails | Run `turnOff`. Actions saved while the emails are off are skipped. |
| Start again | Run `turnOn`. |
| See if it is on, and how many were sent or failed | Run `checkStatus`. |
| See a failed email | The change history on the Teams page. |
| Change the token | Run the SQL in step 2 again and update `EMAIL_TOKEN`. The old token stops working. |

A failed email is tried again on the next runs, up to 5 times within 24 hours. If a run stops at the very moment of sending,
that email is listed as failed and is not sent again, so nobody gets the same email twice.

Google limits how many people one account can email in a day (1,500 for Google Workspace at the time of writing). When the
limit is reached, the rest waits for the next day.
