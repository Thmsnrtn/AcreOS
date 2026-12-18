## 2026-12-18 — `npm run prove:delta`: a re-composed head's audit carry-over, proven in seconds (throughput item 2; draft PR)

- **Why.** An audit verdict names an exact head. Whenever main moves, a PR that conflicts gets main merged in and a new head, and a seat used to re-prove by hand that the code was unchanged. On 2026-12-17 that cost five by-hand proofs after #1458 and six more after #1455.
- **What.** `scripts/lib/delta-proof.mjs` + CLI `scripts/prove-delta-unchanged.mjs` (`npm run prove:delta -- <audited> <candidate> [--base origin/main]`). It proves:
  - the changed-file sets against each side's merge-base are equal;
  - every non-hand-off file is blob-identical;
  - the hand-off file (`next-moves.md`) is exactly main's copy plus the PR's own edit, compared as line multisets with blank lines ignored and no conflict markers;
  - the delta is not empty.

  It is deliberately conservative: if main touched one of the PR's own files, the proof fails and a reviewer looks.
- **Measured.** It proves today's five real bring-currents with exit 0: #1451, #1452, #1453 and #1456 (onto `0629bd56d`), and #1455 `462392b06` against `0fc90286b`. On a pair whose changes differ, it fails with the differing files named.
- **Tests.** `tests/unit/proveDeltaUnchanged.test.ts`, 17 cases on real git histories. 9/9 mutations red, including set-union instead of multiset, which a shared "- **Gates.**" line exposes.
- **Not done:** wiring it into CI as a check. That comes on the desk's ask.
