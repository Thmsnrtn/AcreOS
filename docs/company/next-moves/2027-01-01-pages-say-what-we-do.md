## 2027-01-01 — The pricing page, calculator and trial emails say what the product does

**What was wrong.**
- The Free plan offered 5 letters "on your own Lob or PostGrid account", and Starter was ticked for direct mail integration. The product accepts those keys from Pro up.
- The public deal calculator said closing costs default to 1% of the purchase and 3% of the sale, but kept them at $45 and $450 whatever the prices. A $50,000 purchase and a $90,000 sale showed $39,155 profit instead of $36,450.
- The emails at the end of a trial listed what Free allows in leads, properties and notes, and left out that Pax drops to 5 messages a month and that new campaigns need a plan.
- A county guide address with a state written out, such as `/land/texas/travis`, showed a blank page.
- The pricing page offered a saving in processing fees that is ours, not the customer's. The land glossary explained terms about running a software business.

**What changed.**
- Free says "with purchased mail credits". The comparison table has a row for mail on your own Lob or PostGrid account, read from the rule that decides who may connect one.
- Closing costs follow the prices until the visitor types their own. A typed figure is remembered as theirs, so it stays even when a price being typed passes through an amount that makes it exactly 1% or 3%.
- Both trial emails say what Pax and campaigns become on Free, from the same table that enforces it.
- The county address says there is no guide yet.
- The fee line and the five business terms are gone.

**Proof.** `publicPagesSayWhatWeDo.test.tsx` renders the pages and types into the calculator, one key at a time for the figures the audit found replaced. `trialIsFullPro.realdb.test.ts` reads both emails as sent. 17 deliberate breaks were each caught by a test. The tests around it: 1795 passed. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- A shared calculator link doesn't say which figures were typed. One that is exactly 1% or 3% follows the price again when the link is opened.
- The comparison table says Free has no sequences and Starter has 2. Nothing enforces either.
- No price, limit or plan rule changed.
