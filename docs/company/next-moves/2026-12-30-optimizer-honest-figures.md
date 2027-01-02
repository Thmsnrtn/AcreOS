## 2026-12-30 — The Optimizer page shows only figures it can back up

**What was wrong.** Finance > Optimizer said every property was assumed to gain about 5% a year, but grew it 500% a year: a $50,000 parcel was shown at about $388 million after five years. Its recommendations never appeared, though every full analysis paid for an AI call to write them. Most of the page's other figures (Sharpe ratio, cash flow, efficient frontier, value at risk, chance of loss, liquidity) came from inputs typed into the code: risk 50, liquidity 50, cash flow $0, the same for every property. A property with no value was counted at $0. Export PDF called a route that does not exist.

**What changed.**
- The simulation grows a property by the percent the page states. Both assumptions (5% growth, 7.5 points of yearly swing) are kept in percent and converted in one place. The page reads them from the saved run, so its words cannot drift from its figures.
- Simulations saved before the fix are kept but not shown. Old runs never recorded the growth rate they used and new ones do, so no schema change was needed. The page says the earlier figures were wrong and to run it again.
- The recommendations tab, its two routes, the full-analysis route and the metered AI call are gone. Every rule rested on a made-up yield, growth rate or value lift, and the AI was given those same figures. With them removed there was nothing true left to say. Recommendations already saved are kept and shown nowhere.
- Gone, because each rested only on made-up inputs: annual cash flow, average appreciation, Sharpe ratio, efficient frontier, value at risk, expected shortfall, chance of loss, max drawdown, the stress test's liquidity figure, and the cash flow and appreciation columns by property.
- A property with no market value or purchase price is left out, and the page says how many. One counted at its purchase price is said to be.
- The diversification score skips zoning or acreage when some property has none recorded, and says so. "Forest" zoning no longer reads as Residential.
- The stress test says its percentages are ones we picked, not forecasts.
- Export PDF is removed.

**Proof.** `optimizerHonestFigures.realdb.test.tsx` puts an owned property in a real database, runs the real routes and reads the figures off the real page. The old unit test checked copies of the formulas, fed growth as a fraction, and stayed green over the defect; it now runs the real code. 14 deliberate breaks, all caught. Every lint and ratchet step of `npm run check` passes and the commit hook type-checked it. CI runs the rest.

**Left open.**
- The low, middle and high values are still an illustration built on two assumptions. Real growth and risk figures by county would be needed to say more.
- Only properties marked "owned" count. One marked "listed" is still owned but is not on this page.
- The `optimization_recommendations` table now has no reader or writer. Dropping it is the founder's decision.
