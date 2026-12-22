## 2026-12-21 — Wholesale (g) W-2: the register line cites the state-rule gate and says the rules are preliminary

**Lane:** cloud. **Spec:** desk determination 2026-12-20 (#1043 comment 7898208198, record `w2-discharge-determination-2026-12-20`): the one-line, register-only follow-up the desk left on the W-2 discharge. It blocks nothing.

### What changed
`scripts/audit-public-claims.ts`, the existing W-2 backing source only. No second W-2 source was added; the pin test enforces exactly one.
- **`ref`** now also cites:
  - `shared/wholesalerRuleReview.ts`;
  - `server/routes-wholesaler-rules.ts` (`checkAssignmentCompliance`, G2-2/#1456);
  - `scripts/migrate.mjs` (the TX seed);
  - `tests/unit/unreviewedStateRuleRenders.test.tsx`;
  - `tests/unit/blastComplianceAck.test.tsx`.
- **`content`** gains one honesty sentence: the state rules are preliminary until a row's `attorney_reviewed_at` is set, and the surface warns and records the operator's acknowledgement rather than certifying the law.

### Checked against code, not the spec
- Each cited file exists. `checkAssignmentCompliance` is exported at `server/routes-wholesaler-rules.ts:150`. The TX rows are seeded in `scripts/migrate.mjs`, including the backfill keyed on `"attorney_reviewed_at" IS NULL`.
- The sentence matches the code:
  - `isAttorneyReviewed` in `shared/wholesalerRuleReview.ts` is the one rule, and only a reviewed `unrestricted` row is silent;
  - `blastComplianceAck.test.tsx` pins Send disabled until the operator acknowledges, with the acknowledgement travelling with the send;
  - `unreviewedStateRuleRenders.test.tsx` pins the banner on an unreviewed row.

### Proof
- `npx tsx scripts/audit-public-claims.ts`: exit 0, **60 verified / 0 unverified / 0 structural failures**, 33 sources. Main gives the same totals, so nothing regressed.
- `wholesaleEarnestMoneyClaimRegistered.test.ts`: 10/10. The claim still verifies against the W-2 source **alone**.
- **Mutations, 2 of 2 red.** Each misspells one newly cited file in the `ref`, and the pin's "every file it cites exists" leg goes red naming it:
  - M1: `blastComplianceAck` → `…AckX`;
  - M2: `wholesalerRuleReview` → `…ReviewX`.

  The file was restored and confirmed with `cmp`.
- The pin's file regex reads `.ts`/`.tsx` only, so the `scripts/migrate.mjs` citation is not existence-checked by it. It was confirmed by hand above.

### Gates
- Full `npm run check`: rc=0 on the finished tree.
- The pre-commit hook ran on the commit.
- The spec also asks for a Tier A audit. That is the desk's to run, not mine.
