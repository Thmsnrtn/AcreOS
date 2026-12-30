## 2026-12-28 — When both halves of a month bounce, a bought note goes back one month, not two

**What was wrong.**

- Two part payments can make up one month on a bought note. When the first one bounced, the note went back that month. When the second one bounced too, it went back the same month again. The note then read a month further behind than before either payment, which could put a borrower down as late or later than they were. Taken back newest first, it was right.
- The reverse could happen as well. A payment that had taken over the month of a bounced one gave nothing back when it bounced itself, so the note stayed paid through a month nobody had paid.

**What changed.**

- Taking a payment back now goes by the months that still rest on it, counted without the payments already taken back. Before, it went by the count written down when the payment was recorded. That count is still used where the note's maturity date stopped a payment short.
- The on-time run follows the same count, so one month cannot cost two on-time marks.

**Proof.**

- `boughtNoteBounceAndPartials.realdb.test.ts` records two halves through the real route on a real database and bounces both, in each order. `boughtNoteScheduleLedger.test.ts` adds 1,200 made-up histories of payments and bounces and checks after every step that the note stands where the payments that held would have put it. Eight of the new tests fail on the old code.
- Seven deliberate breaks of the new rule were all caught by the tests.
- 43 neighbouring test files, 720 tests, pass.
- Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- A note already moved back twice by this is not repaired. The paid-through date can be corrected on the note.
- In the last month before maturity, when payments cover more months than the note has left, some mixes of bounces can still leave the date a month early. It is wrong less often than before.
