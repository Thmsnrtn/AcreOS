## 2027-01-01 — Six tests hold on any day and at any hour

**What was wrong.** When the year turned in UTC, tests began to fail in all three test shards, on every pull request and on main. None of them is a fault in the app.

- The Washington transfer tax test asked for an estimate "today". The Washington brackets on file run through 2026-12-31, so from January 1 the app refuses, which is what it should do.
- The buy-and-hold rehearsal counts its dates in UTC while its account was on Eastern time. On the evening of a month's last day it expected charges for a month the account had not reached.
- The late auction win test dated a county procedure with the UTC day. In the evening that is tomorrow for a US account, and a date in the future is refused.
- The sample rental test counted the newest expense by the UTC month, with the account on Eastern time.
- The bulk-close commission test asked for the UTC year. On New Year's Eve in the US the commission belongs to the year before.
- The tax page test checks that a closed sale isn't told about a 1031 exchange, and searched the record ids as well. A fresh database gave one record the id 1031.

**What changed.**
- The Washington test fixes its day inside the years the brackets cover, and also checks that January 1, 2027 gives no figure.
- A rehearsal can name the calendar it counts on. The buy-and-hold one names UTC; on staging it sets the same on its account.
- The auction win test uses the account's own day, and the commission test the account's own year.
- The sample rental test puts its account on UTC.
- The tax page test reads the words and leaves out ids and figures.

**Proof.** Five failed on main between 00:13 and 01:10 UTC on January 1 and pass now, with every other rehearsal. The tax page one failed on main in CI on the id, which it no longer reads. The tests around them: 187 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Washington and Rhode Island show no transfer tax figure for 2027 until someone reads each state's new thresholds and adds them. The figures found so far disagree, so none was entered.
- Sample data counts its months in UTC, so an account that loads it on the evening of a month's last day sees the newest sample expense a few hours later than the rest.
- Nothing warns before a dated table runs out.
