## 2027-01-02 — A slow send that is pressed again isn't sent twice

**What was wrong.** A request that takes longer than 30 seconds is answered "took too long" while the work carries on. The repeat guard took that answer for the end of the request and forgot it, so pressing the button again ran the same work a second time. A text still going out was sent again on every press. The same guard covers campaign sends, payments, new leads and credit purchases.

**What changed.**
- The guard now holds on until the work itself has finished. A second press in the meantime is told "The first try is still going through."
- Once the work has finished, the next press gets its real answer. If it failed, the next press runs it again.
- Work that finishes after the limit no longer errors while trying to answer, which could have made a send that worked look like one that failed.

**Proof.** `slowSendsRunOnce.test.ts` runs the real limit and the real guard together, with the 30 seconds shortened. Two of its four tests fail on the old code. 6 deliberate breaks were each caught. The tests around it: 1522 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The guard waits five minutes at most, and lives in the running server, so a restart forgets what is still going.
- Screens that make a new key on every press are not covered.
