## 2026-12-19 — system_alerts vocabulary gate: the three audit notes, and a counter that counted everything

**Lane:** cloud. **Follows:** #1493 (landed `16191bde4`), whose audits carried three non-blocking notes on `tests/unit/systemAlertStatusVocabulary.test.ts`.

## What changed (test-only, one file)

1. **N1 — `nonLiteralWrites` was counted but never asserted.** Reading why it was never asserted found a worse fact: it could not have been. Its pattern, `status\s*:\s*(?!['"`])`, lets `\s*` match zero characters so the space after `status:` satisfies "not a quote". Every literal write was counted as non-literal too, 25 of 25 on main. The counter is now a list of sites, built with `(?![\s'"`])`, and is asserted empty. Measured on `16191bde4`: there are no computed status writes.
2. **N2 — shape B silently skipped writes whose `.values(`/`.set(` sat more than 400 chars after the table.** Skips are now recorded in `unreachedWrites` and asserted empty (`WRITE_SPAN_REACH = 400`), so an unread write is a failure, not a `continue`.
3. **N3 — the set-read floor was per file.** It is now per site: `{monitor: 1, founder-intelligence: 1, unitEconomics: 2, agentDataResolvers: 1}`, measured. Before this, unitEconomics' second dedupe could stop matching behind its first.

## Proof

All four mutations turn the new gate red, and the gate on main stays green under M1 and M3:

| Mutation | What it does | Gate on main | New gate |
|---|---|---|---|
| M1 | `alertAcknowledge` writes `status: ackStatus` | green | red |
| M2 | 500 chars of whitespace between `.update(systemAlerts)` and `.set(` in refundQueue | (silent skip) | red |
| M3 | one of unitEconomics' two set reads becomes `isNotNull` | green | red |
| M4 | the old degenerate pattern restored | — | red |

The gate passes 7/7, and with the sweep-budget gate 14/14.

## Carries (unchanged)

- Stored `"open"` rows need founder word (precedent 0329).
- `agentRateLimiter.ts` has no importers.
