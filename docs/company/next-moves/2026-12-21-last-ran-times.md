## 2026-12-21 — "Last ran" times show, and a bought loan's statement counts money once

**What was wrong.**

- The Pax settings page never said when workflows, sequences or lead scoring last ran. It read "no runs yet" however often they had. The weekly digest never said when the first waiting ask expires. Both asked the database for a time with a raw query, got text back, and threw the text away because it was not a Date.
- A borrower's monthly statement on a bought loan added up money by an older rule than the one for loans the customer made. When a part payment that was only being held bounced, the statement read "Payment received $0.00". When held money was put toward the loan, the statement counted it as received a second time.
- The audit of this week's changes named rules that could be broken without any test noticing.

**What changed.**

- `routes-pax-controls.ts` and `digest.ts` use `max(column)` and `min(column)`, which return a real time. `rawDatesAreNotDates.test.ts` reads every server file and fails on a new `sql<Date>` that is not converted. Nine files deal with the text themselves and are listed with how; one does not (see below).
- Both loan books now print a statement line from one function. What came in is the plain sum of where a payment went. A bounced held payment reads "Payment reversed" for its full amount. Held money put toward the loan reads "Held money applied" and is left out of the total received. Statements already issued are not touched.
- New cases for the rules the audit named: the hazard lookup asks about the parcel's own point, FEMA being down is a failed check, Forest Service class 4 is high, the optimizer's growth figure stays labelled as assumed, two signed assignments and a finished double close, a note tape that changed nothing, extra principal and the on-time run, and which ask expires first for a person limited to their own leads.
- One unused import removed from `routes-doc-system.ts`.

**Proof.** The two time cases and the statement case fail on the code before this change. Seventeen deliberate breaks each fail a test. 174 neighbouring test files pass (2,784 tests). `npm run check`: rc 0.

**Left open.**

- `propertyVisionReimaging.ts` has the same time mistake: a property photographed once is never due again. Fixing it starts paid image reads on a schedule, so it waits for a founder decision.
- "Held money applied" is new wording on a borrower's statement; the lawyer reading the statement templates should see it.
- A few of the audit's cases about who sees which list entry still have no test. The code is right today.
