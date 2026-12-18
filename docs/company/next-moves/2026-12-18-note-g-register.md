## 2026-12-18 — Note (g): servicing claims registered, N-4 scoped to what is true

Desk brief 1 (7828238641, ranked by launch-queue row moved: `note_investor (g)`).

**What changed.**
- **Registered N-7 and N-11** in `scripts/audit-public-claims.ts`. Batch E skipped them because the notes (a) PASS re-walk was desk-side only; it is now in the repo (`docs/evidence/2026-11-23/note-investor-a-rewalk.md`, 14/14 PASS). Lines: "prepares borrower reminders for your tap" (landing); the changelog's delinquency stages, note tape provenance and portfolio P&L lines (in-app). The hero wedge's "services the note after" was already a line; it now has a source citing the walk.
- **N-4 rewritten to its true scope** (landing Quotes card 05). It said receipts and month-end statements went out for every note. Now: late payments flagged from the payment record, receipts for payments on your own processor, and monthly statements with the reason recorded when a loan is out of scope. Registered.
- **Portfolio P&L** is registered on code-level proof (bar (b); `changelogPortfolioPnlIsTrue.test.ts`). No walk exercises it, and the source says so.

**Pin.** `tests/unit/noteClaimsRegistered.test.ts` parses the register (CLAIMS and `buildSources()`) and checks each line's anchor is rendered by its own surface. It then checks what the lines rest on:
- every walk step a source cites is PASS in the record;
- the changelog's stage list equals `LADDER_STAGES` and its labels;
- the statements predicate returns a skip reason for out-of-scope loans, and the job records it;
- receipts are on for processor payments and off for hand-recorded ones;
- every file a note source cites exists.

Falsified 10/10; a comment-only mutation stays green. `truth-engine:audit`: 57/57 (was 52/52), and it goes STALE when the card is reverted.

**Open on the (g) row.** N-3, N-6, N-9, N-13 and N-14 are the founder-call rows in the claims pass. N-8 and N-12 depend on (d)/(e)/(f) grades. Not touched here.
