## 2026-12-28 — Rent refunded or lost in Stripe comes off the rent ledger

**What was wrong.** Rent can be collected by card on the landlord's own Stripe account.

- A refund made there never reached the rent ledger. The event was read as a note payment, matched nothing and was dropped, so the month stayed paid.
- Voiding that payment by hand was refused, with the advice to refund it in Stripe. The landlord had no way to put the ledger right.
- A tenant's dispute with their bank was dropped the same way. The landlord was never told, and a dispute nobody answers is lost.

**What changed.**

- **A refund is booked when Stripe reports it.** The payment is reversed on the day the money went back, not the day it came in, because the landlord did have it until then. The months it paid are owed again.
- **A part refund reopens only that much.** The rest is recorded again beside it, on the same months the payment had paid. An older unpaid month never takes it, so a refund can't put part of the rent on a month under a notice to vacate. Credit the tenant never used is what goes first.
- **Every booking goes by the total Stripe says went back**, less what the ledger already took back. The same event twice, or two refunds at once, counts once.
- **A dispute tells the landlord** when it opens, with the amount and the deadline, and when it closes. It has its own switch in the notification settings.
- **A lost dispute is not booked by itself**, as for a note payment. Voiding the payment on the lease's ledger now asks Stripe what went back, by refund or lost dispute, and takes off exactly that. If nothing went back it is still refused. If Stripe doesn't answer, nothing changes and it says so.
- That also repairs a refund made before this change: void the payment and the ledger catches up.
- **A refund after a lost dispute you booked** is added to it. The refund event counts refunds only, so the total is asked from Stripe; if Stripe doesn't answer, the event fails and Stripe sends it again.
- **It is still one payment.** Money that came in and later went back, in part or in full, counts once in the number of payments received.
- The ledger marks these "Money returned" instead of "Voided".

**Proof.** 14 tests on a real database (`rentMoneyBack.realdb.test.ts`), entering where Stripe's events enter and reading back through the route the Rent Roll uses. 3 more on the page (`rentCorrections.test.tsx`). Deliberate breaks: all 18 on the first version, and 20 of the 21 on this part. The last one changes only an internal label nothing reads differently. 1,560 tests in the 87 files near the change pass.

Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- No reminder is sent as a rent dispute's deadline gets close; the first notice names the date. Note payments have reminders.
- A refund that later fails at the tenant's bank is not put back on the ledger.
- If Stripe reports a refund before it reports the payment itself, that refund is not booked until the payment is voided by hand.
