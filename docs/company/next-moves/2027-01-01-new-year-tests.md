## 2027-01-01 — Three tests hold on any day and at any hour

**What was wrong.** When the year turned in UTC, one test failed in each of the three test shards, on every pull request and on main. None of them is a fault in the app.

- The Washington transfer tax test asked for an estimate "today". The Washington brackets on file run through 2026-12-31, so from January 1 the app refuses, which is what it should do.
- The buy-and-hold rehearsal counts its dates in UTC while its account was on Eastern time. On the evening of a month's last day it expected charges for a month the account had not reached.
- The late auction win test dated a county procedure with the UTC day. In the evening that is tomorrow for a US account, and a date in the future is refused.

**What changed.**
- The Washington test fixes its day inside the years the brackets cover, and also checks that January 1, 2027 gives no figure.
- A rehearsal can name the calendar it counts on. The buy-and-hold one names UTC; on staging it sets the same on its account.
- The auction win test uses the account's own day.

**Proof.** All three failed on main at 00:13 UTC on January 1 and pass now, with every other rehearsal. The tests around it: 142 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Washington and Rhode Island show no transfer tax figure for 2027 until someone reads each state's new thresholds and adds them. The figures found so far disagree, so none was entered.
- Nothing warns before a dated table runs out.
