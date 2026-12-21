# note_investor (a) — PASS re-walk record (provenance assembly) — 2026-12-16

- **Seat:** desk-side fleet seat, day-fleet-wave successor dispatch 2026-12-16.
- **Board item discharged:** `fable-queue-log.md` — "BOARD 2026-12-16 — OWED (desk-side):
  note_investor (a) PASS re-walk record. PR #1234's body notes 'the (a) PASS re-walk is
  still desk-side' for notes; the desk-side re-walk record the claims pass expected is
  still owed — produce it or retire the remark."
- **Flag source:** `hidden_files/bar-ledger-regrade-2026-12-16.md`, "considered, NO MOVE" —
  "note_investor(a) (PROVEN) — no downgrade, one provenance flag… the desk-side
  note_investor (a) re-walk record the claims pass expected is still owed and should be
  produced or the remark retired."
- **Scope of this record:** provenance / record assembly ONLY, from existing first-hand
  evidence already on disk in this goal's `hidden_files/`. No new staging walk was run,
  no product code was written, and nothing was merged or posted to GitHub by this seat.
- **Determination: EVIDENCE EXISTS — the re-walk was run and passed.** This file is the
  assembled desk-side re-walk record PR #1234's remark pointed at. The
  `note_investor (a)` bar-ledger row stays **PROVEN** (per the board line, this task is
  provenance completeness only and does not re-grade the row; no bar-ledger file was
  edited by this seat).
- **All figures below are staging test/walk data, not production data.**

## The re-walk itself

| Field | Value |
|---|---|
| Verdict | **14/14 PASS** |
| Run id | `walk-notes-2026-11-23-2069ad7f` |
| Date / start | 2026-11-23, 11:42:40 ET |
| Fresh dedicated org | **org 139** (persona slug `walk_notes_20261123_69ad7f`, tag `walk-notes-2026-11-23-2069ad7f`; no sample data; no prior walk's org or data read or mutated) |
| Spec | `tests/journey/specs/notes.ts` (registered in `specs/index.ts`), spec `notes` v1, at main `94c831f3cc5363247726dcc4c2e0703bc80f3805` |
| Harness / route | Repo's own `StagingDriver` + `runWalk` + `renderWalkRecord`/`writeWalkRecord`, bundled with esbuild 0.28.2 and executed in-machine on staging web machine `7815642c33e248` (app `acreos-staging`) via the Fly Machines exec REST endpoint |
| Deployed build proven | Fly Machines API read during the run, before the walk executed: machine `7815642c33e248` state `started`, image `registry.fly.io/acreos-staging:deployment-01M84G79CF1X0NKG6AK260DP2W`, digest `sha256:91ea5464c09c706a15daa7933d5128522400b933909540fdc05d6b9d48845175`, image label **GH_SHA = `94c831f3cc5363247726dcc4c2e0703bc80f3805`**, Fly release version 189. (Staging `/api/version` returned `{"sha":"unknown"}` in that era; attribution rests on the Fly image GH_SHA label read first-hand, as the source record states.) |
| Runner result | Exit code **0**; report `passed: true`, verdict `PASS`; bundle sha256-verified in-machine (`sha_match: True`) |
| Why a re-walk was needed | The 2026-11-22 N1 walk stood at 13/14 — step 14 (`exit-payoff-quote`) failed on defect **N-DEF-1** (payoff interest accrued from origination 2015-03-01 instead of the tape's paid-through date 2026-11-01). PR **#701** cured it in code and landed; this re-walk re-ran the FULL notes journey spec against staging carrying that cure. |

### All 14 steps — PASS

1. `onboard` — fresh note_investor persona org, no sample data — PASS (orgId=139; needsOnboardingBefore=true → After=false)
2. `templates-installed` — note_investor starter set installed — PASS ("Payment Reminder Sequence", draft; settings defaultInterestRate 9.5, gracePeriodDays 10, lateFeePercent 5)
3. `tape-preview` — map and validate, write nothing — PASS (5 rows: 4 valid, 1 rejected — invalid 2020-02-30 origination date; 25 mapped fields; book still 0 after preview)
4. `tape-refuse-partial` — commit refuses a partial import — PASS (400, "nothing is imported partially"; book still 0)
5. `tape-commit` — first-value moment, four notes on the book — PASS (created=4, row 6 excluded, recommit created 0 / appended 4)
6. `carried-book` — imported notes visible with the tape's own numbers — PASS (total=4, integer_cents; note A balanceCents 8425000, rateBps 850, paymentCents 92270, performing)
7. `pipeline` — acquired-notes pipeline, sourcing → on-book, one note — PASS (stages sourcing / bpo_received / diligence / offer_made / funded / on_book; second promote 400; bookTotal=5)
8. `ladder-stages` — delinquency ladder stages earned by due date — PASS (A current/0d, B stage_30/45d, C stage_90_plus/100d)
9. `ladder-default-review` — escalation bundle + operator default-review act — PASS (second attempt 400; ladderShowsReview=true)
10. `workout-npv` — modification vs foreclosure NPV on the 100-day note — PASS (run recorded, listed=1)
11. `yield-read` — four yield measures + amortization on a performing note — PASS (scheduleRows=148)
12. `exit-assignment-paperwork` — assignment paperwork rendered, nothing sent, nothing recorded with a county — PASS (status=generated, listed=1)
13. `pax-get-notes` — Pax reads the walked org's notes with coverage statement + tool receipt — PASS (toolsCalled=["get_notes"]; acquiredNotesRead=5, servicedNotesRead=0; both-books coverage statement, books never merged into one unlabelled total)
14. `exit-payoff-quote` — payoff figure calculated then recorded — **PASS, the N-DEF-1 cure leg** (calculatorTotalCents=8468164; recordedTotalCents=8473164; perDiemCents=1962; quotesListed=1)

### Step 14 cure figures (the point of the re-walk)

Read back GET-only from this run's own org 139 immediately after the run:

- accrualStart `2026-11-01` (the tape's paid-through date; was `2015-03-01` in the failed N1 walk)
- daysAccrued **22** (was 4,285); accruedInterestCents **43,164** (was 8,407,111) — cross-check: 22 × 1,962¢/day = 43,164¢ exactly
- totalPayoffCents **8,468,164** on principal 8,425,000 (was 16,832,111); per-diem 1,962¢ unchanged
- The walk's `calculatorTotalCents=8468164` equals the readback's `totalPayoffCents` exactly; the recorded quote (8,473,164¢) is the calculator figure + the spec's 5,000¢ payoff fee.

**Conclusion in the source record:** "14/14 PASS — the notes journey is green on staging
at GH_SHA 94c831f3, and N-DEF-1 is proven cured on staging."

## Evidence sources — what each proves

1. **`hidden_files/journey-walk-notes-2026-11.md`** — the primary re-walk record itself
   ("Notes journey RE-WALK — payoff cure proof (N-DEF-1) — 2026-11-23"). Proves: the
   full spec was re-run (not just step 14), the run route / org / build / exit code, the
   verbatim runner record with all 14 steps PASS, and the step-14 cure figures with
   their readback. It also appends a separate NOTE-D (d)-ride section — not part of the
   (a) proof and not relied on here.
2. **`hidden_files/promised-scorecard-2026-11.md` §7 addendum (2026-11-23)** — proves the
   grade consequence was taken on this evidence: "note_investor (a) journey proof —
   MOVED: BUILT-UNPROVEN → PROVEN", citing this exact run (run id, org 139, main
   94c831f3, 14/14 PASS, step-14 figures), and restating totals 6/36/77/17 → 7/35/77/17
   of 136. Entry 47 (2026-12-04) still counts (a) PROVEN.
3. **`hidden_files/postmerge-proof-94c831f3-2026-11.md`** — proves the precondition:
   staging actually deployed the build carrying the cure before the re-walk. Deploy to
   Staging run 45201811169 for head 94c831f3 completed/success; Fly Machines API showed
   web + worker on the new deployment image with GH_SHA label 94c831f3; the wave diff
   (8 files, incl. PR #701's `server/services/notePaymentMath.ts` +
   `tests/unit/notePayoffPaidThroughAccrual.test.ts`) carried no migrations, and the
   chained reconcile + census on the new image succeeded. The record explicitly states
   it "discharges the deploy precondition for the Notes payoff RE-WALK".
4. **`hidden_files/audit-pr1193-2026-12.md` (finding 1 / N1) and
   `hidden_files/audit-pr1193-delta-2026-12.md` / `audit-pr1193-delta2-2026-12.md`** —
   independent auditor corroboration, read first-hand by those seats: the desk holds
   this full harness re-walk (14/14 PASS, org 139, main 94c831f3), scorecard §7 moved
   note (a) to PROVEN on it, and the "re-walk Notes" next move in PR #1193's in-repo
   scorecard was therefore already discharged desk-side. These audits also name the one
   remaining gap precisely (see below).
5. **`hidden_files/bar-ledger-regrade-2026-12-16.md`** — proves the current status and
   the exact provenance flag this record discharges: note_investor(a) stays PROVEN, "no
   record contradicts the (a) proof itself", and the owed item was only this desk-side
   re-walk record's production.
6. **`hidden_files/fable-queue-log.md`** — corroborating queue-log entries: the
   2026-12-07 coord sweeps recording "desk holds the re-walk record outside the repo
   (§7: 14/14 PASS at 94c831f3, run walk-notes-2026-11-23-2069ad7f)" and the audit
   outcome carrying the same facts; plus the BOARD 2026-12-16 line that boarded this
   task. Raw runner output was recorded by the source record at
   `~/workspace/scratch/promised-20261122/rewalk-run/run-full.log` (+ `readback.log` in
   the same directory) — scratch paths cited as recorded; this seat did not re-read
   scratch (the hidden_files record above is the durable evidence).

## The one remaining gap — named, not hidden

- **In-repo placement.** As the #1193 audits established first-hand: inside the repo,
  the only notes walk record is the 2026-11-22 FAIL record; no in-repo re-walk record
  exists (the in-repo (a) record at `docs/evidence/2026-11-22/notes-journey-walk.md`
  referenced by scorecard §7 discussions is the earlier walk family, not this 14/14
  re-walk). Placing a copy of this re-walk record into `docs/evidence/` on main is a
  repo act (PR + audit + landing) — **outside this task's scope** (this seat was barred
  from GitHub writes/merges) and is therefore still owed by the desk/main chat if the
  canonical (a) proof form's "record in the repo" element is to be satisfied in-repo.
- That gap does **not** contradict the (a) proof itself and, per the 2026-12-16
  re-grade and the board line, does not move the PROVEN row. With this file, the
  PR #1234 remark "the (a) PASS re-walk is still desk-side" is now answered desk-side:
  the record exists, is assembled here with its full provenance chain, and the only
  outstanding act is the named in-repo placement above.

## Disposition

- Board item: **DONE desk-side** (record produced; remark answered, not retired by
  assertion — the underlying evidence is cited in full above).
- No new walk, no code, no GitHub action, no bar-ledger edit by this seat.
