## 2026-12-30 — The flip analyzer reads what you type

**What was wrong.** Five things on the flip analyzer and the desks beside it.

- "Save draft offer" said to open the draft under Deals. No screen listed it.
- An amount the page could not read counted as $0, so a repair cost typed as "45k" raised the most you should pay. Clearing a rule saved it as 0. Saving one rule stored all seven as the customer's own.
- "If you kept it instead" divided the rent by the price alone and left out repairs and closing. It also said the cap rate and cash-on-cash are the same number.
- Desks printed an assumption's raw number, so a $142,339.12 payoff read "14233912".
- The profit used the account-wide monthly holding cost even when the property's own rehab project had one.

**What changed.**

- When the property has a seller linked, saving a draft offer also starts a draft letter on the Offers page, with a link to it. The letter has no text, so it cannot be queued until someone writes it. With no seller linked, the page says the offer is recorded on the property and there is no letter yet. Nothing is sent, and an offer above the most you should pay is still refused.
- Dollar fields take "$45,000" and "45,000". Anything else is marked, with a message, and stops the calculation. A number worked out before the change is marked old and cannot be saved as an offer.
- A blank rule means the default, and the default shows in the field. Only the rules that changed are sent, and the server no longer reads a blank as 0.
- The rental return is a year's income on price, repairs with contingency and closing. With no repair figure, it says repairs are left out. A recorded flip decision keeps the same figure in place of the cap rate.
- One helper, `shared/economics/formatFigure.ts`, prints metrics and assumptions by their unit. The commercial desk's rent lines are now in dollars, and the agent desk says "not entered" for a missing cost where it said 0.
- A rehab project's own monthly holding cost is used for that property, and the page and the record say it came from there.

**Proof.** `flipAnalyzerRecords.realdb.test.ts` checks the letter, the rules and the holding cost on a real database. `flipAnalyzerUi.test.tsx` types into the real page. `engineAssumptionUnits.test.ts` reads the unit on every engine's assumptions. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- "45k" is marked as unreadable, not read as 45,000. No money field in the product reads it.
- An account that saved its rules before this has all seven stored as its own. We cannot tell which ones it meant. Clearing a rule puts it back to the default.
- A property gets its seller only when a lead is turned into a deal. There is no place on the property page to link one.
- Saving the same offer again after leaving the page starts a second draft letter.
- Decisions recorded before this keep the cap rate they were recorded with.
