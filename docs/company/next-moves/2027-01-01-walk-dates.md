## 2027-01-01 — The notes and tax rehearsals count their dates from today

**What was wrong.** The rehearsals that walk each part of the app on a real database held fixed dates from November 2026. Nothing in the app is at fault.

- The notes rehearsal says a bought note is paid through 2026-11-01 and allows at most 60 days of interest in its payoff. January 1 is day 61, so the first test shard failed on every pull request and on main.
- The tax rehearsal holds a Georgia deed with a redemption deadline of 2027-01-15. From January 16 a second year's premium is owed, so its $7,200 notice would have become $7,800 and failed every pull request again. Its Texas deadline, 2027-05-10, would have failed the same way in May.

**What changed.**
- The notes rehearsal's note is paid through 45 days before today. The payoff must count from exactly that day; before, any start after 2026-11-01 passed.
- The tax rehearsal's sale days are counted from this month: one sale last month, two six months ago. Each deadline is still checked to the day.

**Proof.** The notes rehearsal failed in CI on January 1 and passes now. All eight rehearsal files pass today and on a clock set 20 days ahead; on a clock set 45, 200 and 420 days ahead all but the wholesale one pass. That one depends on the database's own clock, which was not moved; its sale date alone was tried 300 days ahead and holds. Three deliberate breaks to the app are each caught: a payoff counted from origination, a wrong Georgia premium and a wrong Georgia period. The tests around it: 953 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Only the rehearsals were tried on a later clock. Other tests may hold a date that runs out.
