## 2026-12-18 — Every agent-resolver consumer reads only keys its resolver returns (morning briefing jobs fix; gate)

Draft PR from the cloud lane, stacked on the founder-MRR-readers wave (`2026-12-18-founder-mrr-readers-canonical.md`, item 2 of its "Not done"). Tom's landing seat lands it.

- **Why.** `resolveAgentData("<agent>")` returns `Record<string, any>`, so a wrong key type-checks. It reads as `undefined`, and `|| 0` turns that into a measurement.
  - The morning briefing (`server/routes-founder-intelligence.ts`, `/morning-briefing`) read `healthyJobs` / `failedJobs`. The sentinel resolver returns `jobsHealthy` / `jobsFailed`. So the briefing said "All 0 jobs healthy", failed jobs were always 0, and `allClear` / `healthScore` never saw a failure.
  - Its fallback said "Metrics trending normally." and "Financials on track." as fixed strings, and its fallback headline said "Your company is running smoothly." whenever no decisions were pending.
- **What changed.**
  - Briefing: reads `jobsHealthy`, `jobsFailed`, `totalJobRuns`, `openTickets`, `newOrgsThisWeek`, `netNewThisWeek` and `aiSpend7dDollars` by their declared keys. A value that is not a number (or string, for dollars) is null and renders "not measured". The Oracle and Ledger lines now show real figures or "not measured".
  - `allClear` needs measured zeros: no pending decisions, 0 failed job runs, at least one job run, and 0 accounts at churn risk. The fallback headline only says "running smoothly" when `allClear` is true; otherwise it names what failed or says some signals are not measured.
  - Resolvers (`server/services/agentDataResolvers.ts`): a read that fails is now null, not 0, for sentinel (all six keys; success rate is null over zero runs), sophie `openTickets`, ledger `aiSpend7dCents` / `aiSpend7dDollars`, and oracle `newOrgsThisWeek`, `newOrgsLastWeek`, `cancellationsThisWeek`, `netNewThisWeek`, `signupGrowthWoW` (also null when last week had no signups).
- **Gate.** `tests/unit/agentResolverKeysAreDeclared.test.ts`, 24 tests. The forge-only check (d) in `founderMrrIsNeverNotePayments.test.ts` stays.
  - Resolvers are derived by TypeScript parse from the registry in `agentDataResolvers.ts`. Every use of the registry must be a shape the gate understands. Keys come from every `return` in each resolver; a return that is not an object literal fails. Floor 10.
  - Consumers are every call to an exported accessor (plus aliases and wrappers such as `companyAgentService.getLiveData`) across `server/` (1,801 files) and `client/src` (1,016). The result is followed through `.catch`, `await`, `as`, `Promise.all` slots, aliases and destructuring. Floors: 25 call sites, 11 named sites with key reads.
  - A site whose result leaves the analysable scope is counted and printed. There are 12 now (ceiling 12, may only shrink).
  - 17 canary tests. Twelve hide an undeclared key in one consumer shape each. The other five cover an unknown resolver name, a key that appears only in a comment, a result that is bound but never used, and two resolver shapes the gate cannot declare. Breaking the follower's `Promise.all` or alias step turns the matching canaries red.
- **Behaviour.** `tests/unit/morningBriefingAllClearIsMeasured.test.ts` (9 tests) calls the real `/morning-briefing` route through supertest, with the resolvers mocked and the AI writers made to throw. It checks that `allClear` is true only when every signal was measured and clean. It also checks the headline and the "not measured" lines. Without it, weakening `allClear` to `(jobsFailed ?? 0) === 0` kept every test green; that change now fails 4 tests.
- **Mutations.** Each was run against the gate, then restored:
  - Reintroducing `healthyJobs` in the briefing: red.
  - Destructuring an undeclared `burnRateCents` from `ledger_finance` in the CEO bridge: red.
  - The same keys written in comments: green.
  - Renaming sentinel's `jobsFailed` key, and adding a resolver that returns a variable: red.
- **Ratchet.** `as-any` 912 → 907, measured by `npm run lint:ratchets`. The five removed are the briefing's `(sentinelData as any)` ×3 and `(sophieData as any)` ×2.
- **Found, not fixed.**
  1. `financialForecaster.projectMRR()` still rebuilds MRR history from today's orgs and forecasts with growth/variance bands. `calculateRunway` reads `aiSpend7dDollars || 0`, so an unmeasured AI spend counts as $0 burn.
  2. `/api/founder/pulse` still serves `BURN_RATE_CENTS = 2400` and `decisionsWaiting: 0` as constants.
  3. The inline price-loop copies listed in the MRR-readers entry (item 3). Not re-checked in this pass.
  4. The briefing's `healthScore` is still a number that starts at 100 and only deducts for measured problems, so an unmeasured night scores 100. `MorningBriefing.tsx` types it as a number. `allClear` is the honest field.
  5. Twelve resolver results escape the follower, so reads beyond them are not checked. The largest group is the proactive engine passing `data` into `act(ctx)`; I read those by hand and they use declared keys. Other resolver keys (atlas, crucible, beacon, compass, sophie's other counts, ledger 30d) still report 0 when their query fails.
