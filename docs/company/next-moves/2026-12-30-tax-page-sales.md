## 2026-12-30 — The Tax optimizer counts only sales whose gain is known

**What was wrong.**

- Every closed deal was taken for a sale. A purchase was listed as sold at the price the customer paid, and mostly as a gain. The Dealer vs. investor tab counted purchases as sales too.
- A blank purchase price was a cost of $0, so the whole sale price became gain and tax.
- The holding period ran from the day the deal was typed in. A sale on the anniversary was called long-term when a February 29 fell in between.
- The 1031 tab said reinvesting the amount of the tax defers all of the gain. It called closed sales candidates, though an exchange must be set up before closing.
- It worked for 2024 sales only. This year and last year were refused because the 2024 brackets were the only ones on file, though no estimate ever used them.
- "Potential savings", "Annual tax savings" and "% dealer probability" were made-up multipliers.

**What changed.**

- One function says which closed deals are the customer's own sales and what each one cost (`server/storage/salesBook.ts`). It leaves out purchases, assigned contracts and the other half of that trade, an agent's client deals and sample data. Both tabs read it.
- The cost and date are the property's own, or its closed purchase deal's where the property is blank. A price or purchase date nobody recorded is "Not known", and the list says what to enter.
- A sale counts in the totals only when its price, cost and purchase date are all recorded. With no purchase date, the gain is shown in the list but left out of the totals: the rate depends on the date, so gains and tax would otherwise cover different sales. The page says how many are left out, and shows "Not known" instead of $0 when none can be counted.
- One purchase price is not used for two sales, or for a parcel split into lots. A lot with no price of its own is "Not known".
- Long-term starts the day after the anniversary. A sale on December 31 is in its year.
- The 1031 tab gives the net sale price as the amount to reinvest, and lists only sales in their last 180 days. The Installment tab lists only sales with a note on the property.
- 2025 and 2026 work now. The estimate uses flat 15%, 24% and 3.8% rates and a $200,000 threshold, which hold in both years. The unused brackets are gone. A year nobody has checked is still refused.
- The made-up figures are gone. Losses were never subtracted from the tax; the page now says so.
- The AI report is told how many sales are left out and to add no amounts. It is refused when no sale can be counted.

**Proof.** `taxPageStatesOnlyKnownGains.realdb.test.ts` asks the real routes on a real database (22 cases), and the `.test.tsx` beside it draws the page (7 cases). `taxOptimizer.test.ts` tested its own copy of the rules; its tests now call the service, in all three years. 25 deliberate breaks each fail a test. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- 2027 is refused until its rates are checked. The page opens on the current year, so in January it says so and 2026 has to be picked.
- A property marked sold with no closed sale deal is not on this page, which says it counts closed sale deals. Customers record lot sales that way. A lot's share of its parcel's cost is not read here yet.
- A sale with a note on the property still counts its whole gain in the year it closed. The page says so.
- The estimate does not know which sales belong to an IRA or a dealer, and uses the same flat rates for them.
- `generateTaxReport` (`financialOSService.ts`) still reads every closed deal and counts a year as twelve 30-day months.
