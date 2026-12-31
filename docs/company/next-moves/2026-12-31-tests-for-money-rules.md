## 2026-12-31 — Tests for money rules nothing was watching

**What was wrong.** Reviews of recent changes broke the new code on purpose and found rules that no test noticed breaking. The rules work today; a later change could have undone them quietly.

**What changed.** Tests only; no product code.
- A contractor payment links only to the account's own project and line item, and a contractor's stored tax number is never sent back.
- Two refunds booked together never take off more than the payment, and a lender correcting a lost dispute is told when refunds already took all of it.
- Autopay takes nothing while a payment page is paid but couldn't be recorded.
- When two lenders have used one Stripe account, a dispute goes to the lender whose borrower paid.
- Monthly commission tiers start again each month.
- The assistant refuses an action the account's plan doesn't include, and nothing runs.

**Proof.** For each rule the code was broken on purpose, the new test failed for that reason, and it passed again once the code was put back. Six more rules from the same reviews were checked the same way and already had a test that catches them. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A lender who asks for a new link while an earlier page is paid but unrecorded gets one; the Stripe notice tells them about the payment separately.
- `POST /api/assistant/execute` reads "compose" as a request for comparable sales. No screen calls it.
