## 2026-12-20 — Pax's finance summary reads the notes you bought, and the support path states the 1099-INT withholding (note_investor drill 5)

**What was wrong.** `readFinanceSummaryForPax` (`server/services/paxAccountReads.ts`) is the one read behind `get_finance_summary` (chat) and `get_finance_summary_view` (support). It summed only `payments`, the book for notes an org carries (seller financing). Payments on notes an org bought live in `note_payments`, the acquired-note ledger that the 1099-INT aggregation reads. A note investor asking "what did I take in this year?" was told they had received nothing. Found while working the note_investor (e) drill-5 path.

**What changed.**
- The reader now also sums `note_payments` for the org and window, and returns it as its own block: `boughtNotesIncomeRecorded`, with principal, interest, late fees, totalReceived and escrowHeld, all in dollars.
- `payment_date` is a DATE column, so the window is compared as ISO dates. NSF reversals are stored as negative rows, so the sum is already net of them.
- Escrow is reported apart and is not counted in totalReceived.
- The carried block's `source` now says "notes you carry". Both sources name their place from the registry (`PLACE_TEXT.recordPayment`, `OTHER_PLACES.acquiredNotePayment`) instead of hand-typed text.
- A `booksNote` tells the model to report each book and not to sum them unasked.
- Both tool descriptions now name the two books. `server/ai/supportAgent.ts` is a Duet-released file; only its description string changed.

**Proof.**
- `tests/unit/paxAccountReadsAreOrgPinned.test.ts`: the note_payments query is org-pinned by the existing DIRECT_READERS check. New tests cover both books, the DATE window parameters, dollars, and escrow kept apart.
- Mutations, 5 of 5 red: drop the org predicate; drop the query's result; fold escrow into the total; report interest in cents; widen the window.
- `tests/unit/financeSummaryReadsBoughtNotes.realdb.test.ts` passes 3 of 3 on real Postgres. It covers the edge dates on both sides, the NSF reversal netting out, escrow held apart, books kept separate, and an empty-org canary (another org's payments never appear).

**Drill 5: the support path states the 1099-INT withholding.**
- The withholding wording now lives in one place, `server/services/note1099Statement.ts`, as a statement plus a rule. The notes persona (chat path) interpolates both, and a new product-facts topic `taxForms` returns both. Support reads it through `get_product_facts_view` and chat through `get_product_facts`. Both tool enums and descriptions now name the topic.
- The gate is unchanged: `form1099Refusal.ts` still refuses every generating route with a 422. This change only gives the support path the words.
- The constant's header records the limit: when the ladder flag `tax.1099int.direction_reviewed` opens for an account, this statement stops being true for that account. The topic must become org-aware before that flag is opened for any customer.
- `shared/pax-capabilities.ts`: `get_finance_summary` and `get_finance_summary_view` move from coverage "n/a" to "two_book", with what they do not cover. The inventory doc is regenerated.
- The drill-5 leg is in `tests/unit/notesSupportDrills.test.ts` and runs through the real `executeSupportTool` switch. It checks that the resolver reaches both reads and that the topic returns the canonical statement and rule with their substance. It also checks that the persona carries the same words. Mutations, 5 of 5 red: drop the topic; drop it from the support enum; revert the persona to hand-written text; remove `get_product_facts_view` from the resolver; reword the statement to say it produces a 1099-INT.
- Neighbour battery: 65 files, 1,265 passed.

**Not proven here.** This is a deterministic leg. It uses no live model and no staging. The live-LLM staging leg and the support clock (Tap #7 / R-10) stay open for all five verticals.

**Next.** The desk decides whether this discharges note_investor bar (e) drill 5's support-path leg.
