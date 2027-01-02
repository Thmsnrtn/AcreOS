## 2026-12-31 — An account runs on its own time zone, not always Eastern

**What was wrong.** Every due date, late payment, report and Pax reply reads the account's time zone from `organizations.timezone`. The column starts as Eastern Time and nothing ever wrote it. Two save routes accepted a time zone, but both put it inside `settings`, where nothing reads it. So an account in Phoenix or Honolulu ran on Eastern days: a payment turned late that same evening, hours before the day was over, and one taken late on December 31 could count in the next tax year.

**What changed.**
- Settings → Organization has a "Time zone" card. An owner or admin picks the zone; everyone else can see it. It points out when this device is set to a different one, and Settings search finds it.
- A new account starts on the zone of the device it was set up on. Running set-up again leaves a chosen zone alone, and a zone that can't be saved doesn't stop sign-up.
- `PATCH /api/organization` saves the column. It takes named zones only ("America/Denver"), not offsets such as "+05:00", because the database reads an offset's sign the other way round.
- The two places that saved an unread copy inside `settings` no longer take one.

**Proof.** `timeZoneCard.test.tsx` (new) runs the card and the first sign-up step; `accountViewDtos.test.ts` runs the save route. 12 deliberate breaks, all caught. The tests around it: 2024 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Accounts that already exist stay on Eastern Time until someone changes it. The card tells them when their device says otherwise.
- After a change, a payment taken near midnight can move to the day before or after in reports, because reports work the day out each time. The card says so.
- Quiet hours and scheduled prompts keep their own saved time zones.
