## 2026-12-30 — Ninety days of note payments, and land ads that state the real terms

**What was wrong.**

- Today's 90-day figure added one payment per note. Ten notes at $350 a month read $3,500 instead of $10,500, the same as the 30-day figure. The line for bought notes did the same. The tile was called "Cash position", which is money already held.
- A listing's "Min down payment %" went into the Craigslist text as dollars: $59,000 at 10% read "Down Payment: $10".
- "Apply for This Property" on each listing said "Application submitted" and submitted nothing.
- The blind-offer wizard's owner-finance card said "9% interest, 84-month note" whatever terms were saved, counted a balloon's principal twice, and showed NaN at 0% interest. A saved 0% down was read as "the cost of the land down".

**What changed.**

- Today counts every payment due in the window, for each book on its own line. It stops at the maturity date and at the payment that pays the note off, and counts from the lender's own day. The tile reads "Note payments due, next 90 days". The 30-day figure, the morning brief, the bought-notes line and the note cards use the same rule; the cards now say "in the next 30 days", not "this month".
- A late note's missed payments are not counted, but its later ones in the window now are. Before, a note one day late dropped out entirely.
- The ad states the down payment in dollars, and the monthly payment and term that go with it. The payment is worked out when the customer left it blank. A term that isn't known gets no line. If the monthly payment the customer entered doesn't fit the other terms, the ad leaves it out and the publish screen says why. The same figures go to the Land.com and LandFlip payloads.
- Pax's listing answer names the down payment as a percent.
- The "Apply" button is gone.
- The owner-finance card, its summary and the recommendation name the terms the figures were worked out on. A balloon note is interest only with the loan paid back once at the end. "Capital recovered" shows only when the down payment covers the land.

**Proof.** Today's figures are read from the real route on a real database: three payments in 90 days in each book, payoff and maturity inside the window, ended notes, escrow, and midnight in Chicago. The ad text, the listings page and the wizard are read as the customer sees them. Two test inputs that fed the ad a dollar down payment now feed the percent the form saves. Twenty deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- `/settings/underwriting`, where the owner-finance terms are saved, has no link from Settings or anywhere else.
- Part of a payment already made toward the next installment is not taken off the Today figures, and a loan's balance due at maturity is not in them: they are the monthly payments.
- A listing saved through the API with the down payment in dollars over 100 gets no down payment line, and the publish screen says so. One saved as a small dollar amount would be read as a percent.
- A note due on the 29th to 31st steps through a short month the way the rest of the app does, so a payment within three days of the end of the window can land on the wrong side of it.
