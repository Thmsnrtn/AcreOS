## 2026-12-21 — A tax certificate's outcome can be recorded, and its alerts say the right thing on the right day

**Seat:** cloud lane. Found by a read of the Tax vertical on main `daf962d46`.

## What was wrong

- **No way to record what happened to a certificate.** The redemption clock said "record it here", but there was no control. A certificate the owner had paid off stayed Active and then Overdue, still counted in "Capital deployed", and later raised "file foreclosure". The Redeemed and Cancelled filters were always empty. "Move to Land" could not be reached for most certificates.
- **"File foreclosure" on the owner's last day to redeem.** The nightly job runs at 03:15 UTC and compared that moment with the deadline's midnight. So on the deadline day itself it said the window had closed. The clock and the deed gate both said the owner could still redeem that day. The last-day alert and phone push never went out.
- **Today showed an internal code.** A redemption alert read `redemption_clock_alert:<id>:<date>`, and View went to the home page. A new alert was added each day of the last week and none was ever closed, so one certificate stacked up about ten.

## What changed

- **Update status** on the redemption clock panel (`client/src/components/tax/UpdateCertificateStatus.tsx`), on the existing `PATCH /api/tax-certificates/:id`:
  - Redeemed, with the date and the amount the county paid;
  - Deed held, off while the owner can still redeem, with the reason; any other refusal is shown in the server's words;
  - Cancelled;
  - corrections to "owner-occupied at the sale" and the SCRA flag.
  - Only owners and admins see it, which is who the server accepts. Saving refreshes the list, the dashboard summary, the clock, the position record and Today.
- **One day count** (`server/jobs/redemptionClockRefresh.ts`): whole calendar days from today to the deadline, read by every lane. Day 0 is still redeemable and says "closes today". The window has lapsed only from the day after.
- **One open alert per certificate** (`server/services/tax/redemptionAlerts.ts`): a newer alert resolves the older ones. The rows and their dedupe keys stay, so nothing is raised twice, and one the customer dismissed stays dismissed. Existing piles collapse on the first night after deploy.
- **Recording an outcome ends the certificate's alerts** (`server/routes-tax-certificates.ts`), in the same transaction.
- **Today** (`server/routes-today.ts`) shows the sentence, which now names the parcel, the date and what the date rests on, and its button opens the redemption clock.
- The 90, 60 and 30-day alerts stay open for weeks, so they name the date instead of a day count that went stale.
- `scripts/ratchets/colon-any.json` goes from 1208 to 1207: the Today mapping lost an untyped parameter.

## Proof

- `tests/unit/redemptionAlertsSupersede.realdb.test.ts` (6 tests): the real job, certificate routes and Today route, night by night from 91 days before the deadline to 4 days after.
- `tests/unit/updateCertificateStatus.test.tsx` (7 tests): the real panel, reading the requests it sends.
- **Mutations: 12 of 12 red**, each restored:
  - the old millisecond comparison; the alert's `message` on Today; the clock link removed;
  - the daily alert not closing the older ones; the other lanes not closing them; the status change not ending them;
  - the refresh limited to one key; Deed held left on while redeemable; the role check removed; the control not mounted; the server's reason dropped; dollars sent as cents.
- **Neighbours: 64 files, 818 tests** on a real database (every file naming the job, the certificate routes, Today, the alert reader or the tax components, plus the repo sweeps). Three failed on the first run and pointed at this change:
  - the new helper restated the open alert statuses; it now uses the shared set;
  - two scheduler-population lists gained the two new function names, so the snapshot was regenerated (two lines added, nothing removed).
  - Those files and the tax ones then passed: 11 files, 66 tests.
- `npm run check`: rc 0

## Left open

- **A corrected "owner-occupied" moves the deadline overnight, not at once.** The nightly job recomputes it; the form says so. Until then the clock and the deed gate use the old date.
- **There is no way back to Active.** A certificate marked with the wrong outcome can be changed to another outcome, not reopened. The server accepts `status: "active"`, but it would keep the old redeemed date, and the 90, 60 and 30-day and lapsed alerts would not be raised again for the same deadline.
- **Deleting a certificate leaves its open alerts behind.** No screen deletes one today.
- **Today shows redemption alerts to every role**, but only owners and admins can open the clock. A member who presses the button gets the clock's refusal.
- "Today" is the UTC date everywhere on this surface, so the lapsed alert can land on the evening of the deadline day in US time.
