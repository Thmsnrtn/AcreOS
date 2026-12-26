## 2026-12-22 — Duet parked lane: Pax reads the mobile-home park decision

Ledger item targeted: mobile_home (c) Pax wiring, the decision-read half only. No status claim; the desk grades.

Why: the mobile-home desk records its decisions under the `mobile_home` strategy pack with the `mobile_home_acquisition` engine. Pax's `get_rental_underwriting_decision` (and its support twin `get_rental_underwriting_view`) only looked at `buy_and_hold` and `multifamily`, so on main Pax told an operator "no decision recorded" for a park they had decided on, and refused `strategy_pack: "mobile_home"` outright.

Done:
- `server/ai/buyHoldTools.ts`: `mobile_home` joins the rent-book underwriting packs (engine `mobile_home_acquisition`, label "mobile-home park"). With no pack the read returns the latest of all three. A park decision's coverage line carries the desk's own limits: only the operator's recorded rents, no market lot rent / occupancy / cap rate, no chattel, title or lien claim, null metrics reported as not computable.
- `server/ai/tools.ts` and `server/ai/supportAgent.ts`: the strategy_pack enum and descriptions name `mobile_home`. Both files were released from the fence by the merge desk on 2026-12-22.
- `tests/unit/paxMobileHomeDecisionRead.realdb.test.ts`: 4 cases on a repo-built database, decisions recorded through the real `/api/mobile-home/underwrite` route. Main: 4 of 4 red. Branch: 4 of 4 green. Mutations, 4 of 4 caught: default packs without mobile_home; coverage without the park limits; support enum without mobile_home; org filter dropped (tenant leak).
- Two existing tests pinned the old "No buy-and-hold or multifamily …" statement; they now pin the three-pack wording. No other behaviour change.

Not in this change, and why:
- Pad, lot-vs-home rent split, billback and meter reads. `mobileHomeClaimsFollowReachability.test.ts` records that the split and the billback are stopped for a founder call and the voice may not offer them, so this lane does not wire Pax to them. Unblocks when the founder lights those surfaces.
- The record-change half of (c) and the live (a) walk with receipts need staging, which this lane cannot run.

Next: the remaining (c) gaps from the bar scorecard: multifamily operating-expense record, short-term rental record path, developer and subdivider record changes, agent-investor desk and disclosure reads. Each is checked first for whether its approval replay needs `server/services/agentActionExecutors.ts`, which is still fenced.
