## 2026-12-31 — A scheduled prompt keeps its time when the clocks change, and skipping set-up keeps your time zone

**What was wrong.** The next run of a scheduled prompt was worked out by adding 24 hours to now. In the hours before a clock change that could be an hour out, skip a day, or land on a Sunday instead of the Monday that was asked for.

A new account takes the time zone of the device it is set up on, unless the person pressed "Skip for now". Then it stayed on Eastern Time.

Pax read out "0 views, 0 inquiries" for a listing. Nothing counts either, so it was never a fact. And a lowest price sent as empty text gave a general error.

**What changed.**

- The next run is the next time the clock in that zone shows the hour, on the right day. Days are counted on the calendar.
- "Skip for now" saves the device's time zone first. It only does so the first time, so a zone chosen later in Settings is never undone. If the app can't tell whether it is the first time, it leaves the zone alone. If the zone can't be saved, skipping still works.
- Pax no longer gives a listing's views and inquiries, and knows they aren't counted.
- A lowest price sent as empty text is refused with the reason.

**Proof.** `promptScheduleParity.test.ts` asks for the next run every five hours through a year, in six zones, clock changes included. It also lists the eight answers where the old sum was wrong. `timeZoneCard.test.tsx` presses "Skip for now" on the real page. Eleven deliberate breaks each fail a test. The tests around it: 1748 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Prompts already scheduled keep the next time they were given, and follow the new sum after that run.
- An account that skipped set-up before this change stays on Eastern Time until it is changed in Settings → Organization.
