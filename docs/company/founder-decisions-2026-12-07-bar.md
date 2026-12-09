# Founder decisions, 2026-12-07: reaching the promised bar

Tom approved nine recommendations from the cloud lane on 2026-12-07 ("Ok I approve everything 1-9"). Items 1–5 are his decisions or actions; items 6–9 set how the fleet works. No hard-stop is rescinded.

**Not decided here: the production hold.** An unnumbered suggestion, a single deliberate production deploy before 100%, was offered for reconsideration and was not approved. The hold stays: no production deploy until everything is at the bar.

The bar is the 136-item promised-bar ledger the desk keeps: 120 vertical items (15 × (a)–(h)) plus 16 platform items. On Entry 47 (2026-12-04) it stood at PROVEN 40 · BUILT-UNPROVEN 30 · OWED 49 · FOUNDER-GATED 17, with 0 of 15 verticals at PROMISED. See `docs/company/bar-scorecard-2026-12-07.md`.

## 1. Bar (h) graduates on clearance (standing rule)

**Decision.** A vertical moves from the landing page's "expanding" names-only section into the advertised offer, and from `registry_only` to `core`, automatically. The conditions are:
- its items (a)–(g) are PROVEN on the ledger, and
- the desk has independently audited that clearance.

Tom does not make a per-vertical call. This is the standing promote-on-clearance rule that the canonical (h) text provides for.

**Mechanics.**
- The desk records the clearance.
- A builder opens the PR that changes the registry and the landing.
- The desk audits it, and it lands on a train like any other change.
- The FD1 launch-scope table is updated in the same PR. FD1's governing rule ("core is earned per vertical by full journey proof") already allows this; the rule removes only the per-vertical founder step.

**Limits.**
- Pricing, legal signing, spends over ~$25/mo per fix (the COO standing-orders ceiling, expandable on evidence) and customer-data deletion remain founder hard-stops.
- Graduation does not publish paper: (f) measures the liability pass, and publishing the terms stays Tom's call.

## 2. Staging walk orgs may adopt a registry-only vertical

**Decision.** The FD1 adoption guard (`server/services/businessTypeMaturityGuard.ts`) gets one narrow exception: a fresh dedicated walk org on staging may adopt a `registry_only` type. The exception must be impossible in production by construction, falsified by test, and invisible to real signups.

**Why.** Canonical (a) requires a walk "on a fresh dedicated org", and canonical (d) requires a stranger reaching first value. While the guard refuses every new registry-only org, neither can ever be met for the ten registry verticals: at least 20 of the 136 items. Real signups stay blocked exactly as FD1 decided.

## 3. The promised-bar text is ratified

**Decision.** The desk's `promised-bar-2026-11.md` (Step 0, ALL-15 PROMISED PROGRAM, 2026-11-19) is ratified as written and becomes canonical. Its "DRAFT for Tom's ratification" header is retired. The text goes into the repo, together with the 136-item ledger as one machine-readable work queue, so every lane works to the same definition and the percentage is measured.

## 4. Tax's simulated mail send counts

**Decision.** The Tax journey's mailed-letter leg counts as proven in Lob simulation mode, with its footnote in the record and in the claim. This follows Tom's own rule of no real mail in tests. Lob accepting a real `letters.create` is proven at the first live mailing; that mailing's pre-flight already includes R-11, which returns Lob strictness to Normal.

## 5. Platform setup in one sitting (Tom's actions)

**Decision.** Tom does the platform owner-actions together, longest lead first:
1. **Start now:** LLC, EIN and counsel review of the Terms and Privacy (K11). These take weeks.
2. **Then each roughly an hour:**
   - DNC provider key (K6);
   - S3 bucket and keys, then a restore drill (K3);
   - live Lob key (K7);
   - SES/DKIM proof (K8);
   - the uptime-probe secrets.

ATTOM stays capped at $0. The parcel-data licence (K10) is decided after the five public verticals reach PROMISED, starting with a single county.

## 6–9. How the fleet works

6. **The five public verticals first.** Their 54 items (22 PROVEN on Entry 47) are finished before the ten registry verticals.
7. **Prove before build.** BUILT-UNPROVEN items, which need only a walk or drill, come first. OWED items follow, cheapest first.
8. **One queue.** Every lane works from the in-repo ledger. At most two helper sessions run at once, each scoped to named ledger items, to keep usage in check.
9. **Faster trains.** Smaller, more frequent merge trains, with a lighter audit leg for docs-only PRs.
