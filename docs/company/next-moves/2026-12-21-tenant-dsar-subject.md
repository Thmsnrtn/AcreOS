## 2026-12-21 — Tenants are a DSAR subject; erasure is refused while lease records exist (desk cure 3)

**What changed.** A rental tenant or applicant is now a third DSAR subject kind, beside account holders and leads. Until this change no export or erasure path could reach them: `tenants` sat in `DSAR_UNDECIDED_TABLES`. This was the Buy-and-Hold bar (f) gap the desk re-pass of 2026-12-20 named ("no tenant-subject DSAR/erasure path exists").

- **Registry** (`shared/privacy/dsarDomains.ts`): `DsarSubjectKind` gains `"tenant"`, with seven declared domains:
  - `tenant_profile` (anonymize);
  - `tenant_screenings`, `tenant_leases`, `tenant_rent_ledger`, `tenant_security_deposits`, `tenant_move_inspections`, `tenant_maintenance_requests` (all retain, each with a reason).
  - `tenants` leaves the undecided register.
- **Gate** (`dsarActionGate.ts`): a `{ kind: "tenant", organizationId, tenantId }` selector.
  - The tenant is resolved in the selector's org only, like leads. A non-uuid id is refused before the read.
  - Subject candidates now list tenants (cross-org, founder plane, ids and flags only), with `hasLease`.
- **Export** (`dsarExporters.ts`): one exporter per tenant domain. Every read is org-filtered.
- **Erasure** (`gdprService.ts` `eraseTenantSubject`). Every refusal happens before the first write, in this order:
  1. Legal hold. Only an `org_wide` hold covers a tenant. `"tenant"` joins `LEGAL_HOLD_RESOURCE_TYPES`, and there is no tenant-specific scope.
  2. Any lease, payment made, security deposit or move inspection → **`RETENTION_REQUIRED_LEASE_RECORDS`** (the S-1 pattern). Nothing is anonymized, not even part.
  3. Already erased → `SUBJECT_ALREADY_ERASED`.
  4. Otherwise anonymize the tenant row's identity and screening-summary columns (`TENANT_ERASURE_FIELDS`).

  What is erasable is therefore an applicant who never signed a lease. Their screening rows are retained, pointing at a row that names no one.
- **Routes and founder UI.** The selector union and the candidates response carry tenants. `DsarSubjectActions` lists them, badges a "tenant of record", warns before submit, and renders the lease refusal by name with "Export instead".

**A defect this found, which predates this change.** The lead candidate's `isBorrower` flag was a correlated `exists (select 1 from notes where notes.borrower_id = leads.id …)` in the SELECT list. Drizzle renders a single-table query's column references *unqualified* there, so it ran as `"borrower_id" = "id"`: `notes` compared with itself.

- **Effect:** the founder's borrower badge and S-1 pre-warning have never shown. The server-side S-1 refusal was unaffected: its query is qualified.
- **How it was found:** the new tenant flag, written the same way, came back false in the drill.
- **Fix:** both flags are now two plain queries, each pinned to the candidates' org ids.
- **Pinned by:** drill assertion 1, which is red on the old shape.
- **Scope of the hunt:** a grep of `server/` for the same shape found no other instance in a SELECT list. `moneyEvents.ts` uses one in a WHERE with an aliased inner table, which renders correctly.

**Proof.**
- `tenantDsarDrill.realdb.test.ts` (new, real Postgres, real routes) — 7 tests:
  - candidates in both orgs, with both flags;
  - the export holds every tenant domain, Org A rows only, no decoy;
  - the decoy cannot be reached through Org A's id;
  - a tenant of record is refused 422 with its counts, the row unchanged and audited;
  - an applicant is anonymized, the screening kept, and the retained list matches the registry;
  - a second erasure is refused `SUBJECT_ALREADY_ERASED`;
  - an org-wide hold refuses with 423.
- Tenant cases were added to `dsarErasureRegistryEquivalence` (registry ≡ what erasure does), `dsarActionGate` and `dsarSubjectActions`.
- Against main's product code: 16 red. With the change, the seven DSAR/tenancy files pass 122/122: both drills (the existing LQ-11 drill unchanged), the gate, registry equivalence, domain coverage, the founder UI and `orgScopedFetchCoverage`. `npm run check` exits 0.
- The tenancy lint (rule 3) flagged the cross-org tenants read in `listDsarSubjectCandidates`. It now goes through `unscopedForPlatformOps(reason)`, and the notes and lease reads are pinned to the candidates' org ids. `RULE3_BASELINE` is unchanged at 68.
- Mutations, each red:
  - M1: refusal off;
  - M2: deposits not counted;
  - M3: hold skipped;
  - M4: date of birth kept;
  - M5: lease flag off;
  - M6: borrower flag off;
  - M7: tenant read cross-org. This survived at first; drill 2b was added for it;
  - M8: lease export empty;
  - M9: client reason unmapped;
  - M10: registry profile retain.

**Open, for counsel or the founder, not built.**
1. *Applicant screening retention.* `tenant_screenings` is retained on erasure, with the reason recorded as "counsel to confirm the retention period". If counsel says applicant screenings must be deleted after N days, that is a sweep, not this path.
2. *Joint leases.* A co-tenant's export includes the whole lease's charges, which partly concern the other tenants.
3. The lease refusal is the conservative direction (nothing is erased). Widening it to allow erasure of a former tenant's identity after a retention period is the hard-stop direction and needs a ruling.

**CI fix (second commit).** Branch CI on `0c8f5d529` went red on three population gates that the new erasure code had entered. My local run of 7 files had not opened them:
- `deletedNotesLeaveTheBook` read `listDsarSubjectCandidates` as a notes read without `liveNote()`. It is EXEMPT, for the same reason as `borrowerNoteIds`: a soft-deleted note still holds the subject's data.
- `fcraPermissiblePurposeGate` found `gdprService.ts` as a second file naming the screening columns. It is registered as a clearer, with a new AST pin: every screening value `gdprService` writes is `null`. Mutated to `0`, the pin goes red. A third file still fails.
- `protectedTraitsNeverScore` found the two `dateOfBirth` lines (the erasure field list and the erasing SET). They are EXEMPT and pinned at exactly 2 lines. A third trait line goes red.
- No product code changed. All 3 files pass 107/107.

**Next.** Desk: audit, then the Buy-and-Hold (f) read-back. The desk spec's "drill first" leg on staging (a synthetic tenant in a dedicated org) is desk-side: this lane's drill is the real-database one above, run against main's product code first (16 red) and then the change. Cure 1 (B-1 register line) is its own PR.

## Bundle fix (head after `4f5251a1d`)

CI's Build leg was red on `4f5251a1d`: the founder bundle measured 2161 KB against its 2160 KB ceiling (job 156530976268). The ceiling stays where it is. The component paid its own way instead, with no change to what it shows or to any test id:

- The loan and lease retention refusals are one outcome kind with a `lease` flag, rendered by one Alert. They were two near-identical blocks.
- The borrower and tenant warnings, both before submit and in the confirm dialog, are one Alert each, keyed the same way.
- The three warning icons share one element. `borrower` and `tenantOfRecord` are optional on a candidate, so candidates that are neither carry no `false` fields.
- The tenant warning copy is shorter, and still says "tenant of record".

Measured with `node scripts/check-bundle-size.js --output founder` after a founder build: 2,212,085 bytes → 2,211,812 bytes, against a limit of 2,211,840 (2160 × 1024). That is **28 bytes under**. The founder budget is effectively full: the next founder-side change of any size will need its own trim, or a deliberate slimming slice. Main moved only by two ledger doc commits since this branch's base, so the measurement holds for the merge.

DSAR neighbours: 15 files, 192 tests, of which 171 passed and 21 skipped. The 21 skips are the two real-DB drills, which then passed 21/21 against the drill database. `dsarSubjectActions.test.tsx` passes 8/8.

`npm run check` on this tree: exit 0, read from a redirected file, not a pipe.
