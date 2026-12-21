## 2026-12-18 — S4 self-test first-run cures (tax simulation hook, buy-and-hold provisioned set)

**What shipped (draft PR, cloud lane):** the two failures from the nightly self-test's first run (run 50325369052, main 2bf79edd8, desk 7845363391). Both were the harness, not the product.

- **Tax `notice-simulated-send`.** The staging walk org now gets per-org `simulationMode`.
  - It comes from `POST /api/test/staging-walk/simulation-mode`, which sits behind the FD1 staging walk-org predicate (`isStagingWalkOrg`, now exported: one function, two callers). Every other caller gets a 404.
  - The hook only ever turns simulation ON, and every exercise lands in `audit_events`.
  - The zero-real-mail gate in the walk is unchanged and pinned.
- **Buy-and-hold `rent-received-workflow`.** The step now expects the fixture plus exactly the set named by the provisioning manifest (`onboardingData.provisionedWorkflowTemplates`, BH-2), not a count of 1.
  - I swept the other specs: no other assertion counts a provisioned surface.

**Proof:**
- `tests/unit/stagingWalkSimulationHook.test.ts`: 27 tests.
- Mutations 10/10 red. An 11th mutation stayed green; it exposed a redundant check, which I deleted.

**Where it stops:**
- Only the next nightly run on staging after deploy proves the hook end to end (FLY_APP_NAME and secret wiring).
- Observation for the desk: the provisioned rent-receipt workflow fires during the walk.
  - Its email is refused, because the counterparty lane is BYO-only and the walk org has no identity.
  - The recipients are `.test` addresses.
  - The walk does not yet assert that refusal; that could be a follow-up pin.

**Same session, also:** #1479 went red on composition only. Its new test mocked `financialAuthorityGate` wholesale, and main's decision-defaults graph now reads `AUTONOMOUS_SPEND_CEILING_CENTS` from it at load. I made the mock partial and confirmed it fails before the fix and passes after.
