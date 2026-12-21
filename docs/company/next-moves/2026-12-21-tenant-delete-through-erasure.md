## 2026-12-21 — DELETE /api/tenants/:id erases through the Cure 3 machinery (founder ruling 14): one deletion door, no bypass

Cloud lane. Founder ruling 14 came via desk comment 7920873362 on #1043 ("14 and 15 address as recommended").

**Built on #1593** (Cure 3 tenant DSAR), which landed as `1aaea7765` while this was in flight. The branch merges that main. The only conflicts were in #1593's own two files, identical on main and at #1593's head `5b569d92a`, and they resolved to this branch's side. The PR targets `main`, and its diff is only this change.

**The defect.** `DELETE /api/tenants/:id` called `storage.deleteTenant`, a raw `db.delete(tenants)`. The FK cascade took the tenant's `tenant_screenings` with it, inside the FCRA retention window that Cure 3 exists to honour. It read no legal hold, wrote no audit row and named nothing it kept. That made it a second deletion door, beside the erasure path #1593 built, and the one without any checks.

## What changed

- **`server/routes-rentals.ts`.** `DELETE /api/tenants/:id` now runs the same erasure as a tenant DSAR.
  - It resolves the subject with `ownTenantErasureSubject(orgId, id)`. That resolver is org-scoped, so a tenant from another org gets 404 and is not touched.
  - It then calls `eraseTenant(subject)`, which wraps `eraseTenantSubject`, the function behind the DSAR route.
  - **Inside the screening window:** it refuses 422 with the erasure path's own `DsarErasureRefusedError` reason (`RETENTION_REQUIRED_SCREENING_RECORDS`) and details (retention days, the date erasure opens). Nothing is written. The message is fixed customer copy from `TENANT_ERASURE_REFUSAL_COPY`, keyed by the reason union, so a new reason does not compile until it has copy. It never relays the thrown message, which is the DSAR operator's wording and names "the export".
  - **Under a legal hold:** it refuses 423 through `Errors.legalHoldActive`. The customer sees the fixed hold copy, and the hold's case reference goes in `legalHoldRefusalDetails`. This is a customer route, so the internal error message never reaches the response (`legalHoldAnswersByClass` checks this, and `routes-rentals.ts` is now in its `KNOWN` list with a ruling-14 note).
  - **Past retention with no hold:** it erases. The tenant row is anonymized and screenings are deleted. Lease, lease link, charges and payments are kept as books and records, and the response names them (`report` and `retained`).
  - **Already erased:** a second delete refuses with `SUBJECT_ALREADY_ERASED`.
  - **Audit:** every outcome writes one `tenant.erasure` row (`erased`, `refused_legal_hold`, or the refusal reason).
- **`server/services/privacy/dsarActionGate.ts`.** There are now two producers of `DsarSubject`:
  - `gateDsarAction`, for an outside requester;
  - the new `ownTenantErasureSubject`, for an org acting on its own tenant record. The org itself is the authority, so no outside identity needs verifying. It returns the same subject shape, so both doors meet in one erasure function.
  - The tenant lookup is split into a lead-free `resolveTenantSubject`, which reads only `tenants` and `lease_tenants`, org-scoped. `resolveSubject` calls it for the tenant kind, so behaviour is unchanged for the DSAR route.
- **`server/services/gdprService.ts`.** New `eraseTenant(subject)` returns `{ report, retained }`. `eraseDsarSubject`'s tenant branch now calls it, so one function decides tenant erasure.
  - **Why the split:** `purposeLedgerCensus` flagged the rentals route as person-adjacent when it went through `resolveSubject`/`eraseDsarSubject`, because both also read leads. The census DEBT baseline may only shrink. The lead-free entry points keep the route's real reach (tenants only) and leave DEBT unchanged.
- **`server/storage/sampleSeedRepo.ts`.** `deleteTenant` is renamed `deleteSampleTenant`, and its predicate now also requires `sourceChannel = 'sample_data'`.
  - Its one caller is the onboarding sample seeder's teardown, removing the demo rows it inserted. A real tenant can no longer be reached through it.
  - `sampleSeeder.ts` and its test mock are updated to match.
- **`server/utils/auditLog.ts`.** `AuditActions.TENANT_ERASURE = "tenant.erasure"` and the `"tenant"` target type.
- **`tests/unit/monolithSplitPopulation.snapshot.json`.** Regenerated for the rename (`UPDATE_MONOLITH_SNAPSHOT=1`). The only change is deleteTenant → deleteSampleTenant.

## Proof

**New `tests/unit/tenantDeleteGoesThroughErasure.realdb.test.ts` (7 tests).** It runs against the real `registerRentalRoutes` on the real-DB drill:

| Case | Expected |
|---|---|
| Inside the screening window | 422 `RETENTION_REQUIRED_SCREENING_RECORDS`, nothing written, audit names the reason |
| Screening result on the tenant row | 422, `tenantRowScreeningHeld` |
| Legal hold | 423, fixed hold copy, caseRef in details, audit `refused_legal_hold` |
| Another org's tenant | 404, untouched |
| Past retention | 200: row anonymized, screening gone, lease/link/charge/payment kept and named, audit `erased` |
| No screening at all | erased, not hard-deleted |
| Second delete | 422 `SUBJECT_ALREADY_ERASED` |

**New `tests/unit/noRawTenantDelete.test.ts` (11 tests): the pin that no raw tenant delete is left.**

- **Population:** every `.ts/.tsx/.mjs/.js` file under `server/`, `shared/` and `scripts/`, with comments stripped.
- **Shapes:**
  - `.delete(tenants)`;
  - raw SQL `DELETE FROM tenants` (quoted or not);
  - an aliased import `tenants as X`, which would let a delete slip past the first shape.
- **Allowed:** one hit only, the sample-seed teardown. Its statement must carry the `sourceChannel` `"sample_data"` marker; drop the marker and the allowance goes red.
- **Route:** the handler must call `ownTenantErasureSubject(` and `eraseTenant(`, and must not call `.delete(` after the registration.
- **Canaries:** one per shape, plus a lookalike table name and a commented-out delete, so a silently dead matcher reads red.

**Mutations: 8 of 8 red.** Each one was restored, and `cmp` confirmed the restore.

| # | Mutation | Result |
|---|---|---|
| M1 | main's route (raw `storage.deleteTenant`) | 9 failed |
| M2 | sample-teardown marker dropped | 1 failed |
| M3 | a new raw SQL tenant delete in `gdprService` | 1 failed |
| M4 | retention refusal unmapped in the route (final code) | 3 failed |
| M5 | `resolveTenantSubject` drops the org predicate (final code) | 2 failed |
| M6 | erase, then raw delete anyway | 5 failed |
| M7 | hold refusal answers with the internal error message | 2 failed |
| M8 | retention/erased refusal answers with the thrown message | 3 failed |

**Neighbours:** every test that names `routes-rentals`, `routes-privacy-dsar`, `dsarActionGate`, `sampleSeed`, `auditLog`, `gdprService` or `legalHold`, plus `monolithSplitPreservesPopulation`, `purposeLedgerCensus` and the two new files. Before the merge of main: 91 files and 1,442 tests, all passing, rc 0. On the composed tree after the merge: 88 files and 1,398 tests, all passing, rc 0 (main's landings removed some referencing tests). `npm run check` passed with rc 0 on both trees, with rc captured to a file.

`server/routes-privacy-dsar.ts` is byte-identical to its base. The DSAR route did not change.

## Notes for the desk

- **The anonymized row stays in the tenant list.** An erased tenant appears as "[Deleted] [Tenant]", the same as a DSAR erasure today. That is the anonymize-and-retain shape Cure 3 chose. Hiding erased rows from the list is a UI follow-up and is not built here.
- **CI caught what my local gates did not.** The first head relayed `err.message` on the 422. `caughtErrorTextIsNotTheMessage` (vitest, so not part of `npm run check`, and outside my neighbour selection) failed on shard 1: a new site handing a caught error's text to the client. The DSAR route's identical line is existing baseline debt and stays. The fix is the fixed copy above, pinned in the realdb test (exact message, no "export", `opensAt` in details). Mutation M8, putting `err.message` back, gives 3 red: the census gate and two realdb cases.
- **Out of scope:** org deletion still cascades tenants as part of deleting the whole org. That is the account-closure path, a founder hard-stop, not a per-tenant door. The pin scans for direct tenant deletes, not FK cascades from `organizations`.
- **The sample seeder:** its teardown is the one remaining delete, limited to rows it seeded and checked by the marker.

## Where it stands

- Draft against `main`. Needs the desk's undraft and audit.
- I do not audit my own PR.
