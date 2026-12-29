## 2026-12-28 — A date field filled in with today says today

**What was wrong.** Forms filled their date in with the UTC day. From late
afternoon or evening in the US that is tomorrow. A payment recorded on the
evening of December 31 was offered January 1, which is the next tax year, and
the same was true of rent received, expenses, a note's sale or purchase date,
the payoff calculator and a carried note's first dates. A few screens also
judged "already ended" or "deadline passed" by that day, and the week strip on
the calendar card filed an evening's events under the wrong key.

**What changed.**
- Every one of them now uses `todayForInput()` from
  `client/src/lib/calendar-date.ts`, the day it is where the person is. Five
  files had their own copy of "today"; those are gone.
- `dayForInput(days)` is new beside it, for "30 days ago" and "in 90 days". It
  counts calendar days, so a clock change does not lose one.
- `tests/unit/dateFieldsUseTheViewersDay.test.tsx` opens the real payment
  dialog at 8 pm on December 31 in Chicago, and reads every client source for
  any cut of a UTC timestamp down to its day. Four are allowed, by name: they
  cut a stored date, not the clock.

**Proof.** The dialog test offers January 1 on the old code. All 4 deliberate
breaks are caught. 1,622 tests in the 103 files near the change pass. Every lint and ratchet step of `npm run check` passes
and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Payments already recorded with tomorrow's date keep it. Nothing marks which
  ones they are.
- The field uses the clock of the person's own computer. The organization's
  time zone can differ.
