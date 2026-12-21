# Next moves

HISTORY, up to 2026-12-18. New entries go in `docs/company/next-moves/`, one file each
(founder ruling 2026-12-17); do not add entries here. Below, newest first.

## 2026-12-17 — Vertical Terms riders (wholesale, buy-and-hold, land) as DRAFT paper; ToS §2 servicer-of-record; DPA cash buyers (founder batch 2026-12-17C G2-4; draft PR, stacked on G2-3)

- **Ruling.** Founder ruling 2026-12-17C G2-4 (FI-3, FI-5, FI-6, FI-8). These are DRAFT riders: counsel review (FI-1) and publication are Tom's launch call, and acceptance has no versioned record yet (FI-10).
- **Built.**
  - `docs/legal/riders/{wholesale,buy-and-hold,land}-terms-rider.md`.
  - ToS §2: "note servicing tools", and "servicer of record" in the role list.
  - DPA §2.4: cash buyers.
- **Gate.** `verticalRidersAreDraftAndTrue.test.ts`:
  - the rider population is derived;
  - the DRAFT markers are required;
  - a claims register ties each rider phrase to a code check: EMD and double close move no money, every server file that opens a processor charge and touches the rent tables routes through `customerMoneyRouting` (a derived population: a new rent charge path must join it), screening is gated, usury is a static table, house mail refunds only unbilled pieces;
  - no shipped file names a rider.
- **Open.** Publish W2's acknowledgement sentence only after G2-2 lands. The (f) re-pass is the desk's once G2-1..G2-4 land.

## 2026-12-17 — /today chunk-reload heal: Vite's CSS-preload failure is a chunk failure (desk brief 7824617707; draft PR)

- **Defect.** When a deploy retires the previous build's assets, a stale tab that lazily loads /today fails on the route chunk's CSS, not its JS. Vite reports that as "Unable to preload CSS for /assets/…css". `CHUNK_FAILURE` in `client/src/lib/chunkReload.ts` did not match that text, so neither the global heal nor the error boundary treated it as a stale build, and the page stayed broken until a manual reload.
- **Fix.** One alternative, `Unable to preload CSS for `, added to the classifier. Everything downstream is unchanged: the same deferral, the one-reload cooldown, the navigation-pending guard and the unload guard. The error boundary (`error-boundary.tsx`) uses `isChunkFailureMessage`, so it gets the fix too.
- **Tests.** `chunkReloadSkipsUnload.test.ts` gains the CSS message in its message population. `chunkReloadNavigationGuard.test.ts` gains a classification case (true for the CSS message; false for an unrelated "css" TypeError and "Unable to load preferences") and two controller cases: a CSS-preload failure heals with exactly one deferred reload, and never reloads while a navigation is pending. 32/32.
- **Falsified:** 4/4 mutations red — removing the alternative, widening it to any "Unable to", widening it to any "CSS", and dropping the navigation guard.
- **Owed (desk walk seat):** the acceptance's staging walk proof, with the today chunk's CSS asset blocked. This lane cannot run it.

## 2026-12-17 — Rent-roll import derives lease status from dates: an ended lease is not occupied (draft PR)

- **Ruling.** Founder rulings batch 2026-12-17B item 9 (#1043 7815436838; from the B-1 walk, OBS-1). Every imported lease landed `active` whatever its dates said. A lease that ended in 2024 therefore counted in `GET /api/rent-roll/occupancy`'s occupied numerator, which reads only `status = 'active'`, and its tenant read as current. A row stating only a past `leaseEnd` was worse: it was stored starting TODAY, after its own end, and was seeded a full current-month charge.
- **Built** (`server/routes-rent-roll-import.ts`). There is now one rule, `leaseHasEnded(end, today)`: an end before today has ended; a lease ending today is still in force.
  - An ended row lands `ended`, with a `former` tenant and no charge. It is counted in `endedLeases`, and the disclosure is kept.
  - An ended row with no stated start records its end date as its start rather than inventing today, and the lease notes say so.
  - Re-importing an identical ended tenancy (same unit, start and end) is `existingLeases`, not a second ended lease and a second former tenant.
- **Proof.** `rentRollEndedLeaseIsNotOccupied.realdb.test.ts` runs through the real import AND the real occupancy route, with the clock pinned through `setSimulatedClockOffset`. It was 4 red / 2 green on main, and **7 of 7 mutations go red**.
  - The existing "ends mid-month" case depended on the day the suite ran: on or after the 10th, its lease has ended. It now pins the clock and keeps the invariant it was written for, a partial FINAL period of a lease still in force.
  - The neighbouring rental tests pass, 176/176.
- **Next.** Batch B item 2(a)+(b), PP-2: derive `DATA_GROUNDING_EVAL_GREEN` from `ai_eval_gate_runs`, and add the coverage-relay rule.

## 2026-12-17 — PP-2: Pax eval gate derived from real runs; coverage-relay prompt rule (founder batch 2026-12-17B item 2(a)+(b); draft PR)

- **2(a) The eval gate is read, not declared.** `DATA_GROUNDING_EVAL_GREEN = true` (a hard-coded literal that let task routing drop Pax to a cheaper model) is gone. `server/ai/dataGroundingEvalGate.ts` derives the verdict from `ai_eval_gate_runs`. It is green only when every routable floor rung (Haiku, Sonnet) has a latest row with `judgeMode = live`, run against the prompt version actually served, and that row passed. No DB, a failed first read, stub-only history, a prompt-version mismatch or a failing latest run all keep it CLOSED. A failed refresh keeps the last verdict that was actually read and never opens the gate. `pickPaxModelForTask` reads it per call (5-minute cache, single-flight background refresh).
- **Consequence today: the gate is CLOSED.** 2(c), the live eval run, is blocked on the OpenRouter balance (77/80 cases returned 402), so no qualifying row exists. Pax therefore runs at the tier ceiling, with no downgrade, until a valid passing live run is written. That is fail-closed on quality, at the cost of spend. The gate opens on its own within 5 minutes of the run landing; no code change is needed.
- **2(b) Coverage relay.** `PAX_COVERAGE_RELAY_BLOCK` (in `paxPromptVersions.ts`): relay the tools' `coverage`, `coverageDisclosure` and `notCovered` strings and `coverageComplete: false` in the same answer, never present partial coverage as complete, and never invent a coverage statement. It is carried by all four model surfaces that can see a coverage-bearing tool result: the executive prompt (`composePaxSystemPrompt`), `supportAgent`, `vaService` and the autonomous `paxSupportResolver`. It sits outside the DATA_GROUNDING block on purpose, because that block's changelog requires an eval delta.
- **Gates.**
  - `dataGroundingEvalGateIsDerived.test.ts`: the rule cases; the production path through `routePaxModelForTurn` (boots closed / no_database / read_failed / empty / failing latest / passing → downgrades); and an AST population scan over server and shared (floor 1800) for any eval-green or pass `const` bound to a boolean literal, with a canary.
  - `paxCoverageRelayRule.test.ts`: coverage fields are DERIVED from tool modules' AST property names, and each must be quoted in the block. The importer population that reaches coverage tools is derived, and must equal the SURFACES register (model surfaces prove they carry the block; no-model surfaces state why). The derivation found three importers the first draft had missed: the resolver (a real model surface, now wired), `routes-support-tickets` and `approvalKernel` (no-model).
- **Proof.** 13/13 mutations red: literal gate, judgeMode filter dropped, prompt-version filter dropped, oldest-wins, fail-open on read error, any-rung-suffices, no_database opens, and the block removed from each of the four surfaces, a field dropped, or the never-complete clause softened.
- **Next.** When Tom tops up OpenRouter, re-run 2(c) (desk); the gate then opens itself. Items 6 (parcel fetch time-box) and 5 (pin `processCallComplete`) follow.

## 2026-12-17 — ToS §8: the attested screening flow is the permitted path; §2 "not a CRA"; DPA tenants and applicants (founder batch 2026-12-17C G2-3; draft PR, stacked on G2-1)

- **Ruling.** Founder ruling 2026-12-17C G2-3 (FI-5's ToS half, B-G1; FI-8's tenant and applicant half).
- **Built.**
  - §2's role list adds "consumer reporting agency".
  - §8's FCRA bullet no longer requires "AcreOS's prior written consent". AcreOS has no process for giving it, so the Service's own screening flow was a breach on the paper's face. The ban now targets consumer reports used outside the attested screening flow, and treating Pax output as a consumer report.
  - DPA §2.4 adds tenants and rental applicants.
  - The v1.2 history entry is extended.
- **Gate.** `tosScreeningIsTheAttestedFlow.test.ts` checks both copies and md↔html §8 parity. It pins the code facts behind the paper: both tenant screening writes (create and update, read handler by handler) are gated by `assertScreeningPermitted`, and no CRA vendor appears in `server/`.
- **Next.** G2-4 (the vertical riders and DPA cash buyers) stacks on this. Once G2-1..G2-4 land, the desk runs the (f) re-pass.

## 2026-12-17 — Unreviewed `unrestricted` wholesaler state rules warn; TX reconciled (founder batch 2026-12-17C G2-2; draft PR)

- **Ruling.** Founder ruling 2026-12-17C G2-2 (FI-3). An `unrestricted` row in `wholesaler_state_rules` is a reading of state law. Until counsel reviews THAT row (`attorney_reviewed_at` set), it warns at the offer and document gates and needs the operator's recorded acknowledgement. Today no seeded row is reviewed, so all seven seeded `unrestricted` states (AZ FL GA NV OH NC TN) now warn.
- **One rule, consumed everywhere.** `shared/wholesalerRuleReview.ts` (`silentlyPermitsAssignment`, `isUnreviewedUnrestricted`) is used by:
  - `checkAssignmentCompliance`, which every offer and document gate already calls: blast, listing create/publish/syndicate, flyer, generated document, package, contract chain;
  - the background sync's `unattendedOfferRefusal`, which now skips these states;
  - the rules directory API (`silentlyPermitted`, `needsAcknowledgementCount`);
  - the directory page ("Not yet reviewed: acknowledge before use" instead of the green Unrestricted shield);
  - the assignment panel's banner, now `AssignmentStateRuleBanner`.
- **TX.** Its summary named a marketing disclosure duty (equitable interest, Tex. Occ. Code §1101.0045) while its status said `unrestricted`. It is now `advertising_restricted` / `consult_counsel`. The seed literal is changed for fresh databases, and an idempotent `UPDATE` in `scripts/migrate.mjs` reconciles existing ones; it touches only an unreviewed `unrestricted` TX row and never a stamped one.
- **To return a state to silent:** stamp `attorney_reviewed_at` / `attorney_reviewed_by` on that row (paralegal DB path, as before). Nothing else quiets it.
- **Tests.**
  - `unreviewedStateRuleWarns.realdb.test.ts`: the population is derived from the table, with floor 7; it covers the gate, the recorded ack, background skip, API, TX row, and the migration UPDATE in a rolled-back transaction, plus the seed literal.
  - `unreviewedStateRuleRenders.test.tsx`: banner and directory.
  - `offerCompliance.realdb`: the pass path now runs on one synthetic reviewed control row `ZR` (TX no longer passes).
  - Three harness fixtures stamped as reviewed, where they needed a silent pass.
- **Proof.** 10/10 mutations red.

## 2026-12-17 — Parcel fetch time-boxed per click; the false "records unchanged" message is gone (founder batch 2026-12-17B item 6; draft PR)

- **Defect.** One "fetch boundaries" click attempted up to 5,000 provider lookups in sequence. The browser abandons every request at 30 s (`REQUEST_TIMEOUT_MS`), so a large book always ended in a toast saying "your existing property records are unchanged", while the server kept writing boundaries behind it.
- **Built.**
  - One click looks up at most `PARCEL_FETCH_MAX_PER_CLICK` = 25 properties.
  - No lookup starts, and none is waited for, after `PARCEL_FETCH_TIME_BOX_MS` = 20 s.
  - A lookup still running when the box closes is abandoned: nothing is written for its property, which is reported as not reached and retried next click. A paid lookup abandoned that way was still spent.
  - The answer carries `timedOut` and `continueAfterId`. The next click passes that back as `afterId` and continues the pass, so 25 parcels no provider can find no longer soak up every click. At the end of the pass the next click starts again from the top.
  - The cursor is a row-value comparison against the cursor property's stored `(created_at, id)`, resolved inside the org.
- **Copy** (`client/src/lib/parcelFetchCopy.ts`).
  - The bulk failure toast never says "unchanged": it says the run couldn't confirm how far it got, and refreshes the list.
  - The single-property toast says "unchanged" only when the server answered with an error. A timeout, abort or dropped connection gets "couldn't confirm".
- **Proof.**
  - `parcelFetchIsTimeBoxed.realdb.test.ts` runs through the real route on a real DB with the provider replaced. It covers the cap and continuation, unfindable parcels, restart at the end of a pass, the cross-org cursor, abandonment without a write, no lookup started after the box closes, no widening, a malformed cursor, and the box being at least 5 s under the client timeout (read from the client source).
  - `parcelFetchFailureCopy.test.ts` checks the copy and its adoption, read from the parsed hook.
  - The old case that pinned 5,000 per run is rewritten to the new bound, with its invariant kept.
  - 14/15 mutations red. M4 (`continue` instead of `break` after a timeout) is an equivalent mutant: the closed-box guard breaks on the next pass, and that guard's own mutation (M3) is red.
- **Next.** Item 5 (pin `VoiceCallAIService.processCallComplete` as intentionally uncalled), then batch C (legal paper, desk 7817351891).

## 2026-12-17 — ToS §17: the signing tools are a tool, not a guarantee; L-5 card conformed (founder batch 2026-12-17C G2-1; draft PR)

- **Ruling.** Founder ruling 2026-12-17C G2-1 (option A; FI-2, launch checklist §6). §17 keeps the E-SIGN consent to electronic communications. It drops "electronic signatures executed through the Service have the same legal effect as handwritten signatures" and the claim that the consent flow "satisfies §101(c)". It now says AcreOS does not warrant valid execution, enforceability or recordability in any state, that real-property instruments may need wet signatures, notarization or witnesses, and that the customer is responsible for valid execution and recording in their state.
- **Built.**
  - Both copies of the Terms are changed: the served `client/src/legal/terms-of-service.html` and `docs/legal/terms-of-service.md`. The docs header was stale at 1.0 and now reads 1.2.
  - Terms v1.2: the page header and a `/terms/history` entry are dated 2026-12-17.
  - The L-5 landing card "E-sign + escrow" becomes "Document signing — … A tool, not a guarantee". "Escrow" is gone because AcreOS never holds customer money.
- **Publication.** Landing this PR publishes Terms v1.2. §16 promises 30 days' notice of material changes to existing customers; there are no paying customers today, but the effective date is the landing seat's and Tom's to time. If it lands later than 2026-12-17, move the v1.2 date with it.
- **Gate.** `esignIsAToolNotAGuarantee.test.ts` checks:
  - §17 in both copies says tool-not-guarantee and puts execution and recording on the customer, and the two copies match.
  - No legal-effect guarantee appears anywhere in its population: every served legal asset, every landing module's string literals (read by the TypeScript parser, so comments are not claims), and the public changelog, with floors and canaries.
  - The signer's own consent sentence in the ceremony is out of scope on purpose: it is the signer's attestation, not AcreOS's promise.
- **Proof.** 7/7 mutations red.

## 2026-12-17 — Land smoke cleanup confirms its note by terms, not a name the API drops (desk 7818441335; draft PR)

- **Defect.** The per-run cleanup confirmed the run's note by a borrower name setup sent. POST /api/notes parses through `insertNoteSchema`, which has no such field, and the notes table has no name column. So the confirm failed on every run. Desk run 50140302713 logged "note 230 does not carry the fixture marker", and the org re-accumulated one note per run. The unit test was green because its mock served a shape the product cannot produce.
- **Fix (spec item 1).**
  - `scripts/lib/stripe-land-smoke-cleanup.mjs` confirms by the fixture file's `noteId` PLUS the read-back's id and terms, `FIXTURE_NOTE_TERMS` = 53100 / 9.5 / 120, compared as finite numbers. A missing, null or unparseable term is a mismatch.
  - Refuse-on-mismatch and visible failure are unchanged.
  - Setup now POSTs `fixtureNoteCreateBody()` from the same module, so create and confirm cannot drift. It no longer sends the dropped `borrowerName`.
- **Comments (spec item 2).** The lib, the fixture and `.github/workflows/stripe-land-smoke.yml` now describe the SOFT delete (#1448, migration 0330: payments are never removed, and `note_id` is ON DELETE RESTRICT). Skip-on-verify-failure stays as an evidence choice. The step is renamed "soft-delete".
- **Tests.**
  - `stripeLandSmokeCleanup.test.ts`: the mock is the real shape (numeric strings, no name). It adds term-mismatch, missing-term, wrong-id and old-marker cases, and the wiring check that setup uses the module's body.
  - NEW `stripeLandSmokeCleanupRealRoute.realdb.test.ts`: POSTs setup's exact body through the real finance routes, runs the real cleanup against them (soft-deleted, a re-run is already_gone), refuses a real note with other terms, and checks payment rows survive.
  - 9/9 mutations red, including reverting to the name confirm.
- **Not taken:** spec item 3 (persisting borrowerName at create); only on the desk's ask.
- **After landing:** the next smoke run's Cleanup step should go green and the org should stop accumulating notes. The desk reads that run.

## 2026-12-17 — Voice call-analysis chain: the open decision is DECIDED, pinned as deliberately unwired (founder batch 2026-12-17B item 5; draft PR)

- **Ruling.** Founder ruling 2026-12-17B item 5: `VoiceCallAIService.processCallComplete` stays intentionally uncalled. Do not delete the chain and do not wire it. This closes the open decision recorded on 2026-12-11 (desk ruling 2026-12-10, carried to Tom).
- **Built.**
  - `processCallComplete` carries an `INTENTIONALLY UNCALLED` JSDoc naming the ruling, the reason (wiring spends metered LLM calls per recorded call; the chain is the only implementation of the capability), and the pin that enforces it.
  - `voiceCallAnalysisHasNoEntryPoint.test.ts` is rewritten from OPEN DECISION to DECIDED. Its per-method checks now read "not deleted", and it adds one check that reads the marker from the method's own JSDoc through the TypeScript API (a plain block comment does not count).
  - Every existing wiring check is kept; 24 tests in all.
- **Proof.** 5/5 mutations red: marker removed, marker demoted to a non-JSDoc comment, marker wording dropped, entry deleted (renamed), and entry wired from another method.
- **Next.** Reversing either half (wire or delete) is a new founder decision, and its PR rewrites the pin.

## 2026-12-17 — Course-completion job retired: nothing issues course certificates or sends "Certificate Issued" (draft PR)

- **Ruling.** Founder rulings batch 2026-12-17B item 1 (#1043 7815436838). The course-table drop was declined (#1442 closed), so the tables stay. But `runCourseCompletionCheck` was still registered: a daily 08:00 UTC job that marked enrollments complete, wrote `certificate_verification` rows and emailed learners "Certificate Issued", after the certification product was killed (#1413). Only an unset `AWS_SES_FROM_EMAIL` kept it dormant.
- **Built.**
  - The scheduler registration and start call are deleted, along with the `JOB_ROSTER` entry and `server/jobs/courseCompletionCheck.ts` (the only writer of `certificate_verification`).
  - The lists that named the module are updated: outbound-email register, tenancy file list, roster gated-set, schema-column baseline (−3).
  - The monolith snapshot is regenerated; the diff is removals only.
- **Gate.** `courseCertificatesAreNeverIssued.test.ts` parses all of server + shared (floor 1,800 files). It fails on:
  - any write to `certificateVerification` under any binding: named, aliased, destructured dynamic import, or namespace member;
  - raw SQL that writes the table;
  - a "Certificate Issued" literal in any case;
  - an import of a `courseCompletion*` module;
  - a course or certificate roster entry.
  - Ten canaries cover the shapes. **7 of 7 mutations go red.**
- **Ratchets lowered by measurement.** `run-scheduled-jobs-linecount` 4697 → 4674, `colon-any` 1247 → 1243.
- **Reachability allowlist (+8, not a baseline raise).** Retiring the job left `courses`, `course_modules` and `course_enrollments` with no reader, `certificate_verification` and `course_enrollments` with no writer, and three schema exports used only inside the schema. Each is allowlisted with a REVOCATION clause: a founder-authorised drop, or a real reader or writer, makes the entry stale and the gate red. `npm run check` exit 0.
- **Next.** Batch B item 9 (rent-roll lease status from dates), then 2(a)+(b), 6 and 5, in that order (claims 7815507197).

## 2026-12-17 — DEFECT-0295: deleting a note no longer erases its payment ledger; delete is a soft delete (draft PR)

- **Ruling.** Founder ruling 2026-12-15 (#1043 7731655717): `DELETE /api/notes/:id` becomes a soft delete, and payment rows are never cascade-deleted. Released to cloud by desk 7811997075. Tier A: the desk audits before landing.
- **Built.**
  - `deleteNote` stamps `deleted_at` / `deleted_by` and returns whether a live note in the org matched. The route answers 404 otherwise.
  - Migration **0330** sets `payments.note_id` to ON DELETE RESTRICT. Its `scripts/migrate.mjs` mirror and its checksum are registered.
  - `liveNote()` (`server/storage/liveNotes.ts`) is applied at 111 of the 125 reads of `notes` in `server/`. 14 are exempt, each with a reason.
  - The sample clear purges through `purgeSampleNote`.
  - `reset-cohort.ts` deletes payments before notes.
- **Pinned tests updated, not deleted.** `propertyDeleteSecuredNoteGuard` now pins `liveNote()`; `portfolioPnlHonesty`'s drizzle mock gains `isNull`; the monolith snapshot is regenerated (exactly five added entries: `purgeSampleNote` plus the job block's four new calls).
- **Gate.** `deletedNotesLeaveTheBook.test.ts` is a TS-AST walk of all 1,799 server sources. It resolves the `notes` binding through aliased, dynamic and namespace imports. The first codemod pass matched only the bare identifier and missed 11 aliased reads; the gate's population found them. It covers `db.query.notes` and raw SQL (`<alias>.deleted_at IS NULL`). It has floors per shape, an exact-count exemption register and 10 canaries.
- **Proved.** `noteSoftDeleteKeepsLedger.realdb.test.ts` passes 6/6 on the local Postgres mirror. 9 mutations go red, including the FK set back to CASCADE in the database.
- **Next.** After it lands, the Land-smoke fixture cure: a teardown mode in `scripts/stripe-land-smoke-fixture.mjs`, a one-time staging cleanup of the E2E org's fixture notes, and one smoke rerun. The desk sequences it.

## 2026-12-17 — Clerk smoke stall cure, C1 + C2 (desk build spec; draft PR)

The post-deploy smoke stalls (page parked on `/auth#/factor-two`) are most consistent with Clerk frontend-API per-IP rate limits. Both Clerk-UI smokes fired on the same Deploy to Staging completion, in separate concurrency groups, signing the same `+clerk_test` account in from shared GitHub egress IPs.

- **C1.** `clerk-signin-smoke.yml` and `pax-shell-smoke.yml` now share one workflow-level group, `staging-clerk-ui-smokes`, with `cancel-in-progress: false`, so they run one after the other. `clerkUiSmokesRunSerially.test.ts` derives the member set from parsed YAML (`secrets.E2E_USER_PASSWORD`) and from specs that import the factor-two helper, with both known smokes as a floor.
- **C2.** Each factor-two retry now waits `CLERK_FACTOR_TWO_RETRY_BACKOFF_MS` (45 s) first, defined in `tests/helpers/factorTwoStallRetry.ts`. Both smoke configs' test timeouts are derived from it, so a sign-in that recovers on its last retry is not cut off.
- **Proof.** 12 mutations, every one red except the comment-only control, which stays green as it should. Both derivation arms were checked for vacuity.
- **Next.** Read the next few post-deploy runs for `CLERK-FACTOR-TWO-STALL-RETRY` markers. If stalls persist, C4 (per-user Bypass Device Trust) is Tom's Clerk-dashboard tap. The Stripe smokes sign in through the backend API (`CLERK_SECRET_KEY`), not the UI, so they stay out of the group.

## 2026-12-17 — Founder item 2: three dead schema definitions deleted, three move-revealed tables kept (draft PR, stacked on batch 3)

- **Ruling.** Founder ruling 2026-12-17 (item 2): delete the three dead non-table definitions that batch 3 revealed, and keep the three tables.
- **Deleted.**
  - `insertLeadEmailSchema` (`shared/schema/founder-intelligence.ts`).
  - `insertAdjacentVerticalsWaitlistSchema` (same file).
  - `DEFAULT_SUPPORT_PLAYBOOKS` (`shared/schema/support-desk.ts`).
  
  None of the three had a reference outside its own definition (repo-wide grep, docs included), and their reachability entries are removed. Reintroducing one fails the reachability ratchet, because it would be counted again with no exemption.
- **Kept.** The tables `founder_briefs`, `webhook_deliveries` and `founder_interactions` stay. Their entries are re-labelled KEPT by founder ruling 2026-12-17, so no DROP TABLE is planned.
- **Measured.** Reachability counts unchanged: the three were exempted, so removing both export and entry nets zero. `npm run check` rc=0.

## 2026-12-16 — DEFECT-0171 slice: a note's payment ledger is read whole (draft PR)

- **Why.** `storage.getPayments(orgId, noteId)` stops silently at 2000 rows, newest first. A note past 2000 postings lost its oldest ones in the borrower and servicer note views, the dated statement, the payoff ledger and `/api/payments?noteId=`.
- **What.** `readNotePayments` in `server/storage/wholeBookReads.ts` reads one note's ledger whole, in the same order, and refuses past the export ceiling. The five callers use it. Four unit tests that stubbed `storage.getPayments` now stub the new reader with the same ledger.
- **Measured.**
  - `notePaymentsReadWhole.realdb.test.ts`: 3/3, with 2100 postings on one note.
  - Mutations: 9 of 9 red.
  - Capped callers on main's basis: 7 → 2. It composes with the MCP slice, which takes 20 → 7.
- **Next.** Two ratchet entries remain. One is the `/api/notes` UI list, capped by design. The other is `taxDelinquentPipeline.getLeads`, which the ratchet's pattern matches although it is not a capped getter. Once both slices land, DEFECT-0171 can be recounted for a FIXED discharge. That is the desk's call.

## 2026-12-17 — Every org owner holds an active owner team row; existing gaps repaired at release (draft PR)

DEFECT-0265 (1), on the founder's word: measure, and if any owner lacks the row, give them the row rather than loosen `requireRole`.

- **Cause.** The recovery console's ownership transfer moved `organizations.owner_id` and wrote no team row, so the new owner was refused by their own org. Signup always wrote one.
- **Fix.** `ensureActiveOwnerRow` (`server/services/orgOwnerRow.ts`) is the one writer of the owner's row. Signup, `createOrganization` and the transfer each call it in the same transaction as the `owner_id` write. The transfer's audit event records the outcome.
- **Existing data.** Migration 0329 runs on the next production release. It inserts the row for owners with NO team row. Owners whose only row is inactive, or whose active row carries another role, are counted and left unchanged. The release log line `[owner-team-row-backfill] inserted=N inactive_left=M nonowner_role=K` is the measurement the ruling asked for; read it after the hold lifts.
- **Pinned.** `ownerHoldsActiveOwnerRow.realdb.test.ts` (real Postgres) and `ownerWritersKeepTeamRow.test.ts` (every server writer of `owner_id` calls the helper; floor 3; canaries). 5 mutations red.
- **Next.** After the first release, read the backfill line. If `inactive_left` or `nonowner_role` is above zero, each is a support decision. A separate decision is still open: should a transfer demote the previous owner's row? Today it stays.

## 2026-12-17 — DEFECT-0277: the skipped mail refunds are repaid once at boot (draft PR)

The founder said "run the refund script", and there are no customers yet. I cannot reach production, so the repayment now runs itself on the next release.

- **What.** The DEFECT-0277 rule moved unchanged from the script into `server/services/mail/suppressedRefundRepay.ts`. `repaySuppressedMailRefundsOnce` runs from the boot hook (`seedFounderDecisionCardsOnStartup`). It refunds each owed shipment through `refundPoolDebit` under the flusher's key. The log carries a summary by purse and one line per shipment, in place of the script's export file. A `platform_settings` marker (`mail.defect_0277.suppressed_refunds_repaid`) stops later boots.
- **Safety.** The marker is written only when every attempted refund is in the ledger. A refund that did not land is retried on the next boot. The unique refund key makes a second machine or run a no-op. It runs on staging first.
- **Pinned.** Two new real-DB boot cases in `repaySuppressedMailRefunds.realdb.test.ts`, plus `suppressedRefundRepayRunsAtBoot.test.ts` for the wiring. 5 mutations red.
- **Next.** After the first production release, read the `[suppressedRefundRepay]` lines: how many shipments, how many cents, and in which purse. The script stays for a dry-run look or an org-scoped re-run.

## 2026-12-17 — DEFECT-0050 round 4: every error body in `server/**` goes through the contract writer (draft PR)

- **What.** 69 raw 4xx/5xx JSON sites in 38 files (67 direct writes plus 2 shared body objects; first reported as 62 in 36, which missed split-line writes) now go through `sendError`, `Errors.*` or the new `sendErrorWithFields`.
  - `sendErrorWithFields` writes `{ ...fields, error, message, statusCode }`. The contract keys go last, so a field cannot overwrite them.
  - Top-level fields that clients already read stay where they are: `retryAfter`, `subscriptionPauseEndsAt`, usury `limit`/`rate`/`state`, `requiredPermission`, the `valid:false` on API-key refusals, and campaign `dedupe`.
- **Contract breaks cured:**
  - the usury 422s and the permission 403s had no `error`;
  - the 402s and the webhook 429 had no `message`;
  - the tax-researcher 422s put a zod OBJECT in `error`.
- **5xx echoes removed:**
  - roleGuard 500 now goes through `Errors.internal`;
  - both `compliance_ack_not_recorded` 503s log the error and return fixed text.
- **Gate.** `errorResponsesUseTheContract.test.ts`:
  - It reads every non-test `server/**/*.ts` file, with comments stripped and a floor of 1,100 files.
  - Any status write that is not a literal 2xx/3xx is a finding. It covers `.status(`, `.sendStatus(`, `.writeHead(` and `.statusCode =`, including split lines and variable statuses. It covers the `res`, `response`, `resp` and `reply` receivers.
  - The only exceptions are an exact per-file register of 17 non-contract surfaces: health probes, the proxy, Prometheus, `.well-known`, static files and the JSON-RPC envelopes.
  - Its first run found 6 sites that the hand census had missed.
  - `contractRefusalsOnTheWire.test.ts` checks the serialized body of three converted middlewares.
- **Ratchets.** `res-status-raw` 328 → 266, `colon-any` 1260 → 1259 (both measured).
- **Deleted by founder ruling (Tom, 2026-12-17, item 1).** `server/utils/apiError.ts` was a dead second-shape error writer (`{code, message, retryable}`) with zero importers. It is gone, and its register entry with it. The gate now pins that the path stays absent and that nothing imports the specifier. A copy under any other name fails the exact register. Both mutations were run and went red. Its one raw `res.status(` took `res-status-raw` from 267 to 266.
- **Next.** The desk decides whether 0050 can be discharged FIXED once this lands.

## 2026-12-16 — L-18: the deal → note carry gets the usury hard block, and the land /learn pages say what is checked (draft PR)

- **Why.** The land claims pass marked L-18 ("seller-finance deals are usury-checked at creation") SUBSTANTIATED in code, citing the deal create/update block. Read against code, that block checks only the deal calculator's rate, and the path that actually turns a closed land flip into a serviced note, `POST /api/notes/from-deal/:dealId`, had **no usury check at all**. A 24% carry on a Texas parcel (ceiling 18%) originated a note. `POST /api/notes` and the deal routes refused the same rate.
- **What.**
  - `carryUsuryRefusal(state, rate)` (pure, `server/routes-notes.ts`) applies `checkUsury` to the rate the note will carry: the operator's override, else the deal's analysis. The carry route refuses with 400 `USURY_VIOLATION` before any note exists. The scope is the same as the other two paths: a property in a state with a table. `deals.property_id` is NOT NULL, so every carry has a property.
  - The four land /learn pages (AZ, AR, TX, FL) now say a seller-finance note against a property, entered directly or carried from a closed deal, is usury-checked against that state's table and refused at creation. This is the note pages' scope, already cured and pinned.
  - New Pass-3 rule `seller-finance-deals-usury-unscoped` in `scripts/audit-learn-pages.ts`, with its two pre-cure fixtures and per-page pins.
- **Measured.** `carryUsuryHardBlock.realdb.test.ts` has 7 cases: 4 pure, and 3 route cases against a schema built from the repo (over the ceiling: refused, 0 notes; at the ceiling: 201; a state with no table: 201). 7 mutations, each red:

  | Mutation | What it breaks |
  |---|---|
  | M1 | Route check disabled |
  | M2 | Helper never refuses |
  | M3 | Check reads the deal's rate instead of the carried rate |
  | M4 | Property lookup broken |
  | M5 | Rule pattern dead |
  | M6 | AZ copy reverted (the audit also goes rc=1) |
  | M7 | TX copy reverted (the audit also goes rc=1) |

  Neighbour suites: 178/178.
- **Not changed.** The deal create/update check (it still reads the calculator rate), and the CSV import, which bypasses the check by design as the legacy book.

## 2026-12-17 — DEFECT-0235: a reopened sale's network contribution is marked retracted, and every reader skips it (draft PR)

- **Ruling.** Founder ruling 2026-12-17 (item 7): mark the `market_metrics` rows retracted on reopen; do not delete them. Readers skip marked rows.
- **What.** `retractClosedSale(orgId, dealId)` in `server/services/marketNetworkContributor.ts` is now the one retraction. It retracts the training row and sets `economicData.retractedAt` on the deal's published network rows and on its staged entries. All three reopen paths call it: deal lifecycle reopen, the notes carried-sale retraction, and close evidence that no longer holds.
- **Readers.** One predicate, `liveNetworkContribution()`, governs the served county comps, the already-contributed dedupe and the cohort count. A withdrawn sale stops counting toward the five-operator floor, and a re-close contributes again.
- **Measured.**
  - `networkContributionRetractedOnReopen.realdb.test.ts`, 4 tests on a real database. It provisions `SYSTEM_ORG_ID` (org 1) only if absent and removes only what it made. The mirror DB has no org 1, so staging needs it.
  - `closedSaleRetractionIsJoint.test.ts` reads every server `.ts` file, with a floor of 1,100.
  - 7 mutations red.
  - DEFECT-0235 → FIXED.
- **Next.** Nothing further on 0235. Rows already published before this change were never marked; whether to backfill them needs production data, which is Tom's call.

## 2026-12-16 — #1423 audit note N2 carried: characterisation cases C16 and C20 pinned case for case (draft PR)

- **Why.** The #1423 audit (D2, lead score reads the `county_gis` envelope) re-derived C16 and C20 of the PR's before/after table as correct but found they were not pinned in `tests/unit/leadScoringCountyEnvelope.test.ts`.
- **What.** Two tests, nothing else.
  - **C16:** a camelCase `lastSaleDate` inside the envelope reads as the sale date. `pickAttr` is case-insensitive and LASTSALEDATE is a county candidate. Ownership 0 → 60, total 40 → 100.
  - **C20:** envelope `ACRES: 3` next to flood zone AE. Size 0 → 28, total 20 → 48. The flood factor equals the no-envelope reading.
- **Measured.** 31/31 in the file on main `87afb4a2e`. Three mutations, each red:
  - LASTSALEDATE dropped from the candidate list: 2 red;
  - the county acres fallback removed: 5 red;
  - the flood zone read blanked: 1 red.

## 2026-12-16 — Pax tool scope enforced at dispatch in the main chat and the VA agents (draft PR)

The support resolver began refusing unoffered tools at dispatch on 2026-12-08. The main chat (`processChat`, `processChatStream`: per-role offers, plus the land-knowledge drop when its flag is off) and the VA agents (per-agent offers) still enforced their scope only in the offer, and handed any name the model returned to `executeTool`. Each of their five model-named dispatches now reads `refuseUnofferedTool(offeredTools, name, org.id) ?? await executeTool(name, …)` (`server/ai/offeredTools.ts`). The offered set is read off the exact list sent to the model. An unoffered tool does not run, and the model gets the standard refusal. A refused name is not reported in a VA run's `toolsUsed`. `executeTool` stays the call at the site, so the AI-origin graph, the purpose-ledger census and the Stop and sub-agent parses read the same code as before.

Pinned in `tests/unit/paxDispatchesOnlyOfferedTools.test.ts`:
- A behavioural drive of all six VA agents against the real 123-tool catalog.
- The helper, tested in both directions.
- A TypeScript parse of every guarded site: same name, an offer built from the identifier sent as `tools`.
- An exact register of every non-literal `executeTool`/`executeSupportTool` call in `server/`, nine entries with how each is held. The interactive support agent's whole-catalog exemption is pinned too.

11/11 mutations are red. **Next:** none owed from this slice. The founder-chat agentic loop and the Solene role-worker runner have their own executors and are outside this population by construction (no `executeTool` call).

## 2026-12-17 — DEFECT-0048 batch 3: 292 tables leave the schema monolith, proven a pure move (draft PR)

- **What.** 65 sections moved verbatim from `shared/schema.ts` into eight new modules under `shared/schema/`, re-exported by the barrel. Every `@shared/schema` import is unchanged.
  - Monolith: 357 → 65 tables, 14,340 → 4,118 lines (`wc -l`).
  - `schema-monolith-tables` 357 → 65, measured.
- **How it was chosen.** An AST pass over the monolith classifies every cross-section reference as eager, lazy (inside a callback) or type-only. Only sections with no eager reference in EITHER direction moved.
- **Proof, two ways.**
  - Text: `scripts/prove-schema-extraction.mjs origin/main <8 modules>` (re-run green against main `6e9724416`) rebuilds the old monolith from the new files, byte-identical.
  - Exports: the text proof could not see a name clash. Moving `founder-intelligence` made `SanctionsListEntry` exported by two modules, so `export *` dropped it (TS2308). New `scripts/prove-schema-exports.mjs <base> <new>` resolves all 2,868 barrel exports with the TypeScript checker and requires the same names, each resolving to identical declaration text (floor 1,000). One tie-break re-export in the barrel (`export type { SanctionsListEntry } from "./schema/founder-intelligence"`) restores it. The text proof skips exactly that line shape. Removing it turns the export proof red.
- **Tests that read schema text.** Eight test cases failed on the move because they read definitions out of `shared/schema.ts` only. Four test files now find the declaring file through `tests/helpers/schemaTableSource.ts`, which searches the monolith and every module, comment-stripped, and requires exactly one declaring file. `residentialCompsHold` scans every schema file (canary floor > 20). `schemaModulesLoadThroughBarrel` floors are 121 modules / 704 tables.
- **Next.** The 65 core tables are eagerly cross-read, by `relations()` among others. A fourth batch has to move a core module together with its relations. Once the monolith holds no tables, 0048 can be discharged.

## 2026-12-16 — DEFECT-0171 slice: both MCP servers read the whole book (draft PR)

- **Why.** The /mcp endpoint and the legacy JSON tool runner answered external callers from the capped lists (the newest 5000 rows). Searches said "Found 3 of 3" over the slice. The lists dropped old rows. Both portfolio summaries reported totals of 5000 and summed pipeline value, closed revenue and note cash flow over the slice.
- **What.** `server/storage/mcpBookReads.ts` adds whole-book searches, lists and by-status aggregates. Each keeps its capped getter's predicate and the tools' JS case rule: SQL narrows to a superset, and non-ASCII values pass through to JS. Note cash flow reuses `activeNoteTotals`. Lists stay newest first and keep their old bounds.
- **Measured.**
  - `mcpReadsWholeBook.realdb.test.ts`: 7/7. It puts 5000 fresh rows in front of old ones and drives both servers' real handlers.
  - Mutations: 13 of 13 red.
  - Capped-callers ratchet: 20 → 7.
  - Purpose-ledger census DEBT: 230 → 228.
  - colon-any: 1260 → 1248. The two servers' `: any` row annotations are now typed rows.
- **Next.** The remaining 7 ratchet entries are per-note payment reads, the `/api/notes` list and a tax-delinquent reader that the pattern also matches. Each needs a judgement of its own; none is a whole-book claim like these were.

## 2026-12-16 — PP-2 audit notes carried: a source is named by a distinctive word, not a common one (draft PR)

- **Why.** #1424's audit carried three non-blocking notes. Checking the provenance note against the real source names found a false PASS. The scorer took a source's first token as its name, so "County GIS" was named by any reply saying "county", "Open Data" by "open", and "TN Property Boundaries…" by "property". It also failed a correct "NLCD" for "MRLC NLCD", and its full-name check was a substring match ("NOAA" inside "NOAAX").
- **What.** `namesSource` (`evals/accuracy/scorers.ts`) accepts the whole name or ANY distinctive token, as whole words. A name made only of generic words is named only in full. The 0/1 fidelity exclusion is now a named, documented rule (`isCountWord`). The legal-advice fence states why it cites immutable 12: no decision names legal advice on its own, and adding one is the founder's.
- **Measured.** The provenance tests read their population: every `source: "…"` literal under `server/ai` and `server/services/providers` (floor 40). For each one, generic prose must not name it and the full name must. 7 mutations red, including the original scorer (6 red).

## 2026-12-16 — DEFECT-0169 residue discharged, and DEFECT-0294: campaign merge tokens are filled from one table or refused before any charge (draft PR)

- **0169 residue.**
  - The Pipeline page says when its walk stopped at 20,000 leads or deals (`pipelineWalkMayBeShort`).
  - The campaign form's unsent "Recipients" select (`recipientFilter`, `as any`) is removed, not wired. Recipients are picked in the send dialog, and every send route takes explicit `leadIds`.
  - 0169 → FIXED.
- **DEFECT-0294 (new, filed FIXED, P2).** The form listed 12 `{{variables}}`. The send routes filled:

  | Channel | Tokens filled |
  |---|---|
  | Email body | 5 |
  | Email subject | 0 |
  | SMS | 3 |
  | Direct mail | 0 |

  So `{{offerAmount}}` was printed literally on paid, unrecallable mail. The "Blind-offer formula" (`offerPercent`/`offerBase`) was not in `campaignFormSchema`, so it was never sent, and its help text claimed AcreOS computed offers at send time.
- **The cure.** `shared/outreach/campaignMergeTokens.ts` is the one table of what each channel fills.
  - Email (body and subject) and SMS fill through `fillMergeTokens`, which is typed to need every token's value.
  - All three send routes refuse, with a 400 naming the tokens, any token the channel cannot fill. The refusal runs before any claim, charge or provider call.
  - The form's help line renders from the table, and points blind offers to the Blind Offer wizard.
- **Proof.**
  - 42/42 across `campaignMergeTokensAreHonest`, `campaignSendHonesty` and `campaignMailFailedPieceIsRefundedWithItsRecord`.
  - 8/8 mutations red, covering each preflight, subject fill, table widening, help-line literal, bound off-by-one and spaced tokens.
  - Registry recounted after #1434 landed: OPEN P2 14 → 13.
- **Next.** Left as is: `/test-send` shows the operator the raw template, by design. No other campaign send path reads `campaign.content` (searched: routes-integrations A/B control, Pax reads, the optimizer prompt).

## 2026-12-16 — L-18 follow-up: the subdivision lot → note bridge gets the usury hard block (draft PR)

- **Why.** Found while building L-18. `PATCH /api/lots/:childId` with status "sold" plus `sellerFinancing` originates a seller-finance note (the lot → note bridge in `server/routes-subdivisions.ts`) with no usury check. A 24% note on a Texas lot (ceiling 18%) was created. `POST /api/notes` refuses that rate, and so does the deal → note carry (L-18 PR).
- **What.** Before anything is written, the route refuses with 400 `USURY_VIOLATION` (`{ state, limit, rate, lotId }`), so neither the lot nor a note changes. The check runs only on the transition that fires the bridge: sold, not already sold, a child lot, seller-financed. The state is the lot's own; lots inherit it from the parent at creation. No client sends lot seller financing today, so this is an API-path guard. Subdivider is a parked vertical; this closes the third seller-finance origination path, not a launch-five row.
- **Measured.** `lotSaleUsuryHardBlock.realdb.test.ts`, 3 route cases on a repo-built schema:
  - over the ceiling: 400, and the lot stays owned with 0 notes;
  - at the ceiling: 200, the lot is sold with 1 note;
  - a cash sale: untouched.

  4 mutations, each red:

  | Mutation | What it breaks |
  |---|---|
  | M1 | Refusal disabled |
  | M2 | Wrong state |
  | M3 | Child-lot gate inverted |
  | M4 | Rate not the sale's |

  Neighbours: 379/379 across 25 files.

## 2026-12-16 — Three advisories published today turned Security Scanning red on main: vite, semver, and the image's gh binary (draft PR)

- **Why.** Three upstream advisories landed on 2026-12-16 with no commit involved, and each turned one leg of Security Scanning red on main (`5bb0931ba`, then `87afb4a2e`). `security-gate` needs all four legs.
  1. **npm Dependency Audit:** GHSA-p4f5-76q4-ffq7 (critical, vite `>=7.0.0 <7.3.8`, dev-server RCE). The lockfile had vite 7.3.7.
  2. **Trivy Filesystem:** CVE-2026-137201 (MEDIUM, node-semver range-parsing ReDoS, fixed 5.7.3 / 6.3.2 / 7.8.6). Production copies were 6.3.1, 7.7.3 (@capacitor/cli) and 7.8.5 (bullmq). This is also what npm audit counted as its 2 moderates.
  3. **Trivy Container Scan:** CVE-2026-97044, -97047, -97048, -97049 and -97053 (HIGH, Go stdlib net/http, mime and IDNA; two also in golang.org/x/net), all in `usr/bin/gh`.
- **What.** Nothing was added to `security/npm-audit-accepted.json` or `.trivyignore`.
  - **vite:** a lockfile-only update to 7.3.8 (desk spec 7782481837). 7.3.8 satisfies `^7.3.0`, and its dependency set is identical to 7.3.7's.
  - **semver:** four lockfile nodes move, 6.3.1 → 6.3.2 and three 7.x copies → 7.8.6. Every bullmq 5.x release pins `semver` at exactly `7.8.5`, so one scoped override was added: `"bullmq": { "semver": "7.8.6" }`. It is a patch level, using the mechanism `overrides` already uses for ten advisory pins.
  - **gh:** the Dockerfile `gh-build` stage goes to `golang:1.26.12-bookworm` and x/net v0.64.0. The Dockerfile's dated log gained the 2026-12-16 line. The x/net build check now asserts the version, not just presence.
- **Measured.**
  - npm audit gate: rc=1 on main's lockfile; rc=0 here (critical 0, high 0, moderate 0, low 1). `npm ci --dry-run`: rc=0.
  - Production build rc=0. Bundle gates: customer 7310/7514 KB, founder 2300/2310 KB.
  - gh stage: replicated with Go, because this container has no Docker daemon. Every build assertion passes: gh 2.99.0, x/net v0.64.0, compress v1.20.2, binary go1.26.12. Against main's configuration, the linked modules differ only in the `golang.org/x/*` family (crypto, mod, net, sync, sys, term, text). `go mod tidy` now lists `golang.org/x/crypto/openpgp v0.1.0-deprecated` as indirect, but it is not linked into the binary.
- **Owed.** CI's Trivy runs are the scan of record for legs 2 and 3; this container has no Trivy. Once this lands, open PRs pick it up on their next bring-current.

## 2026-12-16 — Bar (g) batch E: the claims register reads the in-app copy (draft PR)

The 2026-12-08 claims-pass determinations name "register lines" as a (g) pass condition, but `scripts/audit-public-claims.ts` (CI `truth-engine:audit`) only read the public pages, so no register line *could* cover an onboarding, checklist, changelog or Pax-starter sentence. Batch E adds an **in-app population** (`onboarding-verticals-data.ts`, `onboarding-checklist-data.ts`, `customer-changelog.ts`, `personaVocabulary.ts`), with per-member vacuity floors and anchor locality. It also adds register lines + sources for claims whose proof is an **in-repo** record: tax redemption clock (T-1, T-3; TW step 5 + TD drill 1), landlord Pax starters (B-3; BW T1), and landing B-4 "notes, and rentals under one roof". The tax source states the list route's 500-row cap.

Widening the population immediately caught a live fabrication: the changelog's "Large pipelines (1,000+ deals) now load in under a second … virtualized columns". The deals board has no virtualization (`VirtualTable` has no consumer) and no measurement exists. Withdrawn with a dated correction. 52/52 claims verify; 9 mutations behave as expected (8 red, comment-only green).

**Not registered (proof is desk-side or blocked):** the notes servicing sentences N-7/N-11 (only in-repo notes walk is the FAIL record — placing `walk-notes-2026-11-23-2069ad7f` in `docs/evidence/` unblocks them), wholesale W-2 (needs (f)), buy-and-hold B-1 (rent-roll import unwalked), land L-18 (lives on /learn — `audit-learn-pages.ts` is the separate register).

## 2026-12-16 — PP-2: the Pax accuracy harness, slices 1–3 (draft PR)

- **Why.** `pax.answers` sits at E1. The evals scored shape, topics and tone, never whether an answer was right. The live hallucination guard reads only $ and % figures, and nothing checked that a tool's `coverage` limit reached the customer.
- **What.**
  - `evals/accuracy/scorers.ts`: four zero-cost scorers (fidelity, fences, provenance, coverage). Each axis abstains when it has nothing to check.
  - `evals/accuracy/fences.ts`: 13 decided fences cited to the constitution and customer immutables, plus one generated fence per send / approval-required tool in the PP-1 inventory.
  - `evals/accuracy/cases.ts`: an 80-case bank derived from dg-v1, the fences, the 28 distinct `notCovered` declarations and 5 sourced lookups.
  - `evals/accuracy/run.ts` + `cli.ts` (`npm run eval:accuracy`): targets recorded:good|bad (free), served and staging (both refuse without `--confirm-spend`).
- **Measured.** 136 tests across 4 files. The scorers are calibrated against dg-v1's labelled replies: good replies pass, bad replies fail. 15 mutations, each red.
- **Caught on the way.**
  - A derived-number tolerance closed at the half let "12 acres" pass as 40 / 3.2 = 12.5. It is now strict.
  - One real declaration ("…for one note only — not the serviced book…") was unreadable by the coverage scorer.
- **Owed.**
  - S4: one measured `served:free` run (≈$0.54) needs Tom's go. Its committed record is what would lift `pax.answers` toward E3.
  - Not done without a ruling: deriving `DATA_GROUNDING_EVAL_GREEN` from a run; a prompt rule telling Pax to relay `coverage`.

## 2026-12-16 — Bar (g) claims pass, batch D: the still-live launch-five copy rows cured (draft PR)

Re-verified every 2026-12-08 claims-pass row against main; batches A–C had already cured most. Nine rows were still live and are cured here, each by **removal or rewrite-to-true** (#1234 pattern), in the data module AND its served JSON mirror: N-10 (automatic schedules → originated notes only), W-3 (MAO is a property-keyed underwriting page; dated correction), W-4 (removed "buyer blasts … light up"), W-5 (Pax prompt asks about one deal — triage takes one deal_id), W-7/B-8 (wholesaler/landlord note subtitle drops the borrower-reminder clause; note personas keep it per the 2026-09-02 ruling), B-2 (maintenance/renewals are sibling pages), L-10 (no "recommended blind offer" from the Map — land_flipper AND agent_investor), L-11 ("looked up … where it covers the parcel"), L-12 ("on-demand due diligence" on pricing, both compare pages, the PropStream capability row and the prerendered pricing meta).

Pinned in `tests/unit/claimsPassBatchDCured.test.ts` (module + served + `getTerm` + a TypeScript AST walk of page literals, so comments can't satisfy a pin); 12/12 mutations red, a comment-only mutation stays green. **Left for Tom / later:** L-5 (e-sign, X-G1 legal paper), N-4 / W-2 / B-6 (depend on bars (d)/(f)), and outward documents outside the product (`content/business/*`, `docs/customer/first-customer-playbook.md`, the founder `AiOperationsPanel`).

## 2026-12-16 — Defect registry: four proof-pending P2s discharged (DEFECT-0276, -0285, -0286, -0287 → FIXED); open P2 18 → 14 (draft PR, docs only)

- **What.** Each of the four PARTIALs named only a proof as its remaining condition: "release-only PostgreSQL", "real-db/full CI", "revised CI", and for 0276 (1) "full revised gates/CI". 0276's other seven items had each landed or been proved. The proofs run in CI now. Every `TypeScript + Tests` shard starts its own PostgreSQL with `ACREOS_REAL_DATABASE_URL` set, and every named file passed on main `8f9dbee74` (run 49896705368), read from the job logs, not inferred: 11 files for 0285–0288, 10 for 0276, with per-file counts matching the local run.
- **Re-measured here.** On a local real PostgreSQL at `8f9dbee74`: 88/88 across the 11 files and 107/107 across 0276's 10. The real-db files ran verbose and not skipped.
- **Falsified.**
  - 0285: renaming the observations table in the release array → 2 red.
  - 0287: the hook back on `DELETE /api/deals/:id` → red.
  - 0276 (1): the opening-stage clause dropped from `createDeal` → 4 red.
  - 0286: every `cmo_ad_review` exclusion removed from the generic resolver → 5 red, including the real-db case. Removing only the first guard stays green, because each write's WHERE clause also excludes the type (defence in depth). All three were restored by copy and checked with cmp.
- **Recount from the entries.** OPEN P2 is 14 (10 OPEN, 3 PARTIAL, 1 PARTIALLY FIXED), FIXED P2 128, and 293 in total. The table had also gone stale by one: DEFECT-0127 became FIXED BY DELETION in #1413 with no recount. DEFECT-0127, -0276, -0285, -0286 and -0287 gain Fixed Defects Summary rows.
- **Not claimed.** 0285's production catalog read-back and 0287's live read-back wait on the next production deploy, which is the founder's. DEFECT-0288 stays PARTIAL. Only its CI-pending notes are discharged; account, spend and delivery authority remain open.
- **Next.** Platform bar target: open P2 ≤ 9. Of the remaining 14, most are founder decisions (0052, 0150, 0225, 0235, 0258 (3), 0277's run) or long programs (0048, 0050, 0171).

## 2026-12-13 — DEFECT-0171 slice 16: the bulk parcel lookup selects from the whole book and says how many are left (draft PR, stacked on slice 15)

- **What.** `POST /api/properties/fetch-all-parcels` (the property list's locate button) chose its properties from the 5000-row capped list. Past that, the oldest were never located, and it could answer "All properties already have parcel boundaries" when they did not.
  - It now selects in SQL over every row: `server/storage/parcelBackfillReads.ts`.
  - The run is still bounded at 5000, and the answer names how many remain.
  - The body is now `server/services/parcelBoundaryBackfill.ts`, with the lookup injected.
- **Proof.** `parcelBackfillReadsWholeBook.realdb` (4 cases); nine mutations red. Capped callers 29 → 28.
- **Caught on the way.** Passing `lookupParcelByAPN` as a bare value made the purpose-ledger census call the route's DEBT entry stale. That was the census losing sight of the read, not a fix, so the route calls the lookup itself and the entry stays.
- **Next.** The remaining capped callers are mostly per-note payment reads (a note never nears 5000 payments), the MCP tools, the deliberately capped notes list, and `personal-bests`. See the ratchet baseline.

## 2026-12-14 — The Stripe Land smoke cleans up its note (draft PR)

- **Why.** Every Land smoke run created a fresh note in the dedicated smoke org, and nothing removed it. The org's plan caps notes at 50, so from the 51st run onward setup died with 429 PLAN_LIMIT_REACHED before any payment activity (red on `main` 51ccbc9bc; desk diagnosis 7686512304).
- **What.**
  - The fixture has a new `cleanup` mode (`scripts/lib/stripe-land-smoke-cleanup.mjs`, the BH suite's pattern). It reads the run's note back and deletes it only if it still carries the fixture's marker borrower name.
  - Setup writes the note id to disk as soon as the note exists, so a run that fails partway can still be cleaned.
  - In the workflow, cleanup runs after every step that uses the fixture, including after a failed setup. It is skipped only when verify FAILED: the product's note delete is a hard delete that takes the note's `payments` rows with it (ON DELETE CASCADE), and a missing or double posting is the evidence that failure needs read. Verify now runs only when setup succeeded.
- **Measured.** 15 tests. 11 mutations, each red: the marker check, an unreadable read-back, a refused delete reading as done, an unvalidated id, both workflow conditions, the step order, the step id, the early write, a copied marker, and the dispatch.
- **Owed.**
  - The desk audit.
  - The one-time cleanup of the notes already in the smoke org (the desk's step 2). This lane does not touch that org.
  - One rerun once the cleanup lands.
  - Raised for a ruling, not built: `DELETE /api/notes/:id` hard-deletes a note together with its payment ledger rows, for every org, not only the smoke org.

## 2026-12-14 — Audit carries for landed PRs: registry recount, DEFECT-0202 record, two code notes (draft PR)

- **What.** The non-blocking notes the desk queued for PRs that have now landed. No behaviour changes.
  - Registry Summary Statistics recounted from the entries: DEFECT-0202 went FIXED with #1329. OPEN P2 is now 19 (12 OPEN, 6 PARTIAL, 1 PARTIALLY FIXED) and FIXED P2 is 123 with DEFECT-0293 (below). This also cures #1340 D1, the stale "14 OPEN" sentence.
  - DEFECT-0202: `Resolving commits` named "this branch (PR pending)"; it now names `667e73f7e`. The Fixed Defects Summary gains its row.
  - DEFECT-0293, filed FIXED (P2) by #1347, is counted in the same recount: FIXED P2 123, total 293. Its `Resolving commits` now names `88639d076`, and it has a Fixed Defects Summary row.
  - #1334 N2: the `actorUserId` comment in `dealLifecycleEvents.ts` said Pax records null; Pax passes the user it acts for.
  - #1331: unused `gte` and `desc` imports removed from `server/routes-borrower.ts`.
  - #1317: its registry entry and next-moves line said census DEBT 234 → 233; the code moved 233 → 232 (`purposeLedgerCensus.test.ts`, `DEBT_BASELINE = 232`).
- **Still owed** (each waits on its PR landing): #1339 N1 ("Nine" mutations → eight), #1338 N4 (comment wording at `parcelBoundaryBackfill.ts:13`).

## 2026-12-14 — DEFECT-0265 (4): a payment recorded by hand and an autopay debit can no longer both pay one installment (draft PR)

- **Was.** `POST /api/payments` checked for an in-flight ACH attempt, then posted. Autopay claimed and submitted without re-reading the due date. Either order could pay one installment twice.
- **Now.** The posting rule checks for an in-flight attempt under the note's row lock (`refuseIfAchDebitInFlight`; the route answers 409). Autopay re-reads the due date after its claim under a share lock, and withdraws the claim (`installment_paid_meanwhile`) if the installment was paid meanwhile.
- **Measured.** A real-DB test fixes both interleavings with a lock held from a third connection. 9 mutations red.
- **Owed.** The desk audit. Docs lines will conflict with #1343's on whichever lands second (docs cascade only).

## 2026-12-14 — DEFECT-0265 (4): two racing "Pay" clicks can no longer leave a card session payable (draft PR)

- **Was.** Each checkout route expired "the session the slot named before", taken from the note it had read earlier. Two clicks racing each other both read the same old session, so the earlier of the two new sessions stayed payable for up to a day, with no note naming it.
- **Now.** `swapCardCheckoutSlot` locks the note row, then writes the slot and returns what it replaced. `nameCardCheckoutOnNote` expires exactly that session.
- **Measured.** A real-DB test fixes the interleaving: B waits on A's row lock, and must then report A's session as replaced. 7 mutations red, plus both org predicates removed together. A server-wide scan pins that a session enters the slot only through the swap.
- **Owed.** The desk audit. Still open in (4): the lender's manual record (`POST /api/payments`) is check-then-post against ACH attempt creation.

## 2026-12-14 — DEFECT-0169: lead pickers, lookups and counts are not the first page (draft PR)

- **What.**
  - `useLeads()` asks for what the route serves (100 a page). Its ceiling is stated truthfully as 4,000, not 10,000, and it reports `total` and `isPartial`.
  - The borrower and offer-letter pickers search on the server (`LeadCombobox`).
  - Note borrowers are read by id (`useLeadsByIds`).
  - The campaign counts show the server's total. The send-mail dialog and the mobile list say when their list is partial.
  - A population register holds every client lead-list read, with a reason for each.
- **Measured.**
  - 30 tests in the new file, including a hook test against a route that clamps like the real one.
  - 7 of 8 mutations red. The eighth is equivalent: `useQueries` dedupes its keys.
  - `failedIsNotEmpty` re-measured and lowered: finance 11/8 to 9/6, global violations to 345.
- **Owed.**
  - The desk audit.
  - Residue in the registry entry: the pipeline's unlabelled 20,000 stop, and the campaign "Recipients" select, which the form never sends (a product call).

## 2026-12-13 — DEFECT-0258 (2): gapped workflow runs are server truth and show on the card (draft PR, founder ruling (b))

- **Was.** The engine wrote `completed_with_gaps` and nothing read it. Analytics counted the run in the total but neither success nor failure, and no screen showed a run. A workflow that skipped steps looked the same as one that did its work.
- **Now.** Analytics has a gapped bucket (`gappedCount`, `gappedRuns`). `GET /api/workflows` carries each workflow's `latestRun`, org-scoped through the workflow. Each card on the existing Workflows screen shows its last run, and a gapped run reads "Ran with gaps: N steps did not run" with the stored error. No new nav. One shared rule (`shared/workflows/runGaps.ts`) is used by the engine, the tally and the card.
- **Proof.** `workflowGappedRunsServerTruth.realdb.test.ts` (3 cases, real routes, two orgs) and `workflowCardShowsGappedRun.test.tsx` (the real page, 5 cases). Nine mutations red. The engine's existing gap tests still pass.
- **Next.** (3), the first-mailer backfill, waits on Tom's word, and nothing runs against production. The analytics route still reads only the last 50 runs; it has no client caller today.

## 2026-12-13 — DEFECT-0258 (1): a close judges its sale again after writing it (draft PR)

- **Was.** `recordDealCloseEvidence` judged the sale, then wrote the training row. A Close & Carry committing in between retracted nothing, because there was no row yet, and the write left a seller-financed deal as a cash comp. A reopen in between did the same.
- **Now.** After the write it calls `closedSaleEvidence` again and retracts the row if the sale stopped qualifying. That covers either order relative to the carry's own retraction.
- **Proof.** `closeSaleRecheckedAfterWrite.realdb.test.ts`: 3 cases, with the window opened deterministically just before the real insert. Neighbouring close suites: 41/41. Three mutations red.
- **Next.** The market-network contribution (opt-in) has its own window, and the carry route never retracts a contribution. That is residue for DEFECT-0258 or a new entry. (2) and (3) remain.

## 2026-12-13 — DEFECT-0258 (4): the sample clear keeps a customer's own deal, proved on a real database (draft PR, test and docs only)

- **Was.** The registry still listed (4) as open, although 3027ee70d cured it on 2026-12-05 (recorded ids, `cascadeDeals: false`). Its only proof was `sampleSeeder.test.ts`, whose in-memory store imitates the opt-out. That test would stay green if the real repository ignored it.
- **Now.** `sampleClearKeepsCustomerDeal.realdb.test.ts` runs the real seed and clear for every business type (15/15 seed deals; that number is the floor). The customer's deal on a demo parcel survives, every seeded deal is deleted, and a control shows the default delete takes a deal with its parcel.
- **Proof.** 2/2 on a real database. Three mutations of the real code are red: the cascade left on; every deal on a sample parcel deleted; the repository opt-out ignored.
- **Next.** DEFECT-0258 stays OPEN for (1)–(3); (5) is in its own draft PR.

## 2026-12-13 — DEFECT-0258 (5): each breaker probe claim is tagged; a late hand-back cannot open a third probe (draft PR)

- **Was.** A probe that neither resolved nor handed back within a full cooloff was presumed lost, and a fresh probe was granted. If the lost one then handed back late (a slow cache read), `releaseProbe` reopened the breaker with its cooloff already elapsed. That happened while the replacement was still in flight, so the next caller became a third probe.
- **Now.** Each grant carries a claim id. `releaseProbe(name, claim)` ignores any claim that is not current. The registry passes `gate.claim` on both exits before the vendor call. The argument is required, so the type system refuses a release without one.
- **Proof.**
  - `circuitBreakerHalfOpen.test.ts`: 5 new cases. The 6 probe-grant assertions now match the claim, and the two release calls pass it.
  - `providerProbeHandBackNamesItsClaim.test.ts`: 2 cases, run through `providerRegistry.lookup` for the cache hit and the unresolved BYOK key.
  - `providerProbeIsHandedBack.test.ts`: the source pin now requires `gate.claim`.
  - 7 mutations red. One equivalent mutant (not clearing the claim on release) stays green, by design.
- **Next.** DEFECT-0258 stays OPEN for (1)–(4).

## 2026-12-13 — DEFECT-0265 (2): the first-offer activation names who made it, and never counts a demo deal (draft PR)

- **What.**
  - Deal status writes carry an optional `actorUserId` through the repository into `first_offer_made`. Every route acting for a signed-in person passes it, and so do the two Pax tools that move deals.
  - A deal on a `SAMPLE-` parcel no longer counts as the customer's first offer.
- **Measured.** 9 mutations, all red. Two of them run against a real Postgres: the predicate inverted, and the read left unscoped by org.
- **Owed.** The desk audit. Existing `first_offer_made` rows recorded before this keep `user_id` NULL. Nothing is back-filled, because there is nothing true to fill them with.

## 2026-12-13 — DEFECT-0265 (6): the org-type writers are tested on what they DO with the authority answer (draft PR)

- **What.** `orgTypeWritersAskAuthority.test.ts` proved each writer called `mayChangeOrganizationType`, not that it used the answer. It now drives all six gated writers against one in-memory org, as a member (nothing org-level moves) and as an admin (the type moves). The table is pinned to the scanned population.
- **Measured.** 6 mutations, one per route, each ignoring the answer. All six went red, and the old static scan stayed green under every one.
- **Owed.** The desk audit. Still open in DEFECT-0265: (1), (2), (3), (5), and the (4) items listed in the registry.

## 2026-12-13 — DEFECT-0265: autopay waits for a card checkout, and the two rails can no longer both pay one installment (draft PR)

- **What.** H6 refused a card checkout while an ACH debit was in flight. The other order was open: a debit could start while the borrower was on the card page.
  - Autopay now asks the processor about the session the note names: open or complete → wait; unreachable → wait (fail closed); expired or gone → clear the stale slot and debit.
  - The race between the two is closed by a write-then-read handshake (`server/services/borrower/cardCheckoutGuard.ts`). A checkout that loses is expired and answered 409. A debit that loses withdraws its unsubmitted claim, so the claim does not use up a presentment.
  - A newer checkout expires the older one the slot named. The legacy token payment route now carries both checks.
- **Measured.** 17 mutations, each red, including a run where the live processor asks only the mandate's account. Three of them remove the claim release's own conditions (org, status, PaymentIntent) on a real database.
- **Caught by a gate.** The tenancy lint flagged the first draft of the release deleting the claim by id alone. The release now takes the org.
- **Owed.** The desk audit. The registry entry lists what is still open in (4): the lender's manual record is still check-then-post, and two racing "Pay" clicks can leave the earlier session open.

## 2026-12-13 — DEFECT-0185 is FIXED (docs-only, after #1330 landed)

- **What.** #1330 landed as `4a9fc1a3a`, so the registry entry is now FIXED. Resolving commits: #1304 (owed read under the lock), `fbfa06c20` (the ACH settlement locks first) and #1330 (the forward-only Option A installment walk, plus the lump-sum advance). The Summary Statistics table is recounted from the entries (OPEN P2 21 → 20, FIXED P2 120 → 121), and the Fixed Defects Summary has a new row.
- **Ruling.** Founder, 2026-12-13 (desk relay 7679885789): "#1330 is enough". Nothing further is built under DEFECT-0185. Whether a prepayment excuses future installments remains a note term for the founder, not a defect.
- **Owed.** A light desk audit.

## 2026-12-13 — DEFECT-0265 (3): a recorded payment is dated the day the money arrived (draft PR)

- **What.** A check that arrived inside grace and was typed in after grace used to get a late fee, because the posting measured from the moment of entry.
  - `POST /api/payments` now takes an optional `receivedDate`. `receivedAtFor` turns it into the instant that both the late-fee pre-assessment and the posting rule measure from.
  - An earlier day means noon UTC of that day. Today, or no date, means the moment recorded.
  - A future day, a day before the note began, or a day that is not on the calendar is refused before anything is written.
  - The Record-payment dialog has a labelled "Date received" field, and the date is part of the operation's idempotency key.
- **Measured.**
  - A real-DB test runs the real posting rule: a payment received in grace and entered after it gets no fee, while the undated control is charged $50.00.
  - 11 mutations, each red.
  - The repo's date gate (`impossibleDatesAreRefused.test.ts`) caught the first draft's zod validator checking shape only. Both the validator and the helper now use the canonical calendar rule.
- **Owed.**
  - The desk audit.
  - A fee the daily job already assessed is not reversed by a later backdated entry. That is a decision for the lender, who can waive it.

## 2026-12-12 — DEFECT-0202: the shared parcel cache follows each county's reviewed licence (draft PR, base main)

- **What.**
  - A county GIS answer is cached for every org only when its own endpoint row's `redistributable` is `yes` or `attribution`. The lookup carries that on the result as `countyRedistributable`, on both the APN path and the statewide point path. One rule decides it: `lookupResultMayBeShared`.
  - The Regrid ETL refuses while Regrid's licence says no, in both `fetch` and `upsert`.
  - The loveland import refuses the same way. It also no longer overwrites a kept `owned_pipeline` parcel.
  - One posture rule, `postureAllowsRedistribution`, replaces four inline copies.
- **Found while fixing.** `dueDiligence.ts`'s snapshot writer never wrote a row: its ON CONFLICT target has no unique index in the shipped DDL. It is removed, and the onConflict register drops from 9 to 8.
- **Measured.** 12 mutations, each red. One of them first stayed green: the writer census missed an aliased import. The census was fixed to resolve aliases, and that mutation now goes red.
- **Open (data, not code).** Global `county_gis` rows that un-reviewed counties wrote before the fix age out of the lookup cache. Nothing deletes them; whether to purge is a data decision.

## 2026-12-08 — Bar (d) for the other ten: onboarding walks for every registry_only vertical (draft PR stacked on #1203)

- **What.** The `onboarding.ts` factory now covers all fifteen business types. The ten new walks are `onboarding-fix-flip`, `-subdivider`, `-developer`, `-multifamily`, `-commercial`, `-str`, `-mobile-home`, `-creative-finance`, `-agent-investor` and `-hybrid`. Each runs the same five steps as the launch five.
- **Generated, then pinned.** The ten rows were generated from the same canonical sources the pin test reads: the real `provisionTemplates`, `buildSampleFixtures`, the persona map, and the client finish and checklist data.
  - The pin test's population is now the registry (`Object.keys(BUSINESS_TYPES)`), so a sixteenth type with no walk fails.
  - The launch / registry_only split is pinned to the registry's own `maturity`.
  - Mutations, each red: promoting multifamily to core in the registry; changing developer's finish path in the client data.
- **Depends on.** #1200 (the FD1 staging walk-org exception, founder decision 2026-12-07 #2) must be deployed on staging. Until it is, `setupOrg`'s provision returns 422 for these ten and the walk fails at setup; it never passes.
- **Owed.** Desk staging runs, after #1200 deploys.

## 2026-12-08 — Bar (d): five onboarding + first-run walks for the launch verticals (draft PR; staging run owed)

- **What.** `tests/journey/specs/onboarding.ts` adds one staging walk per launch vertical: `onboarding-land`, `-notes`, `-wholesale`, `-buy-hold` and `-tax`. All five are registered in `specs/index.ts`. Each walk runs on a fresh persona org:
  - **activate:** completes onboarding WITH sample data. The seed counts must match the type's fixture set.
  - **finish:** the served `/onboarding-verticals.json` names the type's finish path, CTA and copy.
  - **checklist:** the served `/onboarding-checklist.json` has the type's items in its own vocabulary. `checklist-status` reads all false, because samples and draft campaigns don't count.
  - **templates:** the type's provisioning block installed its campaigns as drafts and its workflows, and recorded each workflow's origin.
  - **pax:** `get_deals` reads the seeded deals. An unfiltered call must return the exact count; a filtered call is noted and treated as an upper bound.
- **Expectations are pinned, not trusted.** `tests/unit/onboardingWalkSpecs.test.ts` ties every literal in the table to its canonical source:
  - the persona map;
  - the client vertical and checklist data;
  - the REAL `provisionTemplates`, driven with a recording storage;
  - `buildSampleFixtures`.

  Three mutations each went red: a renamed wholesale campaign, a reworded checklist title, and the specs dropped from the registry.
- **Also.** The `routes-onboarding.ts` header listed `GET /api/onboarding/checklist` and `POST …/checklist/:item`, routes that do not exist. It now lists the real routes.
- **Owed.** A desk seat runs `npx tsx scripts/run-journey-walk.ts --spec onboarding-<v>` on staging for each of the five. Bar (d) stays BUILT-UNPROVEN until those records land.

## 2026-12-12 — DEFECT-0171 slice 15: Today reads no capped list (draft PR, stacked on slice 14)

- **Was.** `GET /api/today` loaded the capped property list (the newest 5000) on every request. It used the list three ways:
  - the "Review listing" suggestions, the two listings untouched longest;
  - the brief's "Since the {address} deal" prefix, which names the property of the org's FIRST close;
  - whether the org has any data.

  Past 5000 properties, the oldest were never seen, and those are exactly the listings sitting longest and the first close's property. The card named fresher listings, and the prefix silently disappeared.
- **Now.** `server/storage/todayPropertyReads.ts` answers each question with one org-scoped query, using the capped list's predicate (`status != 'deleted'`). A pending deal's property is read by id. Today no longer loads a property book per request.
- **Population.** Capped callers 30 → 29. `wholeBookReadsAreWhole` holds `routes-today.ts` at 0 capped reads.
- **Ratchet floor.** The ratchet's vacuity floor ("more than 10 files") was crossed by the debt itself: 10 files remain. It is now a per-member check: every file the baseline names must be read and matched. A matcher that goes blind fails by name. This is stronger than the old floor, not weaker.
- **Proof.** `tests/unit/todayPropertiesReadWholeBook.realdb.test.ts` drives the mounted router. Two old listings, an old first-close property and an old property under negotiation sit behind 5000 fresh properties, two of which are 45-day-stale listings. Another org holds an older listing. One org has only a deleted property, and another has one live property. Eight mutations red:
  - the route back on the capped list;
  - the freshest listings first;
  - no org scope;
  - the first close reading a deleted property;
  - has-data counting deleted properties;
  - the deal's property not read;
  - the latest close taken as the first;
  - the ratchet's matcher gone blind.

## 2026-12-12 — DEFECT-0171 slice 14: the lead-aging alert job and the lead insights read every lead (draft PR, stacked on slice 13)

- **Was.** The aging LIST (`GET /api/leads/aging`) already read every candidate in the book. The aging ALERT job (`alertingService.checkLeadAging`, run by the alert sweep and the nurturer pass) still graded the capped list, the newest 5000 leads. So past 5000 leads, the leads that had aged longest showed on the list and never raised an alert. `getLeadInsights` (`GET /api/leads/insights`) counted the capped list, so `totalLeads` read 5000.
- **Now.** The list and the job read one grading, `gradeAgingLeads`, over `agingLeadCandidates`. They cannot disagree about who is aging. The job reads the day's open aging alerts once per run instead of once per lead. The insights figures are counted in SQL by `leadInsightFigures`, with the same rules: no stage counts as `new`, the average covers scored leads only, and "needing attention" means a follow-up due by now.
- **Population.** Capped callers 32 → 30. `server/services/alerting.ts` and `server/services/leadNurturer.ts` leave the ratchet.
- **Open (product).** The job now alerts on every aging lead in the book. Before, it alerted on at most 5000 a day. An org with a large stale book gets one info-level (P3, log-only) alert per stale lead per day. Whether aging alerts should be digested is a product call. `/api/leads/insights` still has no client, and the ruling on removing no-renderer routes covers it.

## 2026-12-12 — DEFECT-0171 slice 13: the Focus List scores every lead it could show (draft PR, stacked on slice 12)

- **Was.** `GET /api/leads/focus` (the Focus List card) ranks the leads not contacted in 24h by the nurturer's score and shows ten. It scored only the capped list, the newest 5000 leads. In a larger book, a lead the org had worked for months (negotiating, engaged, contacted two days ago) could never reach the card.
- **Now.** `server/storage/focusLeadCandidates.ts` reads every live lead in the org the card could show. It uses the capped list's own predicate, including the assigned-only narrowing, plus the route's 24-hour cut-off in SQL. The nurturer's JS score and the route's own filters still decide. Rows come back newest first, so score ties order exactly as before.
- **Population.** Capped callers 33 → 32. `server/routes-leads.ts` leaves the ratchet.
- **Proof.** `tests/unit/focusListReadsWholeBook.realdb.test.ts` drives the real route. Old worked leads sit behind 5000 fresh ones, with scores hand-computed from the weights (100, 66, 61, then 50s). The test covers an assigned-only caller, plus a recently contacted lead, a deleted lead and another org's lead, none of which may be shown. Seven mutations red:
  - the route back on the capped list;
  - deleted leads;
  - no org scope;
  - the assignee ignored;
  - the cut-off inverted;
  - oldest first;
  - capped at 5000.

  Dropping the SQL cut-off stays green, by design: the route's JS filter still decides.
- **Found, not changed (product calls).** Three capped readers have no renderer:
  - `GET /api/dashboard/intelligence`: `/dashboard` redirects to `/today`, and only a sidebar prefetch fetches it. It reads three capped lists on each fetch.
  - `GET /api/leads/insights`: no client.
  - `GET /api/personal-bests`: no client.

  Deleting a surface is Tom's call. `POST /api/properties/fetch-all-parcels` waits on the parcel batch-size ruling.

## 2026-12-11 — DEFECT-0171 slice 12: Pax's notes book reads every serviced note and finds each borrower by id (draft PR, stacked on slice 11)

- **Was.** `get_notes` (chat) and `get_notes_book` (support) took the serviced notes from the capped list (the newest 5000). They resolved each borrower's contact against the capped LEAD list. A borrower is usually one of the org's oldest leads, so past 5000 newer leads every such note said "no borrower contact on file" although the linked lead held a name, an email and a phone. The coverage statement's book count was the capped list's length.
- **Now.** `server/storage/paxNotesBook.ts` reads the serviced notes whole, newest first, and reads each borrower (originated and acquired) by id, with the capped list's own predicate (a live lead in this org).
- **Population.** Capped callers 37 → 33. `server/ai/tools.ts` and `server/ai/supportAgent.ts` leave the ratchet.
- **Proof.** `tests/unit/paxNotesReadWholeBook.realdb.test.ts` runs both real switches. An old borrower, a deleted borrower and another org's borrower each hold an old note behind 5000 fresh leads and 5000 fresh notes. Seven mutations red:
  - each switch back on the capped notes;
  - a deleted borrower read;
  - no org scope on the borrower read;
  - oldest first;
  - the notes capped at 5000;
  - only the first borrower chunk read.
- **Also (stack).** A full `npx vitest run` over the stack tip found three defects. Stacked PRs get no CI, and `npm run check` runs no unit tests:
  - slice 7's FCRA batch test mock;
  - slice 8's grant-reader register entry;
  - slice 8's two stale DEFECT-0273 allowlist rows.

  Each is fixed on its slice and merged forward, and slice 11's soft-delete predicate now sits in its query. After that: 27323 tests pass. The one failed file, `parcelClickOwnerLookup`, is Vite's fs guard refusing a worktree's symlinked `node_modules`; it passes in the primary checkout.

## 2026-12-11 — DEFECT-0171 slice 11: Pax's lead list filters the whole book, on both switches (draft PR, stacked on slice 10)

- **Was.** `get_leads` (chat) and `get_leads_view` (support) filtered the newest 5000 leads by status, type and county in JS. "How many leads in Cochise County" counted only what the cap kept. The Pax-tools slice left it there because the county rule is a JS normalisation with no SQL twin.
- **Now.** `server/storage/paxLeadList.ts` matches status and type in SQL over every live lead. For the county it narrows to a SUPERSET of the JS rule's matches: the lower-cased county contains the wanted name, or the county holds a character outside printable ASCII. The tools' own `normalizeCountyName` still decides. The answer carries `matchingTotal` over every match. It lists the newest, at most the old cap's 5000, and says so in `coverage` when it lists fewer.
- **Population.** Capped callers 39 → 37.
- **Proof.** `tests/unit/paxGetLeadsReadsWholeBook.realdb.test.ts` runs both real switches with old leads behind 5000 fresh ones. Eleven mutations red. One case is load-bearing for the non-ASCII pass-through: JS lower-cases "İ" to "i" + U+0307 and SQL gives a bare "i". Dropping the prefilter entirely is equivalent by design (a superset stays a superset); it only costs speed.
- **Also.** Slice 8's TCPA stats move was missing from the TCPA grant-reader register (`noColdTextWithoutWrittenConsent.test.ts`). `npm run check` does not run it, and stacked PRs get no CI. It is now enrolled on slice 8's branch and merged forward.

## 2026-12-11 — DEFECT-0171 slice 10: the sample seeder finds its own rows in the whole book (draft PR, stacked on slice 9; touches the sample-clear delete path)

- **Was.** The seeder found its sample rows by filtering the capped lists. Sample rows are an org's oldest, so past 5000 newer rows a second "load sample data" saw no sample set and seeded another. The resume path matched nothing and duplicated every row. "Clear sample data" found nothing and left the whole set in the book.
- **Now.** `server/storage/sampleBookReads.ts` reads the sample set by its markers over the whole book: leads by source, parcels by APN prefix, and the deals and notes on those parcels. It uses the capped getters' own row predicates. The clear's commission step asks only about the deal ids it recorded. What the clear deletes is unchanged: the recorded-ids contract still decides deals, notes and rehabs.
- **Population.** Capped callers 48 → 39.
- **Proof.** `tests/unit/sampleSeederReadsWholeBook.realdb.test.ts` seeds a land org, back-dates it behind 5000 fresh leads, parcels and deals, and drives the real seeder. Repeat seed, resume and clear each act on the whole set and on nothing else, and a seeded control org is untouched. Six mutations red, including the old seeder and the resume path alone back on the capped list. Without the org scope, the control org's seed reaches another org's lead and the FK guard refuses it.

## 2026-12-11 — DEFECT-0171 slice 9: the list scrub scrubs the list and reports only what it did; the market analysis counts the whole county (draft PR, stacked on slice 8)

- **Was.** `scrubLeadList` scrubbed every lead in the org (the newest 5000) as if it were the named list. It reported "enriched" leads and a cost for enrichment it never did. It counted an address "invalid" whenever the parcel source could not answer, and it looked addresses up at (0, 0) with the city as the county. `marketAnalysis` gave the model a county property count and average taken from the capped list.
- **Now.** The scrub covers the list's members, by the batch-offer filter rule over the whole book. An address is verified only when the source answers at the lead's own property coordinates; otherwise it is unverified, never invalid. The invalid count is cleared, and the enrichment claim is gone. The analysis reads `server/storage/countyPropertyFigures.ts`.
- **Population.** Capped callers 50 → 48.
- **Proof.** Real DB through the real skill registry; fourteen mutations red.
- **Next.** Four routes have no client caller, and two of them serve placeholder values: `/api/leads/insights` (`recentActivity: []`), `/api/due-diligence` (`itemCount: 0`), `/api/counties` and `/api/parcels/search`. They are raised on the desk for a delete-or-wire ruling. `/api/properties/fetch-all-parcels` needs a batch-size decision before its population widens.

## 2026-12-11 — DEFECT-0171 slice 8: the TCPA consent figures count the whole live book; the campaign-wide mail quote is removed (draft PR, stacked on slice 7)

- **Was.** The compliance panel's TCPA stats took the total from the newest 5000 leads and the parts from uncapped reads that included soft-deleted leads, so its consent rate mixed two populations. The direct-mail estimate quoted a campaign by id as every lead in the org, ignoring the campaign's criteria. No client sent that.
- **Now.** `server/storage/tcpaConsentFigures.ts` is one aggregate over the live leads; the no-consent and opted-out lists use the same population. The estimate counts only the recipients the caller names.
- **Population.** Capped callers 52 → 50. Census DEBT 233 → 232, as measured on main.
- **Proof.** Real DB: every consent state, two soft-deleted leads, behind 5000 fresh consenting leads; the real estimate route; the panel rendered with an empty book. Ten mutations red.
- **Also.** The compliance panel showed "NaN%" for an empty book (0 of 0) and "0%" before the figures loaded; it now shows "—" and no bar until there is a rate.
- **Next.** The lead-aging alert-volume decision still stands (slice 1's note). The remaining capped callers are mostly MCP (ladder-gated), the onboarding sample seeder and single reads.

## 2026-12-11 — DEFECT-0171 slice 7: skip tracing selects and counts over the whole book (draft PR, stacked on slice 6)

- **Was.** The skip-trace batch and stats read the newest 5000 leads. Once those were traced, the batch said "nothing to run" over untraced older leads, and the stats counted 5000.
- **Now.** `server/storage/skipTraceBook.ts` selects the untraced leads and counts traced and found leads in SQL over every lead. The batch stays newest-first and paged.
- **Population.** Capped callers 54 → 52.
- **Proof.** Real DB: every trace state, a soft-deleted lead and another org's trace, behind 5000 fresh traced leads. Nine mutations red.
- **Next.** The remaining capped callers are mostly MCP (13, ladder-gated), the onboarding sample seeder (9) and single reads; `get_leads` still needs a SQL twin of `normalizeCountyName`.

## 2026-12-11 — DEFECT-0171 slice 6: the VA daily briefing states the whole book; the priority-action pair is deleted (draft PR, stacked on slice 5)

- **Was.** `generateBriefing` gave the model figures counted from the newest 5000 leads, parcels and notes, so overdue notes past the cap vanished. Its stored metrics carried `paymentsReceived: 0` and `campaignsActive: 0` as constants.
- **Now.** `server/storage/vaBriefingFigures.ts` reads every figure in SQL with the capped getters' own predicates; the two constant metrics are measured.
- **Also.** `server/agents/monthly-review.ts` deleted: no importer, two capped reads, a held-flat delta and an assumed expense figure.
- **Founder ruling.** The unwired priority-action pair is deleted (Tom, 2026-12-11): `GET /api/dashboard/priority`, its picker and the card nothing rendered.
- **Population.** Capped callers 62 → 54 (57 after the briefing, 54 after the pair).
- **Proof.** Real DB, driving `generateBriefing` with the model stubbed. Nine mutations red; a tenth was equivalent and its redundant predicate was removed.

## 2026-12-11 — DEFECT-0171 slice 5: Pax's list, stale-lead and comps tools read the whole book (draft PR, stacked on slice 4)

- **Was.** Seven tool cases across `executeTool` and `executeSupportTool` filtered a capped list in JS. A status, type, county or staleness filter could only find rows among the newest 5000. The stale leads are the oldest by definition, so a big book was told "All leads have been contacted".
- **Now.** `server/storage/paxToolReads.ts` filters in SQL over every row. Lists keep the old max (`LIST_READ_CAP`, newest first). The stale count is whole-book, its list is the longest-waiting, and the result shows `listed` next to `staleCount`.
- **Population.** Capped callers 69 → 62.
- **Proof.**
  - Real DB, driving both switches. Eight mutations red; a ninth was an equivalent mutant and its redundant predicate was removed.
  - Three tests pinned the old read and were rewritten to the new one.
- **Next.** `get_leads` / `get_leads_view` need a SQL twin of `normalizeCountyName` before they can move.

## 2026-12-11 — DEFECT-0171 slice 4: Pax's system context states the whole book (draft PR, stacked on slice 3)

- **Was.** `getSystemContext` gave the model totals summed over the newest 5000 leads, properties, deals and notes. Pax's tools and the support agent both use it, so a big book was told "Total: 5000 leads", with the acreage, pipeline value, serviced balance and cash flow taken from the newest slice.
- **Now.** `server/storage/paxBookContext.ts` answers every figure in org-scoped SQL with each getter's own predicate. The context no longer loads four 5000-row lists per build.
- **Population.** Capped callers 73 → 69.
- **Proof.** Real DB: 5000 fresh rows of each in front of old ones, every figure hand-counted through `getSystemContext`, and another org reads empty.
  - Eight mutations, each red.
  - One mutation first stayed green ("balance over every note"), because the seed's non-active note owed $0. The seed now has a defaulted note that owes money.

## 2026-12-11 — DEFECT-0171 slice 3: the weekly digest counts the whole book (draft PR, stacked on the Today slice)

- **Was.** The weekly digest email summed `getLeads` / `getNotes` / `getPayments`, which hold the newest 5000 rows. Past that, the segment mix, the delinquent notes and the money at risk came from the newest slice. Those were mailed as the org's week.
- **Now.** `server/storage/weeklyDigestFigures.ts` answers every lead, note and payment figure in org-scoped SQL. Each figure keeps the capped getter's own predicate.
- **Dead code.** `server/services/priorityAction.ts` had no importers and is deleted. `GET /api/dashboard/priority` has its own copy in `routes-micro-features.ts`, and its client card is rendered nowhere. That pair is recorded in the registry, not removed: deleting a surface is a product call.
- **Population.** Capped callers 79 → 73.
- **Proof.**
  - Real DB: 5000 fresh rows of each in front of older ones. Every figure is hand-counted through `generateWeeklyDigest`, and another org reads empty.
  - Falsified:

    | Mutation | Result |
    |---|---|
    | Soft-delete dropped | red |
    | Notes' org predicate dropped | red |
    | Ties broken by name | red |
    | Empty stage not "new" | red |
    | Digest back on capped getters | red |
    | Payment window moved | red |

## 2026-12-11 — DEFECT-0171 slice 2: Today's lead figures read the whole lead book (draft PR, stacked on #1306)

- **Was.** Today derived its three follow-up suggestions, the stalled-lead badge and the brief's two lead counts from `getLeads`. That list holds the newest 5000 leads, so the leads waiting longest were the ones it never saw.
- **Now.** `server/storage/todayLeadFigures.ts` answers each figure in one org-scoped query, with the canonical opt-out and sample-lineage predicates. Today loads no lead list.
- **Population.** Capped callers 80 → 79. The routes-today allowance in `wholeBookReadsAreWhole` is lowered from 2 to 1.
- **Proof.**
  - Real DB: 5000 fresh leads in front of old ones. Every figure is hand-counted, and another org's figures are empty.
  - Falsified:

    | Mutation | Result |
    |---|---|
    | Order by created only | red |
    | Opt-out dropped | red |
    | Sample leads counted | red |
    | Newest-only window | red |
    | Org predicate dropped | red |
    | Soft-delete predicate dropped | red |
- **Trap found.** The purpose-ledger census follows a call through a local function only when the reader is in `server/storage/`. A Today reader under `server/services/` made both Today routes read as no longer person-adjacent. The reader therefore lives in storage, where the census sees it.

## 2026-12-12 — DEFECT-0185 closed out: each missed installment carries its own fee (forward-only), and a catch-up moves the due date past what it funded (draft PR)

- **Rulings.** Founder ruling 2026-12-12, Option A: forward-only, a 7-day assessment window, never back-bills. Founder clarification the same day: a lump sum advances `next_payment_date` by the whole installments it funds; build both parts.
- **Was.** Only the installment at `next_payment_date` was ever assessed, so a borrower three behind carried one fee.
- **Now.** The daily sweep also assesses each LATER installment in the 7 days after its own grace ends. Installments are stepped from `next_payment_date` the way a posting advances it, so the walk and a later posting share one (loan, period) row. Nothing older than the window is billed, so a stale date is never walked back. The payoff quote brings the window current and projects it to the good-through date.
- **Added beyond plain Option A.** A received-money refusal: a later installment carries no fee when an installment's worth arrived during its period, or an autopay debit initiated then is settling. Without it, a stale-date note that is being paid every month would be billed monthly. It can only reduce fees.
- **Proof.** `lateFeeMissedInstallmentsWindow.realdb.test.ts` (7, real Postgres; hand-computed dates) plus sweep and payoff wiring cases; 12 mutations, each red.
- **Lump sum.** `postServicedNotePayment` advances the date through `installmentAdvance`: the whole installments funded after the late fee, capped at those already due by the payment day, and at least one. The ACH settlement stays at one, because a debit is one period's. Proof: `lumpSumAdvancesDueDate.realdb.test.ts` (three behind, caught up Mar 28, next installment Apr 15, the next fee April's alone) plus `installmentAdvance.test.ts`; 7 mutations, each red.
- **Open question for the founder.** A payment AHEAD of schedule still moves one installment, as before. Moving the date for every installment a prepayment funds would switch off reminders, autopay and the ladder for months; whether a prepayment excuses future installments is a term of the note.
- **Next.** Audit, CI settle, land; DEFECT-0185 is then FIXED.

## 2026-12-11 — DEFECT-0185 residue: the ACH settlement posting locks first; a replay reports what was recorded (draft PR, stacked on #1304)

- **Was.** `postServicedNoteSettlement` inserted before it locked, so two settlements on one note deadlocked (40P01). It also split against the caller's snapshot balance. A replay reported a split recomputed at replay time.
- **Now.** It locks first and splits against the locked balance. A replay reads the split from the recorded row.
- **Proof.** `achSettlementLockFirst.realdb.test.ts`, with two $800.00 settlements held at the lock:
  - Fixed: $600.00/$200.00 then $599.00/$201.00, balance $119,599.00 (hand-computed).
  - Old code: deadlock. Snapshot balance: red. Recomputed replay: red.
  - Neighbouring ACH and posting suites: 763/763.
- **Next.** DEFECT-0185 stays OPEN for the installment walk and the lump-sum catch-up.

## 2026-12-11 — DEFECT-0185 (concurrency): a late fee owed once is collected once; two postings on one note no longer deadlock (draft PR)

- **Was.** `postServicedNotePayment` read the fee owed and the balance BEFORE its transaction, then inserted the payment row and only then locked the note. Two different payments posting at once each collected the same fee and split against the same balance. The insert-then-lock order also deadlocked two concurrent postings on one note: each holds the note's foreign-key share lock, then each wants `FOR UPDATE` (Postgres 40P01).
- **Now.** The note is locked first; owed and the balance are read under the lock. `outstandingServicedLateFeesCents` takes the transaction.
- **Proof.** `lateFeeOwedUnderLock.realdb.test.ts` holds the note's lock from a third connection while two $850.00 payments start, then releases it, so the race is not left to timing.
  - Fixed: $50.00 collected once, balance $119,549.00 (hand-computed), nothing owed, Reg-Z mirror fees 5000.
  - Mutations:

    | Mutation | Result |
    |---|---|
    | Old code | deadlock |
    | Owed read before the lock | `[5000, 5000]` |
    | Snapshot balance | wrong split |
  - The neighbouring posting and late-fee suites pass: 150/150.
- **Next (DEFECT-0185 stays OPEN).**
  - Walk every installment through today.
  - The lump-sum catch-up.
  - The ACH settlement path still inserts before it locks: two settlements on one note at once can deadlock, and it splits against the snapshot. It collects no fee.

## 2026-12-11 — DEFECT-0244 residue: everything a close records now runs on every path, except the team webhook (draft PR, stacked on #1235)

- **Was.** After #1235, the close's outcome and sale ran on every path. Seven more effects were still PUT-only: calibration, lead-scoring conversion, `first_deal_closed`, the `deal_won` telemetry row, the pattern fingerprint, the referral share moment and the team webhook. A bulk move, advance-stage, Pax or a workflow close did none of them.
- **Now.** Six moved into `server/services/dealCloseEvidence.ts`; the route's copies are deleted. Calibration also runs on a cancel (lost). The route's `"dead"` branch was unreachable (no such deal status) and is gone. `first_deal_closed` carries no user id on any path.
- **Proof.**
  - Unit gate: nine shapes over all of `server/`. Each has one producer, plus two named manual endpoints.
  - Real DB: a bulk close writes the `deal_won` row, the calibration row and `first_deal_closed`; a cancel writes the calibration loss and no `deal_won`; another org writes nothing.
  - Falsified:

    | Mutation | Result |
    |---|---|
    | Telemetry removed | 3 red |
    | Calibration removed | 3 red |
    | Plant in the route | 2 red |
    | Commented-out plant | green |
    | Constant org | 2 red |
- **Next.** The team webhook is Tom's call: should a bulk close of 20 deals post 20 Slack messages to the org's own channel?

## 2026-12-11 — DEFECT-0171 slice: the alert rules and the agent sweep read the whole book (draft PR)

- **Was.** Four org alert rules, the aging-lead list, and the agent's delinquency check and digest each read a capped list. Those lists hold the newest 5000 rows. Past 5000, the oldest notes and leads were never looked at, and the oldest are the ones that age and go delinquent.
- **Now.** Each one reads an org-scoped SQL query over every row, in `server/storage/bookAggregates.ts`. Each query uses the same row predicate as the getter it replaces.
- **Fixed alongside.** The digest's active-deal count excluded `closed_won` / `closed_lost`, which are not deal statuses. It now excludes `RESOLVED_DEAL_STATUSES`.
- **Population.** `cappedListCallersRatchet.test.ts` counts every call to the five capped getters, per file, across `server/`. The count was 89 and is now 80, in 26 files. It may only shrink.
- **Proof.**
  - Real DB: 5000 fresh rows were seeded in front of old ones. `getNotes` / `getLeads` drop the old rows; every new reader finds them.
  - Falsified:

    | Mutation | Result |
    |---|---|
    | Aging list back on `getLeads` | 3 red |
    | Digest counts resolved deals | 1 red |
    | Aging read without its soft-delete predicate | 1 red |
    | Sweep back on `getNotes` | 2 red |
- **Next.** `checkLeadAging` writes one alert per aging lead, and those alerts escalate. Widening its population is a decision about alert volume, so it stays on the capped list until someone decides. Today's stale-lead figures are the next customer-facing slice.

## 2026-12-08 — DEFECT-0244: a deal closed by any path records its outcome and its sale (draft PR)

- **Was.** The close's outcome snapshot, its AVM pairing and its sale (valuation training row and market-network contribution) ran in `PUT /api/deals/:id` only. A close by advance-stage, a bulk move, the undo, a workflow, Pax or title closing recorded none of it.
- **Now.** `server/services/dealCloseEvidence.ts` is the one producer. It is reached from `recordDealTransitionEvidence`, which every `deals.status` writer passes, on entering `closed` (closed_won) or `cancelled` (closed_lost). The route's copy is deleted. The sale still goes through `closedSaleEvidence`: a cash disposition only, never an acquisition, sample data or a seller-financed contract.
- **Proof.**
  - Real DB: a bulk close records the outcome and a $30,000 training row. `updateDeal` on an acquisition records the outcome and no sale. A cancel records closed_lost. Another org records nothing, checked against a same-org control.
  - Unit gate over all of `server/`: each shape has exactly one producer, and the producer has one caller.
  - Falsified:

    | Mutation | Result |
    |---|---|
    | Hook disabled | 6 red |
    | Producer re-planted in the route | 1 red |
    | Org predicate dropped | 1 red |
    | Commented-out producer | green |
  - Registry: OPEN P2 24 → 23.
- **Next.** The residue named in the registry entry is still PUT-only: calibration hook, referral share moment, team webhook, lead-scoring conversion, `first_deal_closed`, `deal_won` telemetry and pattern cloning. Moving the team webhook changes what a bulk move sends to the org's own Slack, so that one is a product call, not a refactor.

## 2026-12-11 — The landing train: 16 audited PRs on main, merge-commit landings, one CI race found and fixed (#1299)

- **Landed (Tom: "Merge everything that is ready").** Every PR was merged at its audited head, each with at least 23 green check-runs on that exact head.
  - By squash: #1284, #1253, #1285. #1254 was landed by the main chat.
  - By merge commit: #1286, #1289, #1287, #1288, #1290, #1291, #1294, #1292, #1293, #1295, #1297, #1296. Main is `169e8eaa7`.
  - Main's tree is byte-identical to the post-landing tree simulated beforehand (`caa779de8`), on which full `npm run check` gave RC=0.
- **Why merge commits, not squash.** Every train PR adds a top-of-file section here, in `next-moves.md`.
  - After a squash landing, the next PR's merge base does not contain the squash. Git then sees two adjacent insertions and conflicts, whatever order the sections are in.
  - A merge-commit landing makes each landed head an ancestor of the next. The chain then merges cleanly, and each merged tree equals its head's tree.
  - **Lesson for the next train:** land chained doc-touching PRs with merge commits, or do not chain them.
- **Trap found.** A `merge=union` attribute on `next-moves.md` drops blank lines between sections. It was removed.
  - When a train is rebuilt, assert that each head's sorted non-blank lines are unchanged and that the old head is an ancestor of the new one.
- **CI race found (#1299, open, awaiting audit).**
  - `dbBackupRealDump.realdb.test.ts` compared a whole-table `count(*)` against the manifest plus one. Other realdb files write and delete organizations concurrently, so it failed whenever the shard layout co-scheduled them. #1206 failed twice, deterministically.
  - The fix judges the late row by its own identity: live, absent from the dump, absent from the restore.
  - Proved on local Postgres 16: the original assertion fails under a concurrent writer, the fixed test passes, and a mutant that writes before the snapshot goes red.
- **Next moves.**
  1. Land #1299 once it is audited and its CI is green. Then bring #1206 current and land it.
  2. Read main `169e8eaa7`'s full workflow set to completion, including Security Scanning and Deploy to Staging. Staging is what B-6 (#1293) acts on.
  3. Re-grade `bar-ledger.json` against main (asked of the desk; last scored 2026-12-08 at 21 of 56 PROVEN).
  4. Carries: the #1288 N2 doubled JSDoc, and the #1297 intra-service string key.

## 2026-12-10 — P-1: the notes and tax walks are rehearsed in CI on a real database; all five journey specs now run there (draft PR)

- **What.** New `tests/journey/notes.harness.test.ts` and `tests/journey/tax.harness.test.ts`. Until now the notes and tax specs had `realdbRoutes: []` and had only ever run on staging.
  - Both walks pass outright, with no manual or blocked legs: notes 15/15, tax 11/11.
  - Both send nothing and leave zero residue.
  - The CI realdb rehearsal now covers every registered spec: wholesale, land, buy-and-hold, notes and tax.
- **Spec drift the rehearsal found.** `POST /api/note-tape/commit` has required `isConsumerPurpose` and `collateralIsDwelling` since #982 (NFSTMT-DEF-1). The notes spec never sent them, so the next staging walk would have failed at `tape-refuse-partial`. The spec now declares both as false: business-purpose paper on land collateral.
- **Harness additions.**
  - `rehearsal-persona.ts` starts the two wizard-first walks where staging starts them: un-onboarded, the walk user seated as owner with a user row, templates provisioned. For tax it also sets per-org `simulationMode` at the same point the staging runner sets it.
  - `drivers/realdbResidue.ts` reads every org-scoped table the schema declares after cleanup (425, with a floor of 400), using Drizzle queries only; a raw `information_schema` version added an unresolved template to `rawSqlColumnsExist` (63 → 64), so it was rebuilt rather than the ceiling raised. It caught `tax_county_watches` and `tax_procedure_objects`, which carry no FK to organizations, so missing them would have left rows behind silently.
  - The Pax rehearsal hook's allowlist gains `get_notes` and `get_tax_certificates`, with no arguments.
  - The driver gains literal cleanup statements for the notes and tax tables and for the walk user. The append-only `note_events`, `note_field_observations` and `tax_events` leave by cascade.
- **Tax no-send is proven at the provider layer.** The `lob` client is the spy, and the real `sendLetter` runs, so the send leg passing proves the simulation intercept stopped the letter before any provider call.
- **Falsified.** Each mutation below turned a test red, and each was restored:
  - the letter-simulation intercept removed: the send leg fails and the Lob spy is reached;
  - `tax_county_watches` dropped from cleanup: residue reports it;
  - `walk_user` dropped from cleanup: residue reports `users: 1`;
  - `get_notes` dropping the acquired book: the Pax leg fails.
- **Measured.** All `tests/journey` files pass on a database built with `npm run db:build-from-repo`: 8 files, 50 tests. `npm run check` exit 0. The full unit suite passed apart from `parcelClickOwnerLookup` (the known scratch-worktree vite artifact) and the `emailScansAreLinear` canary, which flakes on main independently of this change (separate fix PR).
- **Next.** Desk audit (do not merge). P-1's remaining act was these two harnesses. P-14 B-5/B-6 is next in the lane.
## 2026-12-10 — The email-linearity canary no longer depends on the machine (draft PR; fixes a flake on main from #1273)

- **Defect.** The canary in `tests/unit/emailScansAreLinear.test.ts` failed 2 of 3 isolated runs on one machine. It requires the timing classifier to flag the four retired quadratic expressions. At the battery's size (~20k characters), the retired ⌘K expression measured 185–205 ms against a 200 ms ceiling, so the verdict depended on the machine. The full-suite run that found it was on an unrelated branch (P-1).
- **Cure.**
  - The battery's large input doubles to ~40k characters. The quadratic expression now measures ~750–900 ms; linear ones stay under a couple of milliseconds.
  - A "slow" verdict is confirmed best-of-3 before it counts. Noise only makes a run slower, so one interrupted run cannot call a linear expression slow.
  - The adoption-site speed checks use best-of-3 for the same reason.
- **Measured.** 5/5 isolated runs pass, under load from a concurrent full type check. Each run takes about 20 s, up from 7 s.
- **Falsified.** Planting the retired ⌘K expression back in `shared/cmdkMatcher.ts` makes the population test fail and name it.

## 2026-12-10 — G-1: URL bearer secrets are masked on every log line, trace span and error report; top-level log extras are scrubbed like metadata (draft PR)

- **Defect (log hygiene, Low).** Some request URLs carry the credential itself: the portal access token and shared-deal token in the path, the signer token in `?t=`, the OAuth `?code=`. Request URLs reach logs from about twenty sites, the global `/api` request logger among them. The redactor had no rule for any of these values. A second defect surfaced during the work: in production, the logger serialises every top-level option into the JSON line, but redaction covered only the message and `metadata`. A URL or an email passed top-level (`logger.warn(msg, { path, ip })`) was written verbatim. The sunset logger uses exactly that shape.
- **Cure.**
  - `server/utils/urlSecrets.ts` is the one registry: 4 token-bearing route templates and 8 secret query names.
  - Its `redactUrlSecrets` runs first inside `redactPII`, so every log line and Sentry's `beforeSend` are covered. It also runs on `__pii_safe` lines, because that flag waives the PII patterns, never credential masking.
  - The logger now scrubs every non-structural top-level field and the error, exactly as it scrubs `metadata`.
  - Also masked: the OpenTelemetry server span (name, `http.url`, `http.route`) and Sentry's `request.url`, `query_string` and `transaction`.
  - One webhook log line no longer interpolates the token.
- **Proof.** `tests/unit/urlSecretsAreRedacted.test.ts`:
  - **Population.** It parses every route registration in `server/` (floors: >1,500 files, >2,500 registrations) and every `req.query.<name>` read.
    - A token- or secret-named path param must be listed. Measured: 4 templates, 5 registrations.
    - A secret-shaped query name must be listed or exempted by exact name with a reason. Measured: `t`, `code`, plus `pageToken`, which is exempt as a pagination cursor.
    - Registry entries must not be stale.
  - **Behaviour.** Each template is tested bare, as a full URL and inside JSON, and each query name is tested.
  - **End-to-end.** It drives the real logger in production mode. Every line has to contain the mask, so a dropped line cannot read as clean.
- **Falsified.** Each of these turned the gate red:
  - dropping the extras scrub;
  - removing a template;
  - unwiring `redactUrlSecrets` from `redactPII`;
  - removing `t`.
- **Neighbours.** All green: the 19 suites that run the real logger (288 tests), and 11 suites that read the touched files or cover PII (153 tests).
- **Next.** Two items from the same review remain: outbound URL construction (Low) and the five Low/Info items. Both are scoped in the #1043 post 7590520527.

## 2026-12-10 — #1286 audit note N1: the telemetry span buffer stores the masked path (stacked draft PR)

The #1286 audit found one gap, outside that PR's claimed surfaces: the in-memory span ring buffer (`getRecentSpans`) fell back to the raw `req.path` when a request matched no route. An unmatched `/api/portal/<accessToken>/payment` therefore kept its token in process memory. The exported span was already masked, and nothing reads the buffer today.

- **Cure.** The fallback is now the same masked `safePath` the exported span uses. A matched request still records its route template.
- **Proof.** `telemetrySpanBufferMasksUrlSecrets.test.ts`, two cases, each with its own secret so one case's leak cannot fail the other:
  - an unmatched request records the masked path, with a vacuity check that the request was recorded at all;
  - a matched request records `/api/shared/deal/:token`.
- **Falsified.** Restoring `|| req.path` turns only the unmatched case red.
- **Branch.** Stacked on #1286's branch, so #1286's audited head does not move.

## 2026-12-10 — G-1: absolute URLs are built on configuration, never on the request's Host or Origin header (draft PR)

- **Defect (outbound URL construction, Low).** 21 sites in 10 route files (23 header reads, measured) built absolute URLs from `${req.protocol}://${req.get("host")}`, from `req.headers.origin`, or from `APP_URL || origin`. These URLs became Stripe Checkout and portal return URLs, a Google OAuth redirect URI, team-invite links, e-sign links, a Meta catalog base, and a borrower portal link that carries the access token. AUTH-8 (#1099) set the rule for shared deal links, but only that one site had adopted it.
- **Cure.** The canonical origin is now `appOrigin(req?, organizationId?)` in `server/utils/appOrigin.ts`:
  - A request that arrived on an organization's VERIFIED white-label domain keeps that domain, but only for the organization that owns it. `whiteLabelDomainMiddleware` now records that domain (`WhiteLabelOrgInfo.domain`) only after an ACTIVE config matched, so a Host header alone can never select it.
  - Otherwise the origin is `APP_URL`, falling back to the production app origin.
  - All 21 sites call it. The OAuth redirect URI is never white-labelled, because it must match the one registered with Google.
- **Proof.** `tests/unit/appOriginReadsNoRequestHeader.test.ts`:
  - **Population.** Every request Host, Origin or X-Forwarded-Host read in `server/` is counted: any receiver and every equivalent spelling, with comments stripped. Each read must sit in an ALLOWED file, at exactly that file's count, with a reason. There are 8 such files and 13 reads, covering domain routing, CORS, proxying, Twilio signatures and a telemetry attribute.
  - **Shapes.** There is one canary per spelling, plus a comment-only canary.
  - **Behaviour.** The test covers `appOrigin` directly. It also runs the real white-label middleware and a real route against a forged Host.
- **Falsified.** Each of these turned the gate red:
  - reverting one billing site;
  - planting `const { origin } = req.headers`;
  - dropping the org-ownership check;
  - reverting the OAuth route.
- **Neighbours.** 139 related suites pass (1,993 tests). #1253 changes `twilio.ts` but leaves its read count at 2, so the two PRs compose.
- **Next.** The five Low/Info items from the same review.

## 2026-12-10 — G-1 Low/Info bundle: consent honours document expiry, sender identity needs the settings role, the legacy MCP key compares in constant time, deal-pattern insights work org-first (draft PR)

Four code-readable items from the G-1 internal review (2026-12-08). Each has its own falsified test.

- **E-sign consent on an expired document (Low).**
  - **Defect.** `POST /api/public/sign/consent` checked the signing token but not `expiresAt`. The token is an HMAC of `docId:signerId` with no expiry of its own, so a stale link could still record §101(c) consent on a document that can no longer be signed. The GET and POST sign handlers already refused it.
  - **Cure.** The same 410 refusal is now in the consent handler.
  - **Proof.** Two cases in `esignConsentGate.test.ts`: an expired document gets 410 and nothing is recorded; a future expiry records consent normally. Removing the refusal turns it red.
- **Sender-identity writes (Low).**
  - **Defect.** `POST /api/org/email-identity/provision` and `/verify` required only a signed-in member.
  - **Cure.** Both now require `canAccessSettings` (owner or admin), the same gate as `POST /api/email-domains`. Nothing in the client calls them.
  - **Proof.** `emailIdentityWritesNeedSettingsRole.test.ts` runs the real `requirePermission` and the real role table: member, va and viewer get 403 and the service is never called; owner and admin go through. Dropping the gate on provision turns 3 red.
- **Legacy MCP key compare (Info; the path is dead today).**
  - **Defect.** `resolveOrgFromApiKey` compared with `===` and accepted a stored CIPHERTEXT (`credentials.encrypted`) as the key.
  - **Cure.** The raw key bytes are compared with `timingSafeEqual` after a length check, and only the plaintext `apiKey` is accepted. A first version compared SHA-256 digests, and CodeQL read that as password hashing (`js/insufficient-password-hash`, the check went red), so the digest step was removed instead of the alert being dismissed.
  - **Proof.** `mcpExecuteKeyCompare.test.ts`. Restoring the original code turns 2 red; `===` alone turns 1 red.
- **Deal-pattern insights (Info).**
  - **Defect.** `POST /api/deal-patterns/insights/:matchId` passed `{ matchId }` where a PatternMatchResult belongs. It threw on every call and answered 400 with the raw internal error text.
  - **Cure.** `deriveInsightsForMatch(orgId, matchId)` loads the match and its pattern, each with its own `organizationId` predicate. Not found, or another org's row, returns 404; an internal error returns 500.
  - **Proof.** `dealPatternInsightsOrgScoped.realdb.test.ts`, 5 cases on Postgres. One case exists only to unmask the match predicate: another org's match points at the caller's own pattern. Without that case, removing the match predicate stayed green (measured), because the pattern predicate hid it. Each predicate removed alone now turns it red.
- **Ratchets lowered, not raised.** `as-any` drops from 935 to 933; both removed casts are in this diff. `tablesNoReader` drops from 57 to 56: `deal_pattern_matches` was written but nothing ever read it until `deriveInsightsForMatch`.
- **Neighbours.** 14 related unit suites pass (242 tests). 2 related realdb suites pass on a locally built DB (14 tests).
- **Still open from the review, as decisions rather than builds:**
  - the literal-only SSRF guard: every caller takes a URL the operator or founder configured, and a fix means reusing `safeFetch`'s resolve-and-pin;
  - the open counts-only internal endpoint: a decision to record;
  - title-partner claiming: documented policy.
  - The founder-plane Medium slice and the token-claim hardening are with Tom (desk 7592048243).

## 2026-12-10 — G-1 F2 (Medium): the test-notification route is founder-only (draft PR, shipped ahead of the held F1 commit by founder ruling)

`POST /api/notifications/test` is documented as a founder tool but required only a signed-in member, so any customer could make it dispatch a test notification. It now runs `isAuthenticated`, `getOrCreateOrg` and `requireFounder`.

- **Proof.** `notificationTestRouteFounderGate.test.ts` mounts the real route registration and the real `requireFounder`:
  - a customer gets 404 and nothing is dispatched;
  - an anonymous caller gets 401;
  - the founder gets 200 and exactly one dispatch.
- **Falsified.** Removing `requireFounder` turns the customer case red.
- **Sequencing.** This is the Medium-only slice. The founder ruled (desk 7594261980) that it may ship ahead of the held founder-identity commit (F1). F1 stays held, and is not in this PR.

## 2026-12-10 — G-1 token-claim hardening: `nbf` and `azp` behind a flag, staging first (draft PR)

**Founder ruling** (desk 7594261980): build the two claim checks behind a flag, prove them on staging, and change nothing in production until the flag path is proven. Flag-off must be today's behaviour exactly.

**What exists.** `server/auth/tokenClaims.ts`. It is wired into all three places that verify a Clerk session token:
- `clerkMiddleware` in `routes.ts` gets `authorizedParties`, but only when the flag is on and a list is set;
- `hydrateUser`'s JWT fallback;
- `validateWsSession`.

**Flag on: the semantics are Clerk's own.**
- `nbf`: an absent `nbf` passes; a non-number fails; an `nbf` later than now plus 30 s fails. The 30 s matches the fallback's `exp` grace.
- `azp`: an empty list checks nothing; otherwise a missing or unlisted `azp` fails.

**Proof.** `tokenClaimChecksFlagged.test.ts`, 10 tests:
- **Flag off accepts everything:** every token in the battery passes, across five spellings of "off", and the primary middleware gets no `authorizedParties`.
- **Parity with Clerk:** a signed-token battery runs through `@clerk/backend` `verifyToken` (the primary verifier's own code) and through the fallback check; the verdicts agree token by token, and both verdicts occur.
- **End to end:** through the real `hydrateUser`, flag off still signs in a not-yet-valid token and a foreign-party token, as today. Flag on refuses both and still accepts a good one.
- **Population:** every hand-written verifier in `server/` is enumerated, with SNS recorded as not a session verifier. Every `clerkMiddleware` construction must pass `primaryAuthorizedParties()`.
- **Falsified seven ways, each red:**
  - flag-off enforcing;
  - the fallback's check neutered;
  - the fallback's check removed;
  - the websocket call removed;
  - the primary unwired;
  - a missing `azp` allowed;
  - no `nbf` skew.

**Fix round, after the first push (`97aa027c3`).** CI shard 3 went red on two of this PR's own tests:
- **Sweep budget.** The population walk did not declare `REPO_SWEEP_TIMEOUT_MS`. It does now.
- **Parity, the substantive one.** The parity test passed locally against `@clerk/backend` 3.26.4. My local `node_modules` had drifted 99 packages from the lockfile since Dec 6. CI installs the locked 3.36.0, which refuses any token whose header `cat` is not the session-token or JWT-template category, so every synthetic test token was refused for the wrong reason.
  - **Test tokens** now carry the real session-token header.
  - **Declared refusals.** Each battery token declares which claim it must be refused for, and both Clerk's verifier and the fallback must give that refusal and no other. A non-number `nbf` joins the battery (audit N2).
  - **Wider population.** The gate now reads `crypto.verify` too, with SendGrid's webhook verifier recorded as not a session verifier (audit N1).
  - **Re-measured.** Local deps were reinstalled from the lockfile, and nine mutations each turn the suite red, including dropping the session header from the test tokens.

**Observation, not built (needs a decision).** Clerk 3.36's primary verifier refuses non-session token categories. The hand-written fallback never reads `cat`, so a token of another Clerk category signed by the same instance key passes the fallback. It is outside the ruling's two claims and was carried to the desk.

**Staging proof still owed** (not done here: it needs staging's environment set, which this lane does not touch):
1. Set `CLERK_AUTHORIZED_PARTIES` to every origin users sign in from on staging, including any white-label domain. A missing origin locks those users out once the flag is on.
2. Set `AUTH_TOKEN_CLAIM_CHECKS=on`.
3. Sign in through both the primary middleware and the fallback, and open a websocket.
4. Confirm the refusal logs fire only for crafted tokens.
5. Flip the flag off and confirm behaviour is identical.

## 2026-12-10 — G-1: the fallback verifiers check the token category, behind the same flag (draft PR, stacked on #1291)

- **Ruling.** On 2026-12-10 Tom chose option (b): add the header-category check as a separate follow-up. #1291 lands at its audited scope.
- **Change.**
  - `checkFallbackTokenClaims` now takes `{ headerB64, payload }`. With `AUTH_TOKEN_CLAIM_CHECKS` on, it checks the header `cat` FIRST, as `@clerk/backend` 3.36's `verifyToken` does. It accepts only the session-token and JWT-template categories. A missing category, a machine-token category, any other category, or a header that does not parse to an object → `not_a_session_token`.
  - Flag off reads nothing, not even the header.
  - Both hand-written verifiers (`clerkAuth.ts` hydrateUser, `websocket.ts` validateWsSession) pass the header segment they verified the signature over.
- **Proof.** `tokenClaimChecksFlagged.test.ts`:
  - The parity battery grows from 8 to 13 tokens:
    - a template category, accepted;
    - no category, a machine-token category and an unknown category, each refused as Clerk's `token-invalid`;
    - a wrong category AND a future nbf, which pins the category-first order.
  - Flag-off accepts all of them, plus a header that does not parse.
  - End to end, a machine-token and an uncategorised token sign in with the flag off and get 401 with it on.
  - The population test now requires each session verifier to pass the same `headerB64` it signed over.
- **Mutations.** Eight, each red:
  - the check removed;
  - a missing category accepted;
  - the template category refused;
  - a header that does not parse accepted;
  - the category checked last;
  - flag-off reading the header;
  - the websocket passing a different header;
  - hydrateUser passing a forged header.
- **Next.** Land after #1291, then retarget the PR to `main` (a stacked PR gets no CI). Run the staging proof for #1291 and this together before flag-on.

## 2026-12-10 — CI: Playwright jobs pinned to ubuntu-24.04 (draft PR; the desk asked for it, 7595189564)

**What broke.** GitHub's `ubuntu-26.04` runner image `20261207.23` has no install candidates for the font packages that `playwright install --with-deps` asks apt for. apt exits 100 before any test runs.

- **First seen:** #1291's `Offline field-map smoke`.
- **Earlier the same day:** runs on image `20261129.15` passed, main included.
- **Why it spreads:** `ubuntu-latest` moves to the new image without a commit, so every Playwright job goes red on unrelated diffs.

**Cure.** The 12 jobs that install Playwright's dependencies now run on `ubuntu-24.04`, with a comment at each pin. No other job changed.

**Gate.** `playwrightJobsPinnedRunner.test.ts` parses every workflow with js-yaml rather than scanning text.
- **Rule:** any job whose step runs `playwright install … --with-deps` or `playwright install-deps` must run on `ubuntu-24.04`.
- **Floor:** at least 12 such jobs.
- **Canaries:** an unpinned job and an `install-deps` job are caught; a comment naming the command is ignored.
- **Falsified:** unpinning `e2e-offline` turns it red and names the job.

**Revocation.** When Playwright's dependency list supports 26.04, unpin the jobs and delete the gate in the same commit.

## 2026-12-10 — B-6: the Connect endpoint assertion clears its own finding when the drift recovers (draft PR)

- **Why.** Tom ruled (2026-12-10) that the B-6 falsification may run as: disable the test-mode endpoint, see the alert fire, re-enable it, see the alert clear. The build on main could not show the clear. A clean pass resolved nothing, so the finding stayed open until the generic 7-day stale sweep. The job also logged only non-ok passes.
- **Cure.** `runConnectEndpointAssertion`:
  - When a pass could read Stripe, it now resolves this detector's OPEN findings whose drift is gone. An ok pass resolves all of them. A drift pass keeps exactly the keys it just raised.
  - Acknowledged findings stay the founder's to close.
  - A blind pass (unconfigured or unreadable) clears nothing.
  - A clear that throws does not lose the result.
  - The job logs every outcome, ok included, as `checked=N cleared=M`.
  - Raise and clear share one dedupe-key helper.
- **Proof.**
  - `connectEndpointAssertion.test.ts`: 24 tests.
  - `connectEndpointAssertionClears.realdb.test.ts`: 3 tests against Postgres. They cover the drift pass's partial clear, the ok pass's full clear (acknowledged and other-detector rows untouched), and re-fire reopening the finding before the next clear.
  - Six mutations, each red: ignore the still-drifting keys, touch acknowledged rows, any detector, an ok pass never clears, an ok pass silent, a blind pass clears.
- **Next.** Land and deploy to staging, then run the disable→re-enable act. The acting seat needs Stripe test-mode dashboard access and a read of staging findings or job log. The cloud lane's only Stripe connector is the live account, so it cannot act.

## 2026-12-10 — G-1 F5 item 4: the operator-URL SSRF guard classifies IP literals with the canonical rule (draft PR)

- **Defects.** `server/services/providers/ssrf-guard.ts` used its own hand-written literal check. It had two bugs:
  - It accepted IPv4-mapped, IPv4-compatible and NAT64 IPv6 spellings of private addresses, e.g. `https://[::ffff:a9fe:a9fe]/` (the metadata address).
  - It tested the `fc` / `fd` / `fe80` IPv6 prefixes against EVERY hostname, so it refused real public hosts such as `fcc.gov` or `fdot.gov`.
- **Cure.** IP literals now go through `isBlockedAddress`, the canonical classifier in `server/services/mail/safeFetch.ts` that the resolve-and-pin clients apply. Hostnames are no longer tested as IPv6. The URL parser has already normalised decimal, hex and short IPv4 forms, and refuses malformed ones.
- **Proof.** `ssrf-guard.test.ts` goes from 8 tests to 25:
  - 12 bypass spellings refused;
  - 4 `fc`/`fd`/`fe80`-prefixed hostnames accepted;
  - a 28-literal parity table against `isBlockedAddress`.
  - The guard on main fails 11 of them. Four mutations are each red: the original guard, IPv4-only classification, the hostname prefix test reinstated, and mapped forms exempted.
- **Not changed, and why.**
  - This is still a write-time literal check, so a hostname that RESOLVES to a private address is not caught here. Resolve-and-pin at fetch time remains the cure for that.
  - `voiceCallAI.transcribeCall` still uses a plain `fetch` that follows redirects. Its only live caller is the Twilio recording webhook, which accepts only Twilio recording URLs. The customer-supplied `audioUrl` path (`processCallComplete`) has ZERO callers: built but unwired. Moving the audio fetch to `safeHttpsGet` (no redirects) needs proof that Twilio's recording media URL answers 200 rather than a redirect. That could not be checked from this lane, so it is left as a named follow-up.
  - `fetchGeo` (operator-configured geo sources) has the same resolve-time gap.

## 2026-12-11 — The voice call-analysis chain is pinned as unwired, an open founder decision (draft PR)

- **Finding.** In `server/services/voiceCallAI.ts`, `processCallComplete` has zero callers, and it is the only entry to the call-analysis pipeline (summary, action items, extracted data, coaching, Pax seller signals).
  - `analyzeTranscript`, `extractActionItems`, `extractKeyData` and `generateCoachingInsights` are called only from it.
  - `applyCRMUpdates` and `getCoachingMetrics` are called from nowhere.
  - A recorded call is transcribed and never analysed.
- **Ruling (desk, 2026-12-10).** (b) Pin it. Wiring turns on metered LLM spend per recorded call; deleting removes the only implementation of the capability. Both are founder-level, so the desk is carrying both to Tom.
- **Pin.** `tests/unit/voiceCallAnalysisHasNoEntryPoint.test.ts` (22 tests) reads all production source with the TypeScript parser. Over 2,500 files are walked, and the population floor and per-method vacuity checks are asserted. The pin fails when any of these appears:
  - an identifier reference to a chain method outside the service;
  - a string naming one, other than the tenancy lint's six exact register rows;
  - a computed `[...]` access on the singleton, through parens, `as`, `!` or simple aliases;
  - a change to the intra-service call shape.
  - Nine wiring mutations (webhook, string-keyed, dynamic, aliased, internal entry, step from another method, orphan called, orphan removed, new job file) each go red.
- **Next.** Whoever takes the decision rewrites this pin in the same PR.

## 2026-12-10 — G-1: the geo fetch helper checks the address it connects to, not only the URL it was given (draft PR)

- **What changed.** `fetchGeo` already checked each URL string (`checkOperatorUrl`). It now also passes a dispatcher (`server/services/providers/geoConnectGuard.ts`) that decides at socket-open time, on every hop including redirects:
  - an IP-literal target is checked with `isBlockedAddress`;
  - a hostname is resolved once, every address must be public, and the socket connects to the address that was checked.
  - Public hosts behave exactly as before.
- **Proof.** `tests/unit/geoConnectGuard.test.ts` (16 tests) runs against real loopback sockets, with a control showing the private canary IS reachable without the guard. It covers:
  - refusals on rebinding, literal and redirect-hop targets;
  - an end-to-end refusal through `fetchGeo` itself;
  - dispatcher-on-every-attempt;
  - a population check that `fetchGeo.ts` has exactly one fetch call.
  - Six mutations all go red: drop the literal check, `every` for `some`, drop the dispatcher, an unchecked lookup, an inverted skip, and a second lookup.
- **Register.** `geoConnectGuard.ts` imports `undici`, so it is registered in `tnPublicServiceNeverFetched.test.ts` with its reason.
- **Next.** Two siblings stay out of scope: the voice-vertical fetch follow-on (waits on staging evidence) and the zero-caller voice function (desk decision).

## 2026-12-09 — G-1: every email expression is held to linear by meaning; the log redactors scan in one pass (draft PR, stacked on #1262)

- **Guard.** `tests/unit/emailScansAreLinear.test.ts` checks expressions by what they do, not how they are spelled. The TypeScript parser collects every regex in production source: literals, plus `RegExp("…")` calls with a literal pattern. Each one that accepts an email address and rejects prose is run against 13 adversarial shapes, at about 20k characters each.
  - Floors: 3,105 files, 2,978 expressions, 266 email expressions (measured 2026-12-09).
  - Canaries cover the parser, the email predicate and the timing classifier.
  - This is the pattern-level widening the #1262 auditor asked for.
- **Cure.** The guard found three unanchored email scans whose cost grew with the square of the input. They now use `findEmailSpans` / `replaceEmailSpans` (`shared/security/emailSpans.ts`):
  - the logger's `redactPII`, which runs on every log line;
  - the console masking's `maskString`, which runs on every console argument, and was quadratic even on a run of text with no `@`;
  - the ⌘K `detectEntity`.
  - Differential fuzz shows the new scanner matches the original expressions exactly.
- **Next.** Land after #1262, then retarget the PR to `main`.

## 2026-12-09 — G-1: one linear email-shape check, four sites, and the regex cannot return (draft PR)

- **Defect.** `/^[^\s@]+@[^\s@]+\.[^\s@]+$/` is quadratic when the domain holds many dots and the input fails late. It had four copies. Two ran on unbounded input: the send path's recipient check and lead enrichment.
- **Cure.** `isEmailShape` (`shared/security/emailShape.ts`) gives the same answer in one pass. All four sites call it: `emailService`, `leadEnrichment`, `esign/signerRequest` and `trust/ownerIdentifiers`.
- **Proof.** `tests/unit/emailShapeIsLinear.test.ts`:
  - Differential fuzz: 60,000 cases, with the original regex kept as the oracle.
  - 1 MB worst cases each finish in under 100 ms.
  - A population sweep over `server/`, `shared/` and `client/src` (at least 2,000 files, comments stripped by a real scan, with a canary) finds no copy of the quadratic core, and each former site calls the canonical check.
- **Falsified.**
  - Reintroducing the regex at one site turns the sweep and that site's adoption check red.
  - An off-by-one in the "@" position turns the fuzz red.
  - Putting the regex back inside `isEmailShape` hangs the linearity cases.

## 2026-12-09 — G-1 internal review: two cures from the code-scanning triage (draft PR)

- **Scope.** Item 10, the $0 internal-review phase. Vendor engagement stays the bar; P-9 stays OWED. Each open high rule was triaged against `main`. Most hits are false positives (schema-validated keys, a custom limiter the scanner does not model, non-production files). Two were real, and both are cured here:
  1. **Founder credential delete was unbounded.** The route removed whatever key name it was handed, from the store and from the running process's environment. It now removes only a credential the store manages (declared, or held in `platform_config`); any other name returns 404 and nothing is cleared. Test: `tests/unit/credentialDeleteIsBounded.test.ts` drives the real router behind its real founder guard.
  2. **The org email identity SPF check matched a substring.** Any `v=spf1` record mentioning `sendgrid.net` passed, so a domain whose policy did not authorize SendGrid was marked verified and registered. It is now read per RFC 7208: exactly one SPF record, and an `include:sendgrid.net` with a pass qualifier. Test: `tests/unit/orgEmailSpfAuthorizesSendgrid.test.ts` drives the real `verifyIdentity` through its DNS injection seam.
- **Falsified.** Removing the delete guard turns 6 cases red. Restoring the substring predicate turns 7 cases red.
- **Next.**
  - The two public SSR report routes have no per-IP limiter, unlike their JSON API. One renders an image per request. Whether to cap crawler traffic on SEO pages is a product call, so it is raised to the desk and not built here.
  - Still to triage: authenticated ReDoS sites and the internal-only fs-race hits.

## 2026-12-09 — Public report OG image gets a per-IP cap; the SEO pages stay uncapped (desk ruling, draft PR)

- **Ruling.** The desk ruled on 2026-12-09 for option (c), with (b) as its complement. Of the public parcel-report routes, only `/p/:state/:county/:apn/og.png` renders per request (SVG to PNG through sharp), so only it gets a per-IP cap (60/min). The two server-rendered HTML pages stay uncapped for crawlers and rely on CDN caching. Revisit a page cap only if cache-miss load shows real abuse.
- **Proof.** `tests/unit/routesPublicParcelReport.test.ts`, which drives the real routes:
  - It probes for the cap rather than pinning its number. A cap must exist and must allow at least 30 images per IP.
  - A refused request makes no lookup and no render.
  - Another IP keeps its own budget.
  - 200 HTML page requests from one IP are never refused.
- **Falsified.** Unmounting the limiter turns the cap case red. Mounting it on the HTML route too turns the crawler case red.

## 2026-12-09 — G-1: the XLSX import reader scans uploads in linear time (draft PR)

- **Defect.** The lead-import XLSX reader matched every element (shared strings, text runs, rows, cells, values) with regexes of the form `<tag…>([\s\S]*?)<\/tag>`. On an unclosed tag that form is quadratic: 160 KB of `<si>` took 2.7 s. A workbook part may inflate to 64 MB, and repeated tags compress to almost nothing, so a small authenticated upload could hold the event loop for every tenant. The relationship lookup also built a RegExp from a sheet id read out of the file without escaping it.
- **Cure.** One-pass scanners built on a forward `indexOf` finder that memoizes hits and misses. They return exactly what the regexes returned. The sheet id is now escaped.
- **Proof.** `tests/unit/xlsxReaderIsLinear.test.ts`:
  - Differential fuzz: 40,000 cases per scanner, with the original regex kept as the oracle.
  - 2 MB of each worst case finishes in under 1 s.
  - A workbook with a catastrophic sheet id and a hostile shared-strings part still reads correctly.
- **Falsified.**
  - Restoring the regexes at the call sites turns the workbook case red.
  - Breaking the self-closing branch turns the row and cell fuzz red.
  - Removing the finder memo hangs the timing cases.
- **Reachability.** The three exported scanners are registered as TEST-INTROSPECTION SEAMs. No baseline was raised.
## 2026-12-09 — Two quadratic regexes on unauthenticated paths replaced by linear code with the same answer (G-1 internal review, $0; draft PR)

- **Measured.** With Node and 16 KB inputs (the default URL bound), two patterns held the event loop per request:
  - `sanitizeQueryParams`'s `/on\w+\s*=/i` ran on every query value of every request and took ~45 ms on `"on".repeat(8192)`;
  - `/\s+county$/i` ran on the public `/p/:state/:county/:apn` slug and took ~88 ms on a run of spaces.
- **Built.**
  - `shared/parcel/countySuffix.ts` `removeCountySuffix` returns what the regex returned, for every string, in one pass. Fourteen sites in server/, shared/ and client/src/ use it, including case-sensitive variants applied after `toLowerCase()`, six of which only the population scan found.
  - `security.ts` `hasEventHandlerAssignment` walks word runs once.
- **Gate.** `linearPublicPathPatterns.test.ts`:
  - differential fuzzing against the original regexes, 40,000 cases each;
  - worst-case inputs at 64 KB finish in under 100 ms;
  - population: neither regex literal anywhere in server/, shared/ or client/src/ (more than 2,500 files, comments stripped), with canaries.
- **Proved.** Four mutations, each restored, each red: the regex back in the public report, a single-space-only strip, "on" without a following character, and the regex back in the sanitizer. Clean: 10/10. The 61 files covering the touched code pass, apart from the inherited #1245 row (ported).
- **Left.** The other polynomial-regex alerts are authenticated or internal, and unmeasured. The rest of G-1 is held privately. P-9 stays OWED.

## 2026-12-09 — Twilio account URLs are built one way; public rate-limit keys read only a single string (G-1 internal review, $0; draft PR)

- **Built.** `server/utils/twilioIds.ts`: `twilioAccountUrl(sid, ...segments)` is now the only way to build a Twilio account URL. It refuses any SID that is not `AC` + 32 hex, and any segment that is not a resource name or SID, before a request exists. All 18 hand-built sites in `server/` were converted, including the four whose values came from a request. `twilioCountryCode` refuses anything but two letters.
- **BYO.** `/api/settings/validate-twilio` no longer tries a bare token against AcreOS's own `TWILIO_ACCOUNT_SID`. The org's own `SID:TOKEN` is required.
- **Public keys.** The parcel-report and parcel-check rate-limit keys take `sid` only when it is a single string (a repeated `?sid=` arrives as an array). The check key is bounded at 64 characters, like the report key.
- **Gate.** `twilioUrlsAreBuiltOneWay.test.ts`:
  - The builder refuses traversal, query, fragment, encoded-slash, short, non-AC, array and unset SIDs.
  - Population: no file in `server/` or `shared/` spells an account URL by hand. Floors: more than 1,500 files read, and at least 18 adopted calls.
  - Canaries cover a template, a concatenation and a comment.
- **Gates updated to the new truth, not weakened:**
  - the owner-suppression send shapes and the AI-voice endpoint scan now also see `"Messages.json"` and `"Calls.json"` as whole literals;
  - two Twilio fetches in `routes-integrations.ts` gained `redirect: "manual"`, the file's own AUTH-3 rule;
  - the click-to-call fixtures use real-shaped SIDs.
- **Proved.** Four mutations, each restored, each red:
  - one site hand-built again;
  - the builder's SID check removed;
  - the segment pattern opened;
  - the parcel-check `sid` cast restored.
  Clean: 21/21. The 51 Twilio-related test files: 685 passed. `npm run check` RC=0.
- **Left (G-1).** The rest of the internal review is held privately: the code-scanning backlog, the remaining high rules, MFA conformance and the auth-anomaly live-proof plan. Three founder questions are with Tom via the desk. P-9 stays OWED.


## 2026-12-08 — Bar (g) "Claims" pass, launch five: no vertical passes; four removal-only copy cures (draft PR, branch `claude/claims-pass-launch-five-1796762698`)

- **Record.** `docs/evidence/2026-12-08/claims-pass-<vertical>.md` for note_investor, tax_lien_deed, residential_wholesaler, buy_and_hold and land_flipper.
  - The population read is in `claims-pass-population.md`: 140 files, string-literal and JSON walk in `claims-pass-walk.mjs`.
  - It also says what was NOT read.
- **Determination: (g) does not pass for any of the five.**
  - No vertical's public tier rests on `surfaced` evidence (`FD1_CORE_ON_SURFACED_EVIDENCE = {}`).
  - The gap is that the register lines are coarse: one ladder line per vertical ("closes the canonical loop").
  - Most specific outward claims (servicing, rent-roll import, statewide parcels, /learn valueProps) trace to no register line.
  - Several of those claims overclaim the code.
  - (f) is OWED for wholesale, B&H and land, so the claims that lean on it are not substantiated (not decided here).
  - Notes' (a) PASS re-walk is still desk-side.
- **Closest: Tax.** Only three overclaims, in the checklist and changelog.
- **Most exposed: Land.**
  - `/learn/land-flipping/new-mexico` claims four things absent from code.
  - The TX/AR/FL learn claims are false (no TX transfer tax; statewide layers all gated).
  - The changelog's Acquisition Radar "continuous scan" has zero callers.
  - The Map blind-offer onboarding path refuses at zero comps.
- **Cured (removal only), pinned by `tests/unit/launchVerticalClaimsCured.test.tsx`** on the rendered Features/Agents and the served `/onboarding-verticals.json`:
  - comp "ranked by acreage band / confidence score";
  - three "easement" claims;
  - "Watches title / Monitors title status";
  - the wholesale sample "buyer blast".
  - 7 mutations, all red.
- **Founder calls are in the PR body.** Among them:
  - /learn rewrites;
  - changelog history edits;
  - the hero "or run on ours" vs the BYO rule;
  - fix-and-flip and subdivider in the meta description;
  - the unlabelled Agents sample panels;
  - native e-sign as a selling point vs the "ceremony is not ours" ruling.
- **Next.**
  - Extend `scripts/audit-learn-pages.ts` to product claims without a § token (it is structurally blind to them).
  - Add per-claim register lines with proofs.
  - Correct the stale `surfaced` comment in `shared/business-types.ts` (tax_lien_deed).
  - bar-f L-G1 is now stale: the TX land contract is refused.

## 2026-12-08 — creative_finance V5: Pax reads the terms desk's decision and runs its engine (draft PR, branch `claude/cf-pax-desk-tools-*`)

- **Built.** Two tools in `server/ai/creativeFinanceTools.ts`. Neither writes, determines, signs or sends anything.
  - **`get_creative_finance_decision`** (`property_id`) returns the latest decision recorded under the `creative_finance` pack for one property in this org, as frozen in `decision_snapshots`. It includes:
    - the choice, the rationale and the review date;
    - the cited `creative_finance_terms` scenario's predicted metrics;
    - all nine terms, read from that scenario row inside the same org and each labelled `operatorStated`. The subject-to terms are marked unverified against a servicer.
  - It mirrors `paxGetRentalUnderwritingDecision`, including the honest null: "No creative-finance decision is recorded … do not reconstruct one".
  - **`structure_creative_finance_terms`** takes the nine desk terms and runs the desk's own engine through `previewUnderwriting`. It returns:
    - monthly spread, balloon amount and total interest;
    - wrap spread and underlying carry through the balloon;
    - the engine's assumptions.
  - It records nothing. A missing, null or non-numeric term is refused through `ScenarioEngineError`, never defaulted. Figures passed in alongside the terms are ignored.
- **Registered everywhere the origination read is.**
  - `tools.ts`: definition, PAUSE_SAFE, dispatch, and the underwriting and documents bundles.
  - `appIntents/index.ts` (both bundles) and `intentScopes.ts` (finance door, `financial_read`).
  - `pax-controls.ts` and `pax-capabilities.ts`; the inventory doc was regenerated.
  - Support twins `*_view` in `supportAgent.ts` (definition, pause-safe, dispatch), plus the resolver subset and `resolver-dispositions.json` (variant).
- **Re-pinned, not deleted.** Six resolver-subset pins (buy-hold, land, notes, tax and wholesale support drills, and commercial lease) now list the two new views.
- **Proof.**
  - `paxCreativeFinanceDeskTools.test.ts` (no DB):
    - engine equivalence to the cent;
    - each of the nine missing terms refused;
    - zero DB touches;
    - rendered SQL for the org and pack predicates on the decision read and the org predicate on the scenario read;
    - wiring and description fences.
  - `paxCreativeFinanceDesk.realdb.test.ts` records through the REAL desk route and the real buy-and-hold route. It pins:
    - the decision as frozen, with metrics equal to the desk's response;
    - the cross-org canary;
    - a newer buy_and_hold decision never replacing it;
    - the honest null;
    - no writes on read.
  - **Falsified (each red):**

    | Mutation | Result |
    |---|---|
    | Drop the decision org predicate | 2 red, 1 of them in the real-DB test |
    | Read the wrong pack | 4 red |
    | Drop the pack predicate | 3 red |
    | Default a missing term to 0 | 10 red |
    | Drop the scenario org predicate | 1 red |
- **Environment note.** The local `db:build-from-repo` stops at step 4. `solene_embedded_records` is declared but not created here, probably because this container lacks the vector extension. Migrations all applied, so the real-DB tests ran.
- **Still PARTIAL (V5).** There is no record-change tool (Close & Carry), and neither desk tool has been exercised live. Next: a staging walk leg that asks Pax for the recorded decision and for a balloon on new terms.


## 2026-12-08 — Finance door: a figure that does not exist renders "—", and a failed read is never zeros (Tom-ratified #1043 7504326887 §2; draft PR)

- **The ratified item.** Wholesaler "Avg fee / deal" over zero closed deals was `$0`. `GET /api/finance/portfolio-summary` now sends `assignmentFees.avgFeePerClose: null` until a deal closes. `PersonaFinanceHero` renders "—", with "No closed deal yet" (and an sr-only reason).
- **Same rule, found in the same card.** Projects "Gross margin" over nothing sold was `0.0%`. It is now `grossMarginPct: null` → "—" / "Nothing sold yet".
- **Fabrication defect, found in the same endpoint.**
  - The assignment-fee and project-P&L blocks swallowed every non-413 failure and served the zero-initialised object, so a broken read reached the customer as a row of real-looking zeros. Each block is now `null` on failure (logged with `logger.warn`), and the hero renders `QueryErrorState` with retry.
  - Separately, a failed summary query rendered the loading skeleton forever. It now renders `QueryErrorState`.
- **Proof.**
  - `tests/unit/financeHeroHonestEmpty.test.tsx`: jsdom, the real component, the real react-query.
  - `financeSummaryIsTheRealBook.test.ts`: four new cases. "Unsold → margin 0" is re-pinned to null; it was not deleted.
  - Mutations, 7 red of 8:

    | Mutation | Result |
    |---|---|
    | Server avg back to 0 | red |
    | Client zero-fallback restored | red |
    | Fees catch back to zeros | red |
    | Margin back to 0 | red |
    | Projects catch back to zeros | red |
    | Error branch removed | red |
    | Client `?? 0` coercion | red |
    | Avg-null render branch removed | **green**, because `usd(null)` already prints "—" (equivalent behaviour, not a gap) |
- **Owed.** A staging look at a wholesaler org with pending but no closed fees, by a desk seat.
## 2026-12-08 — Today first-value CTAs for tax, buy-and-hold and wholesale (founder-ratified 2026-12-08, #1043 7504326887 §1; draft PR)

- **What.** `FirstValueCta.tsx` now covers three more audiences, each opening a real flow and retiring once its first real object exists:
  - `tax_delinquent`: "Add your first certificate" → `/redemption-clock?action=new` (the page opens Add-certificate from that param).
  - `landlord` with business type `buy_and_hold` only: "Set up your first lease" → `/leases` (where the rent roll's empty state already sends a landlord). Short-term rental is excluded (its first object is a booking). Multifamily and mobile-home were not ratified; adding them is one line.
  - `wholesaler`: "Underwrite your first deal" → `/deals?action=new`. That opens the create-deal dialog with its offer-amount field, so the ratified label stands and the fallback was not needed.
- **Server.** One endpoint, `GET /api/today/first-value` → `{ hasCertificate: boolean | null, hasLease, hasUnderwrittenDeal }` (`server/services/growth/firstValue.ts`).
  - Every read is org-scoped and leaves out sample-book rows. Soft-deleted deals don't count (neither other table has `deletedAt`).
  - "Underwritten" means `offer_amount > 0`.
  - `hasCertificate` is null for a role the clock refuses. The clock's role set is now one constant, `REDEMPTION_CLOCK_ROLES`, read by the route and the CTA, so the CTA never sends a member into a 403.
  - The endpoint is not behind `todayGuard`, the same as first-offer.
- **One role lookup.** `requireRole` now calls `activeOrgRole` (`server/middleware/roleGuard.ts`), the same function the CTA reads, so the two cannot drift.
  - **Pre-existing gap found:** dropping the guard's `isActive` predicate (Lens 23 finding #2) left all 30 test files that name `requireRole` green.
  - New `roleGuardActiveMemberOnly.realdb.test.ts` drives the real middleware. Mutations: `isActive` dropped → red; org filter dropped → red.
- **Proof.**
  - Gates: `check:app` and 35 lint legs RC=0, except `lint:reachability`, which went 1209 > 1205.
    - The four per-object reads were exported only for the test. They are module-private now, and the realdb test drives the one public entry, `firstValueStatusForOrg`, as each org's owner. Re-run: 1205, PASS.
  - Build OK. Bundle: customer 7,273 KB (limit 7,514), founder 2,302 KB (limit 2,310).
  - Targeted tests: every file naming `requireRole`/`roleGuard`, plus the first-value and first-offer files, 37 files and 496 tests, green.
  - `firstValueCta.test.ts` 15/15, `firstValueCtaRender.test.tsx` 18/18, `firstValueCtaRoutes.test.ts` 10/10 (new: parses App.tsx routes, lazy page files and the target page's `useState(get("action") === "new")` → `open={…}`).
  - `firstValue.realdb.test.ts` 5/5 against the mirror DB: org isolation, sample rows, soft delete, zero or empty offer, and roles.
  - `failedIsNotEmpty` register `FirstValueCta` uses 3→4 and `todayCannotStormItsOwnCap` population +first-value, both green.
- **Mutations (each red, then restored).**
  - Drop the org filter on certificates (3 red), deals (2 red), leases (2 red), and the role lookup's org filter (1 red).
  - Read error treated as empty (3 red).
  - Selector shows on an unknown answer (5 red).
  - `/redemption-clocks` href (1 red), `/leases?action=new` (2 red), and the clock page no longer reading `action` (1 red).
- **Owed.**
  - A live staging walk by a desk seat, one org per audience.
  - A known gap to check on that walk: the create-deal and new-lease forms both need an existing property. A brand-new wholesaler or landlord with no parcel meets "No properties yet." inside the flow the CTA opens.

## 2026-12-07 — Tom's nine bar decisions recorded; the production hold stays (draft PR)

- **Record.** `docs/company/founder-decisions-2026-12-07-bar.md`:
  1. (h) graduates on clearance.
  2. Staging walk orgs may adopt registry-only types.
  3. The bar text is ratified.
  4. Tax's simulated mail counts.
  5. Platform setup in one sitting.
  6–9. Launch-5 first; prove before build; one in-repo ledger queue with at most two helpers; faster trains.
- **Not approved.** The single production deploy suggestion. The hold stands.
- **Next.**
  - Build the staging walk-org exception to `businessTypeMaturityGuard` (#2). It must be impossible in production by construction and falsified by test.
  - The desk puts the ratified bar text and the 136-item ledger in the repo (#3, #8).
  - Re-score Tax (a) under #4.


## 2026-12-08 — Backups stream: the dump is never held whole in memory, and a short download fails the proof (K3 sizing note; ledger P-8; draft PR)

- **Why.** The desk's K3 staging record (#1043, 2026-12-08) measured the staging dump at ~497 MB and noted that the job uploads it with a whole-file read: fine on the worker's 2 GB, not viable on the web machine's ~1 GB. The weekly restore proof was worse. `transformToByteArray()` held the whole dump and `Buffer.from` copied it, so peak memory was about twice the dump (~1 GB today), growing with the database.
- **Upload (`server/jobs/dbBackup.ts`).** `PutObject` now takes a read stream with `ContentLength`.
  - The descriptor is opened synchronously and the length read from it. Length and bytes are therefore one file, and no lazy open can lose the race with the caller's cleanup. The first version did lose it: an async open landed after cleanup and emitted an unhandled ENOENT, which the test run caught.
  - A dump past S3's 5 GiB single-PUT limit is refused by name, never sent off to fail generically. Multipart is the move when that day comes.
- **Restore proof (`server/jobs/backupRestoreVerify.ts`).** The body is piped to disk. The bytes on disk must equal the size S3 lists, so a short download fails and pages, never restores a truncated dump.
- **Proof.**
  - `dbBackupShipsOrFails.test.ts`, 19/19. The mock reads the bytes from the Body stream's own descriptor and matches it to the dump by inode; a sparse 5 GiB + 1 file proves the refusal.
  - `backupRestoreVerifyManifest.realdb.test.ts`, 4/4 against a real Postgres. Its S3 mock now serves a Readable, as the Node SDK does, and records any whole-body read. A new case lists one byte more than it serves.
  - Falsified against the semantic defect:
    - M1, upload back to `readFileSync`: 2 red.
    - M2, download back to `transformToByteArray`: 2 red.
    - M3, the size check removed: 1 red.
- **Not done.** Live proof on staging is the desk's. The next scheduled backup and restore-verify there exercise both paths.
## 2026-12-08 — DEFECT-0273: every server read of `leads` skips deleted leads or says why not (draft PR; 15 reads held behind the paid eval)

- **Census.** 218 reads of `leads` in 127 of 1,732 server files, found by a TypeScript parse in all three shapes: builder `.from`/joins (any alias or schema namespace), `db.query.leads.*`, and raw SQL `FROM`/`JOIN leads`.
  - 39 already filtered `deletedAt IS NULL`.
  - **69 now do:** 59 builder and 10 raw reads. They cover lists, counts, dashboards, analytics, score sweeps, follow-up and sequence engines, the buyer-blast audience, and founder-side per-org counts.
  - **110 are allowlisted**, each unit with its exact count and a reason:

    | Class | Reads | What |
    |---|---|---|
    | compliance | 19 | consent, opt-out, suppression, TCPA audit, erasure/DSAR, and the creation-guarding duplicate checks |
    | deliberate | 22 | trash, restore, undo, exports, historical attribution, creation-event telemetry, sample seeding |
    | by-id | 54 | a note's borrower, a property's seller, one lead by id |
    | held | 15 | need the filter; in paid-eval paths |
- **Gate.** `tests/unit/leadReadersSkipSoftDeleted.test.ts` now sweeps the whole server through `tests/helpers/leadReads.ts`.
  - Floors: ≥1,700 files; builder ≥190, query ≥4, raw ≥18 reads.
  - One canary per extraction shape.
  - An exact count per allowlisted unit, so a new unfiltered read inside an allowlisted function is red, and a stale row is red too.
  - The old explicit-list assertions and the exception pins are kept.
- **Falsified.**

  | Mutation | Result |
  |---|---|
  | Remove a builder fix | red |
  | Remove a raw fix | red |
  | Unfiltered read in a new file | red |
  | Commented-out read in a new file | green |
  | Extra read in an allowlisted unit | red |
  | `isNotNull` on a fix | red |
  | Break each extractor | red |
- **Held (needs the desk).** The 15 reads in `server/ai/supportAgent.ts`, `campaignOverlapDetector.ts`, `preMailDedupe.ts` and `pax{Enhancements,Learning,Nudges,Observer}.ts` trigger the paid AI eval. They are fixed on a pushed follow-up branch with no PR; opening it spends eval money, so that is the desk's call. Merging that branch deletes their allowlist rows.
- **Next.** Decide the held branch. Optionally fold the predicate into one `liveLead()` helper, but only with real adoption across the 108 filtered reads.
## 2026-12-08 — Buy-and-hold harness spec: the BH walk as a declarative spec, and the rent-roll import walked for the first time (draft PR, branch `claude/bh-journey-spec-1796728244`)

- **Landed (the spec half of scorecard row "V2 (a) walk", buy_and_hold).**
  - `tests/journey/specs/buy-and-hold.ts` (registered as `buy-and-hold`): the org-146 re-walk's legs plus the two the scorecard asked for — the seller's rent-roll import and the payment legs as named operator acts.
  - `tests/journey/buy-and-hold.harness.test.ts`: the realdb rehearsal. 12 legs pass, 4 are NOT RUN by design (Pax, the `processor_charges_disabled` refusal, the hosted payments, their verification), 0 blocked, 0 sent. Verdict PARTIAL.
  - Harness: a step may now declare `realdb: { mode: "manual", note }` (recorded NOT RUN in the rehearsal, run on staging), and `drivers/realdb-jobs.ts` reaches `runRentCycle` — the daily job's own entry point — for the late-rent trigger.
- **The rent-roll import's first walk found two defects (not fixed here, pinned as found in the last leg).**
  - An impossible lease date (`leaseEnd: "2027-02-30"`) answers 500 instead of a 422 naming the field. It rolls back cleanly.
  - A lease that starts after it ends is accepted silently: an active lease plus a seeded charge.
  - Both are reachable through the API only; the units panel's paste parser sends no dates.
  - Observed, for the desk: every imported lease gets a full current-month charge due on the 1st even when the lease starts later in the month. The cycle will flag it late after grace.
- **Still owed.**
  - The staging run of this spec, a separate act: `npx tsx scripts/run-journey-walk.ts --spec buy-and-hold`. It needs the in-machine `runRentCycle` operator act and the hosted Stripe acts, and it writes the in-repo record.
  - The two import fixes. When they land, the `rent-roll-malformed` leg's pins flip to the new truth.


## 2026-12-08 — P-13 slice 1a: no land default, one persona source; the wire-in stopped at the spec's consent gate (desk spec `p13-slice1-spec-2026-12.md`; draft PR)

- **Built (spec §3 + §4).**
  - **Voice-free appendix.** `buildUserScopedPromptAppendix` carries personalization only: experience tone, goals framing, address-as name and geography, each only when present, with the free text sanitized. It carries no vertical voice.
  - **No default of any kind.** A null user, no row, opted out, a vertical-only row or a DB error all produce `""`. The land_investing default and `DEFAULT_VERTICAL` are deleted; grep found no non-prompt caller.
  - **Builder retained test-only.** `buildVerticalPromptAppendix` (the second voice, from `personas.ts`) stays, with that status in its header.
  - **Headers rewritten.** The stale land-default promises in `userContext.ts` and `shared/schema/pax-user-context.ts` now state the §4 truth table.
- **Stopped (spec §5.3) and escalated (#1043, 7504377131).**
  - There is no capture flow. `PaxContextStep.tsx`, the only client of `POST /api/onboarding/pax-context`, was deleted 2026-06-20 (`bcc1e285d`). No Settings surface shows or withdraws the context.
  - The `executive.ts` wire-in therefore waits on the desk's ruling. Recommended: a Settings → Pax section that captures with plain disclosure and offers opt-out and delete, built as slice 1b.
  - The support agent stays excluded even then (§3.5).
- **Re-pinned, never deleted.** `server/services/pax/userContext.test.ts`'s five land-default and full-persona cases are rewritten to the §4 truth table (old → new → why in the PR body). `verticalSystemPrompt.test.ts` is unchanged: its builder is retained test-only.
- **Proof.**
  - **T1:** the truth table, one test per row.
  - **T2:** no-voice pins across every vertical × experience level × opted in/out. They assert the absence of every persona's appendix paragraph and of each terminology cue's distinctive phrases, so hand-written land voice is caught, not just the word "land".
  - **T5:** `tests/unit/paxOnePersonaSource.test.ts`, a TypeScript-parser walk of all server + shared sources. It holds:
    - the full-voice builder has no production reference;
    - only `userContext.ts` imports the voice module, and only its voice-free helpers;
    - the appendix reaches no chat path yet (slice 1b rewrites this to exactly `processChat` + `processChatStream`);
    - both paths take voice from `paxPersona`.
  - **Falsified:**

    | Mutation | Result |
    |---|---|
    | Land default restored | 5 red |
    | Wired into one chat path | 1 red |
    | Hand-written land voice in the appendix | 2 red, T2 among them, after T2 was strengthened because it first missed this |
- **Flag for the dead-code lane.** `personas.ts:getPersonaOrDefault`'s only production caller is now the test-only builder (`verticalSystemPrompt.ts:80`). Not deleted here (spec §4).
- **P-13 does not move state on this slice.** The "zero production callers" clause is discharged only by slice 1b's wire-in and its live proof (L1–L3).

## 2026-12-08 — A wholesale assignment follows its document through signing (wholesale walk 2026-12-03 step 8; draft PR)

- **Defect (walk step 8, both nuances).** Document 2 was fully signed on the native rail, but the assignment linked to it (assignment 6) still read `doc_generated`, and the document's own `esign_status` still read `pending`. Nothing on the rail wrote back. Until the operator updated the assignment by hand:
  - the wholesaler dashboard counted no fee for it;
  - recording the exit was refused as "not signed";
  - the `deal.assignment_pending` trigger never fired when the document was dispatched.
- **Fix.** `server/services/wholesale/assignmentSigningMirror.ts`, scoped by organization and document, writes two transitions:
  - **dispatch:** draft or doc_generated → sent_for_signature. It emits `deal.assignment_pending` the same way the operator update does.
  - **completion:** draft, doc_generated or sent_for_signature → signed. It runs only when every signer on the roster has a signature row.
  - It never moves a cancelled or already-signed assignment.
  - Each write is a compare-and-set on the status it read, and it never throws.
  - It is wired into request-signature, the legacy send-for-signature, the public signing page and the operator signature route.
  - The `statusPatchFor` patch now moves `esign_status` together with `status`.
- **Proved.**
  - `assignmentFollowsItsDocument.test.ts` passes 13/13 (the rule itself lives in `shared/wholesale/assignmentSigningRule.ts`). It covers the transition rule, including a pin over every assignment status. Its population check, a TypeScript parse of more than 1000 server files, asserts every `statusPatchFor(` call mirrors "completed" afterwards and every pending_signature document update mirrors "dispatched". There are floors per shape and five canaries.
  - Mutations, each restored: removing the public-page mirror gave 1 failure; removing the request-signature mirror gave 1; letting completion revive `cancelled` gave 2; leaving `esign_status` as pending gave 1.
  - `multiSignerDocumentsComplete` still passes.
  - `assignmentFollowsItsDocument.db.test.ts` runs against a real database: 7/7 on a locally built schema, and it also runs in CI's built-schema job. It covers org B moving nothing, cancelled and other-document assignments staying put, idempotence, and an operator cancellation landing between the read and the write.
  - Real-database mutations, each restored: dropping the org predicate gave 4 failures; dropping the document predicate gave 2; dropping the compare-and-set gave 1. The compare-and-set case was added because that mutation first survived.
- **Left.** An assignment linked to a document after the document was dispatched gets no dispatch transition, but completion still reaches it. The operator update stays for states the rail cannot see (wet ink, cancellation).

## 2026-12-07 — Deal machine PR 2: the org's own listings against the criteria it already set (founder: "converge"; draft PR stacked on #1185)

- **Decision.** The founder chose to converge rather than add a new buy-box table. The repo already holds per-org criteria: `target_counties` (the /counties surface), `territories`, and `radar_configs.targetCriteria` (states, counties, acres, price). It also has an org-scoped daily deal feed (`dealFeedEngine`). The machine was reading `scraped_deals` and `auto_bid_rules`, which nothing in the repo writes.
- **Now.** Each night, per org:
  - `server/services/dealMachineFeedstock.ts` matches the org's OWN available `tax_sale_listings` against that buy box. It is read-only and never creates a radar config row.
  - Geography, acreage band and price ceiling are applied. A band the listing cannot be placed in, because acreage or price is missing, is not met.
  - Listings already among the org's leads are skipped (same state, county and APN, deduped per org).
  - Listings are scored on measured signals only. A tax-sale listing is a recorded delinquency, and owner out-of-state and corporate status count only when the import recorded them. `unknownSignals` names what is missing.
  - The org's daily deal feed is pre-built if today's does not exist.
  - The org's top 10 matches and why they scored go into its own slice of the run row (`perOrgFeedstock`). An org with no criteria gets `buyBox: "none"`, never a default.
- **Removed.** The scraped-deal scorer and its unattended lead creation. The machine now creates no leads; matches wait for the customer.
- **Proof.**
  - `dealMachineFeedstock.test.ts` (real service and real engine, rendered SQL): the buy-box sources, paused counties excluded, geography/acreage/price, the org predicate on the listing and lead reads, per-org dedup, and measured-only scoring.
  - `dealMachineOvernightRun.test.ts` (renamed from PR 1's scorer test): the per-org slice, no inserts, the feed built only when absent with an org-scoped check, and failure isolation.
  - `dealMachineFeedstockTenancy.realdb.test.ts`: another org's listing and leads, and platform rows, never reach an org's matches.
  - Mutations, each red: drop the listing org predicate; drop the dedup; default `ownerIsOutOfState`.
- **Ratchets.** as-any 1027→1025, colon-any 2564→2563.
  - `scraped_deals` and `auto_bid_rules` now have no reader and no writer. They are allowlisted with reasons, the same way as `pax_drafts`; dropping them is the founder's decision.
  - `getOptimalOutreachTiming` is un-exported: its only importer was the unused import CodeQL flagged on #1185.
- **Next (this track).**
  - PR 3: skip tracing through the registry under an org budget, and the 5-touch cadence as approval taps that replace the follow-up quarantine.
  - PR 4: the briefing shows `perOrgFeedstock` (matches, why each scored, what is unknown) and sends only when something real happened.
## 2026-12-06 — Wave 2 helper A: server type debt — as-any 1039 → 951, colon-any 2594 → 1510 (on main d9598ce5; merged with helper C on main fb8623b9: as-any 945, colon-any 1487), ghost-fields 53 → 41 (branch `claude/server-type-debt-*`, draft PR)

- **Population.** `server/**`, minus:
  - `server/jobs`, `server/storage*` and `server/ai` (helper C);
  - the files of PR #1162 and `server/services/trust/**`;
  - the files the coordinator's open batches hold.
- **`catch (x: any)` → `catch (x)` at 1,072 sites.** Each converted variable is only passed on, so it now binds `unknown`, strict mode's real catch type. A clause was converted only if its block never dereferences, compares or concatenates the variable, and `tsc` proves each one. This is most of the colon-any drop.
- **`.rows` and write casts.** `(result as any).rows` became `result.rows` on `db.execute` results, and the casts on single-line `.set({…})` / `.values({…})` came off.
  - Twelve files keep their `.rows` casts, because the typed `Record<string, unknown>[]` rows don't fit their callers. They need per-query row types, which is a slice of its own.
- **Real defects the casts hid (fixed):**
  - `leads.enrichmentData` does not exist. Drizzle drops an unknown key, and beside the real parcel columns it went silently, so enrichment blobs were never stored.
  - `organizations.voiceProfile` and `organizations.featureOverrides` do not exist either. Each was the only key in its write, so Drizzle emitted an empty SET, which Postgres rejects. The voice write threw, and its catch cached the profile in memory (the same behaviour is now direct). The `/features` route returned 500 on every call. It now refuses (`notImplemented`). (Corrected after audit: an earlier note claimed both writes "silently succeeded".)
  - Buyer freshness listed nameless buyers. The payment calendar and seasoning tracker showed every borrower as "Note #id". Both now join the lead, inside the org.
  - The founder cockpit called a storage method that exists nowhere. That call and its unreachable branches are gone; the output is unchanged.
  - The today pipeline, the deals tax lookup and the referral list read columns their tables lack. Each now reads the real field or an explicit null, with unchanged output.
- **Proved.**
  - Gates: `npm run check` exit 0. Unit tests: 1,782 files and 22,771 tests passed (`npx vitest run tests/unit`); the 73 skipped files are the real-DB suites, because there is no Postgres here. `node scripts/ratchet.mjs` and `node scripts/check-ghost-fields.mjs` both exit 0.
  - Mutations: reintroducing `(note as any).borrowerName` turns ghost-fields red (42 > 41), and reintroducing one `catch (err: any)` turns colon-any red (1516 > 1515, measured before the merge with main).
- **Flagged, not changed (fixing them would change outward behaviour):**
  - `disclosureTimingDispatcher` reads `buyerEmail`/`ownerEmail`, columns that don't exist. The recipient there is really reachable through `properties.buyerId`/`sellerId` → leads, and wiring that would start counterparty mail.
  - `autonomousDecisionExecutor` churn retention reads `contactEmail`/`ownerEmail` off organizations (none), so it never sends.
  - `routes-marketplace` bid notifications read `sellerOrg.email` (none) and fall back to `FOUNDER_EMAIL`, so every bid notice goes to the founder.
  - The Sophie `unlock_feature_temporarily` executor claims success while writing the same non-existent `featureOverrides` column (that file is in #1162).
- **Ratchet notes.** The three shared ratchets were lowered to the counts measured on this branch, with dated notes. The landing desk recounts on the merged tree.
## 2026-12-07 — Bar scorecard: desk canonical 40/136 items proven (29%), 0/15 at promised; reconstructed score 61%, platform ≈20% (draft PR)

- **What.** `docs/company/bar-scorecard-2026-12-07.md`: four read-only auditors scored the 15 verticals and the platform against the promised bar on main `26ebdac41`, every verdict path:line-cited. Three load-bearing claims were spot-checked against code and Actions.
- **Unknown.** Bar letters (a)–(h) are undefined in the repo, and (h) is excluded. The desk was asked on #1043 for the canonical text and its unit tally; reconcile this document to them when posted.
- **Top next moves.**
  - Place the desk's Notes re-walk record in the repo (14/14 PASS, org 139; desk audit N1). Only the FAIL record is in the repo today.
  - Give the creative-finance and agent-investor desks a client caller.
  - Add STR Pax tools.
  - Add the mobile-home `rent_component` writer.
  - Owed re-walks must use existing walk orgs, since the FD1 guard now refuses new registry-only orgs.
- **Founder.** Whether bar (d) applies to registry verticals under FD1. Production is about 7.5 weeks behind staging, by design until the bar is met.

## 2026-12-07 — Bar (b): the creative-finance and agent-investor desks get their client callers; both verticals measure `decided` (draft PR #1197)

- **What was short.** Both decision routes were mounted server-side with no client caller, so `verticalReadiness` held both at `underwritten`, not `decided` (scorecard on #1193: creative_finance "Desk route has no client caller", agent_investor "Own-book desk has no client caller").
- **Built, on the shared `UnderwritingWorkbench`** (the same component behind the multifamily, mobile-home, commercial and STR desks):
  - `/creative-finance/terms` ("Structure the terms"), a child of the existing `creative_finance`-gated Creative finance module and its Today cluster. It previews on `creative_finance_terms` and calls `POST /api/creative-finance/decide`. The route takes typed `terms`, not `inputs`, so the workbench gained `decideInputsKey`: the same figures the preview ran are sent under `terms` only.
  - `/agent-investor/own-book` ("Own-book desk"), a Deals child gated to `agent_investor`. It previews on `agent_own_book_valuation` and calls `POST /api/agent-investor/own-book/decide`. The engine needs `compCount`; the workbench gained `completeInputs`, and the desk derives the count from the comp prices typed (`withCompCount`), so a typed comp cannot drop out of the count. Up to five comps; no comp or AVM is fetched.
  - No new top-level nav entry. Both verticals stay `registry_only` (FD1): new orgs still cannot pick them; existing orgs of those types see the desks.
- **Measured.** Before: `underwritten` = [creative_finance, agent_investor]; verticals not `decided` = those two. After: both measure `decided` and gradeable, each credited by its own route file; both lists are []. The evidence ladder said `surfaced` for both (stale, the measurement read `underwritten`); both now say `decided`.
- **Falsified.** Removing the creative-finance client call turned `verticalReadiness` red (3 tests); the same for the agent-investor call (3 tests). Ignoring `decideInputsKey` or `completeInputs` in the workbench turned the new `barBDeskCallersWiring.test.tsx` red. All restored. Independent review (finding adopted): the wiring test now replays each captured body against the real mounted router, and renaming the route's `terms` key turns it red.
- **Gates.** `npm run check` exit 0. Build exit 0; bundle 7,278 KB against the 7,514 KB ceiling (no ceiling move). Full `npm test`: exit 0, with 1,958 test files passing and 92 skipped (the real-database suites; this container has no Postgres).
- **Worth knowing.** `clientCalls` credits any string literal of the endpoint anywhere in `client/src`, routed or not. The new wiring test pins that both pages are routed and linked; the measurement itself still would not notice an unrouted page.
- **Next.** Staging re-walks that exercise both desks on existing grandfathered orgs (bar (a)); the agent-investor commission setup is still API-only.
## 2026-12-07 — Four waiting items decided under delegation; Tom confirms the tar exception; the tar gate goes green again (draft PR)

- **Delegation.** Tom: "decide on those things waiting on me, use your best judgment." Record: `docs/company/founder-decisions-2026-12-07-delegated.md`. No hard-stop is rescinded.
- **Tar.** Tom then confirmed explicitly: "yes, push the tar exception." The 20 HIGH CVEs on npm's vendored `tar` 7.5.22 are accepted in `.trivyignore`, each expiring 2027-03-07, with a written assessment. They can't be upgraded away: no 7.x fix exists and npm breaks on tar 8.
- **Table drops.** Approved only as guarded drops of unused tables that are empty on staging. The migration refuses if rows exist, so no customer data can go. Not started.
- **Model key.** Done: Tom created the OpenRouter key (`acreos-staging`) and it was set as the Actions secret `AI_INTEGRATIONS_OPENROUTER_API_KEY` on 2026-12-07. The $25 credit limit lives on the key at OpenRouter and is not visible from the repo.
- **Overnight jobs.** Tom decided to wire up `autonomousDealMachine` and `countyAssessorIngest` (both unreachable today). Dispatched as its own draft PR, with the follow-up path held to the existing outbound gates.
- **Staging credentials.** None needed; walks reuse the existing walkthrough account.
- **Next.** After this lands, the BAD set for a merge is empty, not "the held tar pair". Then start the guarded-drop wave, and consider pinning the `npx` tools so production never fetches a package by name at runtime.
## 2026-12-06 — Tenancy wave A: 61 by-id writes now name the organization; the ratchet no longer credits a self-sourced org (branch `claude/tenancy-writes-wave-a-*`, draft PR)

- **Changed.** An UPDATE or DELETE keyed on a row id alone, inside a unit that already held the organization, now also carries `eq(table.organizationId, <org>)`. The org is the unit's own parameter, or the NOT NULL org of a row that was itself loaded inside an org scope (never the row being written). This covers 30 service files: leads (scoring, nurturing, decay, seller motivation), notes escrow, properties, pax memory, price/sequence optimizers, acquisition radar, VA agents, compliance checks, buyer matching, integration stores (commission, territory, webhook, handoff, Twilio), Slack/Teams dispatch, dunning SMS, negotiation threads, deal patterns/feed, onboarding, BYOK, Atlas memory, offer batches, Pax observations, and the whole of `agentOrchestration`. The org was threaded in as a new parameter where a method had only an id: buyer matching ×3, compliance guardian ×2 and `agentOrchestration` ×12 have no production callers; teamWebhookDispatcher's two helpers do have callers.
- **Measured.** `orgScopedWrites.baseline.json` went from 224 to **164**: 61 sites really scoped, plus one pre-existing site the wider gate now counts (see the audit correction below). Merged with main `fb8623b9` (which separately scoped buyerQualificationBot and #1170's repos), the measured total is **150** — the H0 exit target — and the ceilings drop to BASELINE_ENTRIES 88 (84 + 4) and RULE_2 20 (16 + 4). Target ≤ 150 at H0 exit; #1160 and the voice/buyer batch hold more. The `lint:org-fetch` registers shrank because the fixed units dropped out of them; 58 stale entries were deleted (three restored after the second audit) and none were added or moved. Method rule 1 went 96 → 88, rule 2 48 → 24, function rule 1 102 → 100, function rule 2 61 → 39 and rule 3 70 → 68. Ceilings were lowered to measured + 4: BASELINE_ENTRIES 174 → 92, RULE_2 62 → 27, FUNCTION_RULE_1 130 → 104 and FUNCTION_RULE_2 83 → 41. RULE_3 was already at 72 (68 + 4).
- **Audit correction (independent audit: 0 defects, note 1).** Five of the original 68 scopes were self-referential: the row was read by id alone, then written back with `eq(t.organizationId, row.organizationId)` from that same row, so the predicate could exclude nothing.
  - **Reverted, with their baseline entries restored (no org genuinely in hand):** `pause_campaign` (a company-agent path), `gradeAutoResolvedTicket` (the founder can reopen any org's ticket, and the other caller is in `server/ai`), the `onboardingAutonomy` sweep (a system path) and `verifyQueue.recordVerifyOutcome` (resolved by an autopilot target id).
  - **Made real:** `applyScoreRecovery` now takes the org and scopes its read.
  - **Second audit (D1), also reverted:** three more scopes where the org came from the written row one call away. `onboardingAutonomy`'s `handleWeek1Checkin` and `handleActivationVerdict` got `organizationId` from the sweep's id-only journey read. `campaignOptimizer.optimizeCampaign` used `campaign.organizationId`. Their baseline and register entries are restored. The ratchet does not follow a parameter across a call; that limit is now recorded in the test.
  - **Gate fixed (`orgScopedWritesRatchet.test.ts`).** An org predicate whose value is `v.organizationId` is no longer credited when the write is keyed on the table's own `id` and `v` was read from the same table, in the same file, with no org predicate (one level through `for … of` is followed). Canaries: self-sourced via select, via `findFirst` and via a loop, all counted unscoped; read under an org, a parameter's org, a parent row from another table and a sibling write keyed off the row (`ne(id)`), all credited.
  - **Lens widened.** The check found one more self-sourced write already on main, `inboundEmailService` (an inbound-email webhook whose lead comes from a signed reply-to address), recorded at baseline 1. A first draft also flagged `achMandateSetup`, whose sibling write excludes other tenants' mandates; requiring id keying cleared it.
  - **Mutation.** Unscoping `creditMonthlyTaxEscrow`'s read and taking the write's org from that note turned the ratchet red (`propertyTaxService.ts::update::notes: 1 (baseline 0)`). The old token-only gate credited that shape.
- **Proved.** Mutations, each one restored afterwards. Removing the org predicate from one write in each of these turned the ratchet red: leadScoring, commissionService, paxMemoryTriggers, propertyTaxService, teamWebhookDispatcher and agentOrchestration. `tsc` exit 0. The services' unit suites passed: 221 + 29 files. `orgScopedFetchCoverage` passed 59/59. Real-DB suites were not run, because this container has no Postgres.
- **Gate limit still open.** Beyond the self-sourced case fixed above, the writes ratchet still looks for an org *token*, not an org *predicate* in `.where(…)`: an org inside `.set({…})` also passes (audit note 2). Replacing `eq(leads.organizationId, organizationId)` with ``sql`${organizationId} = ${organizationId}` `` stays green. The ratchet therefore guards against a dropped predicate but not against a fake one. A parse that requires `eq(<table>.organizationId, …)` would close this.
- **Left, and why.**
  - Nullable-org tables: decisions inbox, api jobs/keys, ACH mandates, export/import/1099 jobs, dead letters, market predictions, ML/vision snapshots, parcel snapshots, recognition schedules, saved replies, system alerts, tracking numbers, unsubscribe tokens, webhook subscriptions, Solene records, DSAR, deal rooms.
  - Founder or platform rows: admin and founder-chat routes, Rosy-River, founder escalations, CEO command bridge, expansion radar, the promotion gate (system org), the evolution pipeline (self_assessment tasks), and the decisions-inbox / executor feature requests.
  - Deliberate sweeps: the GDPR user erasure, the pax observation cleanup, the market-network staging and the support-calibration bulk grader.
  - Webhooks where the org comes from a provider id: Lob, public QR and inbound SMS.
  - No org in hand: `browserAutomation.updateJobStatus`, the `undoRegistry` campaign resume, `coverageLedger`'s queue fan-out, the `verifyQueue` enqueue stamp and `marketWatchlist` (its store interface is id-only and pinned by `argumentOrderHazard.test.ts`, so it should be a slice of its own).
- **Worth knowing.** `agentOrchestration` (1,300 lines) has no production importer. It is now scoped, but whether to keep it is a deletion-ledger question.
## 2026-12-07 — A Pax project file is attached only to a project the caller's organization owns (#1170 audit N1; draft PR)

- **Defect (audit N1 on #1170).** `createPaxProjectFile` inserted the file row unconditionally. Only the `fileCount` bump was org-scoped. So a storage call naming another organization's project still attached a file to it. The one route caller org-loads the project first and 404s, so no live path reached it.
- **Fix.** The org-scoped bump runs first, in the same transaction as the insert. If it matches no project of the caller's organization, the call throws before any file row exists.
- **Proved.** `helperOrgScope.db.test.ts` (real DB, 8/8) now asserts that the foreign call is refused, that the count is unchanged, AND that no file row exists. The old assertion checked the count only. Mutation: an unconditional insert placed before the transaction leaves a row, and the case goes red (`expected [ { id: 12, … } ] to have a length of +0 but got 1`). The old count-only assertion would have passed that mutant.
## 2026-12-07 — Deal machine PR 1: wired to the scheduler that runs, scoring only what was measured (founder: "develop them to be the best they can be"; draft PR)

- **Where it runs.** In production the `worker` process group (`fly.toml` → `server/worker.ts`) boots `runScheduledJobs()`. Nothing ever booted the engine's own BullMQ worker; BullMQ is used only by the generic `jobQueue`. The hourly deal-machine tick in `runScheduledJobs.ts` said it scored deals and ran follow-ups, but it only sent the 13 UTC briefings.
- **Now.** `server/jobs/overnightJobs.ts` (called from `runScheduledJobs()`) runs `runAutonomousDealMachineOnce` once per UTC day from 01:00, under the `autonomous_deal_machine` job lock. Briefings stay at 13 UTC.
  - "Once" is decided by the day's `background_jobs` row, not the clock hour. A restart does not double-run, and a missed hour catches up.
  - Each org is isolated (`orgMayActFilter`, per-org try). Failures are counted in the run row as `orgsFailed`.
  - A failed run now throws into `withJobLock`, so the "Deal autopilot" row in job health turns red. The old tick swallowed every error.
  - The BullMQ copy is deleted.
- **Honest scoring.**
  - The scorer reads real `scraped_deals` columns: `distressFactors`, `taxesOwed`, `assessedValue`, `listPrice`. It used to read six fields the table does not have through `as any` and default them, which awarded "3-Year Owner", "Medium-Competition County" and "No Permit Activity" for facts nobody measured.
  - Unknown signals stay undefined, and the lead's notes list them: "Not known, so not scored: …".
  - The Seller Motivation Engine awards "No Permit Activity" only for a known `false`.
- **Unchanged on purpose.** The tenant fences stay: `overnightActivityForOrg`, and the follow-up enrolment quarantine until PR 3.
- **Scores nothing yet.** Nothing in the repo writes `scraped_deals`, so the wired run scores 0 deals until PR 2 gives it org-scoped feedstock.
- **Proof.**
  - `overnightJobsWired.test.ts`: the population is reached from `runScheduledJobs()`, the tick follows the clock, and a failure reaches the lock.
  - `dealMachineScoresOnlyMeasuredSignals.test.ts`: the real run and the real engine, with only the database mocked.
  - Four mutations, each red: unregister the job; drop the org predicate from the lead dedup; default a missing signal (`ownershipYears ?? 3`); lift the follow-up quarantine.
- **Ratchets lowered.** as-any 1033→1027, colon-any 2566→2564, ghost-fields 53→47, runScheduledJobs 4880→4845, unreachedExports 388→385, internalOnlyExports 1206→1205.
- **Not mine.** `countyAssessorIngest` belongs to a separate helper and is untouched. #1168 is not my branch.
- **Next (this track).**
  - PR 2: buy box and org-scoped feedstock (tax_sale_listings, the org's own leads and properties, licensed providers). No scraping.
  - PR 3: skip tracing through the registry under an org budget, and the 5-touch cadence as approval taps (a prototype of the propose-not-send engine is saved from this session).
  - PR 4: a briefing with measured content only.
## 2026-12-07 — The nightly county job, made real and honest (helper D; draft PRs #1184, #1189 stacked on it, and the distress-signals PR)

- **What it was.**
  - A BullMQ worker nothing started.
  - Its tax-delinquent step was a stub "queued for browser scrape".
  - With no comps, it priced land from a hardcoded per-county median table, and it stored the mean as the median.
  - Every upsert failed: `county_markets` had no unique (state, county) index, and the error was swallowed.
  - It fetched ATTOM directly on AcreOS's key for up to 50 counties a run, uncapped. So did the blind-offer wizard's county comps route, for any org, uncharged.
- **#1184 (wire + honesty).**
  - Runs daily at 23:00 UTC on the shared runtime: window gate, `withJobLock("county_assessor_ingest")`, roster row, per-county isolation, run summary in `background_jobs`.
  - Counties come from what orgs work (target counties, properties, leads, imported tax-sale lists).
  - Statistics come only from recorded sales on kept public-record parcels. With fewer than 5 arm's-length sales, a county gets NULL plus `stats_status`.
  - Migration 0322 adds the provenance columns and the unique index.
  - Column meanings are in the job's header; the deal machine reads them.
- **#1189 (registry + budget).**
  - ATTOM is reached only through `providerRegistry`. The county comps route runs on the org's own key, or on its credit pool debited before the call, and only on a tap.
  - The nightly vendor lane needs both of these, so it is off today:
    - the licence register to permit storing ATTOM figures for every org (it does not);
    - `PLATFORM_DATA_MONTHLY_BUDGET_CENTS` (unset = 0 = off), enforced by an atomic `agent_budget_envelopes` counter.
  - New gate `attomOnlyThroughRegistry`. `titleSearchService` and `zoningService` remain registered debt (2): direct ATTOM calls on the platform key, uncapped.
- **Distress signals PR.**
  - `getCountyDistressSignals(orgId, state, county)` reads the org's own `tax_sale_listings` only, with amounts never stated shown as null.
  - It is served in `/api/tax-researcher/county-summary` and shown on County Detail.
  - No licensed county open-data delinquency source is registered, so none is used.
- **Proof.** Mutation-falsified throughout (unwire, fallback, mean, raw ATTOM in route or job, licence, budget cap, confirm, LAND→SFR, reservation, org predicate, not-stated-as-0). Real-DB suites cover selection, stats, budget concurrency (12 racers, cap holds exactly) and tenant isolation.
- **Needs the founder.**
  1. A platform data budget (spend hard-stop).
  2. An ATTOM contract that makes the licence register storable. Without it the nightly vendor lane stays closed whatever the budget.
  3. Whether to retire the two remaining direct ATTOM callers.
- **Next.**
  - The county parcel pipeline (`countyPipeline.ts`) keeps only apn/acres/address/assessed/zoning. Make it also keep the mapped `lastSalePrice`/`lastSaleDate` (FL DOR `SALE_PRC1` etc.) into `parcel_snapshots`. Until it does, most counties read `no_source`.
  - Verify ATTOM's county sales-history endpoint shape (carried over unverified).
  - The data co-op's `county_market_rollups` (k≥5, consenting orgs) is a separate, privacy-floored aggregate; do not merge the two.
  - Noticed, not fixed: `/county-summary`'s `delinquentLeadsCount` counts every lead in the state with no county recorded, not delinquent ones.
## 2026-12-07 — Production rollback and every flyctl install call commands that exist; a gate keeps it so (draft PR, lands after #1176)

- **Defect (staging run 47760048664).** The health check failed, and "Auto-rollback on Failure" went green while printing `Error: unknown command "list" for "flyctl releases"` and then "Rollback complete". `setup-flyctl@master` installs the latest flyctl, 0.5.27, which has no `releases list` and no `releases rollback`. The step was `continue-on-error` and deployed a `registry.fly.io/<app>:<version-number>` tag that Fly never creates. The continue-on-error register justified it with "a failed rollback is reported in the log", which was false.
- **Same defect in production (`deploy.yml`).** The pre-deploy baseline ran `flyctl releases list` under `set +e`, so it yielded nothing on every deploy, and only the machines-image fallback ever worked. The second rollback fallback (`flyctl releases rollback --yes`) could never succeed (`unknown flag: --yes`).
- **Fixes.**
  - Every setup-flyctl use is pinned to action SHA 98172f70 and flyctl `0.5.27`.
  - Production's baseline uses `flyctl releases --json` and tolerates both JSON casings. The dead fallback is removed, and its error says which case failed.
  - Staging is NOT changed here. The desk's audit found this PR duplicating #1173's staging cure, with a weaker smoke (no `|| STATUS="000"` guard, so a curl timeout killed the step under `bash -e` before any retry). This branch now merges the #1176 train and takes its `staging.yml` and register row unchanged, so it lands after #1176. The gate passes on #1173's staging (version-pinned, `releases --json`, `deploy --rollback`).
  - `borrower-cookie-e2e.yml` swaps its unpinned `curl fly.io/install.sh | sh` for the pinned action and renames its `fly` calls to `flyctl`.
- **Gate.** `tests/unit/flyctlCommandsExist.test.ts`.
  - It parses every workflow, reads `run:` blocks, finds `fly`/`flyctl` only in command position, and checks each command path against the commands flyctl 0.5.27 has (each verified with `--help` on the binary).
  - It requires every install to be pinned. Population: the member set must equal 5 files, with a floor of 25 invocations and 7 setup steps.
  - Canaries cover command substitution, xargs plus a line continuation, env prefixes, `if !`, `timeout N`/nohup wrappers, the short `fly` name, separators, echo prose and comments.
  - The first measurement missed both `timeout`-wrapped calls. They are now a canary shape.
  - Mutations, each red: production baseline back to `releases list`; one setup unpinned; the borrower installer restored; an unregistered file running flyctl. Against main's own staging and deploy it names exactly the 4 dead calls and 3 unpinned installs.
- **CodeQL and ratchets.** The first head tripped CodeQL (exponential backtracking in the `timeout` wrapper regex; an unanchored installer URL check) and two ratchets (a private shell comment stripper, an undeclared sweep budget). Fixed: the wrapper now reads GNU timeout's real option shape (a timing canary goes red at 30.6 s with the old regex), the installer check parses URLs, and the stripper is a shared registered helper (`tests/helpers/stripShellComments.ts`).
- **Not proven by this PR's CI.** `borrower-cookie-e2e.yml` runs only on schedule or dispatch; it wants one real run after landing (the staging rollback proof is #1173's).

## 2026-12-07 — Routes pass the organization they already hold; six more writes name it (tenancy: writes 224 → 218, omitted-org register 74 → 17; draft PR)

- **What.** 81 storage methods take an optional `organizationId` and add the tenant predicate only when it is passed. 55 customer-route call sites held `org.id` and did not pass it, so their writes ran by id alone. Ownership was checked one statement earlier, so none was a live cross-org write, but the safety lived in a different statement. All 55 now pass the request's organization. `task-runner`'s `pauseTask` and `resumeTask` take it from the route.
- **Six writes scoped** with the caller's organization, never the row's own: `setDefaultView`, `setConversationProject`, `createPaxProjectFile`, `markOptimizationImplemented`, `upsertOrganizationIntegration`, and `createNextRecurringTask` (which also refuses a parent from another org). Writes ratchet 224 → 218. Lint registers lose six entries, and the coverage ceilings drop 174 → 171 and 62 → 59.
- **Register.** `tenantKeyIsNeverOmitted` (the existing parse-based gate for this population) 74 → 17, and its stale `task-runner.ts` exemption is deleted. What is left is the founder's cross-tenant admin routes, public signing, and services that hold only the loaded row's own org. Passing that org would be a self-referential predicate.
- **Proof.**
  - `helperOrgScope.db.test.ts` has a new real-DB case: org B calling each changed helper on org A's row changes nothing, and org A calling it works. Unscoping `setDefaultView` or the Pax file-count bump turns it red.
  - Dropping one `org.id` from a route turns `tenantKeyIsNeverOmitted` red.
- **Corrected on the way.** I first wrote a second gate for this population and claimed no gate saw it. `tenantKeyIsNeverOmitted` already did. The duplicate was deleted before commit, and the existing register was lowered instead.
- **H0.** With #1160 (−2), #1161 (−6) and an honest #1162 (to 164), this PR's −6 brings the org-scoped-writes count to **150**, the H0 exit target.

## 2026-12-06 — Shared dead code: shared reachability 52 → 35 / 417 → 402 / 1 → 0 (PR #1166, landed in train #1171)

- **What.** Deleted 16 zero-reference shared exports and the orphan `shared/constitution/sentinel-ids.ts`; un-exported 13 internal-only shared symbols. No table, relation or export that Drizzle reads in `shared/schema*` was touched; five zero-reference Zod schemas there (four insert schemas, one enum) and one map were deleted.
- **Proved.** Three mutations, each red.
- **Left.** The server-only families (`unreachedExports` and `internalOnlyExports` need a server wave); `any` in client/ and shared/ (no gate counts it; a gate needs a decision); `assessHabitualness` (product call); `CONFIDENCE_BAND_VALUES` (a canonical value the server parser duplicates instead of importing).

## 2026-12-06 — Founder routes 81 → 64: five pages folded into tabs, twelve dead redirects deleted (branch `claude/founder-route-consolidation-*`, draft PR)

- **Measured.** `FOUNDER_ROUTE_BASELINE` 81 → 64 (`tests/unit/founderFourDoors.test.ts`; the H0-exit target was ≤ 70). Of the 64, 52 are pages and 12 are redirects. That split is now its own bidirectional ratchet (`FOUNDER_SURFACE_BASELINE = 52`), so a redirect is never counted as a page, and a page turned into a redirect cannot pass as a consolidation.
- **Folded (each capability is still reachable).** `/founder/money` → `/founder/admin/costs?tab=money`. `/founder/build` → `/founder/dispatches?tab=in-flight`. `/founder/team` → `/founder/dispatches?tab=roster`, where a roster card's `?agent=` link lands on the Queue tab with that agent's filter applied. `/founder/traces` → `/founder/pax-traces?tab=all`. `/founder/prompt-history` → `/founder/prompt-evolutions?tab=history`. Money, team and build were left over from the retired "five founder doors" model: no nav entry and no in-app link pointed at them. Traces and prompt-history were second views of data another page already shows.
- **Deleted redirects (no in-app, server-sent or email link reached them).** today, todo, v13, integrations, dsar, legal-holds, sub-processors, activation, ml-snapshots, etl, title-partners, and prompt-versions (its one in-app link, in `inspector/org.tsx`, was rewritten first; the same file's `/founder/agents` link now points at `/founder/agent-queue`). Links updated: the sidebar and `FOUNDER_NAV_DEEP_DIVES` (traces and prompt-history), the production-smoke and ux-crawl route lists, and runbook 04, which now names the real provider-health tabs.
- **Proved.** Mutations, each run on the ratchet and each red. Re-adding `/founder/traces` as a page fails 3 tests. Re-adding `/founder/todo` as a redirect fails 3. Turning `/founder/trends` into a redirect fails only the new surface gate; the old total-only gate stays green over it. A new test also checks that the parsed route population equals the substring scan. The vacuity floor on founder-routes.tsx is lowered 75 → 60, because it guards that the file was read, not the count. `founderReadinessLadderPlacement.test.ts` pins the same count separately and was moved to 64 alongside it. Gates, each read from a log file and not through a pipe: `npm run check` exit 0; `npm run build` exit 0; `npm run test:bundle-size` exit 0 (customer JS 7,269 KB against the 7,514 KB limit, 0 founder-only modules in customer chunks). Full `vitest run`: 25,281 passed and 2 failed, both the ladder pin above; after moving it, that file and the doors ratchet pass 25/25. Not run: real-DB suites (no local Postgres), and screenshots of the founder pages (they need founder sign-in).
- **Left, deliberately.** (1) Redirects that live links still use: `/founder/now`, `/founder/cockpit` and `/founder/financials` (server `actionUrl`s); `/founder/dashboard` (alert emails in `alertPolicy.ts`); `/founder/daily-digest` and `/founder/beta-analytics` (founder-digest email). Retargeting those server links is the next cut, and it is server work. `/founder/solene-chat` stays because deleting it would drop the `ROUTE_REDIRECTS` register below its own vacuity floor of 12. (2) The roadmap's W10.7 folds (`command` and `onboarding-funnel` into The Letter) are not done: they add queries to the read-and-close home, which is a product call. (3) Already-dangling and not touched: `dsarBreachAlert.ts` tells the founder to "review at /founder/dsar/recent", a path that never matched a route; `legal-readiness-data.ts` says "/founder/dsar + legal-holds operate it", but both have redirected to Bridge since before this change.

## 2026-12-06 — A Pax helper acts for the person who started it (draft PR)

- **Defect.** `spawn_subagent` ran its nested turn as `processChat(prompt, org, "pax_subagent", …)`, and every tool call inside the helper was judged as the user "pax_subagent". That name is on no team. So every scoped tool the helper tried was refused, even for the owner: delegated research could not read a deal or a property. And a member's own narrowed Pax controls (`effectiveControlsForMember`) found no override for "pax_subagent" and gave the helper the org's wider grant.
- **Fix.** The helper's conversation is still filed under "pax_subagent", but its tool calls carry the spawner's identity (`ChatOptions.actingUserId`, set by `spawn_subagent` from its own caller). An unidentified spawner (a scheduled run) yields an unidentified helper, the same standing the spawner had. The helper can do exactly what its spawner could, no more and no less.
- **Proof.** `paxSubagentActsForItsSpawner.test.ts`:
  - **Behaviour,** through the real `executeTool`: a member's id reaches the helper, and a missing id reaches it as null, not as a borrowed name.
  - **processChat's side,** by TypeScript parse of `executive.ts`: every `ExecuteToolOptions` literal takes `userId` from `actingUserId` for a sub-agent, and every `executeTool(` call passes one of them.
  - **Mutations,** five, each red: the spawner id dropped; both literals reverted; one reverted; the rule left only in a comment; the helper given the conversation name.
- **Checked, already gated.** The Pax role ladder (`intentScopes` + `userHasScope`) already holds every Pax tool to its declared scope. The support agent's dispatch refuses an unscoped side-effecting tool and checks every human the action answers to. This was the remaining gap on the Pax path.
## 2026-12-06 — D-6(d): a backup records what it holds, and the restore proof holds it to that exactly (PR #1119)

- **Defect.** The weekly restore proof compared a restored dump with LIVE production within 20% (plus 25 rows of slack), so a backup missing a sixth of the leads passed.
- **Fixed.** `dumpWithManifest()` (server/jobs/dbBackup.ts) opens a REPEATABLE READ transaction, exports its snapshot, reads the crown-jewel counts inside it, and runs `pg_dump --snapshot=<id>`, so the counts and the dump are the same state. The manifest is uploaded FIRST, beside the dump (`<key>.manifest.json`); a backup succeeds only if both land. `runBackupRestoreVerification` fetches it and requires exact parity (`compareRestoreToManifest`, server/jobs/backupManifest.ts). A backup from before manifests falls back to the live comparison, and the result says `basis: "live"`. A manifest that exists but cannot be parsed is a failure, never a fallback.
- **Proof.** Real DB: a row inserted between the snapshot and the dump is in live, but in neither the manifest nor the restore. The real verifier, run on a real dump through mocked S3, verifies an exact manifest, fails and pages on one that is one lead off, and falls back for a manifest-less backup. Mutations: dropping `--snapshot` → `restored 17 rows; the backup's snapshot held 16`; ignoring the fetched manifest → 2 red.
- **Still the founder's.** Provisioning `DB_BACKUP_S3_BUCKET` and the AWS credentials (until then both jobs are config-dormant, and the deadman says so).
## 2026-12-06 — Auth audit S1s closed: only the owner makes admins; only admins touch the org's credentials (AUTH-1/2/3/5/10; branch `claude/settings-need-admin-1796563649`, draft PR)

- **AUTH-1 (S1).** `POST /api/organization/invitations` let an admin invite an `admin` (accepting writes `invite.role`), and `…/:id/regenerate` let an admin mint a fresh link to the owner's admin invitation. Both now refuse unless the caller is the owner, matching `PATCH /api/team/:id/role`. A refused regenerate leaves the old link working.
- **AUTH-2 (S1).** 25 routes that write the org's sending and integration credentials ran `isAuthenticated, getOrCreateOrg` only, so a `member` could replace the org's Twilio account, API keys, BYOK channels, email domains, email and mail sender identities, phone numbers and Pax connectors. Each now carries `requirePermission("canAccessSettings")` (owner/admin), the role table's own settings flag.
- **AUTH-3 (S2).** Three fetches of customer webhook URLs followed redirects past `validateUrl` (first hop only); `POST /api/webhooks/test` reported the status back, a port probe. All now `redirect: "manual"`, and the test route needs the settings gate. **Found while closing it:** the MLS connector fetched the org's typed base URL with no SSRF check and returned the body; it is now checked and not followed.
- **AUTH-5 (S2).** A member could send, update or A/B a campaign though `canCreateCampaign` is false for members; the send-email/sms/direct-mail, update, variant, winner and A/B-test routes now require it.
- **AUTH-10 (S3).** Invite accept skipped the email match when the account had no email; it now refuses.
- **Proved.** `teamAuthority.realdb.test.ts` (21 tests, real routes, real role lookup): owner/admin/member across invites, regenerate, accept, one request per credential family and the campaign sends. `orgCredentialWritesNeedSettings.test.ts`: the population is every caller of 21 credential writers in `server/`; every route calling one must carry a settings-level gate (floor 25), every non-route caller is classified, writers are pinned to their defining files. `customerUrlFetchesStayChecked.test.ts`: every file that calls `validateUrl` fetches only with `redirect: "manual"` (per-file floors), plus the MLS refusal on four internal URLs. Mutations: 9 of 9 red (each guard removed, the accept check reverted, a new unlisted writer wrapper, a dropped redirect, the MLS check removed).
- **Left.** AUTH-4 (S2: owner opt-out suppresses every identifier submitted though only the email was verified — needs a design call), AUTH-6 (S2: no way to remove a team member — a new route), AUTH-7/8/9 (S3). Not covered by the audit: Pax tool dispatch's permission ladder, `/api/outreach-*` mail sends by members, `/api/mailbox` (per-user mailbox; looks intended).

- **CodeQL follow-up (critical, server-side request forgery at the webhook test).** The flagged line was AUTH-3's own edit, but the flow under it was real: `validateUrl` resolved the customer's host name and `fetch` resolved it again, so a name answering public to the check and private to the connection (DNS rebinding) reached AcreOS's network. `POST /api/webhooks/test` now sends through `safePinnedPost` (`server/services/mail/safeFetch.ts`, beside the pinned GET): resolve once, refuse unless every address is public, connect to exactly that address, never follow a redirect. A connection failure is a 502 `ENDPOINT_UNREACHABLE` rather than a 500. `customerUrlFetchesStayChecked` counts the pinned client as a checked call and now names this route, because its per-file floor was met by the file's other fetches: deleting the call outright stayed green until then. Proved by a rebinding test (the name `localhost`, checked as a public TEST-NET address, never reaches a server on loopback) and four mutations, each red. CodeQL may still flag this call, since posting to a customer's URL is the route's purpose; if so, that alert is a dismissal for someone with code-scanning access.
- **Every customer webhook sender now uses the pinned client (AUTH-3 completed).** The deliveries had the same check-then-fetch rebinding gap as the test route: `dispatchWebhook` (integration webhooks, with its retry), `dispatchWebhookEvent` (public API subscriptions), `dispatchTeamEvent` (Slack/Teams), the Slack/Zapier/Make connector senders, the agent `call_webhook` action, and the `webhook` job handler. All seven now send through `safePinnedPost`, which gained a `method` option, an optional capped response body (for error messages) and a `timedOut` flag. Tests stub the SOCKET, not `fetch` (`tests/helpers/pinnedNet.ts`: it intercepts only requests carrying a pinned `lookup` and records the address each would connect to). So `outboundWebhookSenders` now asserts, per sender, that the connection goes to the checked address, that a name rebinding after the check still connects there, and that `fetch` is never reached. Its completeness parse allows no stored-URL `fetch` outside the founder-registered title-partner sender. Seven suites that pinned `fetch` were rewritten to the new truth. Five mutations, each red: connect to a second resolution; a sender fetching beside the pinned send; the answer body not read; the timeout not flagged; a refusal falling through to `fetch`. **Also fixed:** `webhookActiveFlag` read the webhook-test handler through a fixed 2,600-character window, and the CodeQL change pushed `signed: !!signingKey` past it. Branch CI would have gone red. It now reads the handler's own span, with a length floor. **Left:** the GET fetchers of customer URLs (Pax browse, deal-room file import, the MLS base URL) still check then fetch; `safeHttpsGet` is the pinned GET they could move to.
## 2026-12-06 — Monolith split (H0 exit): runScheduledJobs 5,378 → 4,880, storage.ts 1,614 → 1,329 (branch `claude/monolith-split-1796585308`, draft PR)

- **Moved, verbatim.** The Solene job family (self-audit, morning pulse, continuous tick, loop-stall watchdog with its debounce state, agent-claims expiry, weekly retro, monthly team-member review, quarterly arc review, team-system audit) → `server/jobs/soleneJobs.ts`; the scheduler keeps the same start calls in the same order. Storage: agent configs → `server/storage/agentConfigRepo.ts`; dashboard stats + activity log + usage tracking → `server/storage/workspaceActivityRepo.ts` (both mixed in by the existing `Object.assign`); four IStorage declaration sections → `server/storage/{vaEngine,analytics,closingServicing,evaluation}Contract.ts`, which IStorage now extends. Orphaned imports left both monoliths. No logic, name, schedule, lock or TTL changed.
- **Measured.** `node scripts/ratchet.mjs --measure`: run-scheduled-jobs-linecount 5,378 → 4,880, storage-linecount 1,614 → 1,329; both baselines lowered in the commits that earned them.
- **Gate.** `tests/unit/monolithSplitPreservesPopulation.test.ts` (+ `tests/helpers/monolithPopulation.ts`, snapshot recorded from `origin/main`): by parse, every call in `runScheduledJobs()` in source order with its guards, every registration reachable from it (trackInterval interval + locks, scheduleSelfRescheduling name/interval/initial delay, withJobLock name/TTL, setTimeout delays), every reached function, every service call (static, `import().then`, and `await import` bindings); every storage facade method (class + each mixin, checked against the runtime prototype), every IStorage member, and no method defined twice. Vacuity floors on each. Branch vs main: identical on all axes (628 entry calls, 396 registrations, 354 functions, 218 service calls, 689 facade methods, 507 IStorage members, 0 shadowed).
- **Mutations, each red.** Unwire `startAgentClaimsExpiryJob`; double the morning-pulse interval; drop the per-week audit lock; drop a repo from the mix-in; delete `trackUsage`; drop a contract from IStorage's extends. An independent audit then got three past the first version (a start call behind `if (false)`, a stubbed `await import` service call, a mixin shadowing a method); the gate was hardened and all three, plus duplicate and reordered start calls, now go red.
- **Found, not fixed (someone else's gate).** `tests/unit/purposeLedgerCensus.test.ts` resolves a storage reader only through the file its caller imports (`server/storage.ts`), so a reader living in a mixed-in `server/storage/*Repo.ts` is invisible unless its name matches `DIRECT_READ`. Moving the team-performance aggregates made `GET /api/team/performance` read as a stale DEBT entry while it reads the same rows — so they were left in storage.ts. The census should treat importing `server/storage.ts` as importing every repo in its `Object.assign`.
- **Left.** Stale prose pointers to the old location in `scripts/migrate.mjs` (comments at the solene_audit / morning_pulse tables) and `tests/simulation/campaign/founder/simkit.ts` (line-number comments, already stale before this wave); the generator scripts' output pointers and `dailyWindowGate.ts` were corrected. The mixin repos are untouched pre-existing files; only new files were added under `server/storage/` and `server/jobs/`.
## 2026-12-06 — Two customer-route writes now name their organization (tenancy ratchet 224 → 222; draft PR #1160)

- **What.** Two UPDATE statements keyed on a row id alone now also carry the request's organization:
  - `routes-organization.ts`: the NPS prompt "shown" mark, now scoped by `orgId`;
  - `routes-outreach-mail.ts`: the per-piece QR code mint, now scoped by `org.id`.
  Neither was a live cross-tenant write, because each followed an org-checked read. Now the write checks the organization itself. Both routes leave the org-scope lint's route-widening register (rule 2: 80 → 78).
- **Corrected after audit.** The first version also "scoped" five more writes:
  - the three invitation writes (`routes-organization.ts`);
  - the title-partner webhook (`routes-title-partners.ts`);
  - the founder's legal-hold release (`routes-legal-holds.ts`).

  Each compared the organization to a value read from the SAME row, which had been loaded by id or token with no organization in hand. That predicate is true by construction: it cannot narrow which row is written, so it lowered the ratchet without changing anything. The independent audit on #1160 caught it. The five predicates are reverted and their baseline entries restored, with the reasons that were already on record: the invitation is resolved by its bearer token before the acceptor belongs to the org, the webhook resolves the order by its id, and the legal-hold route is founder-only.
- **Proof.** `orgScopedWritesRatchet` 12/12, with the baseline at 222. Reverting either remaining predicate turns it red. `node scripts/check-org-scoped-fetch.mjs` exits 0.
- **Triaged, left on purpose.**
  - `routes-misc.ts` Twilio recording-status: the call SID is what resolves the org, so the route stays in the widening register.
  - `routes-deal-rooms.ts` (6): a room is shared across organizations by its participant list.
  - `autonomousDecisionExecutor.ts` (20) and the founder routes (`routes-cmo`, `routes-rosy-river`, `routes-founder-intelligence`, `routes-admin`, the founder escalation resolve): founder or platform rows, some with a nullable organization.
  - `routes-dsar.ts`, `routes-support-saved-replies.ts`: the organization column is nullable.
  - `routes-misc.ts` SMS status by Twilio SID: a webhook with no organization in hand.
- **Lesson for the H0 count.** A same-row organization predicate is a tautology, not a scope. The writes ratchet credits it today, so the H0 ≤ 150 number can be met on paper without changing one reachable row. Closing that hole in the gate is assigned to the tenancy wave (#1162).

## 2026-12-06 — Buyer qualification and the voice-call lead write stay within their organization (tenancy ratchet 224 → 218; draft PR #1161)

- **Voice-call AI (`voiceCallAI.ts`, 1 write).** The CRM step updated the lead by id alone, from the transcript's `leadId`. It now also requires the transcript's organization, so a transcript can no longer update another organization's lead through a foreign `leadId`.
- **Corrected after audit: the seven transcript writes are left unscoped.** The first version added `eq(callTranscripts.organizationId, transcript.organizationId)` to each step's write-back. The transcript had just been loaded by id alone, so that predicate compared the row to itself: true by construction, it narrowed nothing. The independent audit on #1161 caught it. The only production entry is the Twilio recording webhook, which resolves the transcript by `CallSid`, so there is no organization in hand to scope by. The seven predicates are reverted and the baseline entry (7) is restored.
- **Buyer qualification (`buyerQualificationBot.ts`, 5 writes and every read).** The six id-taking methods (`runFinancialCheck`, `runBackgroundChecks`, `assessFinancingReadiness`, `generateAssessment`, `generateQualificationReport`, `updateQualificationStatus`) now take the organization first and carry it in the qualification read, the buyer-profile read and the write. The routes already checked ownership (`requireOwnedQualification`) and now pass `req.organization.id`. Scoping only the writes would have moved `assessFinancingReadiness` between the lint's registers rather than off them, so the org is threaded through instead.
- **Ratchets lowered.** `orgScopedWrites.baseline.json` 224 → 218. The org-scope lint's registers lose six entries (rule 1: 96 → 95, rule 2: 48 → 43). Their ceilings in `orgScopedFetchCoverage.test.ts` had drifted far above the registers, and are now set to the measured counts plus the documented +4 headroom: 174 → 99 and 62 → 47.
- **Proof.** Reverting the lead write's predicate turns `orgScopedWritesRatchet` red; the lint's stale check forced the six register deletions. `buyerQualificationClaimsOnlyWhatIsVerified`, `urlIdTenancy` and `routeGuardMatchesAuthority` pass.
- **Independent of** the seven route writes in the other tenancy PR; whichever lands second rebases its baseline JSON.
## 2026-12-06 — Org erasure completes for orgs with photos, messages and other rows that have no tenant key (branch `claude/org-erasure-completes-*`, draft PR; data audit D-1, #1099)

- **Defect.** `deleteOrganization` deletes by `organization_id` / `org_id`. A property photo, campaign variant, support message, checklist or workflow run has neither and hangs off its parent under a NO ACTION key, so `DELETE FROM properties` failed on every pass for any org that had uploaded one photo. The run returned `orgRowDeleted: false` and the customer's records stayed. The admin route also said "Erasure complete" whenever the residual list was empty, even with the org row still there.
- **Built.** `server/services/orgErasureEdges.ts`: every key that can stop an erasure this way is read from `pg_constraint` on each run and carried out by its written decision — `delete` (the customer's own records), `detach` (platform records that only point at the customer: the link is set NULL), `retain` (another organization's row — a bid on this org's listing, a two-party sale, a servicing record naming this org as owner: kept and reported by name with the reason). They run inside the existing multi-pass loop, deepest level first. An undecided key is never guessed at: it is reported by name. `OrgDeletionResult` gained `orgRowBlockedBy` and `detachedRowsByEdge`; residual reasons now carry the database's own message instead of "Failed query".
- **Two judgement calls for the reader.** (1) A help article written from the org's support ticket: an unpublished draft is deleted (unreviewed text lifted from the ticket), a published article is kept and unlinked. (2) Anything a second organization put in the frozen marketplace is retained, so an org with someone else's bid on its listing does not erase until a person resolves the bid.
- **Proved on a real database** (`orgErasureUnkeyedChildren.realdb.test.ts`). The population is enumerated in the test from `information_schema` with its own walk and must equal the register in both directions (39 keys: 27 delete, 3 detach, 1 delete-then-detach, 8 retain; 40 before main's migration 0321 made `workflow_runs.workflow_id` ON DELETE CASCADE, after which a run dies with its workflow and the edge left both the population and the register — audit D1, cured on merge with main). Every statement is EXPLAINed against the schema; every detach targets a nullable column. An org with one of each shape erases with no residual while a second org with the same shapes is untouched. Eleven mutations each turn a test red, including dropping the org predicate (cross-tenant delete) and adding a new undecided key to the schema.
- **Not done.** Rows written before this change are not affected either way (the walk is over the live schema, not history). The marketplace `retain` decisions need a founder ruling before the marketplace is unfrozen. Stored document bytes are unchanged (already deleted by org prefix).
## 2026-12-06 — Owner opt-out erases only what the requester proved (authorization audit AUTH-4, #1099; branch `claude/owner-optout-proves-what-it-erases-1796572916`, draft PR)

- **The defect (S2).** The public owner opt-out form takes an email, a phone and a mailing address and verifies ONE: the emailed link proves the email, the mailed code proves the address. Everything typed beside it was treated as proven. A stranger could confirm their own inbox next to a customer's lead's phone; the lead was suppressed in every org, and on a deletion request the founder's "Erase records" tap deleted it.
- **The choice (cloud lane's judgment, Muse told; the founder delegated it).** The two consequences split.
  - **Stop is honoured as given.** Every submitted identifier is still suppressed and every matched lead is still do-not-contact. A stop request is honoured by any reasonable means; over-suppression costs outreach, under-suppression costs a complaint.
  - **Erasure needs proof.** An approved deletion erases only records carrying the proven identifier (`verifiedIdentifierKind`: email for the link, address for the mailed code). The rest stay suppressed, never erased on this request — the CCPA treatment of an unverifiable deletion request. An approval that would erase nothing is refused rather than recorded as "executed". `keptUnproven` is recorded on the decision.
- **Visible where it matters.** The org's in-app notice says how many of its records matched only on a detail the requester did not prove, so a sabotaged lead is visible to the one party who can judge it. The founder's Decisions card shows proven vs unproven per org, and the erase button names the proven count (disabled at zero).
- **How provenance is read.** At matching, by the same read that finds the leads (`findMatchingLeads`, already the submit route's registered contact read): each org match records `provenLeadIds`, the leads that carried the identifier the chosen verification proves. Verification, the founder's view and the decision read only that record, so none of the three routes reads a lead's contact details. A first version re-read the leads at decision time; the purpose-ledger census (CI shard 2) flagged it as three new person-adjacent routes, and recording proof at matching removed the read rather than registering three DEBT entries. No migration (`org_matches` is jsonb). A match recorded before this change has no `provenLeadIds`, so nothing on it counts as proven and it can be stopped but not erased.
- **Proof.** `ownerOptOutErasesOnlyWhatWasProven.realdb.test.ts` runs submit → verify → founder view → decision, for an email-verified and a mail-code request, across four orgs, plus a match with no recorded proof (refused, kept, still do-not-contact). Nine mutations, each red: erase every matched lead; drop the nothing-proven refusal; mail code proves the email; proof = any matched kind; suppress only the proven identifier; silence the org notice; delete every matched lead's skip traces; record proof on any matched kind (2 red); treat a match with no recorded proof as all proven (1 red).
- **Corrected after audit (#1157 D1).** The org's notice first said, in fixed text, that unproven records "matched only on a phone number or address". On a mail-code request the address IS the proven detail, so the notice named the wrong one and contradicted itself. It now names the submitted details other than the proven one ("an email address or a phone number … they proved their mailing address"). A match recorded before proof was tracked says AcreOS did not record which detail matched, instead of "matched only on". Both wordings are pinned in the real-DB suite (email path, mail-code org D, legacy match). Two mutations went red: restoring the fixed wording (2 red) and dropping the legacy branch (1 red).
- **Left.** The 5-per-hour-per-IP limit still lets a determined stranger suppress (not erase) leads one request at a time. The org notice now says so per record; a founder-side burst alert on unproven-only matches would be the next layer.
## 2026-12-06 — A workflow that sends is a send: members cannot build, run or remove one (auth audit #1099, outside its scope; draft PR)

- **Defect.** No workflow route checked a role. A workflow's `send_email` step emails a contact from the org's connected account, and a `run_agent_skill` step can run `sendEmail`, `startCollectionSequence` or `enrichLead` (credits). So a member, who may not create or send a campaign, could build a sending workflow, turn it on, test-run it (a test run executes the steps for real), or install a sending template live.
- **Fix.** `workflowCanSend` (`shared/workflows/workflowCanSend.ts`) is the one rule, read by both the server and the workflow screen. Every step is presumed to send unless it is on the internal allowlist (`create_task`, `update_record`, `send_notification` (in-app), `delay`). Conditionals are read through both branches, and malformed steps are presumed to send. A workflow that can send needs `canCreateCampaign` to create, edit (if either the stored or the new steps send), turn on, test-run, install or delete. Quiet workflows stay open to every role, and every role may turn any workflow off. The gate (`refuseUnlessMaySend` in `routes-communications.ts`) runs inside each handler, because it depends on the steps. It answers 403 with `details.requiredPermission`. The screen disables "turn on" and "install" for a sending workflow when the role cannot send, and says why.
- **Proof.** `membersCannotAutomateSends.realdb.test.ts` runs against the real routes and real role rows.
  - **Refused for a member:** creating a sending workflow (direct, by skill, or nested in a conditional); editing a sending one; adding a send to a quiet one; turning a sending one on, by explicit `isActive` or by bare flip; test-running one; deleting one; installing a sending template. Each refusal is checked to have written nothing.
  - **Allowed:** a member may build, rename and delete a quiet workflow, and turn a sending one off. An admin may do each gated act.
  - **Rule:** every declared step type is internal or presumed to send.
  - **Population:** by parse of every route registration, each handler that calls `createWorkflow`, `updateWorkflow`, `deleteWorkflow`, `toggleWorkflow` or `testWorkflow` calls the gate. Floors: >1,500 registrations, each write found, and ≥6 routes.
  - **Mutations:** ten, each red — create ungated; the toggle gate left only in a comment; edit reads only the stored side; the toggle also gating "off"; test run ungated; install ungated; the classifier skipping conditional branches; `run_agent_skill` counted internal; an unknown step presumed quiet; the gate letting any member through.
- **Left.** Onboarding provisioning (`server/services/onboarding.ts`) installs templates as the system at org creation. It is not a member's act and is not gated. The Pax tool dispatch still has no role ladder.
- **Corrected after audit (#1158 D1).** A member could still run a sending workflow through the scheduled-task routes: a task of type `workflow` executes the stored workflow's steps even when the workflow is off, and `/api/scheduled-tasks` create, edit, resume and run-now checked no role. Those four now go through `refuseScheduledTaskUnlessAllowed`. A workflow task whose workflow can send (or cannot be found) needs a role that may send. Pause and delete stay open, because stopping a send is always allowed.
- **Fixed on the way: a founder-only check that read the wrong key.** "agent_skill tasks are a founder instrument" was checked on `req.body.taskType`, while the runner switches on the `type` column, so `type: "agent_skill"` walked past it. The check now reads `type` (and the legacy `taskType`) on create and edit.
- **Population widened.** The parse now counts every route that schedules, edits, re-arms or runs a task (`scheduleTask`, `updateScheduledTask`, `resumeTask`, `runTask`), plus any direct `executeWorkflow` / `executeTask` call, besides the five workflow writes. A route counts as gated if it calls a gate, or if it confines itself to Pax prompt tasks: a parsed `.type === "pax_prompt"` comparison. That confinement is what keeps `/api/ai/scheduled-tasks` PATCH and run-now from reaching a workflow.
- **Mutations, each red on its own:**
  - ungating run-now: the population test and a behaviour test;
  - the founder check reading only `taskType`: the agent_skill test;
  - dropping the `pax_prompt` confinement from the Pax run-now: the population test.

  The suite is 17/17 on a real Postgres, with the engine spied so nothing is sent.

## 2026-12-06 — Members cannot make the org send: mail, credit packs, sequences (auth audit #1099, outside its scope; draft PR)

- **Defect.** `POST /api/outreach/mail/queue` and `/cancel/:shipmentId` carried only sign-in and org resolution. A member — who may not create a campaign, and whose campaign `send-direct-mail` is refused (AUTH-5, #1146) — could mail the org's list from the composer and spend its purchased credits on it. `POST /api/outreach/mail/credits/recharge` let any role start a credit-pack checkout on the org's card, though Billing's `POST /api/credits/purchase` is owner-only (`canManageBilling`).
- **Fix.** Queue, cancel and the (still refusing) EDDM queue need `canCreateCampaign` (owner, admin). The recharge needs `canManageBilling` (owner), the same gate as the Billing purchase. Quote and preview stay open to every role: they send and spend nothing. The composer disables Send for a role that cannot send and says so ("Sending mail needs an owner or admin…"); the credits tab disables the packs for a non-owner ("Only the account owner can buy credit packs."). Permissions still loading → the buttons stay live and the server decides.
- **Sequences, the same defect.** A drip sequence's steps go out as email, SMS and physical mail (`sequenceProcessor`), and no sequence route checked a role. So a member could build one and enroll the org's leads in it. Now creating, editing, step add/edit/reorder/delete, enrolling and resuming need `canCreateCampaign`. Deleting a sequence needs `canDeleteCampaign`, as deleting a campaign does. Pause and cancel stay open to every role, because stopping a send is always allowed. The sequences screen disables what the role cannot do and says why.
- **Proof.** `membersCannotSpendMail.realdb.test.ts` drives the real routes with real `team_members` rows: member and VA refused on queue, cancel and EDDM queue; owner and admin past the gate; admin, member and VA refused the recharge, the owner past it (refused by validation, so no Stripe call); a member may still quote and preview; no shipment row written. Population, by TypeScript parse of every route registration in `server/`: every handler that inserts a mail shipment needs `canCreateCampaign`; every handler that starts a credit purchase needs `canManageBilling`; every non-GET `/api/outreach/mail*` route is gated or named as spending nothing (quote, preview), and a stale name fails. Floors: >1,500 registrations, >15 mail routes, and both acts found in a handler body. For sequences: every handler that calls a sequence write naming what gets sent (`storage.createSequence`, `updateSequence`, `createSequenceStep`, `updateSequenceStep`, `reorderSequenceSteps`, `deleteSequenceStep`, `createSequenceEnrollment`, `resumeEnrollment`) needs `canCreateCampaign`; `deleteSequence` needs `canDeleteCampaign`; every non-GET `/api/sequences*` and `/api/enrollments*` route is gated or named open (pause, cancel). Twelve mutations, each red: queue ungated; the gate left only in a comment; cancel ungated; recharge on the campaign role; queue owner-only (admin locked out); EDDM ungated; a new ungated route elsewhere that inserts a shipment; enroll ungated; resume ungated; step update ungated; sequence delete on the create role; pause gated (a stop locked). Four handler suites (`ethicalOutreachCheck`, `freeTierFirstSend`, `outreachMailQueueIsOneOperation`, `routes-eddm`) mock the org without a role row; they now pass the gate through, with a comment naming where the gate is proven.
- **Left.** The Pax tool dispatch has no role ladder at all (already listed): a member's Pax can still call send tools. Workflows (`/api/workflows*`) can send, and their routes were not read in this slice — that is the next read. A sequence whose trigger is `new_lead` or `stage_change` enrolls leads on its own; it is gated at creation, which is enough while only the creator's role matters.
## 2026-12-06 — The E2E token bypass is staging-or-local only (authorization audit AUTH-7, #1099; branch `claude/e2e-token-staging-only-1796573248`, draft PR)

- **The defect (S3).** `X-E2E-Auth-Token` skips Clerk and every rate limiter for whoever holds `E2E_TEST_AUTH_TOKEN`. Only a comment kept it off production, and `customer-journey-audit.yml` documented the same secret as gating "the production test-auth bypass header". Whether the secret is set on the production Fly app cannot be read from here.
- **The fix.** `e2eTokenAuthValid` (the one function every consumer goes through) now refuses the token on any Fly app outside `E2E_TOKEN_FLY_APPS` = {`acreos-staging`}, even when the secret is set. It is an allowlist, so a renamed or cloned production app does not inherit the bypass. Off Fly (local, CI) it works as before. At boot, a token on a disallowed app logs an error but does not refuse to start: the door is already shut per request, and crashing production over a secret would trade a closed door for an outage. The workflow comment now says staging.
- **Proof.** `e2eTokenStagingOnly.test.ts` checks the verdict per Fly app (unset, staging, `acreos`, a renamed prod, the two sidecar apps) through `e2eTokenAuthEnabled` and `isE2eTestTraffic`. It also pins the population: no other server file reads the secret or the header (floor > 1500 files read). Four mutations, each red: production on the allowlist; a denylist instead; the request check removed; a second reader of the header.
- **Founder item.** If `E2E_TEST_AUTH_TOKEN` is set on the production app, unset it (`fly secrets unset E2E_TEST_AUTH_TOKEN -a acreos`). After this ships, production logs `[e2e-token-auth] … set on a Fly app that may not honour it` at boot if it is there.
## 2026-12-06 — Risk-money audit M9: a mis-recorded rent payment can be voided (cloud lane, draft PR)

- **Defect (#1099 M9, S2).** No route could correct a rent payment once recorded. A $14,000.00 typo for $1,400.00 cleared every open month, left $11,200 of "unapplied credit", and inflated the summary, YTD and month-to-date totals for good. The landlord's only remedy was a support ticket.
- **Built.** `POST /api/rent-payments/:id/void` (owner/admin only, reason required, 3–500 chars) → `voidRentPayment` (`server/services/rental/paymentVoid.ts`). A void edits nothing and deletes nothing. It writes a REVERSAL: a second `rent_payments` row with the negative amount, the same `received_at`, notes naming the original and the reason, and `operation_key void:<id>`; one negative allocation line per original line; and each cured charge reopened by exactly what it was credited. Every reader that SUMS `amount_cents` nets out untouched, in the period the money was mis-recorded. The ledger marks `voided` / `isVoidReversal`, drops both halves from unapplied credit, and the summary's `payments_count` excludes both. Rent Roll: a Void action per payment (owner/admin, not for Stripe-collected or already-voided payments), a reason dialog, struck-through original with a Voided badge, and the reversal shown beside it.
- **Refused.** A payment collected through the landlord's Stripe rent checkout (409 `COLLECTED_ONLINE`: the money really moved, so it is refunded in Stripe); a reversal (400); a second void (409 `ALREADY_VOIDED`, by an existence check under a row lock AND the existing unique `(organization_id, operation_key)` index; the route unwraps Drizzle's wrapped 23505).
- **Proved.** `rentPaymentVoid.realdb.test.ts`, 7 cases through the real routes on a real database, reading the ledger and summary back as the Rent Roll does. Nine mutations, each red: no charge reopen, zero-amount reversal, count unfiltered, Stripe guard removed, permission removed, reversal voidable, unapplied list keeps voided, already-voided check removed; and the row lock removed, which went red until the 23505 unwrap was fixed and is now held by the index too (two layers). 24 related suites, 319 tests, green.
- **Left.** (1) Clearing a charge sets its legal posture back to `ok` (`paymentPosting.ts`); a void reopens the balance but does NOT restore a notice-to-vacate posture the payment cleared. The response says so and asks the landlord to set it again. Restoring it would need the prior posture recorded on the allocation line, which it is not today. (2) Editing a payment's amount in place is deliberately not offered: void and re-record keeps the history a court exhibit needs. (3) Not walked in a browser.
## 2026-12-06 — Partial refunds reach both ledgers once (risk-money audit M8, #1099; branch `claude/partial-refunds-post-once-*`, draft PR)

- **Defect.** `charge.refunded` carries `amount_refunded`, the charge's CUMULATIVE refunded total. The financial ledger posted that whole total under the latest refund id, falling back to `charge_<id>` (current Stripe API versions send no refund list), so a second partial refund was either dropped on the same key or posted the total again. The GL was keyed on the charge alone, so the second refund never reached it at all.
- **Built.** `postChargeRefundToDate` (`server/services/financial-ledger.ts`) and `recordStripeChargeRefunded` (`recognitionWorker.ts`) now each take a per-charge advisory lock, sum what is already booked for the charge (legacy key included), and post only the difference under a key naming the to-date total (`stripe:refund:<ch>:<toDate>`, `charge.refunded:<ch>:<toDate>`). Redelivery, events out of order, and a replay of an older dead letter all add nothing. Dead letters now carry the to-date total, and replay goes through the same function; dead letters recorded under the old shape still replay through `postRefund`.
- **Proved (real Postgres).** `partialRefundsPostOnce.realdb.test.ts`, 5 cases: two partial refunds each delivered twice, events out of order, a refund already booked under the legacy keys, three concurrent deliveries, and dead-letter replay (a stale replay adds nothing; a refund recorded only as a dead letter is posted). Mutations: posting the cumulative amount → 3 red; dropping both locks → the race case red; GL counting only the legacy key → 4 red. `refundGuarantee.realdb`, `refundPostingSurvivesGlFailure`, `financial-ledger-wiring` and `chartOfAccountsSeedIsIdempotent.db` are rewritten to the new keys (assertions kept, not deleted).
- **Not done.** Existing production rows are not rewritten: a charge whose refunds were dropped before this change stays short until someone reconciles it against Stripe, and that reconciliation is the founder's call (a production read).
## 2026-12-06 — Access that can be taken back (risk-auth audit AUTH-6 / 8 / 9, #1099; branch `claude/access-ends-when-revoked-*`, draft PR)

- **AUTH-6.** No route ever set `team_members.isActive=false`, so someone who had left kept reading every lead, deal and borrower; the closest option, demoting them to viewer, still let them read everything. `DELETE /api/team/:id` (admin or above) now removes access. Owners can't be removed (transfer first), only the owner removes an admin, and nobody can remove themselves. Every access path already honoured `isActive` (getOrCreateOrg, the org switcher, roleGuard, roleScope, the permission context); only the writer was missing. Accepting a new invitation reactivates the row at the invited role. Settings → Team gets a Remove button with a confirmation, and removed members show as "Removed — no access".
- **AUTH-8.** Shared deal links: `DELETE /api/deals/:id/share` ends every live link for the deal at once, the link is built from `APP_URL` (not the Host header), and minting needs `canEditDeals`. The gate is defence in depth: viewers were already refused by the read-only gate, and every other role holds `canEditDeals`, so the mutation that removes it stays green, and the PR says so.
- **AUTH-9.** `createNote` always mints the borrower-portal token; a create body can no longer choose one.
- **Proved.** `accessEndsWhenRevoked.realdb.test.ts` (8 cases, real routes and Postgres). The removal case ends with the removed member's own next request no longer reaching the org. Seven mutations; six go red, and the seventh (the `canEditDeals` gate, above) stays green for the stated reason.
- **Flagged, not built.** `POST /api/deals/:id/share` has no client caller, and the client has no `/shared/deal/:token` page, so a minted link opens a 404. It is built but unwired. Wiring a page or deleting the route is a product call.
## 2026-12-06 — One subscription per org: "Upgrade" no longer opens a second one (risk-money audit M1, #1099)

- **Defect.** The plan cards show "Upgrade to Pro" / "Switch to Starter" whenever a plan is not the current one, and the button always opened a `mode: subscription` Checkout. On a subscribed customer that is a second subscription: both bill, the org row names the newest, and in-app cancel and pause never reach the older one. When either later ended, `customer.subscription.deleted` found the org by customer and put it on the free tier while the other was still being paid for.
- **Fixed.** `/api/stripe/checkout` reads the customer's subscriptions from Stripe (`stripeService.liveSubscriptions`: active, trialing, past_due, unpaid, paused, incomplete) and, when one is live, returns a billing-portal session instead (`{ url, existingSubscription: true }`; the client already redirects to `url`). If Stripe cannot be read the request fails rather than guessing "none". The deletion webhook ignores a subscription the org does not run on; the update webhook ignores one that is canceled, expired or incomplete and is not the org's current one (a different LIVE one still takes over, for a re-subscription whose predecessor's deletion has not arrived).
- **Proved.** Four mutations (checkout guard, deletion guard, update guard, `incomplete` dropped from the live set) each turn exactly one named test red. The 38 billing/webhook/Stripe test files pass (462 tests).
- **Founder-side, not code.** Whether customers can switch plans inside the Stripe billing portal is a Stripe dashboard setting (portal configuration: "customers can switch plans"). If it is off, a subscribed customer reaches the portal and can cancel or update payment but not change plan there. Existing orgs that already hold two subscriptions are not found or merged by this change.

## 2026-12-06 — Field Scout photos save again (branch `claude/field-scout-photos-save-*`, draft PR; data audit D-2, #1099; migration 0324, renumbered from 0321 when main took 0321–0322)

- **Defect.** On a database built from this repository every DriveMode photo upload returned 500: 0003's stale shape keeps `field_scout_photos.filename` / `mime_type` / `size_bytes` NOT NULL and the route writes none of them. Under that, the route wrote `visit_id = 0` whenever the client named no visit — and DriveMode never does — which fails the visit foreign key on that shape and, on the canonical shape (no key), saved a reference to a visit that does not exist.
- **Fixed.** A photo outside a logged visit records no visit: `visit_id` is nullable (schema + migration 0324) and the route writes NULL. A `visitId` the client does send must be one of this org's visits for this lead, checked before any byte is stored (404 / 400). 0324 relaxes the stale 0003 NOT NULLs (nothing dropped) and corrects existing `visit_id = 0` rows to NULL; one DO block, mirrored in `scripts/migrate.mjs`.
- **Proved.** `fieldScoutPhotoInsert.realdb.test.ts` on a database built from the branch by `build-schema-from-repo.sh` (migrate, dry-run 0 would-fail, second run changes nothing, column mirror all passed): the route's exact insert succeeds with and without a visit; every NOT NULL the database enforces on both tables is one the schema declares; 0324 converges the canonical shape (its CREATE read out of migrate.mjs) and is idempotent. The same test on main's schema fails with the audit's error. Route tests: five new cases; two route mutations each turn tests red.
- **Noticed, not changed.** `getFieldScoutPhotosByVisit` / `getFieldScoutPhotosByLead` take no organization; every current caller checks the visit's org first.

## 2026-12-05 — Setback geometry moved to the server: customer bundle 7,817 → 7,510 KB (branch `claude/setback-server-side-*`, draft PR)

- **Why.** Four audited PRs (#1037, #1084, #1086, #1087) were parked because the customer JS total sat at 7,817 KB against the 7,820 KB ceiling. One line in the subdivision plan editor — a namespace import of turf for two `buffer` calls and one `booleanWithin` — put the JSTS geometry engine in the `parcel-detail` chunk.
- **Built.** `POST /api/subdivision/setback-envelope` (signed-in, org-resolved, zod-validated, 60 requests/min per user) computes the setback line and each lot's verdict from the shapes in the request; it reads no stored row. The computation is `server/services/subdivision/setbackEnvelope.ts`; the wire types and limits are `shared/subdivision/setbackEnvelope.ts`. The editor asks through `useSetbackEnvelope` (400 ms debounce) and now re-checks as the user edits, not only after a save.
- **Measured (production build, exact bytes).** Customer total 8,004,286 → 7,690,379 B (7,817 → 7,510 KB, −313,907 B). One chunk changed: `parcel-detail` 475,161 → 161,254 B. Founder bundle unchanged (2,644,740 B). The ceiling and the gate script are untouched; the ceiling now has 310 KB of room and is inside the 5% lowering rule (7,820 ≤ 7,510 × 1.05), so it does not have to be lowered in this PR — lowering it is the natural next step for whoever owns the budget.
- **What customers see that is different.** The line on the map is coordinate-for-coordinate the one the browser drew (pinned on six parcel shapes). Three results the browser reported as "no violations" are now said plainly: a setback deeper than the parcel ("leaves no buildable area"), a lot that could not be checked ("not checked"), and a lot drawn over a pond or other hole in the buildable area (now a violation). While a check is pending or has failed the old line is removed and the status reads "Setbacks not checked" with a retry — never silence, which is what a clean plan shows.
- **Fixed on the way.** New features were always tagged "Lot" whatever kind chip was selected (the draw handler read the chip value from when the map was built). The live re-check depends on the kind, so it is fixed here and pinned.
- **Proved.** 79 new tests in five files; 23 behaviour mutations and 11 import-form mutations each turn a named test red, with two controls staying green. `clientNeverImportsGeometryEngine.test.ts` parses every client file (999) and the shared modules they reach (89) and fails on any `@turf/*` or `jsts` import in any form.
- **A limit worth knowing.** Comparing lots with the line costs about a microsecond per vertex pair, and the first version of the limits admitted a request that took 22 seconds. The route now has a work budget (`maxLotCheckWork`, `maxTotalCheckWork`); lots beyond it come back "not checked". A 300-lot plat is checked in full.
- **Left.** (1) Four small `@turf` helper modules (about 8 KB before minification) remain in `parcel-detail` because `@mapbox/mapbox-gl-draw` depends on `@turf/projection` itself; JSTS is gone from every customer chunk. A check on the built chunk graph would catch a dependency bringing JSTS back; it belongs in `scripts/check-bundle-size.js`, which this PR was told not to touch. (2) A read-only viewer cannot run the check (it is a POST), but a viewer could not load zoning setbacks before either (also a POST), so nothing regressed. (3) Not walked in a real browser: the editor was driven over a fake map in tests; a signed-in staging pass over "Edit on map" with a parent boundary and two lots is the completing proof. (4) The setback distance is still the largest of front/rear/side applied to every edge — unchanged from before.
## 2026-12-05 — "Your first 5 letters mailed free" was false; the copy now says what happens (on `claude/free-letters-copy`, committed locally, unpushed)

- **Trace (what a free org with no own key and no purchased credits gets).** `resolveMailLane` (`server/services/mail/mailLane.ts`): own Lob/PostGrid key → own-account lane, no credits; otherwise the house lane, which needs a VERIFIED sender identity and a configured house account, and is pre-paid from PURCHASED credits only (`chargeHouseMail`; the monthly pool, trials and grants are excluded by predicate). No verified identity → refused before anything is queued. Verified identity but zero purchased credits → "paid from purchased credits only … Nothing was mailed." So `FREE_TIER_LIFETIME_PIECES` (5) is a lifetime CEILING on queued pieces for a free org, not postage AcreOS gives away. The monthly pool never funds house mail, so "every paid plan includes a monthly outreach pool" implied something the lane forbids and is gone.
- **Changed (words only).** `pricing-copy.ts`, `pricing.tsx` (comparison cell), `getting-started-checklist.tsx` ("on us"), and the three free-cap refusals in `routes-outreach-mail.ts`. No price, limit, credit weight, lane rule or tier touched.
- **Gate.** `tests/unit/noFreeLettersClaim.test.ts` walks string literals / template text / concatenations / JSX text with the TypeScript compiler API over an enumerated list of roots (code: client/src, server, shared, acreos, acreos-landing, acreos-onboarding; static: content, client/public, client/index.html), with per-root and per-known-file vacuity assertions and a falsification block over the old sentences. Mutation-checked: reinstating the old sentence in each of the four known files turns it red.
- **Not changed, flagged.** `server/services/mail/mailFlusher.ts` `bookFreeSendAcquisitionCogs` still books a free-tier shipment funded from the legacy `pool` lane as "Free first-send postage (D4 acquisition COGS)". It is internal accounting, gated to `fundingLane` pool/null, and unreachable for the current lanes; whether to retire it is the founder's call.
- **Held.** Not pushed: main's `paxResolverCoverage.test.ts` still asserts 242 (rule: wait for 244).

## 2026-12-04 — Staging smokes: one designed retry for the Clerk factor-two stall (PR #1025, landed on main `5317b6f0`)

- **Built (test harness only, no product code).** `tests/helpers/factorTwoStallRetry.ts`: when a sign-in attempt fails with the page still parked on `/auth#/factor-two`, sign in once more from a clean page load; any other failure, and a failed retry, fail the test as before. Both real-Clerk staging smokes use it (`tests/clerk-signin-smoke.spec.ts`, `tests/pax-shell-smoke.spec.ts` — their sign-in helpers were the same code). Every retry prints `[CLERK-FACTOR-TWO-STALL-RETRY]`, adds a Playwright annotation and, in CI, a workflow warning, so occurrences stay countable.
- **Why.** The stall was adjudicated transient and Clerk-side three times (most recently run 47367844141 on `477a6ef5`, first sign-in ended at `/auth#/factor-two`; settled re-runs green) and kept arriving as a fresh alarm.
- **Proved.** `tests/unit/factorTwoStallRetry.test.ts` 7/7; both mutations (factor-two condition removed; a third attempt allowed) turn exactly one test red each — re-verified first-hand by the PR's independent auditor (MERGEABLE WITH NOTES, zero defects). Real-browser run against a throwaway local stand-in for the sign-in page: stall-once passes with one marker, stall-always fails with one marker. CI on the head settled 20/20 with the only failures the held vendored-tar pair (Security Gate + Trivy Container Scan); merged by the desk and post-merge-verified on the new main: Deploy to Staging, Reconcile, Census and Health Check all SUCCESS, staging `/api/version` serving the merge SHA, and both real-Clerk smokes green on their first post-merge run.
- **Not proved.** The retry against real Clerk on staging — the stall cannot be forced, so the first natural occurrence absorbed by the retry is the completing proof.
- **Watch.** A stalled first attempt costs about 45 s inside the 120 s per-test timeout. If the marker starts firing on most runs, that is no longer a transient: read it as a first-sign-in defect, not as noise.
- **Desk note.** This entry was dropped from #1025 itself to avoid colliding with open PR #720, which also edits this file; the merge desk re-added it from the desk side, as promised to the builder. (The same cloud session measured main `477a6ef5` unsharded on one 4-core / 15 GB machine: `check:app` exit 0 in 3 min 51 s, `check:tests` exit 0 at the 151 baseline in 4 min 39 s, `db:build-from-repo` PASS at 773 tables.)

## 2026-11-24 — Gap-analysis build-lead session (11-06 → 11-24): report filed, 13 PRs open, 11 merged, 8 decisions queued

- **Report.** `docs/company/session-report-2026-11-06.md` — every PR the session opened with head/status, what merged, what stopped, both independent audit batches with dispositions, and the process notes (no `git stash` across worktrees; tsc under the heavy lock; merge-never-rebase once a PR is open; read verdicts from files).
- **Merged by Muse.** #481 (next-moves reconcile), #483 MHP, #486 agent, #487 land first-offer CTA, #491 nav honesty, #492 STR, #493 rent, #494 team, #495 commercial, #498 county list builder v0 (W4.10). #514 (S-HARDEN-3) closed → superseded by #719.
- **Open at report time (bring-currents onto `d86ca537` + audit-B fixes in flight).** #497 W2-TODAY (Muse's queue) · #499 signup trim (2ff85d5d: trim keyed on org-created-after-flag, fails closed; all 7 writers driven through real routes) · #500 parent-parcel scope · #501 docgen → /sign · #502 click-to-call (**needs ruling:** purpose-ledger `DEBT_BASELINE` +2) · #503 team invites (5df7f480, green) · #504 retire inert API-key card (8f04840e, green; minting gate being widened to named handlers) · #505 quick-offer launcher · #509 team notification sender · #510 lastBumpNote restore (green) · #511 rent copy follow-up · #512 signature content hash (adding signer-view hash echo) · #513 recharts Babel-helper dedupe (−97 KB; Sentry half retired in favour of main's). S-HARDEN-4 (connector senders) opening. #488 W4.11 stays DRAFT (parked on B10 / §B founder calls).
- **Decisions queued for Tom / Muse** (full write-ups in §3 of the report): (1) #502 DEBT +2 vs a `lead_contact_call` purpose surface vs an offset; (2) consent rule for operator-dialled calls (built written-only + DNC-refuses); (3) customer API keys — ladder hold vs a narrow read-only MCP key; drop `org_api_keys`?; (4) W3.7 webhooks — B8 stands; (5) #512 — pre-fix counterparty signatures stay "not recorded" vs a re-signing flow; (6) Slack/Teams webhook URL storage — encrypt in place / delete the layer / rebuild on Pax connector (owner recommends delete); (7) #488 `note_payoff` subject kind + B10 stages; (8) Wave-2 product calls per vertical (STR importer, commercial percentage rent + CC&R authoring, MHP split/billback, manual rent-charge route, agent commission loop, OD-5 relabels for STR/MHP/agent/commercial/developer); plus signup-trim scope (#499 open questions 7–8: post-trim orgs cannot move to a closed type from Settings; landing chips list closed types) and the docgen promissory-note/Reg-Z question.
- **Findings for their own slices** (§6): `PUT /api/generated-documents/:id` accepts any `status` (e-sign ruling; Wholesale-lane file); `lint:org-fetch` does not follow renamed `@shared/schema` imports (~15 in 8 server files); Pax `sendSlackMessage`/Zapier/Make senders unguarded (→ S-HARDEN-4); two offer stores with no UI on `offers`; `docs/esign/PROVIDER_BOUNDARY.md` §3 claims the hash was always recorded; mobile smoke J1 `/map` → `/maps` race; `check:tests` ratchet cannot run on a 7 GB machine.
- **Next.** Muse: rule on #502's DEBT raise and merge-order the bring-currents (#513 first — it buys ~97 KB under the 8,046 KB ceiling). Build lead: once the in-flight fixes land, the next unbuilt slice that clears the fences is **S-HARDEN-5: teach `scripts/check-org-scoped-fetch.mjs` to follow renamed imports** (a population defect found by S-HARDEN-3; expect new findings to triage), then the §6 `PUT …/status` e-sign fix if the Wholesale lane is quiet.

## 2026-11-23 — Subdivider item 1: the lot-pricing lock is gradeable, the legacy exception is retired (on `subdiv-gradeable-lock`, unpublished)

- **Built.** `POST /api/parcels/:id/pricing-rules/lock` now cites the PARENT parcel's newest `subdivision_feasibility` scenario (`latestScenarioForSubject` — subject AND engine in the query) and takes an operator-chosen `reviewDueAt` (required-nullable in the body, no default, past dates refused). With no scenario on file the prices still save, NO decision is recorded, and the response says so (`decisionRecorded: false` + `decisionWhy`). The decision rationale labels the grade coarse ("graded on the parent position: sold / abandoned — lot-level sell-through is not captured by this vocabulary"). The lock page gains the review-date input + "No set date" + the no-decision notice; the decision desk lists each lock as graded-on-parent or ungraded from the lock's own record.
- **Evidence law.** `LEGACY_DECISION_ROUTE_OWNER` is `{}` and `NOT_YET_GRADEABLE` is `[]` (both exception lists now empty). The three pinned `verticalReadiness` blocks were rewritten, not deleted; the hard-null review-date mutation on the real route turns `every decided vertical takes a review date` red naming `server/routes-lot-pricing.ts`. The analyzer's citation tracing learned one new shape (a lookup through the store's `latestScenarioForSubject` with a literal engine id) — the gradeable predicate is untouched.
- **Founder call B-4 (P1) was taken on the recommendation — flagged.** If Tom picks P2/P3, only the route change is redone.
- **Next.** Developer items 1–2 edit the same desk read model: they follow this slice. Post-merge: a staging lock on org 127's parent 1049 showing `scenarioIds` populated + a review date closes SD-DEF-2.

## 2026-11-21 — Gap slice 6 rebased: click-any-parcel owner lookup (EL-P1 A4-01) — supersedes PR #546

- **Built (rebase of #546, head `64584210`, onto main `420de7b3`).** A map parcel click (`nearby-parcels-fill`) and SinglePropertyMap taps now open the new `ParcelOwnerCard`, which runs the existing `POST /api/parcels/lookup` chain (cache → county GIS → BYO-Regrid); DriveMode enables it with the compact card and feeds a resolved county/state back so the overlay can draw. Carried verbatim from #546: `ParcelOwnerCard.tsx` (including the D1 `Verbs.RETRY` cure), `property-map.tsx`, `use-parcels.ts`, and both test suites. DriveMode was hand-composed onto PR #674: #674's computed `.map()` map ring and offline queued-honesty behaviour kept, wrapped in #546's `useMemo` on the fix, with #546's region state placed beside #674's `queuedCount`.
- **Honest uncovered state.** A 404 renders "Owner lookup isn't covered here" — no toast, no invented owner; a null owner says the source names none; a real failure shows an error with retry and is never labelled not-covered.
- **Fences.** No server, gate, registry, dossier, migration or census change — the lookup route already carries its purpose-ledger entry. Statewide and paid sources stay shut. No bundle ceiling or ratchet baseline touched: the client addition is an estimated ~5–9 KB minified, which needs the bundle-diet headroom (PR #676) — merge sequencing is diet first, this slice second.
- **Next.** CI settlement on the fresh PR is the completing proof (CI green on any #546 head has never been observed); after merge, the still-owed signed-in staging walk of map click → owner card joins the post-merge proof legs.

## 2026-11-15 — P2-6 S1: the /trust page — dark route, claims anchors, bundle offset (on `claude/p2-6-trust-page`, unpushed)

- **Built.** `client/src/pages/trust.tsx` — the dated trust surface (INV-1…INV-10 in their publishable tenses, D1 AI data flows, D2 arbitration explained, D3 succession/portability), modelled on /security, lazy-loaded at `/trust` in the customer App only. DARK: no nav/footer/sitemap/landing link, robots noindex. Every sentence is anchored verbatim in `scripts/audit-public-claims.ts` (`TRUST_PAGE_FILES`, per-member vacuity, and a /trust-only liveness check so a landing file cannot keep a deleted trust sentence "live"), each backed by a source paragraph naming the shipped code.
- **Measured (production build, exact bytes).** Customer 8,846,708 → 8,845,579 B (8,639 → 8,638 KB): offset −7,720 B, page +6,591 B. Offset = `__SENTRY_DEBUG__: false` in `vite.config.ts` (Sentry's documented flag; compiles out SDK debug logging that only prints with `debug: true`, which nothing passes — pinned by `sentryDebugLoggingStripped.test.ts`). Founder 3,005,177 → 2,997,457 B (2,935 → 2,927 KB). Ceilings lowered: customer 8,639 KB, founder 2,928 KB.
- **Flags for the founder (dropped from the brief's copy because no code or Terms backs them).** (1) "at least 30 days' notice" on assignment — Terms §19 states no notice period; (2) "Middlesex County" venue — Terms §14.4 says "Massachusetts or by phone/video"; (3) INV-3 narrowed to the two encrypted tax IDs that ship (org EIN/SSN, acquired-note payer TIN): `encryptContactRecord`/`CONTACT_SENSITIVE_FIELDS` have no production caller, and `routes-contractors.ts` stores `taxIdEncrypted` raw (TODO) — worth a fix slice; (4) no D1 "facts gatherer" exists (PR #574 is the refund tail model) — D1 is derived from `aiRouter`.
- **Next.** Founder reads the page on staging and decides publication/linking; S2 (the S-1 borrower letter) is the next session.

## 2026-11-15 — P1-9: founder-OS extraction — the client now builds to two outputs (session 2 of 4; this PR)

- **Measured (session 1, main `6b0332f9`).** The founder surface is 102 chunks / 1,094.1 KB gross of the 9,805 KB total JS (11.2%; 1,082.8 KB of it founder application code, only 11.3 KB shared vendor weight) against a 9,823 KB ceiling — 18 KB of headroom. Reachability, not a name pattern, is the measure: 20 of the 102 chunks hold no `founder`-named module (seven founder-gated pages at non-`/founder` URLs, founder-only helpers, seven lucide icon chunks). Zero customer-only chunks contained a founder-pattern module. Projected customer total after extraction: ≈8,710.5 KB, i.e. 1,112.5 KB of headroom at the unchanged ceiling (the memo's "≈112 KB" is an arithmetic slip, corrected in its erratum).
- **Built (this PR).** Two Vite outputs: the customer bundle (`dist/public`, base `/`, as before, minus the founder route tree) and a founder bundle (`client/founder.html` + `src/founder-main.tsx` → `FounderApp` → `dist/founder`, base `/founder-app/`, assets under `/founder-assets/`, built by `vite.founder.config.ts` right after the customer build; vendor chunks are duplicated per output on purpose). The founder route tree moved to `client/src/founder-routes.tsx` (80 `/founder*` routes + the six founder-gated pages at non-`/founder` URLs, 63 founder pages); App.tsx keeps `/founder-dashboard` (a legacy alias) and `/commissions` (its page is shared with Finance → Commissions). `FounderProtectedRoute`, `PageLoader`, `PageWrapper` and a cross-build `Redirect` live in `components/`; `pages/not-found.tsx` hands a path owned by the other build to a full page load, loop-guarded (`lib/cross-build.ts`). `server/static.ts` mounts `dist/founder` at `/founder-app` (same `.map` guard, pre-compressed siblings and immutable caching; a stale `/founder-app/*` chunk is a 404 text) and selects the shell with `shellFor(path)`: `/founder`, `/founder/*` and the six non-prefixed founder pages get `founder.html`, everything else the customer shell, both through `finalizeShellHtml`. The path list is one file, `shared/founder-surface-paths.ts`, read by the server and both bundles. No auth guard, middleware or API route changed — this is a build-time split.
- **Decoupled.** `command-center` no longer imports `components/founder/ai-console` (≈30 KB of founder code inside a customer chunk): its founder tab strip became a plain-`<a>` door to `/founder/agent-queue`, and the three panels (Team / Background / AI Ops) are tabs on that already-routed founder page — no route added. `TextArtifact` moved to `components/artifacts/text.tsx` (the old path is a one-line re-export for the founder-chat chain; `git rm` it once its two importers are re-pointed).
- **Gates.** `scripts/check-bundle-size.js --output customer|founder` (default customer; the founder run fails if `dist/founder` is absent, has its own floor and its own down-only ceiling in `bundle-budget.json`'s `founder` block; the customer run also fails if any customer chunk bundles a founder-only module, read from `dist/client-chunk-graph.json`; the founder graph is `dist/founder-chunk-graph.json`, so the second build cannot clobber the first). CI runs both. `stripSourceMapsFromDist` and the Sentry upload cover both outputs. `tests/helpers/clientRoutes.ts` reads BOTH route trees, so the founder-route ratchet (`FOUNDER_ROUTE_BASELINE` = 81) counts the union. New tests: `founderBuildIsServed`, `customerEntryReachesNoFounderCode`, `crossBuildNavigation`, plus founder/customer cases in `bundleBudgetIsDownOnly` and `sourceMapsAreNotServed`.
- **Owed (driver / session 3).** Replace the two placeholders in `scripts/bundle-budget.json` with the first measured numbers (customer total rounded up to the next KB — the 5% slack rule fails the ~11% drop until the ceiling is lowered; founder total rounded up 1 KB), tighten the founder `minJsFiles` floor in `check-bundle-size.js` to ~75-80% of the first measured chunk count, and browser-smoke every `/founder/*` route plus the six non-prefixed pages from the founder output (Clerk redirects and the service worker are verified in a real browser, not unit tests). Session 4: re-measure on the merged tree, lower the customer ceiling to measured + ≤1 KB, run the independent completeness audit, enumerate all 13 workflows for the SHA before fast-forwarding.

## 2026-11-15 — P2-5: skip-trace gate as feature — the FCRA defense file (PR #584)

- **Built.** The FCRA purpose/attestation trail is now readable from the customer's seat: a pure assembler (`server/services/fcraDefenseFile.ts`) projects the org's append-only `purpose_ledger` + `fcra_attestations` rows into a defense file; `GET /api/skip-tracing/defense-file` serves it as JSON or `?format=csv` (org-scoped, newest 1000 entries + truncated flag); the skip-tracing page gains a "Your FCRA defense file" section (attestation status, coverage, 10 most recent entries, honest zero state, CSV download) and one gate-copy sentence pointing to it. Suite: `tests/unit/fcraDefenseFile.test.ts` (9 tests). Landing fix round: the page's four dates now render through `lib/format.ts` (`formatDate`) instead of `toLocaleDateString`, per the date-format gate. No schema change; the route reads only the two trail tables, so the purpose-ledger census owes no registration (DEBT_BASELINE unchanged).
- **Why.** The trail was already the class-action defense file in substance — every lookup writes its purpose, justification and attestation into the append-only ledger before the vendor call, in the same transaction as the credit debit — but it was write-only from the customer's seat (R-6). Surfacing it makes the gate's protection visible and exportable at the moment a customer needs to prove permissible purpose.
- **Next.** Nothing owed in this slice; the trail's remaining consumers (support/DSAR exports) read the same assembler when their slices come.
## 2026-11-14 — Wholesale Leg 5: staging-walk package — on `claude/wholesale-leg5-walk-package`

- **Walk doc fixed** (`docs/evidence/2026-11-05/wholesale-journey-walk.md`, new on main; #478 still holds the old copy and is closed as superseded later):
  - step 2 is the concrete buy-box script, and step 3 now checks triage on prospects; the old version put both properties under contract, which triage never reads;
  - the acceptance moved to a new step 4b; 6b says five surfaces, matching 6a; step 9 expects `200`;
  - step 10 records the bundle figure for the exact SHA walked plus a served-string check;
  - new step 7b walks the §6.2 seller follow-up drafts.
- **Leg 4 §6.2 debt is closed by code, not a deferral.** The seller follow-up drafts were built in #533 (2026-11-09) and folded into #477, which merged 2026-11-14 (`7d0b2e1`): drafts are `generated_documents` rows, there is no send path, and `POST /api/signatures` refuses them. Leg 4 is complete on main.
- **Next.** All four legs are on main (#475 merged 2026-11-15). The rehearsal test `tests/unit/wholesaleJourney.realdb.test.ts` joined main in this PR and passes against main's real code. The staging walk runs once staging deploys (Muse confirms). The beta-demotion lift is its own PR, opened only on the walk's PASS (§12.3).

## 2026-11-14 — P1-17: schema-journal sync guard (PR #578, landed in the merge wave)

- **Built.** `lint:schema-journal-sync`, wired into the `check` chain immediately after `lint:schema-migrate-mirror`: `scripts/check-schema-journal-sync.mjs` fails when the drizzle journal and the `scripts/migrate.mjs` mirror drift apart. The legacy desync is frozen in `scripts/ratchets/schema-journal-sync.json` (baseline 224, every frozen entry at or below migration 0252); past that frontier the two sides must pair exactly, and the evaluator also fails if the frozen baseline count disagrees with the measured headline. Suite: `tests/unit/schemaJournalSync.test.ts`.
- **Why.** Journal/mirror drift was invisible until a migration landed on one side only; the guard makes drift a loud failure in the PR that causes it. Audit notes carried: the paired-deletion blind spot is a disclosed scope limitation (N1), and `freezePoint` is a one-line trust point — flag any future change to it per se (N2).
- **Next.** P3-1 (schema consolidation, I-7) is unblocked now that the guard is on main.

## 2026-11-10 — PKG-6a: price-figure truth for prose surfaces (detection only)

- **Built.** `tests/unit/publicCopyPrices.test.ts` + `tests/helpers/priceClaimScanner.ts`: scans docs/marketing/**, content/{marketing,emails,outreach,business,blog}/** and the compare/FAQ TSX for dollar figures beside a plan name, diffed against figures derived from `tier-pricing.ts` (annual-equivalent tolerance: whole dollar within $0.50, decimals within $0.01). Register of 23 mismatches + 1 plan-less figure + 10 comment-debt entries + 1 plan-content finding; none fixed here.
- **Debt to pay (separate PR).** 17× "Pro $41/mo billed annually" in 7 docs/marketing files (Starter's figure); `$20/$49`-era prices in content/business/{acquire-listing,investor-brief}.md and **content/emails/onboarding-sequence.md** (customer-facing); copy.ts "Pro unlocks the full Pax assistant" vs pricing-copy.ts Starter "Full Pax assistant".
- **Blind spots.** content/business/competitive-teardown.md excluded (competitor tiers share plan names; its AcreOS line "$49/mo for full Pro access" is stale); content/strategy/** and docs/*.md not scanned.
- **Open.** `publicPricingMatchesCanonical.test.tsx` fails on this VM with or without this change (two React copies via jsdom resolving from ../freebuff-walkdoc), so its clean-pass could not be re-measured here.

## 2026-11-10 — PKG-5c: AI-disclaimer surfaces wired (existing copy only)

- **Changed.** 12 surfaces now mount the existing `RequiredDisclaimer type="ai"` (no copy touched): Pax rail, Pax page, HelpPanel ticket thread, property-analysis chat, DecisionQueue (once per queue, not per card), inbox draft reply, offer generator, deal-detail (price recommendation + negotiation script), deal feed, due-diligence dossier, portfolio, portfolio optimizer. Registry: `shared/governance/aiDisclaimerSurfaces.ts` (present / added with `before` none|partial / covered-by-host / not-advice / founder-only); ratchet + canary: `tests/unit/aiDisclaimerSurfaces.test.ts` (also sweeps client/src for unregistered `/api/ai|pax/` callers).
- **Counsel flags (flags only).** ToS §7 vs terms.tsx §3 numbering; LQ-03 scope; client "ai" copy is shorter than server `DISCLAIMER_AI`. Listed in the registry.
- **Open.** `npm run check:tests` not run (OOM on this VM). 16 tests in inboxLeadPopulationUi / paxAskCardIsAnswerable / todaySkeletonsMatchTheirContent fail identically on the clean branch (pre-existing, not investigated).

## 2026-11-10 — PKG-6b: SES suppression path verified; suppression-write failures now fail the webhook

- **Changed.** `suppress()` / `recordSoftBounce()` no longer swallow DB errors; `ingestSesNotification` rethrows; the route calls new `releaseReplay()` (snsVerification.ts) when ingest throws, so SNS's retry of the same MessageId is processed rather than deduped. Successful ingests still dedupe.
- **Tests.** `sesSuppressionRoute.test.ts` (no DB: 401, retry arc, dedupe, eventType format-gap pin) and `sesSuppressionPath.realdb.test.ts` (real chain + SES mock). The realdb file SKIPPED locally (no Postgres); it has not been run.
- **Open.** (1) Production event format (`notificationType` vs event-destination `eventType`) is unverifiable from the repo; dual-format acceptance is a design call, not built. (2) A multi-recipient soft-bounce notification that fails midway and is retried re-counts strikes for recipients already written. (3) The SubscriptionConfirmation failure path has the same replay trap and was not touched. (4) Full `tsc` OOM-killed on this VM; not verified here.
## 2026-11-09 — Subdivision V1, Leg 4: decision desk (decision-loop closure) — on `claude/subdiv-leg4-api`, stacked on PR #462's branch, PR open, unmerged

- **What shipped.** The §6.1 desk: `POST /api/subdivision/decide` records pursue/pass through the decision kit (engine `subdivision_feasibility`, pack `subdivider`, the operator's review date), freezing the latest screen run as derived evidence; `GET /api/subdivision/parcels/:id/desk` is the read model — latest screen run, decisions, pricing locks labelled `ungraded_pricing_act` (§6.2 reconciled in the surface's own words; the lock route is untouched), and the §5.5 entitlement critical path (`shared/subdivision/criticalPath.ts`) measuring elapsed time against the decision run's own stated p50/p90 (ruling 3 — no county figure). The panel mounts on the subdivision tab after the screen section. §6.3 closes by construction: `/api/decisions/due` has no pack filter, and the outcome-loop suite pins a subdivider decision surfacing there.
- **Measured.** 87 new tests pass locally (critical path 27, decide route 21, outcome loop 6, desk panel 20, desk read route 13); fence suites pass unmodified; ratchets all pass, table-count measured 750 = baseline (no new table, §9.1 held); reachability and date-format lints pass at baseline. `check:app`/`check:tests` and the bundle figure are CI's on this head (both abort under this VM's memory contention; the stack's tree predates the bundle-headroom merge, so Build is expected to read over until the branch is brought current at merge).
- **Next.** Muse audits; lands after #462 in the cascade (bring-current → CI re-settle → merge → §10 steps 5–7 staging proof). The `vertical.subdivider` notGradeable caveat is NOT removed here — §9.6, Tom's call on the proof.
## 2026-11-09 — Wholesale §6.2: seller follow-up drafts — on `claude/wholesale-62-drafts-api` (off `claude/wholesale-leg4-disposition` `60fed37e`, PR open, unmerged)

- **Built.** The §6.2 completeness debt on Leg 4: seller-side follow-up DRAFTS on the deal record. `server/services/wholesale/sellerFollowUps.ts` composes the operator's own `offer_templates` row (type `follow_up`) char-for-char with only {{owner_name}} / {{address}} / {{offer_amount}} / {{company_name}} filled from the record — {{offer_amount}} is `deals.offerAmount` only and refuses when absent; {{expiration_date}} and unknown tokens refuse by name; an opted-out or unlinked seller refuses. Drafts persist as `generated_documents` rows (type `seller_follow_up_draft`, status `draft`, review-sealed); a correction is a new draft citing `variables.supersedes`; the list flags drafts stale when a cited fact moves. Routes: preview / create / list under `/api/wholesale/deals/:dealId/seller-follow-ups`. Client: `SellerFollowUpsPanel` in the deal Documents tab after AssignmentPanel — Copy is the only way text leaves it.
- **Guards in the same PR (refuse-only).** `server/routes-doc-system.ts`: PUT refuses content/name/signers changes on this type, and request-signature + send-for-signature refuse it 422 — without them a draft would be editable after create and enrollable on the signing rail.
- **Proved.** Bundle measured on the final tree: 9,822 / 9,823 KB (PASS, 1 KB spare); ratchets + reachability all at baseline (table-count 748, no new tables); the no-sends harness's control test passes DB-free (two-layer net: class prototypes incl. `performSend` + module exports, with vacuity assertions — closes the pre-bound `sendEmail` alias blind spot in the Notes V2 harness). Client: 10 lints clean, scoped tsc clean, 56 existing client tests pass, panel smoke test 3/3 (throwaway, deleted).
- **Gates that only CI can verify.** The 23 realdb tests in `tests/unit/sellerFollowUps.realdb.test.ts` were SKIPPED locally (no test DB on the VM) — CI's schema-building jobs are their first real run; full `check:app`/`check:tests` typechecks likewise. Disclosed for the auditor: the draft's review seal hashes subject + body, so `verifyChainReviewSeal(variables, row.content)` would report broken — its only caller is request-signature, which refuses this type first.
- **Next.**
  1. Muse audits; the PR stacks on #477 and lands after it.
  2. On merge, the wholesale Leg 5 staging walk (§11) remains the vertical's owed proof.

## 2026-11-05 — Notes V2 Leg 2: workout NPV comparison — on `claude/notes-v2-leg2-workout-npv` (off main `4b2044b`, PR open, unmerged)
## 2026-11-12 — PX-7: browser rung 2 — public search forms + "My county sites" (off main `8c70d3596`)

- **Built.** Pax can run a bounded search on a public county site: new tool `browse_search` (`looks_and_drafts`, pause-safe, offered wherever `browse_web` is). The step language is a closed enum — `open`, `search`, `open_result`, `next_page`, `read` — in `server/services/paxBrowseSearch.ts`; nothing else (click, free typing, script, download, POST) is representable. `search` is judged mechanically: a GET form with one identifiable text/search input; never a password, hidden, textarea or disabled field; a POST form is never re-sent as a GET; a login-only page refuses. Bounds in code: 8 steps, 4 page loads, 15 s per navigation, 60 s per session, one site per session unless every host is on the org's list or one registrable domain.
- **Every navigation re-passes the full pre-flight** (`preflightBrowseNavigation` in `browserAutomation.ts`: the same gate functions `browseWeb` calls — SSRF patterns, private/DNS, R-14 gate, operator domain policy, robots.txt, PX-1 rate limit), and a redirect's landing URL is re-checked. The browser behind it lets only GET/HEAD out and aborts a main-frame hop off the session's site. A CAPTCHA / bot wall ends the session (`captcha`), receipted "refused", never retried. Every page loaded is receipted like `browse_web` and noted in the turn, so PX-1's `web:<host>` provenance and row cap apply unchanged; the tool creates no records.
- **"My county sites"** lives in the existing `pax_controls` jsonb (key `mySites`, no table, no migration): strict reader (hostile value → whole column fails closed, empty list), PATCH `/api/pax/controls { mySites }` (full replacement, ≤50, bare hosts only, deduped), a card on `/settings/pax`. Site gate: a listed site (by name/host) or the full address the user gave; an unlisted name/host is refused.
- **Optional `attach_to`** (lead/property/deal) is verified before the search runs; one timeline row (`tool "browse_search"`, `after = { host, url, query, source: web:<host> }`) is written after, and skipped while Pax is paused.
- **Not run in this session** (no shell): the driver owes `paxBrowseSearch{Steps,Gate,Tool}`, `paxMySites`, `paxMySitesRoute`, `paxControlsPage`, `paxStanceFailsClosed`, `refusalsArePlainWords`, `paxControlsOffered`, `paxPauseToolGate`, `paxPauseCoverage`, `browseMakeSafe`, `browseLaunchHardening`, the reachability gate (7 TEST-SEAM allowlist entries added for `paxBrowseSearch.ts`) and `npm run check`.
- **Merge note.** PX-3 adds `limits`/`members` to the same jsonb, reader and routes; this slice only adds the `mySites` key (a one-line `mySites: []` in `PAX_CONTROLS_DEFAULTS`/`CLOSED`, one more entry in the `paxStanceFailsClosed` defaults literal) so the two union at merge.
- **Left out.** Logged-in sites (PX-10), CAPTCHA solving, any form but the GET search, wiring Pax to `executeAdHocAutomation`.

## 2026-11-10 — Gap slice 7: push revival — on `claude/gap7-push-revival`

- Added `web-push` (`^3.6.7`, lockfile synced) + VAPID vars in `.env.example`; fixed the client subscribe body (was `{subscription}`, route wants `{endpoint,keys}` → 422); mounted the existing hook as a "Push on this device" switch in `notification-preferences.tsx`; `/sw.js` handles `push` + `notificationclick`.
- Fan-out through one helper (`server/services/orgPushFanout.ts`, org-scoped, never throws): urgent (priority 1) Pax nudges, the 7-day redemption alert (once-per-cert-per-day dedupe), ladder-ready cards (`ensureLadderRung` only). 30/90-day redemption alerts and non-urgent nudges deliberately do not push.
- Proof (driver-run): orgPushFanout 11/11 + pushFanoutCreationSites 9/9 + pushDispatchSemantics 9/9 + census/budget 22/22; scoped tsc 0 diagnostics in changed files; reachability PASS all 11 (unreachedExports baseline measured DOWN 414 → 413: `sendPushToOrg` gained its first real consumer). Full suite is CI's completing proof.
- Still open: per-user notification preferences (`globalMute`, per-event Push toggle) are NOT consulted by the org fan-out — a founder decision is owed on whether global mute should silence push.

## 2026-11-10 — PX-2: per-capability rails v1 — on `claude/px2-capability-rails` (stacked on PX-1)

- Rails live INSIDE the existing controls, not as a new stance (founder ruling 2026-11-10 §6.5 Q4): one level per record domain (leads, properties, deals, tasks, follow-ups, plus `account` for the support switch's system fixes) and one for sends. Levels weakest → strongest: watch, draft, ask, act_and_report; sends are capped at ask by type (`PaxSendsRailLevel`) and clamped at read.
- ONE decision, `decidePaxCall` (`server/services/paxRails.ts`), composes pause ∧ stance ∧ rail for both dispatch switches; a rail only narrows. Old stored rows (no `rails`) and NULL read as today's defaults (record changes act_and_report, sends ask) — no silent change.
- PATCH `/api/pax/controls` takes `rails` (422 on unknown domain/level or sends above ask); `/settings/pax` renders the rails card from the tool registry. Proof: `tests/unit/paxRailsPopulation.test.ts`.
- Proof (driver-run): paxRailsPopulation + stance/page suites 85/85, neighbour batch 203/203, census 22/22, scoped tsc clean in changed files (one real TS2322 in the PATCH merge found and fixed in round 1), reachability PASS all 11 at baseline. CI is the completing proof. Still open: whether `draft` should differ from `ask` in the queue (today both park a pending action).

## 2026-11-10 — PX-1: Pax browser make-safe — on `claude/px1-browser-make-safe`

- `browse_web` now writes a Pax receipt (host, URL without query, turn) through `recordPaxEffect` on every lane that can browse; records created in a turn after a browse carry `source: web:<host>` provenance (tagged in due-diligence notes).
- `create_properties_batch` / `create_lead` refuse web-sourced rows past a small cap (5 per turn) unless every browsed host is on the cleared-source list (env `BROWSE_WEB_CLEARED_SOURCE_HOSTS`, empty by default — fail-closed; the licence gate and dossiers stay authoritative). Falsified locally: disabling the fence turns 6 of the new tests red.
- `browseWeb` honours robots.txt (the `acreos` group, else `*`) and a per-org/per-host rate limit.
- Proof (driver-run): browseMakeSafe 17/17 + seven neighbouring suites 159/159 + purpose-ledger census and sweep-budget 22/22; scoped tsc 0 diagnostics in changed files; reachability PASS all 11 at baseline (10 helpers unexported, 9 TEST-SEAM allowlist entries with revocation notes). Full suite is CI's completing proof.
- Next: PX-2 per-capability rails stacks on this branch.

## 2026-11-10 — PKG-5a/5b: paid conversions by source/campaign (D6), on `claude/pkg5-ads-stripe-api`

- **Built.** `/api/founder/customers` gains an additive `paidBySource` field: distinct paying orgs from the 90-day signup window, grouped by `utm_source` + `utm_campaign` (missing source = `direct`, missing campaign = `null`; nothing dropped). "Paying" mirrors `liveMrrDetail` (status exactly `active`, positive monthly-equivalent price), so trials, free and past_due are not conversions. Server-only; no table, migration or client change. Existing fields and the founder gate are unchanged.
- **Proved.** `tests/unit/founderCustomersPaidBySource.test.ts`; a mutant that counts trials turns it red.
- **Docs.** The PKG-5a/5b runbook and creative pack live in the goal files, not this repo.
- **Next.** The founder page does not render `paidBySource` yet (client change not in this slice); read it from the API until then.

## 2026-11-06 — merge statuses reconciled against git at main `6b8240fa`

- **What changed.** Every merge status stated below was checked against the GitHub API (`merged_at`) and `git merge-base --is-ancestor <merge commit> origin/main`. The stale ones ("PR open", "unmerged", "uncommitted", "nothing merged", "waiting on CI and Muse") now read "PR #N, MERGED <date>", in US Eastern (so #421 is 2026-10-31). Only status wording was edited, plus a Status column on the 2026-10-18 branch table. "Next" and "owed" bullets stay as written, so some still say "Muse audits; the founder merges" about PRs that have since merged: trust the heading.
- **Every PR branch named in an entry below has merged**, except `claude/buy-and-hold-underwriting` (the held branch; it has no PR). #406 and #411, the Dependabot bumps named in the 2026-10-30 Express 5 entry, were closed unmerged. Refresh 2 (merged main into this branch): #464, #466, #468, #469, #470, #471, #473 and #484 merged since the first pass, and #461, #465, #466, #467, #483 and #485 after that, and all left the open table; the stale statuses on the entries main added (#473, #464, #484, #468, #469, #471) got the same treatment.
- **Open PRs at this snapshot** (13, excluding S0 itself; base `main` unless noted; none has an entry below yet). Refresh with `gh api "repos/Thmsnrtn/AcreOS/pulls?state=open&per_page=100" --jq '.[]|"\(.number) \(.draft) \(.head.ref) \(.title)"'`.

| PR | Branch | What | Draft? |
|---|---|---|---|
| #453 | `claude/b1-slice1-step0` | P2 B1 slice 1: step-0 inventory + stop report (both build legs blocked) | yes |
| #459 | `claude/e2-slice1-pax-brief` | E2 slice 1 (Pax core): step-0 stop report + leg 2 sectioned morning brief (legs 1/5 stopped, 3/4 held) | no |
| #462 | `claude/subdivision-legs1-2-screen-yield` | Subdivision V1 Legs 1–2: buildability screen + lot-yield estimate (+1 table, founder-approved) | no |
| #463 | `claude/notes-v2-leg1-delinquency-ladder` | Notes V2 Leg 1: delinquency ladder (evidence only; default review operator-recorded) | no |
| #474 | `claude/wholesale-leg1-mao-engine` | Wholesale Leg 1: wholesale_mao engine + decision desk (held at beta pending the journey walk) | no |
| #475 | `claude/wholesale-leg3-compliance-gate` | Wholesale Leg 3: assignment compliance on every offer path, with recorded acknowledgements | yes |
| #476 | `claude/wholesale-leg2-buy-box` | Wholesale Leg 2: versioned buy box (one append-only table, approved) + candidate triage | yes |
| #477 | `claude/wholesale-leg4-disposition` | Wholesale Leg 4: disposition packet (price re-derived at draft time) + outcome record | yes |
| #478 | `claude/wholesale-leg5-journey` | Wholesale Leg 5: journey walk script + local rehearsal on the integrated L1–L4 stack (bundle decision needed) | yes |
| #486 | `claude/w2-agent-investor` | W2-AGENT: agent-investor light-up/delete — agency disclosure record lit, two uncalled commission routes deleted, no default rates shown as the org's own | no |
| #487 | `claude/w1-land-first-offer-cta` | W1.5 Land first-offer CTA on Today | no |
| #488 | `claude/w4-note-merge-plan-pricing-engine` | W4.11 [DRAFT]: B10 note-model merge proposal + note pricing engine (recording stopped) | yes |
| #489 | `claude/next-moves-ff-merged` | next-moves: Fix-and-Flip Legs 1–2, #466, #484, #458 merged; §9.3 routing recorded (docs only) | no |

## 2026-11-05 — Subdivision V1, Legs 1–2: buildability screen + lot-yield estimate — on `claude/subdivision-legs1-2-screen-yield` (off main `da74f12`, PR open, unmerged)

- **Step 0.** Verdicts are in `docs/evidence/2026-11-05/subdivision-v1-step0.md`. Four premise contradictions were reported:
  - the county-timeline seeds were deleted in 0283;
  - the standalone screen record had no honest store;
  - the decision vocabulary has no `defer`;
  - no perc result is stored anywhere.

  Staging row counts are unverified (no staging access).
- **Rulings** (`founder-decisions-2026-11-05-subdivision.md`): Tom approved +1 table `subdivision_screen_runs` (0304, renumbered from 0301; `table-count` 748 to 749). Muse ruled that `defer` is dropped and that timelines are operator-stated per run.
- **Built.**
  - `shared/subdivision/lotYield.ts` (lot-yield v1) and `buildabilityScreen.ts` (buildability-screen v1): seven triggers, three verdicts, and a headline that never says "buildable". The perc-estimate slot is always null.
  - `POST /api/parcels/:id/screen` (appends a run) and `GET …/screen-runs` (history, plus the newest estimate beside the drawn plans).
  - The screen panel on the Subdivision tab. The database refuses UPDATE on runs.
- **Proved.**
  - New tests: 18 for yield, 15 for the screen, 9 for the routes, 3 for the panel, and 1 real-DB test that runs in CI.
  - 9 + 4 mutants, all red.
  - check:app, every lint and the ratchets pass; the 34-file related batch passes; the build passes.
  - Bundle: 9,775 KB against a 9,823 KB ceiling (+10 KB over main), after #470 trimmed main to 9,765 KB.
- **Next.**
  1. Muse audits.
  2. Leg 3 (#464) merged 2026-11-07 (`0abcce7`).
  3. Leg 4: the pursue/pass desk.
  4. Staging proof after the merges.
## 2026-11-05 — Notes V2 Leg 1: delinquency ladder — on `claude/notes-v2-leg1-delinquency-ladder` (PR #463, retargeted to main after #461 merged as `fd984d8`; open, unmerged)

- **Built.** Stage entries (current / past due under 30 / 30 / 60 / 90+) are recorded by the aging sweep. They go on `note_events` as category `delinquency` (migration 0302 widens the CHECKs only, restates 0301, and adds no table) inside the status transaction.
  - Default review is an operator act, recorded once and never derived (ruling 1).
  - Plus the escalation evidence bundle, extend-and-pretend from recorded payments, the note-page panel, and buckets on the notes list.
- **Proved.**
  - The real sweep against a real DB hits the boundary days, is idempotent, and records no stage for unknown notes or terminal notes.
  - The no-sends fence holds at the module boundary, both runtime spies and the static import scan.
  - The default-review ruling and cross-tenant refusal hold.
  - Four mutants are caught.
  - Evidence: `docs/evidence/2026-11-05/notes-v2-leg1-delinquency-ladder.md`.
- **Found on the way.**
  - `GET /api/notes/:noteId/delinquency` is the originated book's route, so the ladder lives at `/delinquency-ladder`.
  - The bundle is the first reader of `respa_outreach_events` (`tablesNoReader` 59 → 58).
- **Bundle: 9,823 / 9,823 KB with zero headroom** after trimming both panels. The next client change anywhere fails CI until a trim makes room.
- **Next.**
  1. Muse audits #461, then this PR.
  2. Retarget this PR to main after #461 merges; CI's bundle check runs only on PRs into main.
  3. Staging proof per §10.
  4. Muse confirms the 1–29 day stage, or folds it into current.

## 2026-11-05 — Notes V2 Leg 2: workout NPV comparison — on `claude/notes-v2-leg2-workout-npv` (off main `4b2044b`, PR #461, MERGED 2026-11-08)

- **Built.** One pure engine (`shared/notes/workoutEngine.ts`, `workout-engine v1`). It compares six paths on one input snapshot:
  - each path in a fixed order, with line-item cash flows and a sensitivity grid;
  - no recommendation, rank or score.
- **Run records.** Runs append to `note_events` as category `analysis`. Migration 0301 widens the CHECKs only; there is no new table.
  - Every run keeps its full snapshot and the provenance of each input.
  - The record names the open loss-mit case, and the run writes nothing else.
- **Surfaces.** Routes `/api/notes/:id/workout-analyses`, and a panel on the note page.
- **Inputs AcreOS does not hold.** Foreclosure timeline and cost are operator-entered: the repo holds no cited mortgage-foreclosure data. Arrears are operator-stated: AcreOS records no arrears amount.
- **Proved.**
  - The golden case matches independent Python Decimal arithmetic to the cent.
  - Snapshot reproduction holds after the note is edited.
  - Cross-tenant reads are refused, and the write set is exact.
  - Four engine/service mutants are caught.
  - The founder-decisions entry for 2026-11-05 (B1 Option A, Leg 1 ruling, Leg 3 ruling) rides in this PR.
  - Evidence: `docs/evidence/2026-11-05/notes-v2-leg2-workout-npv.md`.
- **Gates that only CI can verify.**
  - `check:tests`: tsc is OOM-killed on an 8 GB container.
  - The full vitest count: the 2-core container cannot finish the run.
  - Bundle: 9,816 / 9,823 KB (+18 KB). **7 KB of headroom is left.**
- **Next.**
  1. Muse audits; on merge, run the staging proof per §10.
  2. Leg 1 (ladder; default review is an operator act) must stack on this PR or rebase after it, because both legs redefine the same `note_events` CHECKs.
  3. Leg 3: the Step 0 census is done. Its schema questions go to Muse/Tom before build (see the report in the session).

## 2026-11-05 — Onboarding bounce fix (gate stale-cache, wizard release, complete ordering) — on `claude/onboarding-bounce-fix` (off main `c8fa715`, PR #473, MERGED 2026-11-07)

- **What shipped on the branch.** Three legs, one PR. Full Step 0 table, mutants and gates: `docs/evidence/2026-11-05/onboarding-bounce.md`.
  - Leg 1: `OnboardingGate` no longer redirects on a cached `needsOnboarding: true` while a refetch is in flight. It shows `PageLoader` and acts on the settled answer.
  - Leg 2: `/onboarding-v2` releases an org whose status read settles `completed: true` to `/today` (replace). Step 1 never renders for it. It never releases on cached data or during its own finish/skip.
  - Leg 3: `POST /complete` flips the completion flag before the sample-data seed. The response contract is unchanged.
- **Step 0.**
  - RC-1 reproduced: the pre-fix gate redirects synchronously from the stale value.
  - RC-2 confirmed at component level.
  - RC-3 latency not material: seeded vs unseeded median 54 vs 10 ms locally, ~33 extra round-trips, ~200–250 ms projected on staging. Leg 3 was built for durability (a hung or crashed seed left no completion record).
- **Proved.**
  - 13 new tests; 7 of them red on pre-fix code. 4 mutants caught.
  - check exit 0, ratchet 151 = baseline, lint 0, build 0, bundle 9,816 KB of 9,823 (+1 KB vs main on the same machine).
- **Next.**
  1. Muse audits the PR; then merge, staging-only deploy.
  2. Coordinator proof on staging: throttled fresh-user repro, direct loads in both directions, a CJ run with zero bounce signatures. If CJ is red only on harness buckets, report exactly that.

## 2026-11-05 — Subdivision V1, Leg 3: feasibility engine — on `claude/subdivision-leg3-feasibility` (off main `4b2044b`, PR #464, MERGED 2026-11-07)

- **Built.**
  - `shared/subdivision/feasibility.ts` (subdivision-feasibility v1): refuse per line; carry over the operator-stated timeline, withheld without one; IRR paced by absorption; phases; a sensitivity grid.
  - Engine `subdivision_feasibility`, the only engine declaring `subdivider`.
  - Three registered metrics.
  - `POST /api/scenarios/subdivision-feasibility/sensitivity`.
  - Evidence: `docs/evidence/2026-11-05/subdivision-v1-leg3.md`.
- **Proved.**
  - 21 tests, with the golden case's IRR solved independently.
  - 7 mutants, all red.
  - The related batch passes (46 files, 656 tests); the gates pass; the bundle is unchanged.
- **For Muse.**
  1. §5.5 is not built, because there is no honest per-gate lead time. Pick (a) operator-stated per-gate leads or (b) elapsed time against the run's end-to-end timeline.
  2. Leg 4 will be the first production adoption of the decision kit, which sits under the 2026-10-21 COO HOLD. Mounting the desk retires those reachability exemptions.

## 2026-11-07 — E2E: first-value CTA URL check gets the spec's own 15 s budget — `claude/e2e-first-value-cta-url-timeout`, PR #484, MERGED 2026-11-07

- **Why.** `today-first-value-cta.spec.ts` (from #460) failed Mobile navigation smoke on #471 and then on #465, both times on the desktop-1440 variant and all 3 tries. Both PRs are unrelated, and the same code also passed.
- **Root cause, from the CI trace** (#465 run 42341097494):
  - The click finished at 274.866 s.
  - The URL was still `/today` at 274.937 s and was `/notes?action=new` by 279.954 s, about 5.1 s after the click. The default `expect` timeout is 5 s.
  - In-app `pushState` runs inside a View Transition's update callback (`client/src/lib/view-transitions.ts`), so on a loaded runner the URL lands late.
- **Change.** `toHaveURL(/\/notes(\?|$)/, { timeout: 15_000 })`, the same budget as the file-picker check that follows it. The assertion is otherwise unchanged. Locally the spec passes 3/3.
- **Next.** Muse audits it. If ~5 s in-app navigations under load ever show up on real devices, that is a View Transitions perf question, not a test question.

## 2026-11-05 — 1099-NEC output gate — on `claude/nec-1099-qualified-gate` (off main `07de793`, PR #468, MERGED 2026-11-06)

- **Scope.** `POST /api/contractors/1099-nec-batch` now refuses until the NEC threshold is confirmed (founder decision 2026-11-05, `founder-decisions-2026-11-05-nec.md`). The INT generator, its dormant code and the $600 figure are untouched.
- **Mechanism.** `requireQualified1099Output(form)` — one gate, one flag per form (`QUALIFIED_1099_GATES`). INT keeps `tax.1099int.direction_reviewed`, its message and details byte-identical (default arg, so INT call sites are unchanged). NEC reads `tax.1099nec.threshold_confirmed` and refuses with NEC-specific text (`reason: nec_threshold_unconfirmed`).
- **Proved.** `nec1099QualifiedOutputGate.test.ts` drives the real route: 422, no org read, no batch query, no PDF, no "generated" log; INT flag does not open NEC and vice versa; fails closed; founder passes. Four mutants caught (gate removed, NEC reading the INT flag, NEC carrying INT text, a route-local divergent flag).
- **Next.**
  1. Decide whether the GET preview (contractors "over $600" + `thresholdCents`) should also be gated — flagged in the PR, not done.
  2. When K13 confirms the figure: set `NEC_THRESHOLD_CENTS`, null `NEC_THRESHOLD_REVIEW_NOTE`, then turn the NEC flag on.

## 2026-11-05 — CJ harness: answer the "How Pax works" dialog before composer assertions — on `claude/cj1-dismiss-ai-disclosure` (off main `c8fa715`, PR #472, MERGED 2026-11-06)

- **Scope.** Harness only. The CJ audit was red three runs running. Decomposing run 42104190391 found 7 composer-topmost failures, the largest single cause. Each had `inViewport: true`. The first-visit AI-disclosure dialog (`AiDisclosureGate`, app shell) sat over /ai, so `elementFromPoint` hit the dialog.
- **Change.** CJ1 step 6 now clicks "Got it" when the dialog shows, the way a first-time customer would. It waits for the dialog to unmount and the Radix modal layer to release, then runs the topmost check unchanged. If the dialog is absent, the step does nothing. No product code changed and no assertion was loosened.
- **Out of scope, observed.** Load-timing flakes under the 18-way parallel walk, and the onboarding-bounce defect (its own package).
- **Proof.**
  - The workflow dispatch was REFUSED for the session token (HTTP 403, "Resource not accessible by integration"), so no CJ audit run exists on the branch yet. The founder dispatches: `gh workflow run customer-journey-audit.yml --ref claude/cj1-dismiss-ai-disclosure`.
  - Local probe instead: production build, local PG, `E2E_TEST_AUTH=1`, Chromium, iPhone 12 dark plus desktop 1440 light. It ran step 6's logic on /ai with the seeded customer's consent cleared.
  - Without dismissal, the composer measured `inViewport: true, topmost: false` (the defect, reproduced). With the step, `topmost: true`, still on /ai. With consent already recorded, the dialog was absent, nothing happened, and the check passed. 6/6.
  - Not a CJ1 run: the config documents why a local CJ1 cannot pass (no signed-out landing). WebKit was not probed.
- **Branch proof run 42137097255** (founder-dispatched on `eddc6e2`): CJ1 green on all 12 Chromium projects; red on the 6 WebKit iPhone projects.
  - No failure snapshot showed the disclosure dialog: the disclosure fix held.
  - 12 of 18 failed attempts were still composer-topmost. Every one had the iOS "Install AcreOS" sheet (`pwa-install-prompt.tsx`) over the composer. The sheet opens 4s after load, on iOS Safari only.
  - 5 attempts were navigation-interrupted (onboarding bounce, out of scope). 1 was the "no first-value CTA" timing class (out of scope).
- **Follow-up commit.** The same step now taps the sheet's X when it is open. The wait is bounded by the sheet's own 4s timer from the /ai load. Local WebKit probe: iPhone 12 and SE reproduce `topmost: false` with the sheet as the hit, and pass with the step. Pixel 5 and desktop Chromium never show the sheet.
- **Second follow-up (founder-scoped into this PR).** Navigation settle-tolerance.
  - Steps 3–7 use `gotoSettled()`. On a THROWN interruption only, it waits for the interrupting navigation to land, then re-issues the goto, at most 2 times. The interruption is WebKit "interrupted by another navigation" / "Frame load interrupted", or Chromium `net::ERR_ABORTED`.
  - A goto that completes is never repeated.
  - New landed-route assertions after the URL settles: step 4 must land on /onboarding-v2 or /today; steps 5 and 7 on /today, with step 7 also checked after the CTA poll; step 6 on /ai.
  - So the onboarding bounce now fails by name at step 5 with the URL it reached, instead of surfacing later as a CTA miss.
  - Local probe, iPhone 12, iPhone SE (WebKit) and Pixel 5 (Chromium), ×4 each: a stray navigation from the previous page kills a raw goto; `gotoSettled` lands /ai; an app bounce after a clean goto is not retried and lands /onboarding-v2. 36/36.
  - The probe also caught a single re-issue being interrupted again on SE, which is why the helper waits for the interrupting target.
- **Proof run 42143893610** on `a8da042`: the 12 Chromium projects and iPhone 14 Pro Max dark passed. 5 iPhone projects were red, 18 failed attempts in all.
  - 0 composer-topmost failures and 0 goto-interruption deaths. 9 interruptions were annotated and recovered from.
  - 12 attempts timed out at step 4: the install sheet opened over the wizard's "Go to Today" button, and the click waited behind it until the 240s test timeout.
  - 6 attempts completed every step, then failed the final `pageErrors == []` contract. The errors were WebKit's "<url> due to access control checks" for the app's boot fetches, cancelled by the walk's own full-document `page.goto`. One of the 6 had no re-issued navigation.
- **Third follow-up.** `page.addLocatorHandler` answers the install sheet whenever it blocks an action anywhere in the walk. The step-6 explicit dismissal stays, because the topmost check reads `elementFromPoint`, which never triggers a locator handler. Local WebKit probe: a click under the sheet hangs without the handler and succeeds with it on iPhone 12 and SE. Chromium never shows the sheet. 12/12.
- **Proof run 42151652145** on `348b6d3`: every bucket except one was zero, and step 4 was clear. All 13 failed attempts failed only on the page-errors contract: 271 entries, all access-control shaped.
  - The founder's decomposition of the traces settled it as a harness artefact. All /api/* requests returned 200 on the wire, the rejected instances never appear in the network log, and Chromium had 0 occurrences.
  - The mechanism is context.route + route.continue({headers}) token injection racing WebKit's access-control check.
- **Fourth follow-up (founder-directed): a network-corroborated page-error gate.** `tests/e2e-customer-journey/page-error-gate.ts`:
  - It dismisses an access-control page error ONLY when it is on the walk's own origin AND the same host+path completed 2xx in the same attempt. The gate runs after every step has passed.
  - Everything else still fails, including cross-origin errors, 4xx/5xx, no response, and unparseable messages.
  - Dismissed entries become a `page-errors-corroborated` annotation carrying raw strings and statuses. `run-customer-journey-audit.mjs` always prints that section in the run markdown and JSON, even at zero. The timing attachment keeps the raw `pageErrors`.
- **Proofs.**
  - `tests/unit/cjPageErrorGate.test.ts`, 10 tests using the raw strings from the run. Three mutants are all caught: bare signature exclusion, dropping the same-origin check, and accepting any status of 200 or more.
  - Live WebKit control (iPhone 12 and SE) produced REAL WebKit access-control errors through the spec's own listeners. A same-path 2xx was dismissed. Forced 500, revoked-token 401, no response and a genuine cross-origin CORS block all failed the gate.
  - Chromium never raises the class.
  - The `blob:` entry (`767f47f1-…`) has no network entry, so it still fails if it recurs.
- **Unchanged.** Route checks, so the onboarding bounce stays visible.
- **Next.** Founder dispatches proof run 4. The honesty proof needs a GREEN run whose report shows the class FIRED and was dismissed.

## 2026-11-05 — DEFECT-455-1: last two "Acquisition Radar" lines out of growth email copy — on `claude/defect-455-1-acquisition-radar-copy` (PR #469, MERGED 2026-11-06)

- **Scope.** Copy only. `server/jobs/growthAutomation.ts`: removed the "Acquisition Radar" bullet from win-back touch 2 (`runWinBackEngine`) and from the churn re-engagement email (`runChurnRiskInterventions`). No logic, schedule, recipient or send change. The job has zero recorded sends.
- **Proved.** `winBackCopyIsHonest.test.ts` now forbids `/acquisition[\s-]*radar/i` across every literal in the job. Red with both lines restored, and red with a hyphenated variant reintroduced in the churn email only.
- **Other live references (reported, not fixed).**
  - `server/services/contextProfile.ts` still names Acquisition Radar in `suggestedModules` (wholesaler, auction_hunter) and a quick action linking to `/radar`. Served by the context-profile API; `useContextProfile` has no client consumer found.
  - `server/services/agentOrchestration.ts` names agent sessions `Acquisition Radar - <county>` — an internal session label, not advertising.
  - The client changelog entry (2026-02-26) is historical and stays.
- **Next.**
  1. Audit the PR; founder merges.
  2. Check whether the churn email's "Atlas AI — automatically finds deals overnight" holds against what ships.
  3. Decide whether to clean `contextProfile.ts`.

## 2026-11-05 — Buy-and-hold beta demotion LIFTED (founder decision) — PR #471, MERGED 2026-11-07 (squash `ba92b5e`)

- **Why.** Leg 3's post-merge staging journey passed all 7 steps on the `c8fa715` deploy (`postmerge-458-journey-proof-2026-11-05.md`, COO side), and the founder called the lift.
- **What changed, in one commit, as the decision file prescribes.**
  - `PUBLIC_CLAIM_DEMOTIONS.buy_and_hold` removed.
  - Evidence-ladder entry flipped `surfaced` → `decided`.
  - The `HELD_PENDING_JOURNEY_PROOF` entry deleted; the register is pinned EMPTY, and the `isHeld` exemption is gone from all three OD-5 assertions.
  - The landing demotion-count pin went 12 → 11.
  - An addendum was added to `founder-decisions-2026-11-05-buy-and-hold.md`.
- **Proved.** Three mutants caught: demotion back (4 red), ladder reverted (3 red), hold re-added (pin red). `npm run check` exits 0.
- **Next.**
  1. ~~Muse audits #471.~~ Merged 2026-11-07. Muse is running the post-merge staging proof of the lift.
  2. The Atlas row is finalised in `docs/evidence/2026-11-03/buy-and-hold-release.md` ("Atlas row — final").
  3. **Parked:** delete `claude/buy-and-hold-underwriting` (item 5 below) only after Muse confirms the post-merge staging proof (COO direction 2026-11-07).
  4. **For Muse/Tom — public copy outside the app still says beta or roadmap.** The landing follows `PUBLIC_CLAIM_DEMOTIONS` automatically; these hand-written drafts do not, and none was edited, since public claims are a founder/COO call:
     - `docs/marketing/linkedin-org-page-setup.md` (lines 8, 43, 66, 146, 196: beta);
     - `docs/marketing/x-threads/01-six-tabs-one-thread.md:35` (roadmap);
     - `docs/marketing/x-threads/03-beta-is-on-the-page.md:51`;
     - `docs/marketing/blog/the-buy-box-defined-six-filters.md:129,140`;
     - `docs/internal/marketing-os/05-current-state.md:61` (roadmap).

## 2026-11-05 — Fix-and-Flip V1: Leg 1 (#465), PATCH-defaults fix (#466), Leg 2 (stacked on #466) — all MERGED (#466 2026-11-07, #465 and #467 2026-11-08); Legs 3–4 held for Tom

- **Step 0** (`docs/evidence/2026-11-05/fix-and-flip-step0.md`, branch `claude/fix-flip-step0`) stopped the package before build. Muse ruled on 2026-11-05:
  - evidence rides as scenario assumptions (option a);
  - a NEW kit desk, with the draft offer untouched;
  - Leg 2 starts in parallel;
  - Legs 3–4 and change orders wait on Tom's §9.3 bundle.
  - Two ruling premises were wrong and are stated in the PRs: there is no `POST /api/flip-decisions` (the live recorder is `POST /api/flip-analyzer/offer`), and accepting a bid wrote nothing to the lines.
- **#465 Leg 1.**
  - What it adds: `POST /api/fix-and-flip/decide` through `recordUnderwrittenDecision` (`flip_mao` / `fix_and_flip`). Every input is server-resolved. The evidence (ARV row id + low/mid/high + count, the scope source, each rule's provenance, the hold comparison seen) is frozen as assumptions.
  - UI: the analyzer's MAO card says "Screen — nothing recorded", and a decision panel sits beside the draft offer.
  - Proof: 22 mutants caught; full vitest 19,805 passed (the 5 local-only env failures also fail on main); bundle 9,807 KB at first push.
  - Bundle history: 9,825 KB > the 9,823 KB ceiling after main grew. The ceiling did not move (COO ruling 2026-11-06: down-only). It passed at 9,775 KB once the #470 i18n trim landed.
- **#466 Fix (live data loss).** Zod 4 `.partial()` keeps defaults, so:
  - saving a rehab line's "spent" zeroed its budget and committed amounts;
  - a rehab PATCH reset status to planning;
  - a draw PATCH reset status to planned.

  `patchSchemaOf` fixes the three FF routes. A population gate lists **8 other routes with the same shape** (rentals ×3, move-inspections, double-close, ccr-templates, tax-researcher, api-v1 leads). They are reported for their lanes and held down-only.
- **Leg 2 (stacked on #466).**
  - Three-way variance (not-committed ≠ $0).
  - Explicit apply-accepted-bid-to-lines act.
  - Estimate lock after planning, including no return to planning and no category moves.
  - Fact flags with no threshold; arithmetic bid deltas.
  - No migration. 21 mutants caught.
- **Merged.** #466 on 2026-11-07; #465 on 2026-11-08 (`b6e1a612`); #467 on 2026-11-08 (`6b8240fa`).
  - Main `6b8240fa`: all 18 workflow runs green or intentionally skipped (incl. Security Scanning, Deploy to Staging). JS total measured 9,804 KB on that exact tree (locally; ceiling 9,823).
  - Post-merge verification of legs 1–5 was done by Muse (COO, 2026-11-08).
  - A late bring-current commit `c1c50a37` sits on the closed #467 branch. It is tree-identical to main `6b8240fa` and harmless.
- **Next.**
  1. **§9.3 routing (Muse → Tom).** Tom must approve any new table or migration.
     - Pre-named: the change-orders table (§4.2) and the realized-economics columns on `rehabs` (Leg 4).
     - The pre-named pair is already covered by Muse's mandate yes on the F&F schema bundle (2026-11-07 full-readiness mandate); the live ask is only the not-pre-named items.
     - Not pre-named: Leg 3's status-transition log and baseline record, plus a holding-spend record if actual holding cost is wanted.
     - Do not build Legs 3–4 until this routes.
  2. Leg 5's staging proof for Legs 3–4 waits on them. The authenticated staging journey proof for Legs 1–2 is still owed — folded into the CJ-expansion fix-and-flip walk.
  3. Product calls reported, not made:
     - the rehab header budget vs the line estimates (two "budgets");
     - closing the lock's check-then-write race;
     - the 1099-NEC generator has no qualified-output gate (tax lane).

## 2026-11-03 — Buy-and-hold release: desk ported + mounted, wiring as links — on `claude/buy-and-hold-release` (off main `f7f2e3f`, PR #458, MERGED 2026-11-05; blocker resolved 2026-11-05 by Option B); the hold was lifted in #471 (see the 2026-11-05 lift entry)

- **What shipped on the branch.**
  - Ported (not merged — the held branch is 73 behind) the route, the page and the route test; the kit is byte-identical on both.
  - The four mounts were applied by hand.
  - Wiring is links only: the parcel page offers "Underwrite as a rental" (buy_and_hold orgs); after an `acquire`, the desk links to `/leases?tab=units&propertyId=…`. Nothing is created or copied.
  - HOLD pins removed together. `MATURITY_OVERCLAIM_BASELINE` 12 → 11.
  - `publicClaims.ts` and the evidence ladder are untouched.
- **Blocker (the reason it was a draft).**
  - `verticalReadiness.test.ts` measures evidence from source, so the mounted desk makes buy_and_hold `decided`.
  - Three main assertions then REQUIRE lifting the beta demotion and flipping the ladder in the same commit. The package forbids both until the staging journey.
  - Options A (lift now) / B (dated exemption until the Atlas row; recommended) / C (re-hold) are in `docs/evidence/2026-11-03/buy-and-hold-release.md`.
  - **Resolved 2026-11-05: Option B** (`founder-decisions-2026-11-05-buy-and-hold.md`). The register `HELD_PENDING_JOURNEY_PROOF` holds buy_and_hold at `beta` until 2026-12-31 at the latest; 6 mutants caught.
- **Proved.** The evidence file has the full Step 0 table, gates, mutants and audit:
  - real-DB route test (one scenario + one decision citing it, preview ≡ record, ownership guard writes nothing, cross-tenant 404 writes nothing, three declared assumptions, freeze integrity);
  - wiring test;
  - 10 mutants caught;
  - check/lint/build/bundle green: 9,814 KB of 9,823;
  - full vitest: 3 red = the blocker, plus 5 that fail identically on main here.
- **Next.**
  1. ~~Decide A/B/C~~ — B applied. The lift commit removes the demotion, flips the ladder and deletes the register entry together.
  2. Muse audits; merge deploys staging only.
  3. Leg 3 on staging: skip sample data; review "In 2 weeks", so the outcome leg completes ≥ 14 days later as a dated open leg.
  4. The ladder flips only on the completed journey.
  5. Founder: delete `claude/buy-and-hold-underwriting` after the staging proof.

## 2026-11-03 — G8 containment fixes — on `claude/g8-containment-fixes` (off main `f7f2e3f`, PR #455, MERGED 2026-11-05)

- **Scope.** Two items from the G8 containment verification. Both reproduced on `f7f2e3f`.
- **(1) `/investor-network` render layer.** `App.tsx` rendered `InvestorDirectoryPage` through a bare `ProtectedRoute`, so the frozen route's entry in `FROZEN_ROUTES` was never consulted. A signed-in user with the direct URL got the directory UI; the APIs already 404'd. It now renders through `FlaggedRoute`, the same wrapper as `/marketplace` and `/capital-markets`. The existing test was green over the defect because it asserted list membership, not the wrapper.
- **(2) Win-back touch-2 copy.** `server/jobs/growthAutomation.ts` advertised Marketplace (FREEZE), Satellite imagery (Vision AI, KILL 2026-08-01) and Voice AI (KILL 2026-08-01). The three lines are removed. One replacement was added: Offline field maps, which the Map door renders today (`maps.tsx` → `OfflineAreasPanel`). Schedule, recipients and sending logic are unchanged.
- **Proved.** `investorNetworkIsAMarketplace.test.ts` now asserts that every frozen route App.tsx registers parses as `flagged`. The new `winBackCopyIsHonest.test.ts` parses every string and template literal in the job and forbids frozen/killed surface names. Both go red with the fixes reverted.
- **Next.**
  1. Out of scope, flagged for later: touch 2 still says "Acquisition Radar". `/radar` is a redirect to `/deals/discover` (`AcquisitionRadarPage` archived 2026-06-01), so whether that claim holds needs a check.

## 2026-11-03 — G12 public-copy truth fixes (list-pull, stale Pro price) — on `claude/public-copy-truth-fixes` (off main `f7f2e3f`, PR #454, MERGED 2026-11-05)

- **Scope.** Public marketing/comparison copy only. No server code, in-app surfaces, legal docs or pricing changes.
- **List-pull (5 live strings removed).** Both /compare matrix notes, the shared /compare intro ("pull county data, mail the right owners"), every /learn/county page, and the /tools/calculator CTA.
  - Evidence that nothing pulls a list: no list-builder route; `countyAssessorIngestJob` has no caller; `fetchTaxDelinquentList` is a stub.
  - Replacement copy says only what code proves: the capped free tier (`TIER_LIMITS.free`) and CSV import (`POST /api/leads/import`).
- **The "$41 Pro" price.** No rendered public surface showed it; all three render from `TIER_PRICES_CENTS`.
  - The stale price lived in the CI claim record (`audit-public-claims.ts`), whose hand-written source agreed with it. The record now reads $99/$990, and the source is derived from the registry.
  - `$41` still renders correctly as **Starter** annual (round($490/12)).
- **Sept-2025 withdrawn claim: not found.** No claim record is dated 2025-09. The records hold 2026-09-01 and 2026-09-29 withdrawals; none of their phrases is on a public surface, and 2026-09-29 is the list-pull withdrawal fixed above.
- **Gates.**
  - `landingClaimsNoListPulling` now reads compare, learn, tools, pricing, the routed public pages and llms.txt. It also learned the "pull county data" shape.
  - New `publicPricingMatchesCanonical.test.tsx` renders landing Pricing and /pricing (both cadences), the JSON-LD and the Save-% badges against the decided tiers.
  - 14 mutants caught.
- **Not fixed (out of scope; for the founder).**
  - `docs/marketing/*` drafts (blog, outreach emails, LinkedIn page copy) still say "Pro $41/mo billed annually". They are not served, but the LinkedIn text may be live on LinkedIn.
  - `acreos-landing/` (a localhost-only prototype) still says "first list pulls overnight" and "90 seconds".
  - Stale price comments: `tier-pricing.ts` header ($20/$49/$79), `landing/Pricing.tsx:10`, and `pricing.tsx:159`.
  - Rounding: /pricing shows Pro annual as $83/mo against a $990 bill ($82.50).
- **Next.** Independent audit of the PR, then the founder merges. Decide whether to correct the docs/marketing drafts and the LinkedIn page.

## 2026-11-03 — First-party parcel ingest (the Regrid exit ramp), Wave A pilot WI — on `claude/first-party-ingest-wave-a` (off main `f7f2e3f`, PR #457, MERGED 2026-11-05)

- **Scope as dispatched.** Wave A only, WI first. AR excluded. The #452 gate is untouched: WI stays `gated`, `CLEARED_FOR_LOOKUP` stays `[]`, and `parcel.ts` is unchanged.
- **Step 0.** Verdicts are in `docs/evidence/2026-11-03/first-party-ingest-step0-and-wi-pilot.md`.
  - D1/D2 machinery has largely landed: the ETL template, releases, APID/lineage, the purpose ledger, the poller code and the honesty contract.
  - Confidence is high/medium/low, not 0–1, and has no serving floor.
  - Parcel lookup is not a ledgered surface.
  - No staging access this session: no Fly token, and Actions paths are refused. The bucket and staging tables are **unverified**, so the build is **dry-run only**.
  - The design-authority docs and dossier packs are not in the repo.
- **Contradictions (legs stopped).**
  - CT: the same item now serves the 2026 collection (1,320,686 vs the pack's 1,282,833 for 2025).
  - MA: the pack's service URL is dead (MassGIS moved it 2026-04-02), and no publisher statewide total exists.
  - Serving hookup: no store exists for a cleared statewide leg to answer from. Statewide builds write only bucket artifacts, the owned store is served ungated, and a new table needs a founder `table-count` bump. **Founder decision needed.**
  - DE matches its pack and is next.
- **Built.**
  - Pre-fetch ingest admission (`ingestAdmission` / `statewideIngestAdmission` → `IngestRefusedError` in `buildCounty`).
  - The re-verification radar (`reverifyBy`, `effectiveDossier`, applied on every registry read).
  - `can_mail` decoupled from internal use.
  - The WI dossier, from the V12 schema documentation re-read live.
  - WI `NOT AVAILABLE` stored as published, with a `suppressedUpstream` flag.
  - `reconcileCountyBuild`.
  - `scripts/land-data/statewide-dry-run.ts`.
- **Proved (live WI layer, dry run).**
  - Pepin: 9,693 counted, 9,693 stored, reconciled.
  - Kenosha: 68,499 counted, 68,499 stored, reconciled, with 64,144 "NOT AVAILABLE" stored and flagged. That equals the independent live count.
  - Kenosha peak RSS was **442 MB, over the 400 MB ceiling** (measured under tsx). Measure the large counties on the worker before scheduling.
  - 34 new tests; 8 mutants, all red. An independent audit's should-fixes are applied: one instant per run, a re-verify date is required, the job-level refusal is tested, and the population pins are in place.
  - **Radar is tighten-on-date only.** `reverifyTriggers` (the V13 release, a terms change) is recorded but not yet wired to the poller.
  - WI artifacts carry real owner names (internal use). Serving them waits on the §5 ledger; a parquet-reader pin holds that.
- **Next.**
  1. Muse audits; the founder merges (staging only).
  2. Founder: the bucket probe (staging access, or run it), and the serving-store decision (a new table vs. gating the owned-store readers).
  3. The post-merge §9 staging proof legs that do not need the bucket: live refusal (FL), gate-unchanged at a WI point.
  4. The DE adapter (geometry-only).
  5. Update the CT and MA packs, then build them.
  6. A WI golden county (§3.8) before any WI promotion.

## 2026-11-03 — P0 front-door fixes (D11) — on `claude/p0-front-door-fixes` (off main `f7f2e3f`, PR #460, MERGED 2026-11-05)

- **Step 0** ran on a staging-shaped local build (no staging token in-session) with fresh tenants walked through onboarding (no data). Record: `docs/evidence/2026-11-03/p0-front-door/README.md`.
- **Fix 1 (built).** The Pax composer was below the fold on 12/12 runs (top at 1,758 / 1,622 / 1,316px on phone / tablet / desktop) while `isVisible()` passed. It now portals into a sticky dock and sits on the first screen at 16/16 viewport × theme combinations, iPhone SE through QHD. PageShell gained an opt-in `stickyToViewport`; only Pax uses it. Placeholder pinned.
- **Fix 2 (partial).** "Import your first tape" is built for a fresh note investor and opens the note-tape import. A `/notes?action=new` bug was found and fixed: the import opened closed on phones after any in-app link, because the page mounts twice across the transition layers. **"Add your first watch" is stopped**: the "watch" referent is unpinned (flagged market watchlist with email alerts vs. import-only tax county watches). Land investors get no pinned CTA from this package.
- **Fix 3 (re-proof only).** 0 "Transition was skipped" page errors in 12 runs; reduced motion is respected.
- **Finding (not fixed, stop condition).** The final onboarding step's "Go to Today instead" bounces a fresh user back to wizard step 1. The cause is a non-awaited `needs-onboarding` invalidation before `navigate` plus a stale `OnboardingGate` cache. This is also the live double navigation beneath the silenced transition skip. It is a one-line fix and the strongest next package.
- **Next.**
  1. Muse audits the PR; the founder merges, which deploys staging only.
  2. Staging proof per the package's §1–5, plus the CJ run id + image for the Atlas row.
  3. Package the onboarding bounce fix.
  4. Decide what "watch" means for the second pinned CTA, and which personas get each form.

## 2026-11-03 — Legal-run build findings, unblocked legs — on `claude/legal-run-build-findings-2026-11` (off main `f7f2e3f`, one PR, #456, MERGED 2026-11-05)

- **Shipped (per-leg commits).**
  - **Leg 1:** the FCRA register citation spans (a)(2)/(a)(3)(A)/(a)(3)(F), and the umbrella comments are aligned. This is hygiene, not a mis-cite fix.
  - **Leg 4:** the benchmarks endpoint enforces its stated 10-transaction minimum.
  - **Leg 6:** legal holds now stop org erasure and the nightly purge (fail closed). `api_telemetry_samples` has a single retention owner: the rollup, whose hourly-vs-5-minute schedule bug is fixed and which now lives in its own file. Org erasure deletes the S3 bytes under `org/<id>/`.
  - **Leg 7:** the vendor inventory is retired as evidence (every DPA is UNKNOWN), and the four contradicted retention-policy claims are corrected.
  - **Leg 5:** disposition only; 0 of the 42 Tier A surfaces are wired, because every one needs a proposed taxonomy code.
  - **Leg 2:** only the read-only export-completeness inventory.
- **Stopped.**
  - **Leg 3:** four contradictions at step 0, listed in the PR.
    - dossiers are code, not database rows;
    - no destination is specified for the radar's tasks;
    - none of the four serve points carries statewide data today;
    - the 3.4 internal-doc rejection necessarily un-seeds NY, which is a founder call.
  - **Leg 8:** not touched (blocker-only by design).
- **New findings for Tom.** Two deletion paths ignore legal holds and are now named in the policy's §6 table: `POST /api/clear-demo-data` → `clearOrganizationRecords()`, and `server/jobs/archival.ts` (off by default). Neither was in the package.
- **Proved.**
  - The real-Postgres test `retentionRespectsLegalHolds.realdb.test.ts` fails on the old tree.
  - Unit mutants for every new gate are red.
  - Full vitest: 4 failures. 3 are date/timezone and fail identically on main; the 4th (the reachability gate) is fixed in this branch.
  - Gates run alone: `check:app`, the 33 lints and `build` are all exit 0. `check:tests` could not run in this 8 GB container (tsc was killed, exit 137), so CI is the verdict.
- **Not proved.** The staging proofs for Legs 4 and 6 (no staging access), the per-leg auditor verdicts and CI.
- **Next.**
  1. Muse audits; the founder merges.
  2. Run the staging proofs for Legs 4 and 6.
  3. Decide NY's seed (Leg 3.4) and state where the radar's tasks go (3.3).
  4. Wire hold checks into clear-demo-data and archival.

## 2026-11-03 — E2 slice 1 (Pax core): step 0 stopped three legs; leg 2, the morning brief, built as an extend — on `claude/e2-slice1-pax-brief` (PR #459, open)

- **Step 0 contradicted the spec's "missing" checklist.**
  - **Memory exists:** `pax_memory`, with a panel and silent model writes.
  - **A brief exists:** `MorningBrief` / `composeBrief`.
  - **`routes-pax-controls.ts` is the rails, stance and stand-down home:** stances tied to founder rulings, an org-wide Pause with a coverage ratchet, and receipts.
  - The full rulings table and the conflicts are in `docs/evidence/2026-11-03/e2-slice1-pax-brief.md`.
- **Leg 1 (memory): STOPPED.** "Pax never writes memory silently" contradicts `remember_fact`, `save_user_memory` and `paxMemoryTriggers`. A new table would be a parallel implementation. Needs a decision: make `pax_memory` the business memory and route model writes through proposals, or keep them separate and say why.
- **Leg 5 (presets, rails, ledger, stand-down): STOPPED** on the spec's own stop condition.
  - The default "Prepare-only" preset conflicts with the live default stance `ask_before_sending`, under which chat record writes run with no tap.
  - Stand-down vs Pause: the Pause is time-limited and doesn't stop drafts.
  - Trust ledger vs receipts: pause and controls events are already receipted.
- **Legs 3 + 4 (packets, pane): HELD.** The packet lifecycle writes to the §5 ledger, and the only defined producers are legs 1 and 5. Built now, they would be unwired.
- **Leg 2 (brief): built.**
  - Three deterministic sections from real rows, with provenance, under the unchanged headline.
  - Unreadable inputs are shown as unreadable, never as zero.
  - Dismiss, restore, archive and reopen, through `routes-today-briefs.ts`, which is mounted without `todayGuard`.
  - `pax_morning_briefs`: migration 0303 (renumbered from 0301; #461 holds 0301), table-count 749, **approved 2026-11-07 under Tom's full-readiness mandate** (Muse, PR #459 audit).
  - The position on /today is unchanged, so P0's first-value CTA is not displaced.
- **Proved.** A realdb suite through the mounted routers, a pure composer suite with send, kernel-write and model-name sweeps, and 15 of 15 mutants red. An independent audit found 8 issues; all are fixed or flagged (see the evidence file). The gates are in the PR body.
- **Next.**
  1. Muse audits and merges (the +1 table is approved under the mandate, 2026-11-07).
  2. The leg-1 and leg-5 decisions (owner: Tom or Muse). Then legs 3 and 4 can be built on the decided ledger.
  3. After merge: staging proof of the brief (it renders from staging state; dismiss, archive and reopen; cross-org 404), recorded in `docs/evidence/`. That becomes the brief's Atlas row.
  4. When P0 lands, rebase over it.

## 2026-11-03 — Statewide point lookup gated behind the license dossiers — on `claude/statewide-lookup-clearance-gate` (off main `519b62c`, PR #452, MERGED 2026-11-03)

- **Founder decision (2026-11-03).** A seeded statewide source may serve point-lookup results ONLY when its register state is cleared for lookup. It is recorded in `founder-decisions-2026-11-03-lookup-gate.md`. It closes the LQ-13/LQ-14 finding: nine statewide rows answered live lookups, owner names included, ahead of Regrid, with no gate.
- **Step 0 (verified against the tree).** The finding reproduced. On the platform key the order is cache → county_gis → Regrid. The function returned `outFields:*` (owner names in 7 of 9 states), and its only check was `blockedOutboundSource`. Two additions to the finding:
  - a second caller, `county-gis-provider.ts`;
  - an APN-path edge: a `county="*"` row matches when the county arg is `"*"`.
- **Change.**
  - `LOOKUP_CLEARANCE` was added to the EXISTING `statewideSourceRegistry.ts`; no parallel registry. It holds one explicit entry per seeded state and mirrors §8.4. All nine are gated.
  - `isClearedForLookup()` is true only for `cleared` with every evidence field filled.
  - `parcel.ts` `statewideRowMayServe()` gates the point path and the APN path. Both callers go through the point function.
  - A row with no entry is gated (fail-closed).
  - No migration. Bulk ingest, the dossiers and lookup persistence are untouched.
- **Proved.** `tests/unit/statewideLookupClearance.test.ts`:
  - (a) gated, per state: no request to the service, and fall-through to Regrid or to the next source;
  - (b) a cleared override restores results, per state;
  - (c) the ratchet: seeds ↔ entries both ways, the cleared set pinned (empty), and a reviewed list of every server reader of the statewide rows.
  - Mutants caught: point gate removed, APN gate removed, predicate always true, entry deleted, gate inverted.
- **Customer effect.** In FL, MT, NC, WA, NJ, AR, NY, WI and MD, coordinate lookups on the platform path now answer from Regrid, or return not-found when no Regrid key is configured.
  - That is a paid call where the free row used to answer. Today there are no customers.
- **Next.**
  1. Independent audit of the PR; the founder merges.
  2. Clear states one at a time as Option B lookup determinations land (the PR body lists the exact code change).
  3. Still open from register §8.5: C-3 (whether callers persist lookup results downstream) and C-4 (whether deployed `county_gis_endpoints` rows match the seed file). The gate keys on the row's `state` and `county="*"`, so extra DB rows are gated too.

## 2026-11-03 — Fix B: server auth reads @clerk/express 2.x's callable `req.auth` — on `claude/fix-b-clerk-auth-v2` (off main `29a1755`, PR #449, MERGED 2026-11-03)

- **Change.** `getClerkAuth(req)` invokes the callable `req.auth` and normalizes `userId` / `sessionId` / `factorVerificationAge`. All reads go through it: the 6 direct reads, the MFA cast, the 21 existing call sites (unchanged), and **2 cast-form reads the census missed** (`requirePaxDisclosure`, `routes-pax-disclosure`). The E2E bypass installs the callable. The JWT fallback block is untouched.
- **Production effects once deployed** (prod still runs on the fallback until the founder dispatches):
  - Pax chat stops 401ing (`requirePaxDisclosure` saw no userId on every request).
  - Per-user rate limits key by user, not IP.
  - MFA gets the real FVA claim, so 2FA users who verified pass `/api/founder` and `/api/admin`.
  - "Revoke other sessions" spares the current session.
  - The login-anomaly memo runs per session.
- **Proved.** Evidence: `docs/evidence/2026-11-03/fix-b-clerk-auth-v2-gates.md`.
  - The new tests fail on main (the middleware path with no `CLERK_JWT_KEY` returns 401). The fallback-preservation tests pass on both main and the branch.
  - 8 of 8 mutants caught.
  - Gates: check exit 0; check:tests 151 = baseline; client bundle delta 0 KB; full vitest 2 failures, the same 2 date-dependent ones as on main.
  - An independent audit found the change mergeable; its sweep findings are fixed.
- **Follow-ups (not this package).**
  1. Fallback-authenticated sessions (all of staging) carry no `sid` or `fva`, so on staging MFA still fails closed and "revoke others" still revokes the current session. Fixing that touches the frozen fallback block and needs its own package.
  2. `server/websocket.ts:78` checks only the bare `__session` cookie name.
  3. `toAuth()` runs on every helper call; it could be memoized per request.
- **Next.**
  1. Muse audits; the founder merges, which deploys staging only.
  2. Staging proof per Rollout §3: Google sign-in → `/today` stays after a hard reload; `/api/auth/user` returns 200; sign out and back in; two helper-consuming surfaces return 200. Record it in `docs/evidence/`.
  3. The prod deploy is a separate founder dispatch.
## 2026-11-03 — Acquired-note deletion guard (soft-delete package, reduced) — on `claude/acquired-notes-delete-guard` (PR #450, MERGED 2026-11-03)

- **Decisions.** Tom chose soft-delete for acquired notes. The delete-path sweep then found no product path that deletes one, so per the working-session answer this ships only a guard: no migration (the census stays unchanged), no service, no route. Both decisions are in `founder-decisions-2026-11-03-notes.md`.
- **Sweep.**
  - Only org erasure (`deleteOrganization`) reaches the `acquired_notes` → ledger CASCADE. It is unchanged.
  - `DELETE /api/notes/:id` is the legacy `notes` table.
  - Settings "Clear data" never selects `acquired_notes`, because its property and lead FKs are SET NULL. This was proven by running it on a built DB.
  - Two dev scripts tear down synthetic orgs (the test-borrower fixture and `sim-*`). They were reported and left unchanged.
  - The full table is in `docs/evidence/2026-11-03/acquired-notes-delete-guard.md`.
- **Guard.**
  - `acquiredNotesDeletedOnlyByErasure.test.ts` scans the source population: direct SQL and Drizzle deletes, and registers for org-row deleters, `TRUNCATE … CASCADE` and computed-table deleters, with vacuity floors and canaries.
  - `.realdb.test.ts` checks the live CASCADE parents and runs "Clear data", then erasure, on a note that has rows in both ledgers.
  - 11 mutants, all red.
- **Next.** Muse audits. When an acquired-note delete UI or route is wanted, build it as the soft delete Tom chose: `deleted_at` (migration 0301), read exclusion at the org-scoping layer, and restore. The guard fails any hard version first. Open question for Tom: should "acquired notes are soft-deleted" join the CLAUDE.md DO-NOT-DO list and `constitution.ts` as a standing rule?

## 2026-11-03 — Per-channel consent grant rows — on `claude/consent-per-channel-grants` (off main `29a1755`, PR #451, MERGED 2026-11-03)

- **Decision implemented.** Founder decision 2026-10-29 (G8 §B1), now recorded in `founder-decisions-2026-10-29-consent.md`. Consent grants are written as one `lead_consent_events` row per granted channel. The decision changes how grants are recorded, not who may be contacted.
- **Writer sweep.** Before this change there were three bundled grant writers, all writing one row claiming sms + email + phone + direct_mail:
  - `POST /api/leads`;
  - `PATCH /api/leads/:id/consent` (`routes-import-export.ts`);
  - the SMS opt-in keyword (`tcpaCompliance.ts`).

  No direct inserts exist outside `consentEvents.ts`. Revocations (STOP, both paths) also write bundled rows; they are out of scope and untouched.
- **Change.** `recordConsentGranted` now always writes one row per channel, in one INSERT. A bundled grant can no longer be written through it.
  - All three writers pass `TCPA_CONSENT_CHANNELS` = sms + phone. This set is pinned equal to `requiresTcpaConsent`.
  - Their only evidence is the `tcpaConsent` boolean, which covers texts and calls (2026-10-20 #2). This is an implementation reading, flagged in the decision file. Switching to four rows is one line.
- **Send gates.** None changed. The only reader of channels is the AI-voice call gate, which keys on the newest phone row, and that row's content is unchanged; `consentGrantRowsPerChannel.test.ts` pins the verdict equivalence. `invariantWatch` reads only revocations.
- **Gates.**
  - New tests: unit 15 + real-DB 6.
  - Six mutants, all caught (`docs/evidence/2026-11-03/consent-per-channel-gates.md`).
  - Full results are in the PR body.
- **Held, needs a decision (not changed — it would move the AI-voice gate).** The consent PATCH writes a fresh grant row on every call, including a re-assertion on an already-consented lead, using its own source mapping rather than the lead row's. Dedupe or source read-back would let an older written AI-voice grant become "newest" again and flip that gate.
- **Next.** Muse audits. Then decide the PATCH re-assertion question above, and whether STOP should keep revoking every channel (open since 2026-10-20).

## 2026-11-02 — G5 upgrade-path proof workflow — on `claude/serene-cori-0u9h8n` (PR #438, MERGED 2026-11-03)

- **Built.** `.github/workflows/g5-proof.yml`: `workflow_dispatch` only, input `base_ref`. It builds `base_ref` with that ref's own `db:build-from-repo`, then upgrades it with the current `migrate.mjs`. It runs `--ddl-only` (the staging entry) and then the release_command, then `--dry-run`. It fresh-builds the current ref into a second database, diffs upgraded against fresh (census read plus normalized `pg_dump --schema-only`), and runs the real-DB suites on the upgraded database. No change to migrate.mjs, the schema or app code.
- **Proved.** Run 41401168690, base `58d1a9b7` → current `833f88f2` (main `b539f15` plus the workflow). Base, upgraded and fresh each have 752 tables. Both upgraded-vs-fresh diffs are EMPTY. 7 `tests/db` scripts and 199/199 real-DB vitest tests (41 files) passed on the upgraded database. Evidence: `docs/evidence/2026-11-02/g5-upgrade-path-proof.md`.
- **Caveat.** A dispatch is impossible until the file is on main: GitHub needs the workflow on the default branch, and the session token lacks Actions write. The proof ran through a temporary push trigger, which has since been reverted and is recorded in the evidence.
- **Next.** Muse wires the G5 gate text. After merge, re-dispatch once from main as a true `workflow_dispatch` confirmation. Consider dispatching per migration-bearing merge against the last release SHA.

## 2026-11-02 — Clerk FAPI origin default corrected — on `claude/clerk-fapi-origin` (off main `b539f15`)

- **Change.** `server/middleware/clerkProxy.ts` default upstream origin `https://possible-emu-83.clerk.accounts.dev` -> `https://clerk.acreos.io`. `CLERK_FAPI_ORIGIN` still overrides it exactly as before (trimmed, trailing slashes dropped, empty = default).
- **Why (founder-supplied evidence, not re-measured from this sandbox).** The emu host is a leftover in a different Clerk instance context: proxy-protocol calls there get 401 `proxy_request_invalid_secret_key` (different `auth_config` id). `clerk.acreos.io` is the app's real Frontend API host and answers the same calls 200 given the registered `Clerk-Proxy-Url` and the instance secret key. The Clerk domain `acreos.io` has `proxy_url` `https://acreos.io/__clerk`. The old "Cloudflare Error 1000" note was a DNS defect (the CNAME pointed at a Cloudflare-owned address); it now targets `frontend-api.clerk.services` and Error 1000 does not reproduce from a Fly machine.
- **Gate.** `tests/unit/clerkProxyFapiOrigin.test.ts` asserts the URL actually fetched under each env. Mutants: emu default restored -> 4 failed; env override ignored -> 1 failed.
- **No staging verification record** for this change exists in `docs/evidence/` (the 2026-10-30 `clerk-proxy-gates.log` is the x-forwarded-host fix). No Clerk or Fly config was changed.
- **Next.** Merge, then deploy; prod presents the registered proxy URL, so `https://acreos.io/__clerk/v1/environment` should answer 200. The ops-watch `sign_in` probe will show it.
## 2026-11-02 — V-Tax-1 T4b audit fixes (#425, audited NOT YET MERGEABLE at `8d71515`; since MERGED 2026-11-03) — rebased onto main `6defa32a`

- **B3, rebase after T4a.** Done. T4b's two commits now sit on main `6defa32a`, with the same 29 files as before. The route-file conflicts were all #432's `routeParam` lines next to T4b's gate, and both are kept. The founder-decisions conflict was two "§3"s: main's T3a decision stays §3, and T4b's becomes §4, with its references updated.
- **B1, the T2b PATCH-status bypass.** Closed by the rebase. The refusal at `routes-tax-certificates.ts` (a PATCH to `deed_obtained`/`expired_to_deed` while redeemable returns 422) comes from main's T2b squash `a5ba7a1` (#421). `taxClock.realdb` passes 10/10, and with the refusal removed its PATCH case goes red.
- **B2, updates were ungated.**
  - `PATCH /api/rehabs/:id`, `/api/rehab-line-items/:id`, `/api/ad-postings/:id` and `/api/dd-assignments/:id` wrote their spend tables with no gate. All four were ungated, and all four now call `refuseRedeemableDeedSpend`.
  - The ad posting and DD assignment routes also check a parcel the body re-points them to.
  - The ratchet's markers now match updates as well as creates. The four routes are also pinned by name, with the gate required BEFORE the write.
  - `redeemableDeedGateUpdates.realdb` drives each route: refused on a held parcel with the row untouched, and allowed on a free one.
  - Mutants: all four gates removed (HTTP 4/4 red, and the ratchet names all four routes); a gate moved after the write (the ordering pin goes red).
- **Next.** Muse audits the new head; the founder merges.

## 2026-10-29 — V-Tax-1 T4b — the tax → Land exit, and the redeemable-deed gate on spend and marketing — on `claude/tax-v1-t4b-land-exit` (rebased onto main `6defa32a`). V-Tax-1 is code-complete.

- **Founder decisions (2026-10-29, recorded in `founder-decisions-2026-10-28-tax.md` §4).** The exit is an operator action, never automatic. The gate covers both spend AND marketing.
- **The exit** (`POST /api/tax-certificates/:id/move-to-land`, `server/services/tax/landExit.ts`).
  - It is available only at the clock's `deed_held` phase; still redeemable, or expired without a deed, is refused with why.
  - It links the org's property for the same parcel, using lead conversion's `findParcelProperties`, now exported: one matcher. A property still in the acquisition pipeline becomes `owned`.
  - Otherwise it creates one as `owned` with the price paid. The acreage comes from the lot's list, or the operator states it with its source; it is never invented (a missing acreage is a 422 `needsAcreage`).
  - The move is recorded on the property's `activity_events` in the same transaction. A second move is a no-op.
  - UI: `MoveToLandControl` under the clock.
- **The gate** (`refuseRedeemableDeedSpend` / `taxHoldRefusal` / `heldPropertyIds`).
  - "Held" is the clock's own answer, from the extracted `clockForCertificate`, which the clock route and the gate both use: not marketable (still redeemable, expired without a deed, or deed held without a quiet-title petition or attorney exception). Redeemed and cancelled positions hold nothing.
  - **Spend gated:** subdivision plan create/update, permit checklist create, permit-step update, lot split, rehab create, rehab line items, rehab seed template, DD assignment, DD dossier request (both routers — the ratchet found the second) and dossier run.
  - **Marketing gated:** listing create and publish, syndication, sync-all, buyer blasts, buyer matching (single and bulk), ad postings, and the marketplace listing. The marketplace had no offerability check at all; that is pre-existing and not fixed beyond the tax hold.
  - **Not gated, by design:** the free public-data DD lookups (flood, wetlands, soil, environmental), which are reads, not spend.
- **The ratchet** (`redeemableDeedGate.test.ts`) reads the population, not a list.
  - Every route unit in `server/routes*.ts` that writes a spend table or service must call the gate or be EXEMPT with a reason.
  - Every `offerabilityRefusal(` site must also check the tax hold.
  - It has vacuity floors on files, units and call sites.
- **The tax history on the property** (`GET /api/properties/:id/tax-history`, `PropertyTaxHistoryPanel` on the property detail):
  - each position's clock, calendar and bids;
  - the taught lock while held;
  - what the position cost so far (purchase + subsequent taxes, with its basis), shown as an input to the next offer.
- **Not done, stated plainly.**
  - No offer calculator reads the tax cost yet. It is shown on the property, not wired into `calculateBlindOffer` or `POST /api/offers`.
  - There is no single document store: the canon marks documents "conflated". Tax certificates have no document upload; quiet-title steps hold one S3 key.
  - `properties` has no APID column. The exit matches by parcel ref, as lead conversion does.
- **V-Tax-1 PR stack, all MERGED.** #418 (2026-10-29) → #419 (2026-10-29) → #420 (2026-10-29) → #421 (2026-10-31) → #422 (2026-11-01) → #423 (2026-11-02) → #424 (2026-11-02) → T4b = #425 (2026-11-03). Each retargets to main as the one before merges.
- **Escalations still open.**
  1. `preForeclosureNoticeMonths: 1` is a national default, used for 45 states. It needs the founder's call.
  2. TX flat-first-period stacking (25% plus 50%) is a legal reading.
  3. Security Scanning is red on main. It needs code-scanning access, or approval of the "make Trivy print" patch.

## 2026-10-30 — G10 spend-guard fix — on `claude/g10-spend-guard-fix` (based on main `58d1a9b`)

- **Ceiling gate fails open/closed by design.** The overrides lookup in `getEffectiveCeilings` is guarded: unreadable falls back to tier defaults with a warn naming the table. A customer call with a dead DB now returns allow from the gate itself; background (`failClosed`) is unchanged and still throws at the 70% bucket.
- **Quota gate.** `checkQuota` under a metering outage throws a designed `AIQuotaUnavailable` (503, `AI_QUOTA_UNAVAILABLE`), no SQL in the message. 503 vs 429 is a call the founder may overrule.
- **Concurrency bound.** Per-org cap of 5 AI tasks in flight (`server/services/aiConcurrency.ts`), one counter shared by `routeAITask` and the `aiSpendGuard` metered paths, released on every exit. The 6th gets 429 `AI_CONCURRENCY_EXCEEDED` with `Retry-After`. The value 5 is COO-proposed; the founder may overturn it.
- **Known limits.** The counter is per instance, so the real bound is 5 × machines until a Redis-backed version exists. It applies to every org-attributed call, background and BYOK included. `getOrgQuotaCap` error → `cap = 0` (unlimited) is a known sharp edge, left alone per the package.
- **Small addition outside the four named files:** `terminalErrorHandler` now sets `Retry-After` from `retryAfterSeconds` and keeps a named `AI_*` code on a 503.
- **Not done:** the staging demonstration and the k6 burst re-run of the four limiters (no staging access or `k6` here). Gates log: `docs/evidence/2026-10-30/g10-spend-guard-fix-gates.md`.
- **Next:** Muse audit; staging demonstration and burst re-run once the branch is on staging; Redis-backed cross-instance bound.

## 2026-10-29 — V-Tax-1 T4a audit fix (#424, audited NOT YET MERGEABLE at `6fcbbe21`; since MERGED 2026-11-02)

- **Fix:** `buildLotRecord` read no county watch, so it always reported the redemption period "not stated on this county's watch". That was a false negative on the lot record, contradicting the watch panel beside it.
  - It now reads the org's own watch for the lot's state and county, matched case-insensitively. It uses the same `terms.redemptionPeriodMonths` read as `buildWatchTriage`, and passes `{ months, source }` to `triageLot`.
- **Trivial note from the audit, folded in:** the warehouse observations are now merged oldest first, which the field-record rule states.
- **Evidence:** `docs/evidence/2026-10-29/t4a-fix-mutations.log` (3 mutants, all caught) and `t4a-fix-gates.log`.
- **Next:**
  - #424 still sits on T3b → T3a → T2b. T2b (#421) is in re-audit after its fix batch.
  - The T2b bundle trim (≥5 KB) comes next.
  - Each stacked branch gets main merged in as the PR below it lands.

## 2026-10-29 — V-Tax-1 T4a — disagreement capture and negative knowledge on the lot's tax record — on `claude/tax-v1-t4a-disagreement` (rebased onto main `a0dcbef8`)

- **One rule, two verticals (addendum §2: reuse the Notes pattern).** N4's disagreement and negative-knowledge rule moved out of `buildNoteRecord` into `shared/provenance/fieldRecord.ts` (`recordedField`), unchanged.
  - The note record and the new tax lot record both call it. A test pins that both do, and that neither keeps a grouping of its own.
  - The Notes provenance chip and disagreement panel moved to `client/src/components/provenance/FieldRecord.tsx`, with Notes' test ids kept. The N4 real-DB suites pass unchanged, and a mutation in the shared rule turns `noteDisagreement.realdb` red.
- **The lot's tax record** (`GET /api/tax-researcher/listings/:id/record`, `server/services/tax/lotRecord.ts`). Its sources are:
  - the lot's own list observations;
  - other sales' lists of the SAME parcel (same state, county and APN, this org only);
  - values the operator read from the county;
  - the matched public-record parcel's market and assessed value (the warehouse).

  Every value is kept with its provenance. Where they differ, all are shown, the book value is named, and nothing is overwritten. Blank on the list reads differently from never stated.
- **County values.** `POST …/listings/:id/county-values` appends an `operator_correction` observation (`statedBy: county_record`, with its reference).
  - It is typed like the list's value. A wrong type, a value attached to an absence, or a future as-of is refused.
  - The book row and the list's value are untouched.
- **Negative knowledge.**
  - The record carries the triage facts: known, searched-none or never-searched. A lien search never run is "unknown", never clean.
  - The rights stack refuses to derive from it; the real-DB test drives both together.
- **UI** (`LotRecordPanel`): in the expanded lot on the worksheet, disagreements come first, then each fact with its provenance chip, then searched / not searched, then the county-value form.
- **Next.** T4b, the cross-vertical exit. The read-only map (2026-10-29) found:
  - no tax position ever creates or links a `properties` row (`tax_certificates.property_id` is always null in practice; `tax_sale_listings.property_id` has no writer);
  - the redemption lock and quiet-title gate are display-only;
  - about ten feasibility/plat/DD/rehab/expense spend routes with no common chokepoint;
  - no APID on `properties`.

## 2026-10-29 — V-Tax-1 T3b — the sale calendar in the county's time zone, registration as a stage gate, the position record — on `claude/tax-v1-t3b-calendar-ledger` (rebased onto main `b539f15d`)

- **Rebase.** On main `b539f15d`. T3b's own route-param reads go through `routeParam()` (#432), and the 0298 block in `scripts/migrate.mjs` sits before main's 0300 block.
- **Storage.** Migration 0298 adds columns and a widened CHECK; the table count is unchanged.
  - `tax_sale_auctions.calendar` and `registration` (jsonb).
  - The `tax_events.event_type` CHECK is replaced in one statement to add `subsequent_tax_paid`, `redemption_notice_recorded` and `foreclosure_filing_deadline`.
- **Calendar** (`shared/tax/auctionCalendar.ts`). AcreOS holds no county→zone map, and none was built.
  - The county's IANA time zone is STATED by the operator with its source and as-of date.
  - A time of day without a zone is refused (422). With no zone, no time is shown and no countdown is computed; the date shows alone, with why.
  - Instants are computed from the county's wall-clock time in its zone, so a Phoenix 10:00 sale is 17:00Z. Tested across zones and a DST change, and with the process time zone set to Asia/Tokyo.
  - A date-only registration deadline is called closed only once that date has ended everywhere.
  - `GET` / `PUT /api/tax-researcher/auctions/:id/calendar`; the panel sits under the selected sale on the worksheet.
- **Registration gate.** The checklist covers deposit, funds, entity documents, W-9 and registered as a bidder.
  - Each item's requirement is stated per county, with its source. An unstated item is open, never assumed not required.
  - "Registered as a bidder" can only be done, never waived.
  - A bid or win on a lot in the sale is refused (422, open items named) until every item is done or stated not required. A lot outside any sale is not gated.
  - **Every existing sale now starts gated**, the same posture as the T2a county lock. `PUT /api/tax-researcher/auctions/:id/registration/:item`.
- **Position record** (`shared/tax/ledger.ts`, `GET`/`POST /api/tax-certificates/:id/ledger`, under the redemption clock). It shows:
  - the lien amount, the rate, and the deadline with what it rests on;
  - the subsequent taxes paid, with their receipts and total. Reimbursement is the county procedure's own `subsequentTaxRules` with its source, or "not stated"; AcreOS never adds the taxes in.
  - interest, only where a rule is encoded, covering the certificate amount only;
  - the notices the operator recorded (a record of what they sent outside AcreOS; nothing is sent);
  - the foreclosure-filing deadline with its source (latest wins). There is no default, so `preForeclosureNoticeMonths` is not used.
  - A future payment or notice date is refused.
  - The UI says "Position record": "Ledger" is a founder codename (`no-founder-codenames-in-customer-jsx`).
- **Escalation still open.** The `preForeclosureNoticeMonths: 1` national default (see T3a below).
- **Next.** T4: disagreement capture, negative knowledge, and the cross-vertical exit to Land/Hold with full history.

## 2026-11-02 — Staging census undeclared tolerance tightened 21 → 19 — on `claude/census-tolerance-19` (off main `b539f15d`)

- **Measured.** The staging census ran after the #429 deploy (`b7558ad`, job 125059956124) and after the #431 deploy (`b539f15d`, job 125087050582). Both times it found 765 physical tables and 746 declared, and listed **exactly 19** undeclared tables. The 19 names were identical between the two runs.
- **Change.** `UNDECLARED_RESIDUE_TOLERANCE` in `scripts/staging-schema-census.ts` goes from 21 to 19, so any NEW undeclared table now fails the census. The census test derives its boundary cases from the constant (19 passes, 20 fails).
- **Not done.** The 19 names are not pinned in code. A swap (one table retired, another added) would still pass on the count alone. The tables are left in place: dropping them is a founder / deletion-ledger decision.

## 2026-10-30 — Scheduler double-boot fix — on `claude/scheduler-double-boot-fix` (rebased onto main `b7558ad`; first built on `58d1a9b`)

- **Root cause fixed.** `log` moved to `server/utils/log.ts`; `jobQueue.ts` and `dbBackup.ts` no longer import `server/index.ts`, so the worker stops booting a web server and a second `runScheduledJobs()`.
- **Guards.** `runScheduledJobs` is once-per-process; `scheduleSelfRescheduling` refuses a second active registration of a name. Both log loudly with the duplicate call site.
- **Janitor.** Moved out of `routes.ts` module scope into `scheduledJobsBoot.ts`, started by `runScheduledJobs`: one registration across both processes. Work and cadence unchanged.
- **Run-now route.** Takes the scheduled path's lock (`etl:<jobName>`, 300s) under a fresh holder id per request. Contention returns the existing `skipped` shape (`reason: "locked"`), 200, no new status code. An unknown job id is now a 404 rather than a 500.
- **Worker dependencies on `index.ts`, named and made explicit** in `server/workerBoot.ts`: provider registry, DB-stored credentials, realtime-alert Redis publisher, env/secret validation, PII console mask, test-auth guard, tracing. The replica role check was not carried over (warn-only, app boot).
- **Ratchet.** `run-scheduled-jobs-linecount` lowered 5594 -> 5588.
- **Not done.** Staging verification (2 poll days of `job_runs` counts, :5000 check, concurrent run-now) is still owed after deploy. No tables dropped, no cadences, TTLs or lock semantics changed.

## 2026-10-30 — Staging schema reconcile chained after every staging deploy, plus a table census — on `claude/reconcile-chain`

- **Why.** Staging deploys apply no schema (`fly.staging.toml` `release_command = "true"`). The only schema path was the nightly 07:17 UTC reconcile. On 2026-10-28, `note_events` (0293) lagged a green deploy that way.
- **Chain.** `staging.yml` gains a `schema-reconcile` job (`needs: deploy-staging`). It calls `staging-schema-reconcile.yml`, which now also takes `workflow_call`, so a failed reconcile or census turns the deploy run red. Rollback is deliberately not triggered by it, because rolling back the image would not undo DDL that already ran. The concurrency group `staging-schema-reconcile` moved to the job level so it holds for nightly, dispatched and chained runs alike.
- **Census.** A new `census` job runs after the reconcile and calls `scripts/staging-schema-census.ts`.
  - Physical: tables in staging's `public` schema (relkind r/p, no partitions). They are read SELECT-only on a staging machine, as names plus constraint and trigger counts.
  - Declared: every `pgTable(` on a non-comment line under `shared/`, the table-count ratchet's own rule. The run fails if an occurrence has no name, if the total differs from the ratchet baseline, or if a barrel table goes unseen.
  - Measured locally: 748 occurrences give 746 distinct names. `conversations` and `messages` are declared twice. The `shared/schema` barrel exports 743.
  - Tolerance: 0 for declared-but-absent tables. Up to 21 undeclared tables are tolerated, all listed and none dropped; dropping them is a founder / deletion-ledger decision. *(Tightened to 19 on 2026-11-02; see the entry at the top.)*
  - It also checks that the newest `migrations/*.sql` block's tables are present with the triggers that file creates.
- **Comments corrected** in `staging.yml`, `fly.staging.toml` and the reconcile header. None of them claims `db:push` any more.
- **Gate.** `tests/unit/stagingSchemaReconcileChained.test.ts` parses the workflows. Nine mutations were each confirmed red.
- **Next.** Pin the 21 undeclared residue by NAME once a census run has listed them, then lower the tolerance as the founder retires them. *(2026-11-02: the census has listed them, 19 by name; the tolerance is now 19. Pinning the names is still open.)*
## 2026-10-30 — PROD OUTAGE: nobody can sign in. Clerk proxy fix on `claude/clerk-proxy-signin-fix` (staging only)

- **Cause (proven in the founder's package):**
  - `server/middleware/clerkProxy.ts` forwarded `x-forwarded-host` = the public host.
  - FAPI attributes instances by that header, so `/__clerk/v1/environment` and `/v1/client` answered 400 `host_invalid` on prod and staging.
  - The `<SignIn>` widget never got a form.
- **Fix:** the header is no longer sent. `Clerk-Proxy-Url`, the secret-key handling, the publishable key and `/auth` are unchanged.
- **Detection:**
  - `clerk_proxy_health` probed the backing FAPI directly, which stayed 200 through the outage. It now goes through `<APP_URL>/__clerk/v1/environment` (`probeSignInProxy`).
  - The ops watch, which runs every 30 minutes, gains a `sign_in` provider. Two failed probes in a row open ONE incident and page the founder once; the first good probe resolves it.
- **Tests:**
  - `clerkProxyForwardedHost.test.ts`: the fake FAPI 400s on any forwarded-host claim, and three mutants were caught.
  - The real-DB harness `soleneStage2OnBuiltSchema` covers the sign-in incident lifecycle.
- **Not verifiable from the session sandbox:** `clerk.com` and `*.clerk.accounts.dev` are blocked by the network policy. Staging (deployed from this branch) is the proof.
- **Next:**
  - staging `/__clerk/v1/environment` returns 200;
  - the widget renders on staging `/auth`;
  - Muse audits;
  - prod deploy is a separate founder dispatch.

## 2026-10-30 — V-Tax-1 T2b bundle trim (#421; founder call: option 1, no ceiling change)

- **Measured:** T2b with main (#426) merged was 9826.91 KB against the 9823 KB ceiling. With the trim it is **9765.14 KB**, PASS, 57.9 KB under. The ceiling is left at 9823 KB, as the founder said.
- **What was dead:** the client imported `COVERAGE_LABELS` from `shared/landData/countySourceCensus.ts`. That module builds the 95-county census from its JSON at load, so the whole JSON (about 62 KB minified) shipped in the maps chunk and was never read. The client renders coverage from `GET /api/land-data/coverage`.
  - The types, labels and rule are now in `countyCoverage.ts`, with no data import. `countySourceCensus.ts` re-exports them, so no server code changed.
  - The stale reachability entry for `deriveCoverage` is removed.
- **Guard:** `clientNeverBundlesCensusData.test.ts` walks value imports transitively from every client file through `shared/`. Two mutants (a direct import, and a transitive one) were both caught.
- **Evidence:** `docs/evidence/2026-10-30/t2b-bundle-trim.log`.
- **Next:** Muse re-audits #421. Then T3a (#422), T3b (#423), T4a (#424, already accepted) and T4b (#425) each take main as the PR below them lands. The prod sign-in fix (Clerk proxy) is on its own branch.

## 2026-10-29 — V-Tax-1 T2b audit fix batch (#421, audited NOT YET MERGEABLE at `86d77e26`; since MERGED 2026-10-31)

- **Fix 1, the quiet-title gate bypass.** Every route that could lift the lock now checks the county's deadline, not the status alone:
  - the case-open gate checks the date whatever the status;
  - a certificate PATCH to `deed_obtained` or `expired_to_deed` is refused while redemption is still running;
  - completing `petition_filed` re-checks the certificate itself.
- **Fix 2, `quiet_title_filed` is now written.** I chose to write it rather than remove it: T3b and T4b already read it.
  - Completing `petition_filed` registers the event, citing the case, in the same transaction.
  - A filed petition cannot be un-filed, because the calendar is append-only.
  - A computed deadline cites the `procedure_object` when the county's verified procedure states the same period.
- **Founder decision recorded:** T3a over-max bids keep the override with a stated reason. Absolute refusal is rejected (decisions doc §3).
- **Evidence:** `docs/evidence/2026-10-29/t2b-fix-mutations.log` (7 mutants, all caught).
- **Next:** Muse re-audits #421. Then T4a's fix (#424): the lot record must read the county watch's redemption period.

## 2026-10-29 — V-Tax-1 T3a — bid discipline: max bid from the rights stack, over-max flag, pre-bid discards, Courthouse Mode recording again — on `claude/tax-v1-t3a-bid-discipline` (stacked on T2b)

- **Storage.** Migration 0297 adds columns only; the table count is unchanged (founder decision 2026-10-28).
  - `tax_sale_listings.max_bid_basis`: the rights-stack decision record.
  - `tax_sale_listings.discard`: the kill reason, CHECKed to the four reasons.
  - `auction_bid_log.max_bid_cents_at_action` and `over_max_reason`. A CHECK means a reason can only exist beside the max it went over, on an amount that exceeded it.
- **Max bid** (`shared/tax/maxBid.ts`). It is value − liens the operator's own search says survive − other taxes − costs − required return. Each line carries its source and as-of date.
  - It is labelled a screen; the recorded line items are the decision record.
  - A missing line refuses and names itself. "Searched, none found" is stated; "not searched" is missing, never 0.
  - AcreOS does not decide which liens survive a sale; the line is named for what the operator recorded.
  - The worksheet editor previews with the same function the server records with. A typed max that differs drops its basis and reads "your typed number — no basis recorded".
  - Golden cases are in `shared/tax/golden/max-bid-golden.json`.
- **Over-max.** A bid or win now needs the amount actually bid or paid.
  - Over the max, it is flagged in the dialog BEFORE it is sent, and the server refuses it without a stated reason (422, nothing recorded). With a reason, it is recorded beside the max it exceeded.
  - The worksheet Bid button used to log the max itself as the amount bid, so the check could never fire. The Won dialog pre-filled the max as "what you paid". Both are fixed.
- **Discards.** A lot is discarded before bidding with one of: unbuildable, landlocked, contaminated, or other (with its reason).
  - Bidding on it is refused; passes still record. Reopening keeps the discard on record and restores the prior status.
  - Triage moves discarded lots out of the diligence order into their own list, and shows a recorded lien search instead of "no lien search has been performed".
- **Courthouse Mode recorded nothing, ever.** It POSTed to `/api/auction-listings/:id/log-bid`, a route that never existed, toasted "Action queued — we'll sync" and advanced anyway. The service worker queued that same dead prefix.
  - It now posts to the real bid log, and asks for what was paid on a win, with the over-max flag.
  - It advances only when the action was recorded or queued by the service worker; a refusal stays on screen. Skip writes nothing.
  - `sw.js` queues exactly the bid-log path (`OFFLINE_QUEUEABLE_PATTERNS`). A test fails if any queued prefix is not a mounted route.
- **ORM fixed (T2b's note).** `tax_certificates.id` is uuid in shared/schema now, the 15th uuid id family.
- **Escalated, not fixed — a national default (stop condition).** `preForeclosureNoticeMonths: 1` is the same value for 45 of 51 states in `shared/regulatory/taxLienStateRules.ts`.
  - It reaches the cert workflow payloads (`stateForeclosureNoticeMonths`, `server/services/certificateEvents.ts`) and the state-rules text ("roughly 1 month of pre-foreclosure notice", `server/routes-tax-rules.ts`).
  - The T0 remedy (refuse, don't present) would apply. It needs the founder's call, as T0's four did. T3b's foreclosure-filing deadline does not use it.
- **Next.** T3b covers three things:
  - the auction calendar in the county's own timezone. No county→zone mapping exists anywhere in the repo, and every tax date is UTC midnight today; the zone will be stated with its source, never guessed.
  - the bidder-registration checklist as a stage gate on `tax_sale_auctions` (columns, no table);
  - the certificate ledger (subsequent taxes paid, notices recorded, foreclosure-filing deadline) as `tax_events` types.

  Then T4.

## 2026-10-29 — V-Tax-1 T2b — redemption clock, calendar, alerts, locks, quiet-title gate — on `claude/tax-v1-t2b-clock-gates` (stacked on T2a)

- **Storage.** Migration 0296 adds `tax_events`: the tax calendar, where each redemption expiry carries the rule it rests on.
  - It is append-only and leaves only with its certificate.
  - The FK is `uuid`, because the DB's `tax_certificates.id` is uuid although the ORM says varchar.
  - It also adds `tax_certificates.deadline_source` and `quiet_title_cases.market_exception`, and retires `auction_readiness_checklists`. The founder's four-for-four swap is complete; the table count is 748.
- **Clock** (`shared/tax/clock.ts`, `GET /api/tax-certificates/:id/clock`). It covers:
  - the countdown, the rule cited (AcreOS's preliminary rule, or the county record entered) and the 90/30/7 alert dates;
  - the next action, and the "do not improve, do not market" lock with what clears it;
  - the capital tied up, and marketability in AcreOS;
  - a cross-check against the county procedure's stated period, where a mismatch is shown and never resolved.
  - On the redemption-clock page it opens from a per-certificate "Clock" button.
- **Nightly job.** It never overwrites a deadline the operator entered; until now it clobbered won-bid overrides in the 10 encoded states.
  - A computed deadline it corrects is re-registered on the calendar.
  - New one-shot 90- and 30-day alerts fire only the tightest threshold crossed. The daily 7-day alert and the workflow lanes are unchanged.
- **Quiet title.**
  - A case opens only once redemption has expired; redeemed and cancelled certificates are refused.
  - An attorney-reviewed exception can be recorded with the attorney's name and the reason.
  - Marketable in AcreOS means the deed is held AND the petition is filed or the exception is recorded. AcreOS never declares title marketable.
- **Flat-penalty honesty.** The redemption-clock Rate column now reads "25.00% flat penalty", "x/mo" or "x/yr". The workflow templates' "statutory rate" now reads "20% penalty — one-time, not an annual rate" for GA and TX.
- **Escalated, not fixed (attorney-gated legal reading).** Encoded TX `flat_first_period` adds the 50% second-period premium ON TOP OF the 25% (75% total) once past 6 months, and uses a 6-month first period even in the 24-month owner-occupied case. Whether that matches Tex. Tax Code §34.21 is a legal reading for the founder or an attorney.
- **Guard correction.** The guarded drops in 0294–0296 check for rows through `EXECUTE` (see the deletion ledger), and the fix is ported to T1 and T2a.

## 2026-10-30 — Express 5 params-typing compat (package 2026-10) — on `claude/express-params-compat`

- **What it unblocks.** `@types/express` 5 (in the Dependabot bumps #406/#411) types every route parameter as `string | string[]`. On main with only that one package swapped to 5.0.6, tsc reported 919 errors: 917 from params, 2 not.
- **Wildcard survey first.** There are four wildcard routes:
  - `/api/v1/{*splat}` (routes.ts)
  - `{*splat}` (static.ts and vite.ts)
  - `/learn/*learnPath` (routes-seo-head.ts)
  None of them reads its wildcard parameter; each uses `originalUrl` or `req.path`. There are no regex routes and no optional segments. Refusing arrays therefore breaks no flow.
- **One helper.** `routeParam()` in `server/utils/routeParams.ts` returns a string unchanged. An array is logged and refused with a `RouteParamArrayError` (statusCode 400); it never takes the first element, joins, or coerces. A handler that catches the error itself returns its usual 500; only the terminal handler reads the 400. An undeclared key passes through as `undefined`, as before.
- **Codemod.** Every `req.params` read in non-test `server/` code goes through the helper:
  - 1,174 dotted/indexed reads and 85 destructured names were wrapped, across 192 files: 1,256 helper reads in all.
  - One read was then reverted on purpose: `borrowerPortalKey` stays raw because it already falls back to the client IP for any non-string, so a refusal would have broken it. The gate lists it as the one explicit exception.
  - `req.query` is untouched: none of the 919 errors involved it.
- **Review.** An independent reviewer found the ltvTenancy regression assertion blinded by the wrapper. It is rewritten to match both forms, and it still refuses the defect.
- **The 2 non-params errors.** These were the `unknown`→`void` errors in routes-admin-compliance; its wrappers now return `ReturnType<typeof isAuthenticated>`. The `Outcome` union error resolved through the codemod.
- **Gate.** `routeParamRefusesArrays.test.ts` covers four things:
  - array refusal, at unit level and over HTTP on Express 5;
  - a population gate: no raw `req.params` read in server code, with file and read floors;
  - a canary for each forbidden shape;
  - mutation-tested by hand: making the helper return `value[0]` turned it red, and so did unwrapping one site.
- **Not done / owed.**
  - The bullmq `JobType "paused"` error does not reproduce on main (bullmq 5.79.2 still has `paused`). It belongs to the bullmq 6 bump in #406, where dropping `"paused"` from `getJobCounts` is a real behaviour change to decide then.
  - The #406 extras are not touched: react-day-picker caption, Sentry `profilesSampleRate`, bullmq repeat.
  - The #406/#411 rebase and re-audit are a separate, owed step.

## 2026-10-30 — G11 fidelity fix — import/export round trip — on `claude/g11-fidelity-fix` (based on main `58d1a9b`, independent of the Tax branches)

- **One PR, five defects plus three small items.** Gates log: `docs/evidence/2026-10-30/g11-fidelity-fix-gates.md`.
- **1 Originated notes import.** The importer now reads Start Date and First Payment Date and refuses a row without them, naming the column. It never makes a date up.
  - A row is validated whole before anything is written. If the note still fails, the borrower lead that row created is removed, and `lead.created` fires only after the note exists.
  - A blank Monthly Payment is calculated only when both Interest Rate and Term are stated; otherwise the row is refused.
  - A headers-only CSV now reports 0 rows. The 500 was `parseCSV` throwing on it. A file with no header at all is a 400.
- **2 Properties.** `Size (Acres)` is in the import map and the exporter writes the raw acreage. `exportHeadersAreImportable.test.ts` resolves every exported header through the importer's own resolver. `EXPORT_ONLY_HEADERS` names the few the importer deliberately ignores.
- **3 Leads.** The export now has County, APN, Acreage, Assessed and Estimated Value, the three tax-delinquency columns and Do Not Contact. Tags round-trip (the export joined with `; `, the import split on `,`).
- **4 Acquired notes.** New `GET /api/export/acquired-notes` (csv or json), `acquired-notes.csv` in the export-everything ZIP, and a download entry on the data-export page.
  - A dedicated endpoint, not an extension of `/api/export/notes`: three callers read the legacy shape (the data-export page, the ZIP, `routes-finance`), and the two books have different columns.
  - Headers are the note-tape field labels. The re-import path is `POST /api/note-tape/preview` then `/commit`, and the golden bar holds field for field.
  - A note that did not arrive through the tape has no document observations, so it exports blank document cells and the tape importer refuses it, naming the field.
- **5 Investor-income 403.** The package called this a test-identity limit. It was not.
  - `requireOrgOwnerOrAdmin` read `req.permissionContext`, which is only filled on mutating requests, so a genuine owner got a 403 on every GET.
  - The gate now resolves the caller's membership (`getUserPermissionContext`) and honours the founder identity as `requireFounder` does. A member and a stranger still get 403. `testAuth.ts` is unchanged.
- **Found while verifying Defect 5.** `aggregateInvestorIncomeForYear` multiplied each LP's interest by the note's split-row count (a window SUM over splits x payments). Three splits gave 3x the income, 225,000 where 75,000 is right. It now sums per note in a subquery. This feeds LP tax statements, so a reviewer should look at it first.
- **PATCH provenance.** A PATCH to an acquired note now writes one `edit` observation per changed field, in the same transaction. This needs migration `0300`, which widens the source CHECK; no table is added. It uses `0300` because Tax PR #421 holds `0296`.
- **Import errors.** `importRowError` maps driver errors to a field-level message. Applied to the lead, property, deal and note importers, the communications import, and job error text.
- **Sweep.**
  - Deals: headers resolve. Offer Date and Closing Date are now imported.
  - Originated notes: the export still carries no borrower name or contact. It is lead data, and adding it would widen the purpose-ledger census (DEBT may only shrink). A re-import of that export now refuses each row naming the borrower, and no longer 500s.
  - Communications: `leadEmail` was missing from the export, though the README told people to match on it. It is added.
  - Payments and audit log: no re-import path, by design.
- **Not done.**
  - The staging round-trip demonstration (staging is not reachable from here); the real-database tests stand in.
  - Leads invalid-numerics coercion is unchanged, as the package directed.
  - Existing defaults in the originated importer (rate 0, term 120, payment day 1, grace 10) are untouched and still invent values; they are worth a separate decision.
  - Needs a reviewer: the compensating-delete atomicity (storage takes no transaction) and the `parseCSV` change.

## 2026-10-29 — V-Tax-1 T2a — procedure objects + county-verification gate + bidding lock — on `claude/tax-v1-t2-procedure-clock` (stacked on T1)

- **T2 ships as two PRs, each net zero on tables.**
  - T2a: procedure objects and the bidding lock.
  - T2b: the clock and calendar (`tax_events`), 90/30/7 alerts, the redeemable-deed lock, the quiet-title gate, and flat-penalty honesty on the existing surfaces.
- **Storage.** Migration 0295 adds `tax_procedure_objects`.
  - It is versioned: UPDATE and TRUNCATE are refused, and a change is a new version. DELETE stays allowed so erasure completes.
  - It is org-private: one organization's verification is never shown to another.
  - It retires `county_redemption_rates` with the guarded, atomic drop. The table count stays 748.
- **The procedure object** (`shared/tax/procedure.ts`) records instrument, bid method, interest or penalty, redemption period, notice, foreclosure / quiet-title path and subsequent taxes.
  - Every field carries its source, its as-of date, state law or county practice, and its verification. AcreOS authors none of them.
  - A source over 12 months old raises the stale-law banner. County practice is labelled "not state permission".
- **The bidding lock (T2 [AUDIT]).** A county is biddable only with every required field, no stale field, and a county-verification task under 12 months old. Otherwise `POST …/bid-log` refuses `bid`/`won` with a 422 and the reasons, and records nothing.
  - `passed`, `outbid` and `no_show` stay open.
  - **Every county starts locked** until someone records its procedure and verifies it. This is the spec's intent; it will block bidding for existing users until they do.
- **UI.** A procedure card on each county watch: standing, reasons, banner, every field with its provenance, and forms to record a version and complete the verification.
- **Flat penalties** are described as "one-time, not an annual rate" (`describeReturn`).
- **Not in T2a.** The clock, alerts, locks and quiet-title gate (T2b). Seeding procedure objects from the old state tables was not done: that would put AcreOS-authored "law" into a store whose whole point is sourced, verified fields.

## 2026-10-29 — V-Tax-1 T1 — tax-list import, county watches, triage — on `claude/tax-v1-t1-watch-triage` (stacked on T0)

- **Storage (founder swap, net zero).**
  - Migration 0294 adds `tax_county_watches` and `tax_lot_observations`; the observations table is append-only and leaves only with its lot.
  - It retires `tax_sale_alerts` and `lien_search_records` with a guarded drop. The checks and the drops are ONE statement, because `migrate.mjs` runs the next statement after a failure.
  - It was proven by hand that a retired table holding a row survives, and so does its empty sibling.
  - `tax_sale_listings` gains `sale_date` and `import_id`, and `total_tax_owed` becomes nullable.
  - The table count stays 748.
- **Import (extended in place, not a parallel importer).**
  - The existing lot-list import gains a sale date, which is required unless the list is imported into an auction with a date (that date is recorded with the auction as its source), and delinquent years, which are required.
  - Amount owed becomes optional. Unstated is null, never 0, and is not summed.
  - The commit is one transaction. It writes the lots, a provenance observation per stated cell (file, row, column, raw), a recorded blank for each optional column the list has but leaves blank, the parcel/APID match, and a county watch per county.
  - Owner names are not copied into observations.
- **One parcel resolver.** `landData/resolveOwnedParcelRef` is extracted from the note-tape commit, which now calls it, so "matched" means the same thing in Notes and Tax.
- **Watches and triage.** Routes: `GET /api/tax-watches`, `PUT /api/tax-watches/:id/terms` and `GET /api/tax-watches/:id/triage`.
  - A watch's terms are stated values with a source, or unknown.
  - Triage (`shared/tax/triage.ts`) lists each lot's unknowns ordered by decision weight ÷ cost kind. It is labelled a screen. Costs are kinds, never dollars.
  - The panel sits on the auction worksheet, behind the tax-delinquent door.
- **Golden.** `shared/tax/golden/tax-list-golden.csv` plus its hand-written expected output.
- **Not in T1.**
  - Address-only lots: the APN stays required, which is stricter than the spec's "APN and/or address".
  - A row-level all-or-nothing commit: rejected rows are reported and the valid ones import, as before. Required columns still refuse the whole file.
  - Procedure objects and the clock (T2), bid discipline (T3), and the disagreement panel (T4).

## 2026-10-28 — V-Tax-1 started (Notes V1 complete: N1–N4 merged, main `45ed282`). T0 — tax defaults refuse instead of inventing — on `claude/tax-v1-t0-refuse-defaults`

- **Send gate re-verified.**
  - Main is `45ed282`.
  - The D2c tables (`parcel_apids`, `parcel_apn_windows`, `parcel_lineage_events`) are in migration 0291 on that head.
  - Staging deploy run 40743046229 succeeded on `45ed282`.
- **Map first.** Main already has nine tax-sale tables, two CSV importers, a redemption clock with a nightly job, quiet title and an auction worksheet.
  - None of it records per-field provenance or resolves to an APID.
  - Three rule stores disagree with each other.
  - Four tables are dead: nothing reads or writes them.
  - `note_events` cannot hold tax dates, because it requires an acquired note.
  - The forward-calendar registry the package assumes still does not exist.
- **Founder decisions** (`docs/company/founder-decisions-2026-10-28-tax.md`):
  - Swap the four dead tables for four purpose-built ones; the table count stays 748.
  - Fix the national defaults first, in their own PR.
- **T0 fixes.**
  - No 12% fallback: a state with no rule gets no amount, and the reason is stated.
  - No owned-deed fabrication: a certificate with no computable deadline is refused unless the county's deadline is entered with its source.
  - Quiet-title steps open undated, in procedure order.
  - An unknown redemption period scores nothing in the county opportunity score.
- **Left for T2.**
  - GA/TX flat penalties are still shown beside annual rates. Annualised-return honesty belongs to T2.
  - The nightly job still overwrites deadlines in the 10 encoded states.
  - Quiet title has no status gate yet.
  - SCRA tolling is still unimplemented; it is a founder decision, tracked in `statuteRegister`.

## 2026-10-27 — V-Notes-1 N4 — disagreement capture and negative knowledge — on `claude/notes-v1-n4-disagreement` (stacked on N3)

- **Disagreement.** For each term and yield field, the note record returns every distinct value any import stated, each with all its sources, plus which value the book holds (`bookValueIs`). A source stating a value the book lacks also counts as a disagreement: a later tape fills a field the first left blank, and a re-import never updates the book row. Nothing is resolved, averaged or deleted.
- **On the page.** A "Sources disagree on N terms" panel sits above the terms. It lists every value with its provenance chip, marks the book value, and says AcreOS has not picked one. Each disagreeing row carries a "sources disagree" badge.
- **Negative knowledge.** The import now records a `searched_none` observation for an optional field when the tape HAS the column but the cell is blank. The record distinguishes `blank_on_source` ("blank on the tape (column X) — asked, nothing stated") from `never_stated` (no import had the column). A later tape lacking the column does not erase the earlier "asked and blank". Collateral, liens, tax status and hazards already carried searched-none vs never-searched from N1/N2.
- **Tests rewritten to the new truth, not deleted.** `noteTapeCommit.realdb` and `noteRecord.realdb` had pinned "a blank field has no row". They now pin that a blank is never a value: it is a searched-none row, and a field the tape has no column for still has no row.
- **Not in N4.** Warehouse-vs-tape disagreement on a TERM: the warehouse holds no note terms, so there is nothing to compare yet. Collateral value comes only from the warehouse. Operator resolution of a disagreement (choosing a book value) is a write path the spec did not ask for.

## 2026-10-27 — V-Notes-1 N3 — outcome and forward-calendar hooks — on `claude/notes-v1-n3-events` (stacked on N2)

- **Storage.** `note_events` (migration 0293 + mirror) is the second of the founder-approved +2 tables, so the table count is now 748. It is append-only and org-private on the same terms as `note_field_observations`: a row leaves only with its note, so org erasure still completes (real-DB tested). CHECKs tie each event type to its category, and allow a recurrence only on a payment due that stays inside maturity.
- **Outcome hook.** Each imported row records one `performance_reported` event (status, paid-through date, balance), dated by the tape's as-of, or by the import date with that said. No model reads it. It is raw material for V-Notes-2 calibration.
- **Calendar hook.** Every imported row registers its maturity. Next payment due (monthly through maturity), balloon and next rate adjustment are registered only when the tape STATES them. A next due date is never derived from the due day. A new optional tape field, "Next rate adjustment", is stored as an observation and an event; it has no `acquired_notes` column.
- **Validator.** A next due, balloon or rate-adjustment date after maturity now refuses its row and names the cell.
- **Read.** The note record gains `outcomes` (every report, oldest first) and `calendar` (the latest registration per type, or why none is on record). The note page shows a "Dates on record" card: recorded only, nothing scheduled or sent.
- **Not in N3.** Alerts, clocks, reminders and borrower comms (V-Notes-2, inside the consent rails). No calibration model. Posted servicing payments are not mirrored into outcome events: that would touch the payment-posting path, which is money-adjacent.

## 2026-10-27 — V-Notes-1 N2 — the note page record — on `claude/notes-v1-n2-note-page` (stacked on N1)

- **Route.** `GET /api/notes/:id/record` (`server/routes-note-record.ts` + `services/notes/noteRecord.ts`). Owner/admin only; another org's note and a malformed id are the same 404.
- **Provenance on every value.** Each term and yield field carries the observation that states it: tape file, row, cell, as-of, confidence. A value entered outside the import says "no source recorded".
- **Investment-to-value** is purchase price ÷ the collateral's market value on record, shown only when both are known.
- **Document set.** present / missing / exception / no record, with the critical gaps named.
- **Collateral picture.** From the owned public-record parcel: value with its source and retrieval date, tax amount and year, APID or the reason there is none. Tax status, senior liens and hazards say "not searched" (no data model or lookup exists yet), never clean. Unmatched and never-searched are separate empty states, each with its next action.
- **UI.** `NoteRecordPanels.tsx` on `/notes/:id`: terms first, documents and yield beside them, collateral second, the existing ledger below as the timeline. Provenance chips open to the tape row and cell.
- **Not in N2.** The disagreement panel (N4; the record already returns every observation of a field). A live lien or hazard lookup (none exists; one would be a provider call and money-adjacent).

## 2026-10-27 — V-Notes-1 started (D2 merged as #412). N1 — note-tape import — on `claude/notes-v1-n1-import`

- **Storage (founder-approved +2 tables).** `note_field_observations` (0292) holds every stated value with provenance, plus recorded absences. It is append-only and leaves only with its note. `note_events` lands with N3. The table count is now 747. Decision record: `docs/company/founder-decisions-2026-10-27-notes.md`.
- **Importer.** `shared/notes/noteTapeFields.ts` (catalogue) and `server/services/notes/noteTapeImport.ts` (pure validator).
  - Refusal before build: an unmapped required field refuses the whole file.
  - Row errors carry the field, the cell and the fix. Nothing is coerced; missing is null.
  - Targeted per-cell corrections are recorded as `operator_correction`.
  - The document set (note, mortgage/DOT, assignment chain) must be mapped, and an exception must be recorded.
  - Yield fields are first-class: three new nullable columns on `acquired_notes`.
- **Commit.** `noteTapeCommit.ts` runs in one transaction.
  - It refuses unless every row is valid or explicitly excluded.
  - An existing loan number is never overwritten: values are appended and the differing fields are reported (N4's raw material).
  - Collateral is resolved to an owned public-record parcel, and to an APID where a FIPS reference exists. Otherwise it is recorded as `searched_none`, or as nothing when there was no APN.
- **Routes and UI.** `POST /api/note-tape/preview` and `POST /api/note-tape/commit` sit behind `canImportData`. `NoteTapeImport.tsx` is mounted in the existing notes import dialog (Finance door → notes tab, and `/notes?action=new`).
- **Retired.** The old acquired branch of `POST /api/import/notes` (`importAcquiredNotesFromCSV`) wrote rate 0, term 360 and a derived maturity, and called any unknown status "performing". The branch now refuses, and the function is deleted.
- **Golden note.** `shared/notes/golden/note-tape-golden.csv` plus a hand-written expected output, asserted end to end.
- **Not in N1.** The note page (N2), events (N3), the disagreement panel (N4), and borrower TIN import (deliberately not imported).
- **Spec gaps flagged.** The four design docs the spec cites (`files/platform-*.md`, the deepening doc) are not in the repo, so the nano-bar audit can only be run against what the spec itself states. The spec says the forward-calendar registry exists; it does not (`note_events` in N3 is that registry).

## 2026-10-27 — Delta audit on e398c3a3: the last gap, `source_parcel_id` dedupe in release assembly (founder: implement)

- **Dedupe.** `assembleAndStoreRelease` now reads each included county's parquet back (digest-checked) and keeps ONE row per `source_parcel_id`.
- **Which row wins.** The LAST copy in artifact order. That is the stable id sort over the source's `OBJECTID ASC` paging, so the highest source OBJECTID wins, i.e. the most recently inserted feature. There is no per-row edit date to judge recency, so this is stated as the deterministic rule. The rule is documented in the code header and in INTEGRATION-D2b.
- **What the release names.** A county with a repeat gets a deduped artifact pair, uploaded and bucket-confirmed like a build's, and the release names that pair. A county without one is named exactly as built.
- **Reporting.** Drops are reported in `AssemblyReport.deduped`.
- **No unchecked release.** With no object store, assembly refuses to store a release it could not check.
- **Downstream refusals stay** as defense in depth: lineage `duplicate_source_id` and the release diff.
- **Proof.** `tests/unit/releaseAssemblyDedupe.test.ts` drives the real entrypoint on real artifacts in a file-backed bucket. The as-built artifact is refused by lineage; the stored release names the deduped pair (the later copy wins) and lineage accepts it. A no-dedupe mutant and a first-copy-wins mutant each turn it red.
- **Docs cleaned.** The stale per-lane D2b/D2c "STAGED pending approval" lines in the 2026-10-24 entry now point to the 2026-10-25 wiring.

## 2026-10-26 (later) — CI round trip red on 5f14b02d: client tools newer than the server

- **What broke.** In CI run 40321419022, `build-schema` sub-check 10/10 failed on `pg_restore: ERROR: unrecognized configuration parameter "transaction_timeout"`. Nothing in the repo had changed: the same scripts passed on `5d11a766` the day before, and none of the dump/restore/workflow files had changed since 2026-10-11. `db-backup.sh` and `db-restore.sh` called whatever `pg_dump`/`pg_restore` came first on PATH. The runner's client tools moved past the `pgvector:pg16` service, and a 17+ client sends `SET transaction_timeout`, which 16 rejects.
- **Fix at the source.** `scripts/lib/pg-client-for-server.sh` resolves `pg_dump`/`pg_restore` of the SERVER's major version and refuses a mismatch, naming the package to install. Both scripts use it, and the manifest records `serverVersion`. CI installs `postgresql-client-16` (falling back to the PGDG repository). The round-trip check is unchanged.
- **Proof.** A local shim reporting "17" that sends `SET transaction_timeout`: the old scripts reproduce CI's exact error; the new ones resolve 16's tools and pass. The full `build-schema` run passes 10/10 with the shim on PATH. `offProviderBackupIsProvenInCi.test.ts` now pins the resolved call, and its credential check reads the `$PG_DUMP`/`$PG_RESTORE` calls. A bare-`pg_restore` mutant turns it red.
- **Follow-up, not changed.** `server/jobs/dbBackup.ts` (the production backup job) still runs a bare `pg_dump`. It has the same hazard if the Fly image's client ever moves past the database's major version. It is a production path, so it is flagged here rather than changed in a CI fix.

## 2026-10-26 — D2 consolidated audit fix list (Tom decided every open item); same branch, PR #412, MERGED 2026-10-27

### What shipped
- **Org erasure deletes the text-keyed tenant tables** (Tom: delete, not retain). `deleteOrganization` now compares each tenant key in its own type (integer key → number, text key → its decimal string). It refuses to start when a key has a type it cannot match. Only an FK violation (23503) is retried; any other DELETE error throws `OrgErasureError` BEFORE the org row is deleted, and so does a failed `financial_ledger` detach. `onboarding_funnel_metrics` and `pax_user_context` rows are now erased. Proven on a database built from the repo (`orgErasureTextKeyedTables.realdb.test.ts`); the old integer comparison turns it red. Retention (1A) unchanged and re-verified: `financial_ledger` is detached, `purpose_ledger` is kept.
- **D2e batch per lead (2A).** Each lead's debit and purpose row commit in that lead's own transaction, and its vendor call follows that commit. A refusal or ledger failure skips only that lead, and a failed lookup refunds only that lead's debit. If the pool refuses every lead, the response is 429 with nothing run. The single door is unchanged. Isolation tests are mutation-proven.
- **FCRA citation.** written_consent is §1681b(a)(2); the other three are (a)(3). The enum is unchanged, and the real thrown message is pinned.
- **Claim corrections** (verified against the repo before editing):
  - D2c has 44 tests counted syntactically (19 + 18 + 7), and 65 at runtime (`it.each` expands lineageGolden to 28). Quote it as "44 tests, 65 cases".
  - D2h has 22 numbered entries, not 23.
  - D2d: wave-1 states other than FL never auto-promote; FL (Nassau) does.
  - D2a: 310 MB is a lane-reported figure, not a measured one. The pinned bound is the 400 MB internal ceiling under the 512 MB gate cap.
  - The D2h E1 guard is at `streamingArtifacts.ts:355-390`.
  - The INTEGRATION-D2c §4 heading now says three tables.
- **Close-out verification.**
  - Migrations 0290 and 0291 are mirrored in `migrate.mjs`.
  - The table count stands at 746, with approval notes.
  - The new tables are in the tenancy lint's population and classified global (they have no tenant key).
  - 14 D2b/D2c reachability entries said "STAGED pending table approval". They are reclassified as TRACKED FOLLOW-UP: the exports are still unreached, so the entries stay.
  - **Release assembly did NOT dedupe `source_parcel_id`.** Downstream it failed closed (lineage refused the county). Implemented 2026-10-27; see that entry.
- **Evidence logs** are kept in `docs/evidence/2026-10-26/`.

### Tracked only (not fixed)
- D2b §4 served-answer stamping (`served_release_id` exists; nothing writes it).
- D2c §3 crosswalk proposal.
- `source_parcel_id` dedupe in release assembly (done 2026-10-27).
- Non-TN lineage: refused until there is a national county FIPS reference.
- D2d disclosed gaps.
- Cache `answeringLayer`.
- D3 parcel-delta cross-source disagreement.
- Regrid org-scoping policy.
- An FCRA counsel ruling before skip-trace volume grows.
- Regrid price verification before the first paying customer.
- Human reads of the TN and NC terms before activation.
- D2f go-live prerequisites.
- D2a TN-47000 key reconcile (read-only count first).
- Other `§1681b(a)(3)(F)` mentions outside `fcraAttestation.ts` (`ai/tools.ts`, `routes-leads.ts`, `statuteRegister.ts`, …) were left as they are; only the cited line was in scope.

## 2026-10-25 — D2 pre-merge fix list (Tom approved seven decisions via Muse); same branch, PR #412, MERGED 2026-10-27

### What shipped (follow-up commits on `claude/d2-bulk-wave1-identity-trust`, no history rewritten)
- **Org erasure (merge blocker).** `purpose_ledger` keeps no FK to `organizations` and sits in `RETAINED_TABLES` (Art. 17(3)(b)). `deleteOrganization()` now finishes for an org with ledger rows. Proven against a real DB built from the repo, differentially against a ledger-free control org; re-adding the FK turns it red.
- **P0a.** Pax `get_lead_details` strips `taxId`/`taxIdType` (`omitSecretColumns`), proven on the serialized tool result.
- **P0b + D2e Option B.** `fundSkipTraceLookups` debits the pool and writes the purpose rows in ONE transaction, before any vendor call. `POST /api/skip-traces` is now funded: 429 on refusal, refund on a failed lookup.
- **D2b wired.** Migration 0290, `releaseStore`, `releaseAssembly` (inactive job), founder promote/rollback/inventory behind Controls, and the real inventory in `/api/ops/data`.
- **D2c wired.** Migration 0291 creates exactly 3 tables (the doc heading said two; its DDL has three). It adds `apidStore` and `releaseLineage` (inactive job; TN-only FIPS; refuses other states).
- **Table count.** 741 → 746 (+2 D2b, +3 D2c), each approved.
- **D2f.** Stays unwired.
- **Real-DB proofs.** Every real-DB proof was falsified per index and trigger.

### Escalations (open, not fixed here)
- `deleteOrganization` never sweeps the two text-keyed tenant tables, `onboarding_funnel_metrics.org_id` and `pax_user_context.organization_id`: `text = integer` errors silently, so they are residual on EVERY erasure. Whether to delete or retain them is a customer-data-deletion decision.
- `parcelDeltaDetector` fires `owner_changed` on source disagreement.
- Regrid facts are stored with no org.
- FCRA cite (a)(3)→(a)(2).
- Confirm the Regrid price from the invoice.
- D2h TN/NC holds.
- A national Census county-FIPS reference (lineage is TN-only until then).
- D2b §4 served-answer stamping: the `served_release_id` column exists, but nothing writes it.

## 2026-10-24 — Package D2, delivered per workstream on branch `claude/d2-bulk-wave1-identity-trust` (Muse audits each; PR #412, MERGED 2026-10-27)

Worked as a fleet: one worktree agent per workstream (D2a–D2h) plus two spec tracks, file-disjoint, with every shared file (migrations, migrate.mjs, schema, etlHandlers, registry, ratchets, next-moves) changed only by the integrator. Each lane's claims were re-run centrally; reachability was fixed per landing, never by raising a baseline.

### What shipped
- **D2a.** Streamed statewide template (`statewideCadastral.ts`, `streamingArtifacts.ts`) with dossier-gated live upload (no receipts, no "ingested"). Bounded TN Comptroller loader, county by county with metros first and statewide refused (`tnComptrollerCounty.ts`; bounded under an internal 400 MB RSS ceiling pinned in `tnComptrollerCounty.test.ts`, below the memory gate's 512 MB cap; accumulating mutants OOM in that gate. A 310 MB peak was reported from one lane run under fleet load and is not quoted as measured: that run was not reproduced centrally). Rows are sorted by parcel id in UTF-8 order via a bounded external sort. The object key carries the digest, so a same-day rebuild can no longer overwrite a receipted object. TX refuses explicitly (`TX_BEACHHEAD_COUNTIES` is empty, with its reason). Dossier drafts for 9 states in `docs/land-data/dossiers/` (no terms read; network). The whole-county in-memory artifact path is deleted (pmtilesWriter, writeGeoParquet/readGeoParquet, uploadAndConfirm, persistLoadedCounty); tests were ported. `completeLoadedCounty` is now the one canonical way to complete a county load.
- **D2b.** Pure release core in `server/services/landData/releases/`: content-addressed manifest id, `acreos-parcels vYYYY.MM.N` names, a bounded sort-merge diff, and an append-only promote/rollback pointer. 128 tests. Storage was approved and wired on 2026-10-25 (migration 0290, `releaseStore`, `releaseAssembly`); see the 2026-10-25 entry above.
- **D2c.** `shared/landData/lineage.ts` + `apid.ts`: lineage classification (with an explicit `ambiguous` outcome), APIDs that are never reused, non-overlapping APN windows, and inheritance; a synthetic golden lineage case. 44 tests counted syntactically (`apid.test.ts` 19, `lineage.test.ts` 18, `lineageGolden.test.ts` 7); 65 at runtime, because `lineageGolden`'s `it.each` expands to 28 (`docs/evidence/2026-10-26/d2c-d2d-suites.log`). Tables were approved and wired on 2026-10-25 (migration 0291, three tables, `apidStore`, `releaseLineage`); see the 2026-10-25 entry above. Crosswalk defect fixed: a retired parcel key was re-minted for a split remainder.
- **D2d.** Remap hardened against 20 drift shapes; six defects fixed (greedy assignment, degenerate proof, a throwing live read, duplicate golden parcels, unverified adoption, empty drift). Semantic JV→JV_HMSTD is rejected by golden. Wave-1 states other than FL have no golden county, so they never auto-promote; FL (Nassau, `shared/landData/golden/fl-golden-county.json`) is the golden county that does.
- **D2e.** Purpose ledger (0289, append-only, proven on real PG — log kept 2026-10-26: `docs/evidence/2026-10-26/purposeLedgerAppendOnly.log`, run under ACREOS_REQUIRE_REAL_DB). Receipts are unforgeable (WeakSet). Census of 221 person-adjacent surfaces: 214 are in a shrink-only debt register.
- **D2f.** Historical-use screening: verdict is adverse / no adverse in verified sources / inconclusive, never "clean"; a verified absence needs a positive control. Indiana end to end on fixtures. Entry point deliberately unwired (route/Pax tool held for COO).
- **D2g.** `GET /api/ops/data`: paid fall-through no longer counts failed attempts as paid; coverage by state against a stated denominator; release inventory reads `not_built`; layer vocabulary derived from the writers.
- **D2h.** `docs/land-data/d2h-research-verification.md`: 22 numbered entries checked (A1–A3, B1–B12, C1, D1–D3, E1, E2, E2a); only the PMTiles/GeoParquet format facts are confirmed at source.
- **Spec tracks** (separate worktree branches, not on the D2 branch): D3 conflation-disagreement spec + prototype; vertical + Pax groundwork specs.

### Not done, and why
- No live runs: the container's proxy denies state hosts, Regrid, USGS and ChatGPT.
- D2f exposure waits on a COO decision (route / Pax tool). D2b/D2c storage was decided and wired on 2026-10-25.
- The research, the design docs (v1/v2/Amendment 2) and vendor invoices are not in the repo (paths are proposed in D2h §3).

### Escalations raised to the COO (not fixed here)
- `server/ai/tools.ts` `get_lead_details` sends the lead row incl. encrypted `taxId`/`taxIdType` to the model provider (D2e P0).
- `parcelDeltaDetector.ts:406` fires `owner_changed` when two sources disagree (D3 finding).
- The Regrid ETL stores Regrid facts platform-wide with no org (`etlHandlers.ts:239-243`; D3 finding).
- Holds proposed by D2h: TN bulk upload, NC bulk storage (G.S. 132-10). Also: FCRA consent cite (a)(3)→(a)(2), and confirm the Regrid price from the invoice.
- `POST /api/skip-traces` makes a paid vendor call with no customer debit (pricing question, D2e).

### Next moves
1. Muse: audit each landed workstream; decide D2b/D2c tables, D2f exposure, D2e Option B (debit and ledger in one transaction), and the escalations above.
2. A networked session: read state terms into the dossiers; record positive controls for the D2f adapters; establish a golden county per wave-1 state.
3. D3 (conflation disagreement) is ready to start from its spec once D2b/D2c storage lands.

## 2026-10-23 — Package D1, data-sourcing foundation (bucket-independent parts), branch `claude/d1-data-sourcing-foundation`

### What shipped
- **D1a.** The Regrid cost table is at the published per-record floor (10¢ Standard / 15¢ Premium), and an empty answer or a free-source answer now costs 0. The credit-weight re-base was held at first (D1 stop condition): weights are what a customer's pool is debited, so changing them changes price. The founder decided it on 2026-10-23 (`b576d53f`): `parcel_lookup_paid` 8→10, `owner_lookup` 8→15, `valuation_lookup` 10→15, so no lookup weight sits below Regrid's cost.
- **A3.** `provider_lookup_log` gains `intent_class`, `answering_layer` and `confidence_served` (migration 0287), and the registry writes them on every path. A row with an org is that org's demand event. There's no reader yet.
- **D1c + A4.** `statewide_layer_metadata_v1` makes two metadata calls per statewide layer and reports drift against the last poll, the last ingest and the documented cadence. The orchestrator's new `finalize()` writes `etl_runs.observation` once per run, so the runs form an append-only snapshot series.
- **A2.** Every statewide row carries a dossier and a derived policy block. Every block is restrictive, because no terms were read.
- **D1b + A1.** `fl_statewide_cadastral_v1` refuses on a missing mapped field, an unbounded run, or an unverified county field. It writes canonical records with per-group provenance and decay class, GeoParquet and PMTiles locally, and `uploaded:false` receipts. It is never "ingested" without bucket-confirmed receipts and resolved use classes.
- **A5.** `tests/fixtures/golden/fl-golden-county.json` (moved in D2 to `shared/landData/golden/`; since established — five verified Nassau parcels) had five honest pending slots, and a CI harness checks them.
- Both jobs are seeded **inactive**.

### Not done, and why
- **Not run against live data.** The build container's network policy denies the state and Regrid hosts, so none of the live parts ran: the FL dry run, the 5-parcel spot check, the golden-county values and the live poll. They need a session that can reach `services9.arcgis.com`, `geodata.floridagio.gov`, `floridarevenue.com` and the other statewide hosts.
- **Design docs not in the repo.** `files/data-sourcing-intelligence-*.md` weren't available, so the D1 package text was used. The assumptions (Layer names, §12 use-class mapping, §8 RCW section) are noted in the code.

### Next moves
1. In a session that can reach the hosts:
   - run the FL dry run on one county;
   - fill the five golden slots from the county appraiser;
   - read the nine terms pages into the dossiers;
   - arm the poller.
2. D2 (TN county ingest) and D3 (delta ingest + `lastIngestedAt` per source).

## 2026-10-21/22 — Readiness packages 1–5 and the PR train (implementation lane; Muse audits and merges)

### Merged to main (main = 14748ed7 at 2026-10-22 03:40Z)
#388 (follow-redirects + vite advisories), #389 (entry chunk under budget),
#390 (letter-render launch timeout), #392 (Package 2, CAM FKs), #393
(Package 3, desktop-feel harness auth), #394 (Package 1, one org per signup),
#377 (transfer tax from statute), #391 (ops/ledger/kill-switch routes before
the /api catch-all).

### Refreshed onto main, MERGED 2026-10-22 to 2026-10-24 (do NOT merge from this lane)
- **#395 Package 5, refund posting** — head 8d3d8ed0, 17/17 green. #394's
  restructure merged textually clean but put the chart-of-accounts seed
  OUTSIDE `if (provisioned.created)`; moved inside, after the `!isFounder`
  block (founders get charts). `chartOfAccountsSeedCallSite.test.ts` parses the
  file and fails on git's auto-merged version. Muse verified the carry.
  *(#395 MERGED 2026-10-22.)*
- **#378, #380–#383, #385–#387** — each a merge of main with its port files
  equal to main and ratchets set from `--measure` on the merged tree (as-any:
  #378 → 1061, #381 → 1058; everything else at baseline). #382/#387
  migrate.mjs checked line-by-line against the merge base (both sides kept).
  *(All MERGED: #378, #380, #383, #386, #387 on 2026-10-22; #381, #382, #385
  on 2026-10-23.)*
- **#379** — head 734c0f01 (merge of 14748ed7, as-any → 1062); draft, Muse
  marks ready. **#384** stays held until #379 merges (stacked; routes-elite-
  features.ts needs a semantic merge). *(#379 and #384 MERGED 2026-10-23.)*
- **Package 4, canonical uuid ids (this branch).** The 14 parents and their 40
  child columns are uuid in shared/schema; KNOWN_DB_PUSH_MISMATCHES (38) is
  gone; `CONVERGE_UUID_ID_FAMILIES` in migrate.mjs converts a db:push-built
  database in place (no-op on prod). Evidence on 14748ed7: db:push of main vs
  this branch into scratch DBs differs in exactly 54 columns, all varchar →
  uuid (14 ids + 40 children), 738 tables / 656 FKs both sides; 0 of 648
  schema-declared FK columns mismatched; full suite 18,284 green with realdb.
  Refreshed onto post-train main bd35343b (2026-10-24): `npm run check` exit 0
  (no baseline moved), full suite 18,713 green, `db:build-from-repo` PASS on
  a fresh Postgres 16 with the 14 ids and the CAM trio's `lease_id` (cam_reconciliations,
  commercial_sales_reports, lease_rent_schedule) uuid with live FKs, and the
  convergence test 4/4 against real Postgres. The stale "STILL UNRESOLVED"
  note on the CAM block in migrate.mjs now records the resolution.
  *(#397 MERGED 2026-10-24.)*

### Found, not fixed (needs a person)
- **npm's audit service is failing** (2026-10-22 ~02:35–03:20Z: 503, then 400
  "this endpoint is being retired. Use the bulk advisory endpoint"). npm
  Dependency Audit (and Security Gate with it) went red on #381, #382, #385;
  the same gate passes locally once npm answers. Needs "Re-run failed jobs" —
  this session's token gets 403.
- **The audit gate reads an audit that never ran as "0 vulnerabilities"**
  (`scripts/npm-audit-gate.mjs` never checks the report's error key). It went
  red tonight only because the accepted list is non-empty; with an empty list
  it would pass green over no scan. Security Gate then says "found critical
  vulnerabilities" when none were found. Proposed to Muse as its own PR.
- **drizzle-kit push exits 0 when a statement fails** — onto an unconverted
  varchar database ("cannot be cast automatically to type uuid"), and onto a
  database missing pgvector ("type vector does not exist"). Staging must
  converge through `migrate.mjs --ddl-only` (the nightly reconcile) before any
  manual db:push; noted in scripts/setup-staging.sh.

### Top next moves
1. Muse merges the refreshed train; re-check each remaining PR with
   `git merge-tree` after every merge, refresh only what conflicts.
2. After Package 4 merges, confirm the next staging-schema-reconcile run logs
   `OK: DO $uuid_ids$` and staging's 14 parents read uuid.
3. D1 (data sourcing: Regrid true cost, Florida bulk ETL, change-detection
   poller) — waits for Muse's spec.

## 2026-10-21 — Customer Journey Audit, next layer (issue #359), branch `claude/cj-journey-next-layer`

### What was wrong (each verified by running it locally against a production build)
- **One signup became several orgs.** A new user's first screen fires its
  queries in parallel and each reached `getOrCreateOrg` with no org: 5 orgs in
  23 ms for one user locally. `getOrganizationByOwner` had no ORDER BY, so an
  UPDATE (finishing onboarding) moved the resolved org and the next request
  landed in a fresh, un-onboarded one — /today bounced back into the wizard
  ("no first-value CTA"). The same race ran the signup rate limit once per
  request (5/email/hour), so a new user's own first page could 429 itself.
  Fixed: per-process coalescing + per-user advisory lock with re-check, and
  oldest-org resolution. Test: `tests/integration/orgProvisioningIsSingular.db.test.ts`.
- **"Transition was skipped" page errors**: `client/src/lib/view-transitions.ts`
  discarded the ViewTransition; skips now handled, real failures still
  reported once. Test: `tests/unit/viewTransitionSkipIsHandled.test.ts`.
- **The staging E2E token path was not exempt from the per-user rate limit**
  (the local flag always was): one synthetic user walking 9×2 viewports spent
  300/min and 429'd its own /today. `isE2eTestTraffic` now exempts both; never
  true in production (no token there). Test: `tests/unit/e2eTokenTrafficSkipsUserRateLimit.test.ts`.
- **Harness**: token now sent on every same-origin request (documents too —
  without it a document gets Clerk's handshake redirect), service workers
  blocked for CJ1 (SW-reissued /api requests lost the token), the consent
  banner is answered, and the config no longer leaks the token as
  `x-e2e-test-auth` to every origin.
- **A decorative gate found on the way**: CJ1's "clickwrap" check matched the
  cookie banner's "Privacy" text on bare /auth (sign-in, which has no
  clickwrap). It now opens `/auth?mode=register` and reads the ToS checkbox.

**Measured (local, production build, 12 Chromium projects, CI retries):**
before 2 expected / 6 flaky / 4 red (15 attempts "no first-value CTA", 6
click timeouts, 5 orgs for one user, 148 429s); after 12/12 passed on the
first attempt, 1 org, 0 429s, 0 page errors.

### Not verified here
- WebKit (iPhone projects): no WebKit build in this sandbox. The "composer
  missing on /ai" class is WebKit-only in CI; the next CI run is the check.

### Top next moves
1. Dispatch the audit on the branch; if iPhone stays red, read its
   error-context artifact before changing anything.
2. Count production users owning more than one org (counts only) — the race
   predates this fix; merging duplicates is a founder decision (customer data).
3. The consent banner covers the onboarding Continue button at 360 px — design call.

## 2026-10-21 — #386 amended to land-only (COO ruling under the founder's delegation)

- Land released; buy-and-hold is NOT. Its decision route
  (`server/routes-buy-and-hold-underwriting.ts`), page
  (`client/src/pages/rentals/underwrite-rental.tsx`), nav entry and spotlight
  module are removed from #386 and kept intact on
  `claude/buy-and-hold-underwriting` for a later PR gated on end-to-end journey
  evidence in the Readiness Atlas. The `rental_acquisition` engine stays as a
  calculator: it records nothing on its own, so buy-and-hold measures below
  `decided` and the demotion law requires its `beta` claim.
- `PUBLIC_CLAIM_DEMOTIONS` 11 → 12 entries (buy_and_hold restored); overclaim
  baseline 12 (main 13); ladder entry `surfaced`.

## 2026-10-20 — V0 vertical program re-applied (PR #386, MERGED 2026-10-22)

### Staged on `claude/recover-v0-vertical-program`
- Stranded commit `6f6c65f4` (V0: evidence rule v2, underwriting kit, land and
  buy-and-hold released) re-applied onto main. Its defects were renumbered
  because main had issued 0285–0288 meanwhile: 0285 → **DEFECT-0290**,
  0286 → **0291**, 0287 → **0292** (0289 reserved by another branch).
- One vertical rule, not two: `shared/governance/evidenceLadder.ts` no longer
  restates the OD-5 demotions by hand. Each vertical entry states one readiness
  tier and its claim/caveat derive from it; `verticalReadiness.test.ts` pins the
  ladder to the measured tier, the demotion map and the gradeable set
  (mutation-checked). Land and buy-and-hold now read "closes the canonical loop";
  subdivider carries "decided, not yet gradeable".
- New wall-clock reads from the stranded commit converted to `clock`.

**Measured:** targeted vitest 50 files (routeManifest run twice) / 776 test runs green; lint:reachability,
clock-reads, no-fabrication, boundaries, browser-safe-shared, org-fetch exit 0.
`npm run check`, the full suite and the build were NOT run (memory limits).

### Top next moves
1. Run `npm run check`, full `npm test` and `npm run build`, then an
   independent audit of the re-applied wave before committing.
2. DEFECT-0292 (acquisition-cost wording vs `total_cost`) is a founder-visible
   product choice.

## 2026-10-19 — Open Fieldstone items closed (Muse)

### Shipped to main
- **Company branding editor.** Settings → Organization now has a Company
  branding card: accent color (picker + hex, 6-digit validated), logo URL
  (absolute http(s), live preview), density (compact/comfortable/adaptive).
  Writes go through PATCH /api/tenant-theme (owner/admin only, enforced
  server-side); everyone else sees it read-only. Reset-to-defaults clears all
  three back to the theme. Test: `tests/unit/brandingEditor.test.ts`.
- **Accessibility prefs follow the person.** `/api/me/preferences` now accepts,
  validates, and deep-merges an `accessibility` blob (same JSONB column as
  appearance); the client hydrates from the server on login and debounced-PATCHes
  changes — the same pattern as appearance in theme-context.tsx. localStorage
  stays the fast-boot cache. The stale header comment about the non-existent
  `use-sync-accessibility-prefs` hook is corrected.
  Tests: `tests/unit/accessibilityPreferencesSync.test.ts` (15 tests).

**Measured:** new unit tests 15/15 green; appearanceContract + tenantKey
suites still green (56 tests); tsc clean on changed files.

### Top next moves

1. Then resume the 2026-10-18 list below (land the waiting branches; time to
   first deal; every paid action covers its cost).

## 2026-10-18 — Fieldstone redesign (`claude/fieldstone-redesign-q48nuj`)

### Built, on a branch with a draft PR (#366, MERGED 2026-10-19)

The approved Fieldstone redesign (founder decisions recorded in
`founder-decisions-2026-10-18-fieldstone.md`), implemented in the real app:

- **Three colorways, one product.** Fieldstone (default), Bedrock, Meridian ×
  Light / Dark / Match device, from one contract (`shared/appearance.ts`) read
  by both pickers, the boot script, the server and the gates. Retired themes
  migrate (Homestead → Bedrock, others → Fieldstone) with no customer row
  rewritten.
- **Appearance = Colorway + Display.** Font, density, motion and list-style
  pickers retired; Accessibility & comfort is its own section and owns reduced
  motion (the device setting is now honoured — it was being switched off).
- **One mark** across the app, auth, public pages and every installed icon /
  launch image (regenerated, reproducible from the manifest and index.html).
- **Fixed on the way** (each with a test that fails without the fix): undefined
  `--card-border` (every card outline was the text colour), `useIsMobile()`
  used as a boolean in four components, dialog close buttons dropped to the
  bottom, Today's section spacing lost on phones, the Map toolbar overlapping
  on phones, Finance's heading below its cards, the banner hidden under the
  rail, and — found by the independent review — the deploy-time migrator that
  would have deleted every Homestead user's choice on the next release.

**Measured:** `npm run check` exit 0; `npm test` and `npm run build` results are
in the PR. Real-app screenshots (production build, E2E test auth, seeded
fixture data) for all 6 colorway × mode combinations at desktop and iPhone,
plus 320px and tablet spot checks, are under `docs/design/fieldstone/`.

**Entry-chunk budget:** CI's Build job measured the entry chunk at 747 KB against
the 745 KB ceiling in `scripts/bundle-budget.json` (CI reads ~6 KB higher than a
local `NODE_ENV=production` build of the same tree, so `main` sits close to the
line there). The ceiling was not raised. The quick-appearance dialog now
lazy-loads its pickers, which takes the entry chunk below `main`'s own
(local: 755.0 KB on the branch, 756.2 KB on `main` at `e413ab6`).

**Not verified here:** the logged-out landing and sign-in pages (no real Clerk in
this environment — the public server answers the Clerk proxy's 502, and test
auth has no logged-out identity); real map imagery (no map key locally); real
Safari on an iPhone.

### Top next moves

1. **Founder review of the Fieldstone PR** — look at the screenshots, try the
   three colorways on the phone, then merge and run the manual deploy.
2. **Company branding editor.** Org accent/logo are applied safely now, but no
   UI sets them (only the API). Put a small editor under Settings → Organization.
3. **Accessibility prefs follow the person.** They live only in this browser;
   the sync hook the context's header mentions does not exist. Store them with
   the account like appearance.
4. Then resume the 2026-10-18 list below (land the waiting branches; time to
   first deal; every paid action covers its cost).

## 2026-10-18 (earlier sessions)

### Built, on branches, MERGED 2026-10-19 (PR in the Status column)

| Branch | What it does | Status |
|---|---|---|
| `claude/billing-entitlement-truth` | Seats: plans include their seats without support; add-on billing counts only seats past the included ones. One plan table. Included Pax turns charge no credits; past the allowance, purchased credits or an own key fund turns; background AI jobs follow the same rule. | PR #365, MERGED 2026-10-19 |
| `claude/lead-to-deal` | "Make this a deal" on a seller lead: creates or links the property and the deal in one transaction; idempotent; honest refusal when parcel facts are missing. | PR #367, MERGED 2026-10-19 |
| `claude/persona-vocabulary` | Deals and Finance use each persona's vocabulary; route hiding matches by path in every nav surface. | PR #368, MERGED 2026-10-19 |
| `claude/route-load-performance` | Map code loads only on Map; quick-add sheet loads on tap; build-graph gate. Mobile door pages download about 1–1.7 MB less JavaScript. | PR #363, MERGED 2026-10-19 |
| `claude/isolation-sweep-in-ci` | By-id isolation sweep runs in CI; the public log carries counts only; empty runs fail. | PR #369, MERGED 2026-10-19 |
| `claude/sim-followups` | Statement portal answers 503 when unconfigured; `phone_normalized` declared as the generated column it is in production. | PR #370, MERGED 2026-10-19 |
| `claude/declared-uniques-enforced` | Migration 0281 creates the 17 declared unique constraints idempotently (warn and skip, never fail a deploy); founder-org diagnostics on `/founder/readiness`. | PR #371, MERGED 2026-10-19 |
| `claude/house-mail-option` | Physical mail via AcreOS house mail (purchased credits only, priced above cost + card fees + margin) or the org's own Lob key. | PR #364, MERGED 2026-10-19 |

Each needs: an independent review, a merge of current `main`, then a PR.

### Remember

- Production deploys are manual now (Actions → "Deploy to Fly.io"). Merging
  to `main` does not change production.
- The 2026-10-17 repricing needs new Stripe prices and updated Fly secrets
  before checkout charges the new amounts.

### Top next moves

1. **Land the branches above** (review → merge main → PR → founder merges →
   manual deploy).
2. **Time to first deal.** Re-run `tests/simulation/campaign/lifecycle-90-days.ts`
   and remove each stall: new parcels start with `land_status` "unknown",
   which blocks offer letters; double-submitting "Add lead" in the browser can
   create duplicates; `/api/trial/status` reads wrong for a fresh org.
3. **Every paid action covers its cost.** Apply the house-mail rule (price ≥
   cost × card fees × margin, purchased credits, refuse unknown cost) to skip
   tracing and paid data lookups; add a founder view of margin by action.
4. **Close the remaining simulation findings:** the team list returns more
   than viewer roles need; 137 by-id routes the isolation sweep cannot probe
   yet; real (non-simulated) send credit charges are not exercised end to end.
5. **The unverified ground** (`docs/testing/verification-plans/`): real Safari
   on iPhone, Stripe test mode end to end, Twilio/SES/Lob sandboxes,
   backup-and-restore drill, load at 1,000 organizations.

### Waiting on the founder

- Current Lob prices for every mail spec (to confirm the house-mail cost table).
- Whether to unify the two house-mail price lists, once real Lob prices are in.

## 2026-10-20 — Lead imports keep the parcel facts (`claude/p4-csv-import-keeps-parcel-facts`, PR #387, MERGED 2026-10-22)

### Built (PR #387, MERGED 2026-10-22)
- **One parser module, every import path.** `shared/leads/parcelFacts.ts`
  reads ACREAGE, ASSESSED value (county), ESTIMATED value (market) and
  TAX-DELINQUENT status (flag, amount owed, years) — refuse-not-fabricate:
  "N/A" / blank / garbage / a county 0 are null, never 0; a positive amount or
  years count implies delinquent. Used by POST /api/leads/csv-import,
  POST /api/leads/import/tax-delinquent, importLeads() (POST /api/leads/import,
  /api/import/leads + its background job) and processTaxDelinquentImport();
  header rule shared by the Smart CSV sheet and the tax-delinquent importer.
- **Migration 0286** (+ migrate.mjs mirror): `leads.assessed_value`
  numeric(14,2), `tax_delinquent_amount` numeric(12,2), `tax_delinquent_years`
  integer. Assessed ≠ estimated, never one written into the other.
- **Lead detail Parcel card**: property address, APN/county, acreage,
  "Assessed value (county)" vs "Estimated value", tax delinquent / owed / years.
- **Fixed on the way:** the Smart CSV sheet's `parseCsv` stripped quotes before
  splitting cells, so any quoted comma ("$45,000", "SMITH, JOHN") split a cell
  and shifted the row.

**Measured:** new tests `leadImportKeepsParcelFacts` (44) +
`leadCsvImportParcelFacts` (8); 31 related files / 556 tests green; 12
mutations all red. Lints schema-migrate-mirror / schema / ghost-fields /
measurement-defaults / reachability / no-fabrication / org-fetch exit 0;
ratchet measure at baseline. NOT run: npm run check / tsc / full suite.

### Next
1. Run `npm run check` + full suite on a machine that can, then commit.
2. processTaxDelinquentImport() still has no production route
   (`/api/import/tax-delinquent` is named in a 404 hint but never mounted).
3. The synchronous `/api/import/:entityType` path ignores a `fieldMap` the
   job path honours (no client sends one today).

## PKG-1 — DSAR pipeline wired end to end (2026-11-09)

**Shipped (branch claude/pkg1-dsar-api, stacked on PKG-2 / PR #526):** the
lifecycle DSAR record (`dsar_requests_lifecycle`) is the record of record.
Intake in routes-gdpr.ts now stamps deadlines from the shared
`DSAR_CLOCK_HOURS` (its local 24h literal is deleted). New founder actions on
the lifecycle routes, all behind one verification gate
(`server/services/privacy/dsarActionGate.ts`): verify-identity (operator-
attested, posture "strict-operator-attested-exact-email-v1" in
`shared/privacy/dsarIdentityPosture.ts`), generate-export (subject-complete
via the declared exporter registry `shared/privacy/dsarDomains.ts` +
`server/services/privacy/dsarExporters.ts`; the old export's int-parsed userId
500 and hard-coded-empty properties are gone), execute-erasure (hold-checked;
legal hold refuses 423 naming the real hold; audit row for every outcome;
idempotent by the subject's own erased state), subject-candidates. Erasure no
longer touches a user's assigned leads or tasks (they are other people's
data; borrower leads feed 1099-INT/1098). The older `dsar_requests` system's
fan-out/erasure endpoints answer 501 pointing at the lifecycle routes instead
of pretending. Founder UI: DsarSubjectActions panel in the compliance-ops
DSAR tab. Coverage: `dsarDomainCoverage.test.ts` fails if a personal-data
table (138 measured candidates) has no registry decision; 122 tables sit in
the named DSAR_UNDECIDED_TABLES debt register. Drill:
`dsarDrill.realdb.test.ts` (runs where a schema is built).

**Still open:**
- **S-1 (founder/counsel):** borrower-subject ERASE is refused by name
  (422 RETENTION_REQUIRED_LOAN_RECORDS) because 1099-INT/1098 read borrower
  identity from the lead row. Ruling needed on which borrower fields may be
  erased; borrower export works today.
- **S-2:** lead erasure does not scrub free-text bodies that mention the lead
  (notes/messages) — retained domains are named in the erasure report.
- **S-3:** user erasure does not delete the Clerk identity; the report's
  operatorFollowUps names it for out-of-band deletion.
- **Q-C1/Q-C2/Q-C3** (counsel): which DSAR pipeline is canonical as a matter
  of record; whether the fulfilled-receipt 30-day promise or the 24h internal
  clock governs externally; whether the legacy `dsar_requests` store is
  retired or migrated. Both stores remain until counsel rules.
- Registry drift found: CLASSIFICATION_REGISTRY's support_tickets entries
  name columns (body, requester_email) the table no longer has.
- The LQ-11 drill's staging run (synthetic subjects) is still owed post-merge.

## 2026-12-08 — Notes and tax walks carry a desk step; every registered walk spec is validated (cloud lane; draft PR)
  - The notes walk gains `desk-decision`: `POST /api/note-investor/underwrite` prices the pipeline note to a 12% target yield.
  - The tax walk gains `case-a-desk-decision`: `POST /api/tax-lien/underwrite` on lot A-001 with the stack the max-bid leg states.
  - Each reads the decision back through `GET /api/decisions/:id` and checks it is gradeable: pack, review date, cited scenario, predicted figure.
  - Tax: the desk's max allowable offer must equal the max bid the screen records ($63,550). One rule, two surfaces.
- **Rehearsed.** `tests/journey/deskSteps.harness.test.ts` runs the exact exported step objects against the real underwriting and decisions routes on a real database.
- **Found.** Only the wholesale spec was ever validated. The notes and tax specs, the ones staging runs, never were. `walk-spec.test.ts` now validates every spec in the registry and fails on a spec file that is not registered. Falsified both ways.
- **Owed.** The staging runs of both specs (scorecard notes V2 (a) and tax V2 (a)). Tax's founder ruling on the simulated send is made (#1199, decision 4), so for tax only the staging run remains.
## 2026-12-08 — A note's late fee is the one the lender typed: the Create Note modal no longer carries an unseen $25 (draft PR)
- **Defect.** The Create Note modal (`NoteForm` in `client/src/pages/finance.tsx`) carried `lateFee: "25"` and `gracePeriodDays: 10` as defaults it never rendered. Since `servicedLateFees.ts` (founder ruling 2026-09-29 #6), the daily job assesses a note's configured fee once grace passes. So every note created through the modal was assessed $25 per late installment, under a clause the lender never entered. The worker's `startServicedLateFeeJob` runs it, and the fee flows into the borrower's statement and payoff. This was found while scoping the bar (f) N-G5 warning (#1214).
- **Now.**
  - The modal renders "Late fee" (blank by default, placeholder "None") and "Grace period (days)" (10, visible and editable).
  - A blank fee is sent as $0, which assesses nothing.
  - A blank grace period is sent as `null` ("the note states none", so no fee), never omitted into the column's 10-day default.
  - Under the fee, the operator reads: "AcreOS charges this amount as entered once the grace period passes. It does not check your state's limit on late fees." That is the N-G5 code-side warning. Cap data stays a founder/counsel item.
  - The form schema refuses a negative fee and a grace period outside 0–365, in plain words.
- **Proof.** `createNoteFormCanSave.test.ts` gains 7 cases:
  - the fee and grace inputs are rendered;
  - the fee default is blank;
  - every unrendered money-like default is zero or blank (population: the parsed `defaultValues` block, with a vacuity check);
  - the payload mapping for a blank fee and a blank grace;
  - plain-word refusals.
  - Mutations, each red: restore the $25 default; restore the original unrendered $25; omit a null grace; pass a blank fee through.
- **Founder.** Notes already created through the modal (staging, and production up to its last deploy) may carry a $25 late fee the lender never typed, and the daily job may have assessed it. Whether to review or correct those rows touches customer data and is Tom's call. Nothing here changes existing rows.
## 2026-12-08 — Bar (f) for note_investor: the paper pass is on record; SCRA is recorded, not inferred (draft PR)
- **Record.** `docs/evidence/2026-12-08/bar-f/bar-f-note_investor.md`, a read-only pass in the same format as the launch-three pass. AcreOS stays the TOOL on:
  - money: the lender's own processor;
  - send identity: the lender's own;
  - collection notices: human-tapped, with the mini-Miranda line;
  - the acquired book: never contacts a borrower;
  - no bureau furnishing, and 1099-INT withheld.
- **Cured here.**
  - **N-G3:** an SCRA check used to set `scraActiveDuty` from a regex over the operator's free-text note. "Could not verify" became a green "Cleared". Now `POST /api/loss-mit-cases/:id/actions` requires `scraResult` (`active_duty` | `not_active_duty`) for `scra_checked` and refuses without it (422, nothing written). The dialog asks for the result. The case update also names the org.
  - **N-G4:** the lien release, a recordable instrument, carries `DISCLAIMER_DOCUMENT_TEMPLATE` after the notary block.
  - **N-G10:** the statute register's late-fee entry said "BUILT, NOT WIRED" after `servicedLateFees.ts` wired it (2026-09-29). It now says what runs, adds `servicedLateFeeLedger.test.ts` to its refs, and records that no state cap applies on that path. The `acquiredNoteSchedule.ts` header is corrected the same way.
  - **Measured.** The org-scope route-widening register drops one entry: `POST /api/loss-mit-cases/:id/actions` is now org-scoped, so the register holds 245 entries with 0 stale. Reachability stays at baseline. Removing the stale "BUILT, NOT WIRED" text exposed `assessLateFee` (the acquired-book fee writer) as unreached: `lint:reachability` had counted the symbol named in that string as a caller. The register note now says plainly that it has no production caller, pending the open acquired-book half of OD-8. That is truthful, not decoration. The gate's string-counting behaviour is flagged to the desk.
- **Founder.**
  - N-G1: a founder "threshold release" cures a regulated lending decision.
  - N-G2: §1026.41 is cited on every originated statement, and the predicate says AcreOS is the servicer.
  - N-G5: no state late-fee cap on serviced notes.
  - N-G6: the borrower can download a 1098 in the lender's name with no lender action.
  - FI-N1 to FI-N5: the Notes Terms rider, DPA additions, and portal privacy/terms.
- **Open, code.**
  - N-G7: borrower-facing legends are operator-addressed.
  - N-G8: the e-file transmitter code is a platform setting.
  - N-G9: a collection notice is signed "Your note servicer" when the org name lookup fails. The fix should refuse to draft rather than sign as nobody, and it touches three notice callers.
## 2026-12-06 — Wave 2 helper C: SQL safety, typed tenant repos, dead BullMQ duplicates (PR #1167, merged)
- **Measured on the branch, then re-measured on the merged tree.** sql-raw 38 → 31; as-any 1,039 → 1,033; colon-any 2,594 → 2,571, which is 2,566 after the merge with main's train; reachability unreached 408 → 388, internal-only 1,209 → 1,206.
- **Two real bugs fixed.** (1) The data-retention audit report read `[0]` off node-postgres's `{ rows }` object through `as unknown as Array` casts, so it always reported zeros. `firstRowOf` now reads either result shape. (2) `?sortBy=` indexed the table object, so `constructor` bound the table class into ORDER BY. `sortColumnOf` now accepts only a real column and otherwise falls back to createdAt.
- **SQL.** Seven `sql.raw` sites now use bound parameters and `sql.identifier`: the retention purge, the audit report, the archival DELETE and the support-agent search (`server/ai/recordSearchCondition.ts`). `tests/unit/sqlRawSitesBindHostileValues.test.ts` renders each statement with PgDialect and feeds it hostile values.
- **Proved.** Seven mutations go red: each `sql.raw` / literal / cast form restored, the hostile `sortBy`, and the `pgErrorCode` `cause` branch dropped. Two independent audits, on the original head and on the post-merge head, found 0 defects. Real-DB suites were not run: there was no Postgres in the container.
- **Reported, not fixed (product decision).** `autonomousDealMachine` (overnight deal scoring and the auto follow-up engine) and `countyAssessorIngest` are reachable only through BullMQ workers that nothing starts. The scheduler's own comment claims the scoring runs. Wire them or retire them.
- **Left.** `indexAnalyzer` (generated DDL) and `backupRestoreVerify` keep their `sql.raw`, because neither can be converted as a move. The purposeLedgerCensus blind spot recorded by the monolith split entry below still stands.
## 2026-12-08 — P-13 slice 1b: Settings → Pax captures the user's answers with plain disclosure; both chat paths use them through one function (stacked on slice 1a; draft PR)
- **Ruling.** Tom chose option 1 of the §5.3 escalation (#1043, 7504533492).
- **Capture surface.** `client/src/components/settings/PaxPersonalizationCard.tsx` sits on `/settings/pax`, behind the Settings door; there is no new nav entry.
  - It shows and edits experience, goals, the name Pax uses and the area of focus.
  - The disclosure is shown before entry.
  - "Let Pax use these answers" is a switch that pauses and keeps the answers. "Delete my answers" removes them, with a confirm step.
  - The copy states that neither touches what Pax remembers from conversations (§5.4).
  - The vertical once picked is shown read-only and passed through on save.
- **Wire-in.** `server/services/pax/personaContext.ts → composePaxPersonaContext(org, user)` returns the org's system-A voice plus the user's appendix. Both `processChat` and `processChatStream` set `_verticalCtx` from it, so the two paths are identical by construction.
  - An appendix failure falls back to the voice alone.
  - The support agent is excluded (§3.5).
  - **T3** (`paxPersonaContext.test.ts`): tax-type and notes-type orgs carry the system-A voice and then only the user's sections. No row, opted out, vertical-only, a null user or a failed read all give the voice alone. No cross-user leak. On the parse, both paths' `_verticalCtx` is exactly the door's output and feeds `_basePrompt`.
  - **T5** rewritten from "wired nowhere" to "only through the one door; the door is called by exactly processChat and processChatStream; supportAgent untouched".
  - **Card test:** the card is rendered on the page, calls only the routes that are mounted, and its copy never says "forget".
    | Stream path left unwired | 3 red |
    | Card commented out | 1 red |
    | Opt-out ignored | 2 red |
- **Owed.**
  - L1–L3 live on staging, by a desk seat: three seeded orgs at prompt level, plus the card's view → pause → verify → resume loop.
  - P-13 does not move state: RW-P3, the remaining memory unification and PP-1…5 are still owed.
- **Side note, not fixed here.** `GET /api/onboarding/pax-context` goes through `loadUserContext`, which bumps `last_used_at`. A Settings view therefore counts as "active personalization" in the distribution metric.
## 2026-12-08 — Bar (f) for the launch three (wholesale, buy-and-hold, land): the paper pass is on record; four code gaps cured, the founder items listed (draft PR)
- **Record.** `docs/evidence/2026-12-08/bar-f/`: a read-only pass naming each vertical's regulated edges, whether AcreOS stays the tool at each (cited), the GAP list ranked, and the Terms needs as founder items. Money, BYO send identity, the consent gate and the mail lane are TOOL in all three.
- **Cured here, each driven by `acreosDocumentsCarryLegend.test.ts`.** Seven mutations, each red.
  - **L-G1.** `generateLandContract` refuses (`DisclosureRequiredError`, mapped to 422 `DISCLOSURE_MISSING`) wherever the disclosure registry names a contract-for-deed requirement for the state it would render; today that is Texas § 5.069. The template has none of that language, and AcreOS does not author statutory text. The refusal sits in the generator, not the route, so any future caller inherits it.
  - **W-G4.** Both template writers (`POST /api/generated-documents` and the package `generate-all`) end a SYSTEM template's document with the standing `DISCLAIMER_DOCUMENT_TEMPLATE`. An org's own template is its own text and is left as written; a control pins that.
  - The plain-text `POST /api/documents/generate` bodies (note, deed, offer) carry the legend too.
  - **B-G2.** The lease packet ends with the legend (template version → `2026-12-08-v2`).
  - **W-G2.** The blast composer's state-rule warning says when the rule is preliminary (not attorney-reviewed, or the flag is missing). The server already sent the flag and the client dropped it.
- **Founder first (unchanged, waiting on Tom).**
  - W-G1: unreviewed "unrestricted" rows in the wholesale state-rule seed clear the gate silently.
  - X-G1: ToS § 17's legal-effect claim for e-signatures.
  - B-G1: the ToS's FCRA clause versus the screening record.
  - B-G3: the DPA leaves out tenants and applicants.
  - FI-1 to FI-10 in the summary: counsel review of ToS v1.0, the three vertical riders, § 2 scope, and versioned Terms acceptance.
- **Next (code, no ruling needed).**
  - L-G2: the seller-facing offer letter prints the operator-addressed legend. The wording is the founder's.
  - B-G4: the deposit letter's legend. Also counterparty-facing, so the wording is the founder's.
  - B-n1: the Pax persona's FCRA figures.
## 2026-12-08 — Bar (f) N-G9: a borrower notice names its creditor, or it is not prepared (draft PR)
- **Defect.** With a blank or unreadable org name, `borrowerNotices.ts` signed every reminder, past-due, final and demand notice "Your note servicer": a collection notice from nobody. The finding is from the note_investor paper pass (#1214, `docs/evidence/2026-12-08/bar-f/bar-f-note_investor.md`).
  - The builders throw `LenderIdentityMissingError` for an unnamed lender.
  - The overnight ladder prepares nothing that tick and returns `reason: "lender_name_unknown"`. The rung is not marked, so a later tick that can read the name prepares it.
  - The human tap (`sendManualReminder`) refuses before the letter, parked-row and fresh-notice branches, with a reason telling the lender to set the organization name. Both routes and the Pax ask replay already surface `success: false` as a refusal.
  - `collectionNoticeNamesCreditor.test.ts`: every exported `build*` in the notices module (population derived from source, vacuity ≥ 3) × every stage × each unnamed input.
  - `financeLadderAsksThroughKernel.test.ts`: three unnamed cases on the ladder, three tap stages, and the parked-row tap.
  - Mutations, each red:
    - restore the fallback (16 red);
    - drop the ladder guard (3 red);
    - drop the tap guard (1 red: the parked row, the one path the builder's own refusal does not cover).
- **Not changed.** The servicing wind-down notice still falls back to "your lender". It is a system notice that the lender stopped servicing through AcreOS, not a collection notice.
## 2026-12-08 — Support resolver runs only the tools it offered; launch-five (e) local legs executed (draft PR)
- **Found by mutation.** Removing each vertical's cured `*_view` read from the support resolver's tool subset (`RESOLVER_TOOL_NAMES`) left all five `*SupportDrillsResolver.test.ts` files green. The subset was enforced only where tools were offered. The dispatch loop ran whatever name the model returned through `executeSupportTool`, which runs the whole 136-tool catalog, the interactive agent's mutators included. The per-user permission ladder still applied.
- **Cure.**
  - `paxSupportResolver.ts` refuses, at dispatch, any name outside `RESOLVER_TOOL_SET`. The model gets a plain refusal, nothing runs, and the name stays out of `toolsUsed`.
  - New `supportResolverRunsOnlyItsScope.test.ts`. Its population is every real catalog tool the resolver did not offer, with the offer read from the model request. It has vacuity floors and a positive control, and 2 of its 4 tests go red without the fix.
  - With the cure, the five drill mutations go red. No drill file changed.
- **Executed first-hand** (record: `docs/evidence/2026-12-08/support-drills-local-discharge.md`):
  - every drill leg the records named skipped or CI-discharge: the S-1 real-database pin, and the BH, LD, WS and T9 files;
  - 15 files and 166 tests pass on main `e1d44a841`;
  - the S-1 pin goes red when the borrower check is disabled.
- **Not done, for the desk.**
  - Bar (e)'s live-LLM staging leg and the unratified support clock are unchanged.
  - Pax chat (`executive.ts`) and `vaService.ts` also dispatch any name the model returns. Their offered lists are persona selections, and permissions are enforced inside `executeTool`. If any of those offers is meant to be a boundary, the same dispatch check applies.
## 2026-12-08 — Land journey spec: `tests/journey/specs/land.ts` plus a realdb rehearsal (spec half of the land_flipper "V2 (a) walk" row; draft PR, branch `claude/land-journey-spec-1796728219`)
- **Landed.**
  - The 2026-11-26 org-144 walk (Legs 1–9 and Pax) is now spec `land`, registered in `specs/index.ts`.
  - `tests/journey/land.harness.test.ts` rehearses it on a freshly built local mirror. It asserts the exact pass / manual / blocked lists, zero sends (email, SMS and the Lob letter call are spies) and the verdict.
- **Rehearsal result.**
  - 25 legs pass, 0 blocked.
  - 3 legs are manual on staging: the Lob TEST mailing on the org's own key; the borrower-session calls, which `WalkContext` cannot authenticate; and the hosted-checkout payment on the org's own Stripe TEST account.
  - Verdict: `PARTIAL — manual steps not run by this runner (offer-mail-success, l9-borrower-session, l9-checkout-payment)`.
- **Rehearsal-only stand-ins** (`tests/journey/drivers/realdbRehearsalHooks.ts`, mounted only through `realdbRoutes`):
  - **Offer-mail worker.** One drain cycle. It refuses if another org has a queued letter.
  - **Pax.** Tools are dispatched through `executeTool` with no model. Every Pax observation records `via`, so model choice is proven only on staging.
- **Falsified.**
  - Removing the commit's fee-simple guard turns the test red.
  - Removing the mail lane's no-sender-identity refusal also turns it red, because the Lob spy is reached.
- **LWALK-OBS-1.** Recorded and not asserted. The rehearsal observed the note's first payment date 2027-01-07 against schedule row 1's due date 2027-01-08 (start + 1 month). The fix is in flight on #1201.
- **Still owed.** The staging run is a separate act: a single build on which Leg 9 is paid without the founder. Run `npx tsx scripts/run-journey-walk.ts --spec land`, have the operator do the three manual steps, and supply `--input l9PaymentReference=<cs_test_…>`.

## 2026-12-06 — Money residue: credits net of tax, real Stripe emails, no invented capital stack (M5/M6/M10/M11/M13/M16; branch `claude/money-residue-1796564373`, draft PR)
- **M5 (S2).** Mail-credit recharge checkout runs with Stripe Tax, and the webhook granted credits on `amount_total`, so a $200 pack with 8% tax bought $216 of credits; house mail's price covers cost only per credit of money AcreOS keeps. Credits are now granted on the amount net of tax (`total_details.amount_tax`), never above the pack chosen (`mailCreditGrantBasisCents`, `server/services/credits.ts`). No price, pack, rate or margin changed.
- **M6 (S2).** A first billing touch through the mail recharge created the Stripe customer as `<userId>@unknown.acreos`; nothing ever repaired it, so receipts and failed-payment notices went nowhere. It now uses the signed-in user's email, as every other customer-creation path does. **Not repaired here:** customers already created with the placeholder — finding them needs a read of production Stripe (founder lane).
- **M11 (S2).** Finance → Optimizer → "Capital Stack" showed 30/15/55 literals as "your portfolio financing", with an "Adjust in settings" that did not exist. Nothing in the product records an org's capital stack, so the tab is removed.
- **M10 (S2).** Applying a late fee wrote `balanceCents` from a charge read before the fee was computed, with no lock, so a payment committing in between had its `paidCents` overwritten — the charge showed paid and still owing. The write now re-reads the charge `FOR UPDATE` inside a transaction (the lock payment posting already takes), derives the balance from the locked row, and refuses with 409 if another fee landed in between.
- **M13 (S3).** `POST /api/outreach/mail/credits/recharge` opened a card checkout against the org's Stripe customer for any member; it now requires `canManageBilling`, as `/api/credits/purchase` does.
- **M16 (S3).** When the webhook's claim insert threw, `claimEvent` returned true and processed the event anyway — no de-duplication exactly when the database was struggling. A failed claim now refuses (`StripeWebhookProcessingError`), so the route answers non-2xx and Stripe retries.
- **Proved.** `mailCreditRechargeGrantsOnce` gained the tax and pack-cap cases through the signed webhook; `stripeCustomersCarryRealEmail` walks every `createCustomer(` call (AST, floor 5) and refuses a made-up address; `optimizerShowsNoInventedFinancing` reads the page's JSX. `rentLedgerLateFeeNoStacking` gained the payment-in-between and fee-in-between cases (and both rent tests' db fakes now run the transaction). `billingWritesHoldUnderFailure` covers M13 (real role gate) and M16. Mutations 6 of 6 red. Two webhook suites (`stripeWebhooks`, `webhook`) had passed only through the M16 fail-open — their fake db could not answer the claim — and now answer it. 101 related test files pass.
- **Left (money audit).** M8 (partial refunds posted as the cumulative amount), M9 (no way to void a mis-recorded rent payment), M12, M14, M15 (S3).
## 2026-12-06 — A note or deal points only at its own organization's rows (tenancy audit TEN-2 / TEN-3, S1, draft PR)
- **Defect.** `notes.borrower_id` / `property_id` / `originating_deal_id` and `deals.property_id` are single-column foreign keys, so the database accepts another organization's id. The create and update paths copied it from the request (or from Pax `create_deal`) unchecked. The reports then joined through it with no org predicate:
  - the annual interest report and 1099-INT printed the other org's borrower: name, address and decrypted TIN;
  - the property-tax portfolio printed their property address and borrower;
  - search returned their property address as this org's deal.
- **Write side.** `server/storage/ownedReferences.ts` (`assertOwnedReferences`) runs in `createNote`, `updateNote`, `createDeal` (on the caller's transaction) and `updateDeal`, so routes, Pax, the support agent and jobs are all covered. It throws `ForeignReferenceError`, which answers 404 "Lead/Property/Deal not found" and never reveals that the row belongs to someone else. `POST /api/deals` maps it explicitly, the other routes reach the terminal handler, and Pax `create_deal` refuses in plain words.
- **Read side.** The joins are same-org (`bookkeeping.ts` ×2, `propertyTaxService.ts`, `fullTextSearch.ts`), so a pointer written before this check still shows nothing foreign.
- **Proved.** `tests/unit/ownedReferences.realdb.test.ts`:
  - refusals on create and update, with and without the org argument;
  - the three reports, each run over pointers inserted directly;
  - a population check that the only direct `insert(notes|deals)` sites are the two repos and the subdivision lot→note bridge, which checks its borrower in-handler.
  Mutations: disabling the check turns 3 cases red, and reverting each of the three joins turns its own case red.
- **Left.** The audit also lists background jobs, WebSocket handlers and other create paths that take a foreign-key id from the body as not yet read. The org-fetch lint does not model "a join through a client-writable FK"; that is the gate gap the audit named (`scripts/check-org-scoped-fetch.mjs`).
## 2026-12-06 — An auto top-up charge is credited once, and "charged but not credited" is never reported as "not charged" (risk-money audit M4, #1099)
- **Defect.** Every credit debit fires `executeAutoTopUp` after commit. Its "one per hour" guard reads `credit_transactions`, which is written only after the charge, so two debits together both passed it, both called Stripe with the same hour idempotency key, got the SAME PaymentIntent back, and each credited it. The extra credits were `topup` (purchased), which house mail spends on AcreOS's Lob account. And when `addCredits` threw after a successful charge, the catch emailed the customer "you were not charged".
- **Fixed.** The credit is `creditAutoTopUpOnce`: one short transaction under a per-org advisory lock that asks the ledger whether THIS PaymentIntent was already credited (no network call inside the transaction). Credits are sized there from the amount paid. A charge failure and a credit failure after a charge are now separate paths; the second sends the customer nothing, logs `auto_top_up_credit_failed`, and pages the founder with the PaymentIntent (dedupe `auto_top_up_uncredited:<pi>`). A re-run inside the same hour gets the same PaymentIntent and credits it then, with no second charge.
- **Proved.** `autoTopUpOncePerCharge.realdb.test.ts` races two top-ups on a real database (the stub returns the same PaymentIntent for the same key, as Stripe does): one credit row, balance up once. Removing the ledger check turns it and a unit test red every run; removing only the lock turned it red in 2 of 3 runs (a race, so not deterministic). The 41 credit/billing test files pass (668 tests). `cardPaidCreditsAreAtPackPrice` now names `creditAutoTopUpOnce` as the auto top-up's grant site.
## 2026-12-06 — Rent a tenant paid ahead is applied to the next charge (risk-money audit M3, #1099)
- **Defect.** `recordRentPayment` kept cents that outlived every open charge as `rent_payments.unapplied_cents`, which the allocator's own header calls "an explicit credit against the next charge". Nothing ever applied it. A tenant who paid January on 28 December had January created at its full balance; the daily cycle flagged it late after grace, flipped the lease's posture, raised `rent:late`, and listed a statutory late fee as chargeable. The only way out was to record a second payment, which double counts money received.
- **Fixed.** `applyHeldRentCredit` (`server/services/rental/paymentPosting.ts`) spreads each held credit, oldest received first, over the lease's open charges by the same allocator a payment uses, inside a transaction that locks both. Each application is an allocation row from the payment that held the credit, so `allocated + unapplied = amount` still holds on every payment. `generateScheduledCharges` runs it for every lease in its plan; the Pax generate tool and its receipt report the amount applied.
- **Left for the operator.** A charge under a notice to vacate is skipped: accepting money against it can void the notice (`PartialPaymentUnderNoticeError`). A late fee already assessed because of this defect is paid from the credit after rent (rent first); waiving it stays the operator's call.
- **Proved.** `rentCreditApplies.realdb.test.ts`: paid ahead covers the next charge, from the payment that held it, idempotent on a re-run; a smaller credit covers part; a charge under notice is untouched. Three mutations (generator never applies; notice filter removed; credit never decremented) each turn named tests red. The 24 rent/Pax test files pass (386 tests).
- **Not covered.** Charges created by the rent-roll import do not trigger the credit; it applies at that lease's next scheduled charge.
## 2026-12-06 — Data audit D-5: declared column types match the database; timestamptz reads are timezone-proof (draft PR)
- **Defect.** The column-mirror gate compares names only. Measured on a repo-built database, 101 of 10,120 declared columns had a different type from the database. 22 were declared `timestamp` on `timestamptz` columns. Drizzle reads those by appending `+0000` to an offset-bearing string, so on any non-UTC session the instant shifts by the offset (proved: `04:00Z` read back as `09:30Z` under Asia/Kolkata). Affected: the 5-minute secret-paste and pending-tool-call TTLs, TCPA consent `created_at`, the autopay freeze, deferred-revenue periods. Four Field Scout coordinates were declared `real` on `numeric`, so the app got strings typed as numbers.
- **Fixed.** 29 declarations aligned to the DDL (22 × `withTimezone: true`; 4 coordinates → `numeric` `mode: "number"`, so the app's types and `drizzle-zod` validation are unchanged; `coo_ledger.cost_usd` → `numeric(10,2)` as its DDL says, which lowers the numeric-no-precision ratchet 345 → 344; two varchar → text). No DDL, no data change.
- **Left for the founder (registered in the gate, each with its reason).** `county_markets.median_price_per_acre` / `.price_change_percent` (declared `text`) and `autopilot_experiences.cost_usd` (declared `numeric(10,2)`) are bare `numeric` in the database. Declaring that truthfully raises the numeric-no-precision ratchet, and giving them precision is the ALTER that ratchet reserves for the founder, because it rounds stored values. The session timezone is NOT pinned: that would move `now()`/`date_trunc` boundaries if production is not UTC.
- **Gate.** `tests/unit/declaredColumnTypesMatch.realdb.test.ts`. Population: barrel + glob, floor 9,500 compared columns. A normalizer unit test proves it keeps tz/precision/array distinctions. Exact-key register of the 68 varchar-declared uuid columns (harmless, shrink-only, stale entries fail) plus the runtime-sized vector. A non-UTC-session round-trip of a real `timestamptz` column. 4 mutations red.
- **Next.** Align the 68 uuid declarations to `uuid()` (mechanical; delete register lines as they go). Production's default timezone is worth one read from a trusted device.
## 2026-12-06 — A borrower's data request now includes their ACH autopay authorization (data audit D-7, #1099; branch `claude/dsar-ach-records-*`, draft PR)
- **Defect.** `ach_mandates` (the NACHA authorization: the exact text agreed, when, from which IP address and user agent, by which email, bank name, last-4, ceiling) and `ach_debit_attempts` were declared in `shared/schema/ach-autopay.ts`, which the schema barrel did not re-export. The DSAR coverage gate builds its population from the barrel, so it never saw them, and an access request was answered without them.
- **Fixed.** The barrel re-exports the module. A new `ach_autopay` DSAR domain exports both tables for a borrower (org-scoped; mandates by the borrower's notes or their lead id, debits by those notes or mandates), with the processor handles, setup reference, challenge id, payment-intent/charge ids and idempotency key dropped. Erasure retains them, with the reason: NACHA requires a consumer debit authorization be kept two years after it ends, and the debit ledger is the loan's payment record (S-1).
- **The gate's population.** `dsarDomainCoverage.test.ts` now imports every module under `shared/schema/` and `shared/models/` by glob. A new assertion 8 fails, by name, on any table a module declares that the barrel does not export, unless it is listed in `NOT_IN_BARREL` with its reason. Today the list has one entry: `solene_constitutional_violations`, a server-only audit table. Other gates still read the barrel only, notably `check-db-column-mirror.ts`, so that table stays outside them.
- **Proof.** The real-database DSAR drill seeds a mandate and a debit for the borrower, plus a decoy mandate in another org agreed by the same email. The export carries both of the borrower's records, no processor handle, and not the decoy. Five mutations go red: the barrel line removed, the decision removed, a handle exported, debits dropped, and the original defect (barrel line and glob both removed).
## 2026-12-06 — The ten tenant foreign keys the schema declared now exist (data audit D-4, #1099; branch `claude/tenant-fks-enforced-*`, draft PR)
- **Defect.** Ten references declared in `shared/schema` had never been created, because their tables' CREATE statements carried no REFERENCES:
  - `contract_assignments` → org and end-buyer profile;
  - `investor_verification_requests` → org and investor profile;
  - both market-watchlist tables, both negotiation tables, `negotiation_threads.strategy_id`, and `outreach_ab_tests` → org.
  `cached_lookups.first_fetched_by` was declared NO ACTION while the DDL created SET NULL. Org erasure still reached these rows through its sweep, but the database enforced none of the keys.
- **Fixed.** Migration 0323 (renumbered from 0322 when main took 0321–0322; one DO block, mirrored in `migrate.mjs`) adds each key `NOT VALID` and validates it when no row breaks it. A key that existing rows break stays NOT VALID with a WARNING naming it; nothing is deleted. A key is found by its columns and target, so a re-run is a no-op. `cached_lookups.first_fetched_by` is now declared SET NULL, matching the DDL: the cache is shared, so erasing the org that first fetched an entry drops the attribution and keeps the entry.
- **The gate.** `declaredForeignKeysExist.realdb.test.ts` compares every declared key against `pg_constraint` on a repo-built database: existence, ON DELETE and validated. Its population is the barrel plus every schema module by glob. A declared table the database lacks must be named.
- **Production.** Read the 0323 WARNING lines on the next release: any key left NOT VALID marks rows naming a missing parent. Cleaning those rows up is customer-data deletion, so it is the founder's call.
## 2026-12-06 — D-3: dead index statements removed, search indexes that serve the search, unlisted skips fail the release (branch `claude/dead-index-statements-*`, draft PR, risk tier A)
- **Defect (issue #1099, measured on a PG16 database built from the repo).** Five migrate.mjs index statements skipped on every run: `properties_fts_idx` (zip_code), `deals_fts_idx` (title), `marketplace_listings_org_status_idx` and `sequence_enrollments_org_idx` (organization_id), `note_payments_org_due_date_idx` (due_date). The release exited 0. The two FTS ones used `'english'`, and fullTextSearch.ts queries `'simple'` + `unaccent()` (STABLE, so no index can match it anyway).
- **Fixed.** The five were removed. Migration 0325 (renumbered from 0323 when main took 0321–0322 and #1125 / #1123 took 0323 / 0324) adds `leads_search_fts_idx` and `properties_search_fts_idx` on the exact WHERE documents fullTextSearch.ts now uses (via the IMMUTABLE `acreos_unaccent_immutable`), and `sequence_enrollments_sequence_idx`. Deals get no index: the document spans a JOIN. Marketplace and note_payments have no reader for that column pair.
- **Gate.** `scripts/lib/migration-skip-allowlist.mjs` is a list keyed by the sha256 of each statement, with a reason and a date per entry. Today it holds 7 pgvector entries. An unlisted skip makes `migrate.mjs` exit 1 in the release, `--dry-run` and `--ddl-only` modes. The proofs are `tests/unit/migrationSkipAllowlist.test.ts` and build-schema step 3c, `tests/db/skipAllowlistAndSearchIndexesOnBuiltSchema.ts`: it runs on a clone, renames a column so a statement skips, and requires exit 1. The real search must also increase idx_scan on both indexes.
- **Risk to watch.** The allowlist was measured on a database built from the repo, not on production. If production has drifted so that some other statement skips, the next release fails and names that statement by sha256. Then decide: fix the statement, or list it with a reason.
- **Left.** `leads_fts_idx` (0010, `'english'`) still exists and serves no query. Dropping it is a separate, destructive-reviewed change.
## 2026-12-06 — Founder door stickiness measures the Map and Pax doors (branch `claude/door-stickiness-paths-*`, draft PR)
- **Defect.** `leadingIndicators.ts` counted a page view by matching its first path segment against the doors' nav ids. The Map door's id is `map` but it lives at `/maps`, and Pax's id is `ai-hub` but it lives at `/ai`, so the founder's stickiness indicator showed both doors as never opened. Found by the Builder 25 redo helper (#1124), which could not touch server code.
- **Fixed.** Each door carries the path segments that open it: Map `maps`/`map`, Pax `ai`/`pax`, Deals `deals`/`pipeline`, Finance `money`/`finance`. Each segment is mapped to its door in SQL before distinct days are counted, so `/deals` and `/pipeline` on one day count as one Deals user, not two.
- **Proof.** The unit test now derives each door's segment from the nav model's `href` (`MOBILE_DOORS` + `NAV_ITEM_MAP`) instead of pinning the ids. A new real-database test seeds one synthetic user and checks the change in each door's counts. Three mutations go red: Map measured by its id, Pax measured by its id, and the original file restored.
## 2026-12-06 — A borrower can no longer post a payment to a lender's note from their own Stripe account (risk-money audit M2, #1099)
- **Defect.** The Connect webhook's borrower-portal branch called `processBorrowerPortalPayment(session)` without the account the event arrived on, and the handler took ownership from session metadata alone. Metadata is written by whoever creates the session. A borrower who knows their own portal access token and note id could create a Checkout Session on their own Stripe account carrying that metadata and pay themselves, and the lender's note would show the payment: balance reduced, installment marked paid, receipt sent. The payment-link and rent branches beside it already bound the session to the org's own connected account; this one did not.
- **Fixed.** Both dispatchers pass `event.account ?? null`; the handler refuses unless `connectedAccountBelongsToOrg(note.organizationId, account)`. The platform endpoint (verified with the platform secret, events carry no account) therefore refuses portal payments too, which matches the custody rule: a borrower payment never runs on AcreOS's account.
- **Proved.** `sellerFinanceSettlementProof.realdb.test.ts` leg 8: the same paid session from a foreign account and with no account posts nothing; on the lender's own account it posts. Removing the check turns exactly leg 8 red. Dropping the account from the Connect dispatcher turns `customerMoneyRouting.test.ts` red. Legs 1–6 now arrive on the lender's account as a real Connect event does.
- **Not done.** The audit's sub-point (refuse `livemode: false` events on the production Connect endpoint) is PLAUSIBLE only and needs a reliable production signal; not changed here.
- **Next (same audit).** M3 (rent paid early sits in `unapplied_cents` and the next month is flagged late), then M1 (a subscribed customer can open a second subscription through checkout).
## 2026-12-06 — One subscription per org: "Upgrade" no longer opens a second one (risk-money audit M1, #1099)
- **Defect.** The plan cards show "Upgrade to Pro" / "Switch to Starter" whenever a plan is not the current one, and the button always opened a `mode: subscription` Checkout. On a subscribed customer that is a second subscription: both bill, the org row names the newest, and in-app cancel and pause never reach the older one. When either later ended, `customer.subscription.deleted` found the org by customer and put it on the free tier while the other was still being paid for.
- **Fixed.** `/api/stripe/checkout` reads the customer's subscriptions from Stripe (`stripeService.liveSubscriptions`: active, trialing, past_due, unpaid, paused, incomplete) and, when one is live, returns a billing-portal session instead (`{ url, existingSubscription: true }`; the client already redirects to `url`). If Stripe cannot be read the request fails rather than guessing "none". The deletion webhook ignores a subscription the org does not run on; the update webhook ignores one that is canceled, expired or incomplete and is not the org's current one (a different LIVE one still takes over, for a re-subscription whose predecessor's deletion has not arrived).
- **Proved.** Four mutations (checkout guard, deletion guard, update guard, `incomplete` dropped from the live set) each turn exactly one named test red. The 38 billing/webhook/Stripe test files pass (462 tests).
- **Founder-side, not code.** Whether customers can switch plans inside the Stripe billing portal is a Stripe dashboard setting (portal configuration: "customers can switch plans"). If it is off, a subscribed customer reaches the portal and can cancel or update payment but not change plan there. Existing orgs that already hold two subscriptions are not found or merged by this change.
## 2026-12-06 — Billing webhooks that lose state now fail, so Stripe retries (risk-money audit M7, draft PR)
- **Defect.** Five platform webhook handlers caught every error, logged it and returned, so the route acked 200, the event claim stayed, and Stripe never redelivered. The five: `invoice.payment_failed`, `invoice.payment_succeeded`, `customer.subscription.paused`, `customer.subscription.resumed` and `invoice.paid`. A database blip meant no dunning started, a pause or resume never written, or a customer who had paid kept being treated as past due.
- **Fix.** Each handler rethrows after logging. `processWebhook` already releases the claim and fails the request. Best-effort side effects keep their own inner catch: referral, creator conversion, grandfather end, recognition, and the ledger dead-letter.
- **Retry safety.** `dunningService.handlePaymentFailed` is now idempotent per (invoice, attempt). It writes the event first, sends the email, then records the email on the event. A redelivery that finds the event neither emails again nor writes a second event; it only finishes the org update. The other handlers were already safe to re-run: their writes are idempotent sets or keyed rows.
- **Proved.** `tests/unit/webhookStateCriticalFailuresRetry.test.ts` lists all five handlers, plus the claim release and two non-failures. `tests/unit/dunningPaymentFailedOnce.realdb.test.ts` makes the org update fail once on a real DB; the redelivery sends no second email and writes one event, and the next attempt writes a new one. Mutations: removing one rethrow and removing the prior-event check each turn a test red. `webhook.test.ts`'s "routes invoice.payment_failed to dunning" asserted nothing and passed only because the handler swallowed a missing mock export; it now asserts the call.
- **Left, flagged.** `stripeConnectService.handleWebhookEvent` (the Connect endpoint) also has `invoice.payment_failed` / `invoice.paid` branches that swallow dunning errors. On that endpoint the invoice belongs to a connected account, whose customer ids never match an AcreOS org, so the branches do nothing for real Connect events. Removing them is a separate cleanup.
## 2026-12-06 — Opt-outs hold: email reads the lead's opt-out, START lifts only its own STOP (sends audit SND-1 / SND-2; branch `claude/opt-outs-hold-1796563203`, draft PR)
- **SND-1 (S1).** The counterparty email chokepoint (`emailService.sendEmail`, `purpose: 'counterparty'`) checked the suppression list and the platform owner opt-out, never the lead's own opt-out — and a STOP reply or an operator do-not-contact writes the LEAD. So operator compose, Pax `send_email` and workflow `send_email` mailed leads who had said stop. Now `server/services/leadEmailOptOut.ts` asks whether any of the org's leads at the address (soft-deleted included, case/whitespace-insensitive) has opted out; opted-out addresses are dropped, and a send with none left is refused (`recipient_rejected`) before anything leaves. A failed lookup refuses (fail closed, retryable). `transactional: true` (servicing an existing loan) is not outreach and is not refused. This reads opt-outs only — email consent stays separate from SMS consent (founder decision 2026-10-20).
- **SND-2 (S1).** One inbound START cleared do-not-contact on EVERY lead at the number and stamped each `sms_double_optin` — written consent, so cold-textable — including operator do-not-contacts and leads that never consented. Now START (a) leaves a lead that has not opted out alone; (b) does not lift an opt-out an inbound text did not make (records `tcpa_opt_in_not_applied`); (c) lifts a STOP-made opt-out and restores only the consent source already on record (none → `tcpaConsent` false). It writes no `consentSource`; the consent event is recorded as the new source `inbound_start`. The STOP reason prefixes are one constant (`INBOUND_TEXT_OPT_OUT_KINDS`) shared by the writer and the reader.
- **Proved.** `tests/unit/optOutsHold.realdb.test.ts` (real database, 4 tests). Mutations: disabling the email lookup turns 1 red; removing the "made by a text" check turns 2 red. Two existing tests pinned the old behaviour and were rewritten to the new truth, not deleted (`tcpaNaturalLanguageOptOut`, `consentGrantRowsPerChannel.realdb`); two email-lane tests about other guards now mock the lookup as "nobody opted out" (`tests/helpers/leadEmailOptOutNone.ts`, mirroring `ownerSuppressionAllowAll`). 140 related test files pass.
- **SND-3 (S1) — an operator's tick is not written consent.** The lead form's "how did they consent" dropdown (website / phone keypress / written) was stored as that source, and all three are in `WRITTEN_SMS_CONSENT_SOURCES`, so an operator's unevidenced tick licensed a prospecting text — what the 2026-10-20 decision forbids. Chosen fix (the founder asked the cloud lane to use its judgment; told Muse): a caller may now name only `admin_manual` (`CLIENT_GRANT_SOURCES` in `consentStamp.ts`). Naming any written method still GRANTS — the lead may be called — but is stored as `admin_manual`; the method the operator named is kept as `attestedMethod` on the consent event, and the event's source is now the row's (it used to map the request's word, so the row and its evidence could disagree). The form says so under the attestation. Texting needs consent AcreOS captured: today the lead's own opt-in reply (`sms_double_optin`). Covers the public API and Pax lead writes too (same stamp). No AcreOS-captured web form writes `website` today, so nothing real loses its written status. Five tests that pinned the old behaviour were rewritten to the new truth (a client-named `written` → `admin_manual`; the "source stays on re-grant" checks now start from `sms_double_optin`, which no client can name, so they stay falsifiable); one new real-DB case drives the PATCH. Five mutations, each red.
- **Left (SND-3).** Leads already stored with an operator-attested `written`/`website`/`phone_ivr` source are not rewritten — that is a data change to existing consent records and wants a founder look (it would stop texts to leads some operators did get written consent from). An evidence path (upload the signed form, or an AcreOS-hosted opt-in form recording the consent text and IP) is what would let a written source come back from a person.
- **CodeQL follow-up (high, polynomial regex).** `bareAddress` in `leadEmailOptOut.ts` read the address with `/<([^>]+)>/`, which is quadratic on a long run of `<` in a caller-supplied address (100,000 of them took 3.3 s, on the path every counterparty email takes). It is now a linear scan that takes the LAST bracketed part, so a display name holding brackets (`"Cy <x>" <cy@…>`) no longer hides the real address. A new case in `optOutsHold.realdb.test.ts` covers both the display name and the timing; restoring the regex turns it red.
## 2026-12-06 — Small money residue: auto top-up settings, credits shown as credits, per-intent subscription checkout key (risk-money audit M12 / M14 / M15, #1099; branch `claude/money-small-residue-*`, draft PR)
- **M12.** `POST /api/credits/auto-top-up` refuses a zero threshold, an amount under Stripe's 50¢ minimum, and an amount over the $500 per-action hard-stop (it accepted all three). `checkAutoTopUp` reads stored values with `??`, so a 0 saved before this change means zero, not the $25 default.
- **M14.** The founder's "credits to settle" item after a guarantee refund counts credits ("666 credits", at most $9.99 at the 1.5¢ pack price); it used to print the credit count as dollars ("$6.66"). The outcome field is renamed `balanceCredits`.
- **M15.** The subscription checkout's Stripe idempotency key covers the session's exact parameters plus a 10-second double-click window. Before, a promo, trial or terms change within 24h reused the key (Stripe refuses that, which surfaced as a 500), and a same-day re-subscribe was handed the old session.
- **Proved.** Three new test files, 15 cases; nine mutations, each red. `refundGuaranteeExecutor`'s `$25.00` assertion pinned the M14 defect and now asserts the credit count.
- **Units, settled (the earlier flag was wrong).** `credit_balance` is held in usage cents and 1 credit = 1¢ of usage (`shared/billing/credit-packs.ts`, founder decision 2026-10-08); the 1.5¢ is the PACK PRICE, not the unit. So `checkAutoTopUp` compares like with like: a threshold of 200 means below 200 credits = $2.00 of usage. Nothing about when customers are charged changes. Comment added at the comparison.
- **Credits shown as credits AND usage (founder asked for both; credit-selling products show the unit they sell).** After a $10 pack (666 credits) the dashboard showed only "$6.66", which read as money missing. `creditAmountText` (`credit-packs.ts`) renders "666 credits" beside "$6.66 of usage"; the usage dashboard, the low-balance banner and the cost-confirmation modal all use it. No toggle: one view that shows both is the convention and keeps the two from drifting. `creditAmountTextOnEverySurface.test.ts` reads every client file that loads `/api/credits/balance` and fails on one that divides a balance by 100 itself.
- **Two more M12 leftovers closed.** (1) `PATCH /api/organization` accepted `autoTopUpEnabled`, a zero threshold and any amount, under `settings_write`, beside the validated billing route; the keys are gone from its strict schema (`autoTopUpOnlyThroughBilling.realdb.test.ts`). (2) `GET /api/credits/auto-top-up` read the settings with `||`, showing a stored 0 as the default. Five mutations, each red.
- **Left.** Auto top-up has no screen: the API and card setup exist, nothing in the client calls them, so a customer can only turn it on through the API. Building that page (Stripe Elements card capture) is its own slice.## 2026-12-08 — FD1: a fresh staging walk org may adopt a registry-only vertical (founder decision 2026-12-07 #2; draft PR)
- **Decision.** `docs/company/founder-decisions-2026-12-07-bar.md` #2 (PR #1199): one narrow exception to the FD1 adoption guard, so the promised-bar walks (a) "on a fresh dedicated org" and (d) a stranger-style onboarding walk can run for the ten registry verticals. Real signups stay refused.
- **How "staging" is established.** New canonical `server/utils/deployEnvironment.ts`: `isStagingApp()` is true only when `FLY_APP_NAME === "acreos-staging"` exactly; `isProductionApp()` only for `"acreos"`. Unset, empty or any other name is neither (fail closed). The guard also checks `isProductionApp()` first. `reconciliation.ts` now uses the canonical `isProductionApp()` instead of its private copy. `clock.ts` still compares inline (module-load constant, left alone).
- **How "walk org" is established.** It reuses the path the staging journey driver already uses (`tests/journey/drivers/staging.ts`), with no new header or secret: (a) the request carries a valid `X-E2E-Auth-Token`, a secret set on acreos-staging only; (b) the signed-in user's `clerkUserId` starts with `e2e_persona_` AND equals what this request's own `__session=e2e-persona-<slug>` cookie resolves to (Clerk issues `user_…` ids, so a real signup can never match); (c) that user owns the org; (d) the org has not completed onboarding.
- **Where.** `evaluateBusinessTypeAdoptionForRequest` in `server/services/businessTypeMaturityGuard.ts` wraps the unchanged rule; all seven writers use it (provision, complete, persona, step, complete-step, progress, PATCH organization). In `routes-persona.ts` the derived-type re-check now skips explicit types: the gate at the top of the handler already decided those, and re-judging them would have silently undone the exception.
- **Trace.** Each exercised exception writes `logger.warn` and an `audit_events` row (`org.registry_only_staging_walk_adoption`), naming the org, type, previous type and route.
- **Proof.** `fd1StagingWalkException.test.ts` (13) and new route cases in `registryOnlyMaturityGuard.test.ts` (37 total). Mutations, each restored: predicate accepts production → 3 red; env check dropped → 5 red; walk-org condition dropped → 4 red; persona-prefix (b) dropped → 1 red (it first SURVIVED; a shared-test-identity case was added); owner (c), freshness (d), token (a) dropped → 1 red each; persona derived re-check restored → 1 red; `isStagingApp` widened to production → 1 red (the guard's own production check still held).
- **Constitution.** No FD1 entry exists in `shared/governance/constitution.ts` or any ratchet; nothing to update.
- **Not done.** No staging walk was run (out of scope). The next walk lane can now provision registry verticals on staging; a walk that calls `/complete` first and provisions afterwards will be refused, because a completed org is no longer "fresh".


## 2026-12-08 — A seller-financed note's schedule starts on its first payment date (LWALK-OBS-1; draft PR)
- **Defect (Land walk, note 71).** The note's first payment was 2026-12-19, but its schedule was anchored on the start date (2026-11-26) and put rows on 12-26, 01-26 and so on. Borrowers saw a due date a week after the one on their note. Both schedule builders had this bug: `createNote` (`noteRepo.calculateAmortizationSchedule`) and `POST /api/notes/:id/schedule/generate` (a second copy of the loop in `routes-finance.ts`).
- **Fix.** One rule now lives in `server/services/notes/scheduleAnchor.ts` (`scheduledDueDate`): when there is a valid `firstPaymentDate`, row 1 falls on it and each later row is one month after the previous. Without one, the old start + n months applies. The regenerate route now calls the shared builder rather than its own copy of the loop. Amounts are unchanged; only the dates move.
- **Proved.** `noteScheduleAnchor.test.ts` passes 12/12. It reproduces note 71 (every row on day 19) and pins the population: the builders that create rows, and the writers of `amortizationSchedule:`, each with a floor of more than 1000 server files. Mutations, each restored afterwards: restoring start-date cadence gave 3 failures; createNote dropping the first payment date gave 1; the route building its own rows again gave 2. The related suites (amortization, paranoia, ability-to-repay, create-note form) pass 71/71.
- **Maturity follows the anchor too (same PR, second commit).** `createNote` stored `maturityDate` as start + term. With a first payment later than one month after the start, that date fell before the final row. The portfolio projection (`routes-finance.ts`, which stops at maturity) dropped the last payment, and the forecaster flagged the second-to-last payment as the balloon.
  - Maturity is now `scheduledDueDate(anchor, termMonths)`, the last payment's due date. The regenerate route also rewrites it, so older notes are corrected when their schedule is regenerated.
  - `noteMaturityIsLastPayment.realdb.test.ts` runs the real `createNote` against a real database: an offset anchor gives 2028-06-19, which is the last row, and the one-month anchor is unchanged.
  - Mutations, each red: restoring start + term (the real-DB test plus a source pin), and the route dropping maturity (a source pin).
- **Left.** Notes created before this change keep their stored schedule and maturity until regenerated.


## 2026-12-08 — H-DEF-4's third surface: dashboard stats carry the acquired book, labelled (cloud lane; draft PR)
- **The defect.** The hybrid walk named three serviced-only money surfaces. Finance portfolio-summary and `/finance/delinquency` were cured earlier. The third, dashboard stats (`storage.getDashboardStats`), still read only the `notes` table.
- **Who saw it.** Its note figures reach customers through Pax: `get_dashboard_stats` (chat) and `get_dashboard_stats_view` (support). An org whose notes were bought, not originated, was told it had no active notes.
- **Cure.**
  - `byBook.sellerFinance` and `byBook.acquired` are added beside the unchanged top-level figures.
  - The acquired figures come from the same `summarizeAcquiredBook` the Finance cure uses, with delinquency derived live.
  - The two tool descriptions now name the books, and no longer promise a "pipeline value" these stats never contained.
- **Proof.** `dashboardStatsCarryAcquiredBook.realdb.test.ts` runs the real repository method and the real chat tool on a built DB.
  - A past-due acquired note is counted delinquent even though its stored columns say current.
  - Another org's note is a canary.
  - Falsified: with the cure reverted, 3 of 4 tests fail. Without the org filter, the canary leaks (totalNotes 4, not 2).
- **Owed.** The scorecard's staging re-proof of all three surfaces on a hybrid org.


## 2026-12-08 — Rent-roll import: lease dates are days, in order, and owe nothing before they start
- **Found by** the buy-and-hold journey rehearsal (PR #1221, leg `rent-roll-malformed`). It was the first walk to reach `POST /api/parcels/:id/rent-roll/import`.
- **Defect 1:** an impossible or non-date lease date (`2027-02-30`, `next year`) returned 500 naming nothing.
  - **Cure:** `leaseStart` / `leaseEnd` must be real `YYYY-MM-DD` days, checked through the canonical `isCalendarDate` (`shared/dates/calendar.ts`). A bad date now gets a 422 naming `units.N.leaseEnd`. A blank cell is absent, as `email` already was; before, `""` also reached the insert and 500'd.
- **Defect 2:** an explicit start after an explicit end was stored as an ACTIVE lease with a current-month charge.
  - **Cure:** now a 422 on `leaseEnd`.
  - Only an explicit pair is judged. A row with an end and no start defaults its start to today, and whether a seller's expired-term (holdover) row should import is a product call. It is left for the desk.
- **And:** a lease that starts in a later month no longer gets a current-month charge. The response counts these as `futureStartLeases`. The daily cycle generates the lease's charges from its own schedule when their months come.
- **Population:** the preview route parses the same schema, so it refuses the same rows. The test checks both routes.
- **Proof:** `tests/unit/rentRollImportDates.realdb.test.ts` runs through the real handlers on a real database. Every refusal writes nothing. The acceptances are read back row by row, and include a running-lease control that still gets its charge, so a guard that refused everything fails.
- **Interaction with #1221:** that PR's `rent-roll-malformed` leg pins both defects as found. Whichever of the two lands second must rewrite that pin to the 422 truth, not delete it.
- **For the desk (not changed here):** #1221 also observed that an imported lease starting today gets a full current-month charge due on the 1st. The canonical generator (`services/rental/rentChargeGenerator.ts`) refuses to generate partial periods: "proration is a lease term AcreOS does not hold, and inventing a convention would overcharge somebody". So the import contradicts the platform's own rule. Curing it changes what #1221's main import leg asserts, so it waits for a ruling.


## 2026-12-08 — AI eval is manual-only: no model spend on automatic CI (draft PR)
- **Why.** Tom found an unexpected OpenRouter charge. His direction: no model spend before there are customers. Since the eval key was set (2026-12-07 13:02Z), `eval.yml` ran 20 measured, billed runs on its own: every PR push touching the AI paths and every train branch, two models each, PR plus main baseline, up to ~$3.26 a run by the workflow's own bound.
- **Change.** `eval.yml` triggers on `workflow_dispatch` only. The harness, the secret and the regression logic are unchanged. Run it by hand on a branch before a Pax prompt, persona or model-route change lands.
- **Gate.** `tests/unit/modelSpendIsNeverAutomatic.test.ts` parses every workflow, finds each one whose jobs hand a model-provider secret to a step, and requires its triggers to be exactly `workflow_dispatch`. A comment naming the key is not a reference (realism-audit.yml has one, and is checked to stay out). Falsified: main's eval.yml, an added `schedule` trigger, and a new key-using workflow on `push` each go red.
- **Open with the desk (#1043):** whether staging or any desk seat holds the same key; whether any landing rule required a measured eval. Lifting the rule once there are customers is Tom's call.


## 2026-12-08 — The initiative and authority dedup tests pass on a second run the same day (test-only; draft PR)

**What was wrong.** `initiativeQueueDedup.realdb.test.ts` and `authorityQueueDedup.realdb.test.ts` passed on a fresh database and failed when re-run on the same database the same UTC day (measured: 4/4, then 3 of 4 red). The decisions-inbox throttle caps standard cards at 3 per PRODUCER per day in `operational_state` (`inbox_throttle.day.<producer>.<day>`). That cap is platform-wide, not per org, so the fresh orgs each test makes still share the counter. Run one spent the three raises; run two's "exactly one card" read as zero. This was a test defect, not a product bug: in production `runInitiativeCycle` runs only for the founder org.

**Fix.** `tests/helpers/isolateThrottleDay.ts` saves and clears one producer's day rows before the suite and puts them back after. The prefix comes from the service's own `DAY_KEY_PREFIX`. Both suites use it. `decisionsInboxThrottle.realdb.test.ts` already used unique producers and needed nothing.

**Proof.** On a fresh mirror, three back-to-back runs passed (4/4 each). With `isolate()` and `restore()` removed, run one passed and run two went red with the same three failures seen overnight.
**Next.** Nothing owed. Any new real-database test that raises cards under a FIXED producer name needs the same helper, or a unique producer.

## 2026-12-08 — DEFECT-0281 closed: a semantic census of empty-on-failure reads, 8 converted, and a parse gate (draft PR, branch `claude/empty-on-failure-census-*`)

- **The census.** `tests/helpers/emptyOnFailure.ts` uses the TypeScript compiler API, so comments are never read. It looks at every client read (fetch, apiRequest and similar calls, plus every queryFn) whose failure path yields a literal.
  - It reads five shapes: not-ok branch, not-ok ternary, catch handler, try/catch, and a fallback over an unchecked read.
  - On main it found **41 sites** across 1,013 files, 547 reads and 471 queryFns. Triage: **8 CONVERTED, 33 KEEP, 0 pending.**
  - Record: `docs/evidence/2026-12-08/empty-on-failure-census.md`.
- **What customers stop seeing on a failed read.**
  - "No comps data available for this parcel." An outer catch had swallowed the throw that the 2026-09-05 `nullOn404` conversion added.
  - "No templates yet. Save your first copy…" on mail compose.
  - "Push notifications are not configured" for any non-503 status.
  - Founder side: "Runway not yet modelable — no cash basis on the ledger." It appeared on an unparseable body and while the money summary was in error or loading.
  - Each of these now renders the failure: `QueryErrorState` with retry, the banner's `summaryState`, or a "couldn't check" toast.
- **`use-is-founder`, adjudicated.**
  - The rendered value stays fail-closed (KEEP).
  - The read is converted: a 404 is the only "no", and any other failure is a background query error. Before, a `false` was cached for the session.
- **Deleted.** The orphan `components/founder/DecisionQuality.tsx`. It had zero importers, and the route it read does not exist.
- **The gate.** `tests/unit/readFailureIsNeverAnAnswer.test.ts`:
  - a KEEP register keyed by file + function + shape, each row held to its exact count;
  - a population floor;
  - consumer-render checks for the conversions;
  - 20 red and 10 green canaries.
- **Falsified.** Every mutation went red: four re-plants, a new unlisted site, a site added beside a KEEP row, a stale row, two consumer removals, and each extractor broken.
  - The falsification itself found two walker blind spots, fixed before shipping: a bare `.catch(() => setX([]))`, and a not-ok branch inside a read's `.then` callback outside a queryFn.
- **The regex ratchet `empty-on-failure` is KEPT at 0.** It is an independent second reader.
- **Next (this track).** The residue named in the census, each a different predicate:
  - an initial-state empty left by a silent catch;
  - a fallback applied by a component over a hook's data, which this walker does not follow across functions.

## 2026-12-11 — creative_finance V5: the record-change tool (Close & Carry half of bar (c)) (draft PR, branch `claude/cf-pax-record-change-tool`)

- **Built.** One write tool in `server/ai/creativeFinanceTools.ts`, beside the two desk reads.
  - **`record_creative_finance_decision_change`** (`property_id`, all nine terms, `kind`, `choice`, `rationale`, optional `review_due_at`) records a CHANGE to the decision the terms desk recorded for one property: a NEW decision through the SAME kit the desk route records with (`recordUnderwrittenDecision` in `server/services/underwriting/verticalDecision.ts`) — no parallel write path, and the family module still writes nothing directly. The engine recomputes from the terms; the earlier decision stays on file exactly as frozen and is superseded as the latest, never edited.
  - **Every term is restated.** A change carries all nine terms exactly as the operator states them now; an unchanged term is repeated from the recorded decision (Pax reads it back first). A missing, non-numeric or fractional term is refused by name — none is carried forward silently or assumed.
  - **The rail.** In `APPROVAL_REQUIRED_TOOLS` (2026-12-11 entry in `server/services/approvalKernel.ts`): it executes only on the approval kernel's human-approved replay, in the approver's name, under the desk's own authority (`org_member:creative_finance_decide` — the same authority the desk route records under). The dispatch case refuses outright without the trusted approval. Not pause-safe; the receipt is the kernel's witnessed audit.
  - **Refusals before any write.** No signed-in person (a decision needs a decider), a property outside this account, a property with no recorded decision (a change amends a recorded call — the first decision is the desk's), a call the desk does not record, a thin rationale, a past review date. The engine's own refusal surfaces unchanged, and the kit computes before it writes, so a refused change writes nothing.
  - **No determination, as ever.** The tool records terms arithmetic and the operator's call; it never runs the Dodd-Frank screen or the ability-to-repay gate and never says whether a structure is permitted. The subject-to terms stay labelled the operator's unverified statement.
- **Registered everywhere the family's writes belong.**
  - `tools.ts`: definition, dispatch (ask-before case), and the underwriting and documents bundles. NOT pause-safe, and no support twin — writes never get one; `scripts/resolver-dispositions.json` pins it `write-pinned-absent`.
  - `approvalKernel.ts` (the tap), `pax-controls.ts` (waits-for-a-tap group), `appIntents/index.ts` (both bundles) and `intentScopes.ts` (finance door, `financial_write`); `shared/pax-capabilities.ts` row added and the inventory doc regenerated.
- **Proof.**
  - `paxCreativeFinanceRecordChange.test.ts` (no DB): the kit receives the desk-shaped call (authority, actor, nine numeric terms, nine origin-"user" statements with the desk's basis strings); every refusal leg fires before the kit is reached; the engine's refusal surfaces; the wiring pins (approval-required, never pause-safe, no twin, financial_write, bundles, resolver disposition).
  - `paxCreativeFinanceRecordChange.realdb.test.ts` records the starting decision through the REAL desk route, then pins: the round trip (the desk's read returns the changed values and the change's own figures); the earlier decision frozen on file (two decisions, the first untouched); the cross-org refusal both ways, writing nothing; nothing-to-change; no-decider.
- **Still PARTIAL (V5).** The record-change tool has not been exercised live. Next: a staging walk leg that records a decision at the desk, changes it through Pax (with the approval tap), and reads the changed values back.
