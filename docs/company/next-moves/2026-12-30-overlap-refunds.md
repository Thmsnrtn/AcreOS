## 2026-12-30 — Double charges, late charges and refunded credits are put right on their own

This is about what customers pay us. It never touches a lender's own Stripe account.

**What was wrong.**

- A customer could end up with two paid plans. We told the founder and did nothing else, so both went on charging. When Stripe reported the second plan without a checkout, nobody was told, and a late event about the older plan could put the customer back on it.
- When Stripe charged a customer again after a guarantee refund had ended their plan, the founder got an alert at most. A paid renewal raised nothing.
- When a credit purchase was refunded in Stripe, the customer kept the credits.

**What changed.** (founder decision 2026-12-30)

- Two paid plans: the newer one is kept, the older one is ended, and what the older one charged for the time after the newer one started is refunded. The amount comes from Stripe's paid invoices, line by line, as a share of what was paid, rounded up to a cent (`server/services/refunds/planOverlap.ts`).
- A charge after a guarantee refund is refunded in full and the subscription is ended.
- A refunded credit purchase takes back its unused credits; a part refund takes the matching share. The balance never goes below zero, and credits given for free stay. Each refund writes a row the customer can see. If some were already used, the founder is told how many (`refundedCredits.ts`).
- The founder's alert is the to-do item. The webhook works on it straight away and the refund sweep, every 10 minutes, finishes what a crash or a Stripe outage left (`openCorrections.ts`). The alert then says what was done.
- A single refund over $500 is not sent. It waits in the founder's refund queue. So does any refund while automatic refunds are paused.
- If Stripe's records do not say enough, nothing is refunded and the founder is asked.
- The founding-member checkout (not on sale yet) refuses a customer who already has a plan, as the normal checkout does.
- These refunds go through the same machinery as the guarantee's, so one goes out once per charge. They do not use up the customer's guarantee or end their plan. The customer gets the existing refund email with one line saying why.

**Proof.** The real webhook entry point on a real database with a fake Stripe that remembers its keys: repeated, simultaneous and out-of-order events, a lost answer, a crash before and after the refund is written down, more than $500, part refunds and used credits (`overlapRefunds.realdb.test.ts`, `planOverlap.test.ts`, `acquisitionOffers.test.ts`). Deliberate breaks of each rule were caught. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- Extra seats are part of the older plan's subscription, so they end and are refunded with it. The team keeps its seats, but the newer plan does not charge for them until someone changes the seat count. The founder's alert says so. Adding them to the newer plan would be a new charge, so that is the founder's decision.
- Alerts about two plans raised before this change are left as they are.
- Credits are one number, so a refund of one pack can take credits left from another pack. The autopilot's own refund works the same way.
