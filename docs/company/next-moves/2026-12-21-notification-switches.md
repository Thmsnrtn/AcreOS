## 2026-12-21 — Every notification switch does what it says

**What was wrong.** Settings → Notifications drew In-app, Email, SMS and Push switches for 23 events. For 14 of them nothing in the product ever looked at the switch, so turning on "a seller replies" or "a payment is missed" got the customer nothing. "A closing is 3 days away" controlled a different alert, the tax certificate redemption deadline. And the email switches did nothing for the account owner: an owner's team row is written at sign-up without an email address, and the sender skipped anyone without one.

**What changed.**
- One list, `server/services/notificationLivePairs.ts`, names every event and channel a sender really checks, with the file and function. The settings API and screen draw from it. A pair with no sender is not drawn. Stored choices are kept.
- Labels say what the switch controls. The closing row now reads as the redemption deadline. An event whose push is a different alert from its bell row gets its own row.
- New team notices (`server/services/teamNotices.ts`), in the app and by email, each by the person's own switch:
  - a seller replies by text or email. At most one email an hour for each seller. A request to stop is not a reply. The email never carries the seller's words;
  - a payment is missed, on notes the customer wrote and notes they bought. One email per run, however many notes;
  - a note is paid off;
  - leads finished importing.
- A person limited to their own leads hears only about those. A retried webhook or job tells nobody twice. A failed notice never fails the webhook, payment or job.
- The quiet-hours card promised that email, texts and in-app alerts would stay quiet, and nothing enforced it for a customer. Push notifications are now not sent in the window (and not sent later), in the time zone it was saved in. The card promises only that, and says when a save failed.
- The redemption-deadline push goes out at 18:15 UTC (8:15 AM in Honolulu to 2:15 PM in New York) from its own daily job, `server/jobs/redemptionPush.ts`. It used to go out with the 03:15 UTC refresh, in the evening or night in every state, so with quiet hours now enforced anyone using them would never have got it. The separate audit found this. Today still shows the alert from the morning. A certificate redeemed or an alert dismissed since then is not pushed.
- The owner's sign-in address is used when the team row has none.
- A notice now opens the record it is about. `/finance?note=ID` opens that note. Links in Pax emails are full addresses (they were bare paths).

**Proof.**
- `notificationSwitchesAreReal.test.ts` (9): walks the server for every place a switch is checked and compares it with the list, in both directions.
- `notificationSwitchScreen.test.tsx` (7): renders the real settings screen.
- `teamNotices.realdb.test.ts` (16): real webhook handlers, scans, jobs, dispatcher and email service on Postgres. Only the mail client is replaced.
- Mutations: 19 of 19 red. The first run had 18 red: removing the hourly check stayed green because the clock hour in the send key also blocked the second email. A test across the top of the hour now covers it.
- After the audit: 4 more tests for the redemption push, and 6 mutations of it, all red.
- Neighbours: 215 neighbouring test files, 3,640 tests, all passing at the end. Two gates went red on the way and the code was changed to satisfy them: an unfiltered read of leads, and a second email send in the dispatcher (now one shared function).
- `monolithSplitPopulation.snapshot.json` gained `tellTeamPaymentsMissed` (the payment scan now calls it on purpose) and the five lines of the redemption push job.
- `npm run check`: rc 0
- `scripts/ratchets/reachability.json` lists one more export kept for a test, the new job's starter, beside its three siblings. No baseline moved.

**Left open.**
- If the worker restarts exactly at 18:15 UTC, that day's redemption push is missed. It is not caught up, because nothing records that a push went out and a second run would buzz twice. The alert in the app is unaffected.
- "Deal accepted" pushes from another path that does not read "Pause all" or quiet hours.
- Not drawn because nothing sends them: offer sent, deal status changed, counter received, high-intent lead, lead aged out, campaign finished, campaign performing poorly, payment due, AI insight, connected service breaks. The weekly digest keeps its own working switch above the table.
- Quiet hours hold back push only. An email sent overnight still arrives overnight, and the card says so.
- A stop request sent by email is not recorded as an opt-out anywhere. It only suppresses the notice.
- A new account's daily email warm-up limit counts these notices too. A refused email still leaves the in-app row.
- The "lead going cold" alert ignores these switches, as before.
