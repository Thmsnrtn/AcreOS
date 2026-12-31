## 2026-12-30 — A flip's profit counts the rehab, and a finished rehab can show it

**What was wrong.** A finished rehab never showed its actual profit. It needs the purchase closing costs, and no screen asked for them. Finance showed a profit anyway: the sale price less the purchase price. A house bought for $130,000, with $82,350 of recorded costs, sold for $230,000, read as $100,000 made. It made $17,650. The Portfolio P&L report, the "Gain" and tax estimate on a sold property, and the return learned from a closed deal left the same costs out.

**What changed.**

- "Purchase closing costs" is on the new rehab form. The project's page has a "What you paid" card where the purchase price and closing costs can be added or corrected. Blank means not recorded; 0 is an answer. The API now takes `null` for both, because a cleared box used to be saved as $0.
- One calculation. `realizedNet` (`shared/rehab/realized.ts`) works out a project's profit for its own page, for Pax and, through `shared/outcomes/saleProfit.ts`, for both Finance cards.
- "Project P&L" keeps three kinds of sale apart: a rehab with every cost recorded (net), a rehab with a cost missing ("Before costs not recorded", with the costs named), and a sale with no rehab project ("Sale price less purchase"). Closing costs recorded on the purchase and sale now come off too. The margin says which sales it covers.
- "Your results" takes the same costs off. A rehab sale with a cost missing is shown beside the profit, never in it. The founder's letter reads the same figure and says how many sales it left out.
- Money written down twice comes off once. The project's own closing and selling costs are used first; those on the purchase and sale fill only what is blank. Contractor payments are not read, because the same money is in the project's actual figures.
- Rehab lines that add up to $0 are treated as spend not recorded, on the project page too. A line starts at $0, so a scope nobody filled in used to pass for a free rehab.
- A sale recorded on the project counts in "Project P&L" before the property is marked sold.
- The Portfolio P&L has a line for rehab, holding, closing and selling costs between gross and net profit, and both returns count them as money put in. A line of rehab spend has no date, so a project comes off whole in the year its sale deal closed. The page says what is recorded on projects with no closed sale, and names any cost missing on a sold one. Closing costs on land with no project now come off too.
- A sold property shows the gain, or the loss, after those costs, and the tax estimate follows it (`GET /api/properties/:id/sale-result`). The return learned from a closed deal reads the same calculation.
- An unsold property with no asking price no longer shows a loss of everything it cost.

**Proof.** New tests run a flip from purchase to sale through the real routes and a real database, work every figure out by hand, and render the screens. For the project page and the two Finance cards, 29 deliberate breaks: 28 were caught the first time, and the last (a $0 asking price) after a case was added for it. For the three other places, 29 more: 28 were caught the first time, and the last (another property's closing costs) after a case was added for it. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**

- The Portfolio P&L counts a sale only from a closed sale deal. A sale recorded only on the project or the property is not in it.
- Deals closed before this keep the return already learned from them.
- The tax estimate takes off holding costs, which the tax rules may treat differently. It is labelled "roughly".
- A property marked sold with no sold price is in none of the figures, and nothing says so.
- "Project P&L" counts an owner-financed sale at its full price. "Your results" leaves those out.
- Closing costs recorded only on the purchase count in Finance, but the project's page still asks for them.
- If the purchase or sale price differs between the property and the project, Finance uses the property's and the project's page uses its own.
- A flip with no holding costs at all can't say so: a holding entry can't be $0.
