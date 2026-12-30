## 2026-12-28 — Bought notes: the escrow inside a payment, and taking back "Apply held funds"

**What was wrong.**

- A bought note keeps one monthly payment amount, and nothing said how much of it is escrow. On a note whose payment includes escrow, a payment that finished one month and paid the next counted as one month. The payment schedule, the yield, the workout analysis, the borrower's statement and the 1098 check treated the whole payment as principal and interest.
- An "Apply held funds" entry could not be reversed. If a part payment bounced after its held money had been applied, the bounce was refused and there was no way to record it.
- A bought note's statement always asked for a full monthly payment, however little was left. A note with $300 to go asked for $812.50, and a late one asked for every missed payment in full.

**What changed.**

- Bought notes have a new field: how much of the monthly payment is escrow. Blank means "not stated", and every note on file starts that way. Nothing works it out from other amounts, and a note that doesn't state it is counted exactly as before. 0 means there is none.
- It can be set through the note create and edit routes, on the note page under the monthly payment, when a note moves from the pipeline onto the book, and by the note tape import. The import matches only a column that says the escrow is in the payment. A column headed just "Escrow" is not matched, because it can be a balance or an amount on top. The field is in the note export.
- The escrow can't be more than the payment. Every route that sets either figure checks this, and so does closing a loss-mitigation case with a new payment.
- Where it is stated, months are counted with it, and the payment schedule, yield, workout analysis, statement and 1098 check take it off before they split the payment. A payment keeps the escrow figure it was counted with, so a later correction to the note doesn't move past months.
- An "Apply held funds" entry can be reversed the same way as any payment: by an owner or admin, once, as its own ledger entry. The money is held again, and the balance and paid-through date go back. The part payment can then be reversed. Trying them in the wrong order is refused with the order to use. No "missed payment" event goes out for the first step, because nothing bounced. The statement shows it as "Payment reversed", wording it already used.
- The amount due and the late amount on a bought note's statement stop at what is left plus its interest, the rule a loan the org made already followed.
- Migration 0333 adds one nullable column. No row is changed.

**Proof.**

- `boughtNoteEscrowInPayment.realdb.test.ts` runs the real routes on a real database: stating the escrow, counting months, splitting the payment, and undoing an application and then the part payment. On the old code 24 of the new and changed tests fail, 14 of them in this file; its other test, a note that doesn't state its escrow, passes on both.
- Three tests pinned the old behaviour: the refusal, the list that left these entries out, and that list's label. They now state the new rule, each with a dated note.
- 28 deliberate breaks in the new code were each caught by these tests.
- The 224 test files that name a changed file, or are on the list of whole-repo checks, pass. The new field was added to the hand-written expected tape output and to four test notes that list every column.
- Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Payments already recorded keep the months they were counted with. If a bought note's payment includes escrow and it looks a month behind, state the escrow, then use "Correct paid-through date" on the note page. That correction already existed (owner or admin, with a reason and a history line), so nothing new was built for it.
- Book totals, Today and the event sent to automations still use the whole monthly payment, which is what the borrower owes each month.
- The late amount on a bought note's statement doesn't take off money already held as a part payment. The statement shows the held money on its own line.
- A bought note's assignment paperwork still prints the monthly payment without naming the escrow in it. That is legal wording and was left alone.
