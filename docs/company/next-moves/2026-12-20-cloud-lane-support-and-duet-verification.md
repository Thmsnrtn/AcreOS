## 2026-12-20 — Cloud lane: support autonomy stack and verification of Duet's parked-vertical PRs (hand-off)

**Where my own PRs stand.** All are draft or in review. None is merged by this lane, and none is undrafted by it.
- **#1499** (support autonomy, head `1e043df4d`): out of draft, in the desk's audit, CI 23/23.
- **#1500** (support remedy catalog, head `1e23fdd36`): out of draft, in the desk's audit, CI 23/23. A trial merge onto main `9e8b74a71` passed 193/193 across its own 8 test files plus the two remedy-honesty files, and `npm run check` exited 0.
- **#1505** (support executor exclusion, head `cb7457155`): stacked on #1499's branch. Retarget it to main once #1499 lands, then bring it current if needed.
- **#1502** (ten "fix it" tools say only what they did) landed as `9e8b74a71`. It composes with #1501 (BullMQ `retryFailedJobs`, now async): both callers await it.

All three open PRs trial-merge onto main `107414816` with 0 conflicts.

**Gated on #1499 landing, then a staging deploy:** support auto-send. Billing, legal and account-standing tickets stay excluded, and every auto-send gets a receipt. Prod stays on the deploy hold.

**Held follow-ups (mine), each waiting on a landing:**
1. After #1500 lands: admit the ten tools fixed in #1502 into the remedy catalog. Not done earlier so as not to touch #1500's files mid-audit.
2. After #1500 lands: take or release the `scripts/resolver-dispositions.json` entries that Duet's parked (c) Pax wiring needs. Duet's lane is blocked on that file.
3. `escalate_to_human` cards carry no draft.
4. `job_type "all"` in the bulk retry expands to only four job types.

**Verification of Duet's PRs this session.** For each PR, I checked out the exact head, ran its test files, ran 2–3 mutations of the product code it governs (never the test), and ran `npm run check` alone with the exit code read from a file. The results are posted on #1043.
- **Clean:**
  - #1503, #1506, #1508, #1509, #1510 and #1511 (multifamily, mobile home, hybrid, subdivider, commercial and STR (e) drills);
  - #1504 (handled-without-founder count);
  - #1507 (MH-DEF-3 voice fix);
  - #1512 (creative finance (e));
  - #1514 (agent investor (e));
  - #1515 (fix and flip (e), on a scratch local Postgres);
  - #1516 (parked (b) desks pinned);
  - #1517 (parked ratchet slice: as-any 893 → 887, colon-any 1235 → 1225, re-verified after its head moved).
- **#1513 (developer (e)): test-honesty finding.**
  - Its mocked `db` ignores every predicate (`where: () => chain`), and its four "another account's …" drills simulate the other account by emptying the table. They prove "missing → 404", not org scoping.
  - Removing `eq(properties.organizationId, orgId)` from checklist create (`routes-permit-tracker.ts:298`) stayed green, 24/24.
  - The product routes do filter by org. The cure is Duet's: make the mock filter on `organizationId`, or stop calling these drills tenancy proof.
  - #1514 and #1515 show the working shape: seed the other account's row under a different org, or use a real database.
- **#1517: untested pre-existing guard.** The bid extractor's refusal of a negative `totalCents` has no test; weakening it stayed green. This is not a false claim.

**Founder questions still open (recommendations given in chat):**
1. The $2 `issue_courtesy_credit` in `supportBrain`. Recommendation: refund only what a failed platform action consumed, with a receipt.
2. Mobile-home utility billback: it shipped 2026-12-05 without the read-period ruling the 2026-11-06 hold required. Recommendation: keep the screen, and refuse by name any pad whose reads fall outside the billing period.
3. `subdivision_plans.total_road_feet` is an integer, so fractional frontage returns 500. Recommendation: a numeric column.
4. Two parked tables with no writer, hidden because lint-reachability counts `migrate.mjs` SQL: `contractor_w9_documents` and `county_subdivision_timelines`. Recommendation: keep both, add each to the allowlist with its reason, and retire nothing (retiring is a deletion).

**Duet's queue is used up.** Every parked (e) item has a drill PR and the parked (b) items are in #1516. Parked (c) is blocked on the resolver-dispositions file (follow-up 2 above), and parked (a) needs staging walks.

**Tooling note.** The watch script now also reports head moves on Duet's PRs. A head move voids the desk's audit claim; one went unannounced on #1517 before this was added.
