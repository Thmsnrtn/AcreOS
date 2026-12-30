## 2026-12-28 — "Our team has been told" is now true

**What was wrong.** When Stripe Tax is not set up, nobody can subscribe or buy credits. The customer read "our team has been told", and the only record was a log line. A missing AI provider said "Our team has been notified" and raised nothing. The running-costs warning, once closed because income had caught up, stayed closed if costs passed income again within the month, and its entry in the audit list never closed at all.

**What changed.**

- A checkout refused because Stripe Tax is not set up pages the founder, for a plan, the founding offer and a credit pack (`server/services/checkoutRefusal.ts`). The page names the Stripe setting to finish and is sent at most hourly. The customer still gets the same answer, and gets it even if the page fails.
- The missing-provider message no longer says anyone was notified.
- `tests/unit/toldMeansTold.test.ts` lists every sentence in the app that says our side has been told, and what makes it true. A new one fails until it is listed.
- When income covers the running costs again, the alert and its audit entry both close. If costs pass income again within the month, both open with the new figures and no second email is sent. An alert the founder closed stays closed.

**Proof.** 11 deliberate breaks in the new code each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The founder can resolve the audit entry by hand, and the next daily run opens it again while costs are still ahead. Every entry in that list works this way.
- The alert covers one refusal, Stripe Tax. Any other Stripe refusal is still only a log line, and its message does not claim otherwise.
