## 2027-01-01 — You are told before a dated table of rates runs out

**What was wrong.**

- Some rates on file are true only up to a date. Washington's and Rhode Island's transfer-tax brackets and the Tax page's checked years all ended on 2026-12-31. The app rightly stopped estimating, and nothing had said it was coming.

**What changed.**

- From 45 days before a table's last day, the founder's morning email names it ("Rates to renew: …") and the daily audit opens a finding that says what stops, which official source has the new figures and which file to update.
- Both stay until the table is renewed. A renewed table opens a new finding next time, so an old acknowledgement can't hide it.
- It covers every transfer-tax row with an end date, the Tax page's years, and the founder's own federal and Massachusetts tax rules. A test fails if another file starts keeping a dated table that isn't covered.

**Proof.** The warning was broken on purpose 11 ways and a test caught every one. The tests around it: 1161 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- No rate was changed here. The 2027 figures for Washington, Rhode Island and the Tax page have been read from the official pages and come in a change of their own.
- A rule whose text has no end date, but which a legislature changes, is not noticed by this.
