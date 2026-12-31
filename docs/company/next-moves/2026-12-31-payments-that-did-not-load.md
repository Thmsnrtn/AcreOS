## 2026-12-31 — Payments that didn't load are not shown as $0

**What was wrong.** When a loan's payments failed to load, its drawer on Finance said "Total paid: $0.00" over a blank list, and a bought note's page said "No payments recorded yet. Use Record payment above to log the first one." A lender could enter money that was already on the books. A campaign whose suggestions failed to load said "No suggestions yet" and offered an analysis, which costs AI credits.

**What changed.**
- The loan drawer shows "—" for the total until the payments have loaded, and says when they didn't, with a retry.
- The bought note's page does the same, and shows a placeholder while the list loads instead of "none".
- The campaign's suggestions say they didn't load, with a retry.
- The count of screens that don't show a failed read goes down from 287 to 284.

**Proof.** `failedPaymentsAreNotZero.test.tsx` opens the real pages with the payments failing, still loading, empty and present, and presses retry; a new case in `campaignDrawerSaysWhatIsLogged.test.tsx` does the same for suggestions. Eight deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- Stacked on the second group of these fixes, which is stacked on the first.
- 284 reads on customer and founder screens still show nothing when they fail; those left are mostly secondary panels.
