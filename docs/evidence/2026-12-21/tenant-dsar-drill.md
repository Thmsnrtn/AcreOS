# Tenant DSAR drill: Cure 3, Buy-and-Hold (f), 2026-12-21

**Scope.** Cure spec 2 in `claims-repass-buy-and-hold-f-2026-12-20.md`, with founder rulings 1–3 of 2026-12-21 (desk comment 7912382250) applied:
1. Screening records are retained 2 years from the screening decision, and the period is configurable.
2. A joint-lease export covers only the requesting tenant's own data.
3. Erasure opens automatically once the retention window lapses.

**Where this ran.** Locally, against a real Postgres (`ACREOS_REAL_DATABASE_URL`, the dsarDrill family's harness). It drove the real founder DSAR routes (`registerPrivacyDsarRoutes`) over the real services. Auth, org resolution and the logger are the only mocks. All rows are synthetic and tag-scoped, and the cleanup throws if anything is left behind.

**Not done.** The spec asks for a staging drill on a dedicated org. That is the desk's leg and it has not been run. This record is the local drill only.

## Before (origin/main 45591f765)

**From the code:**
- `tenants` was listed in `DSAR_UNDECIDED_TABLES` in `shared/privacy/dsarDomains.ts`. No DSAR domain named a tenant.
- `DsarSubjectKind` was `"user" | "lead"`.
- The founder routes' `subjectSelectorSchema` accepted only `user` and `lead`.

**Measured:** the drill test below, copied onto a clean main worktree and run there:
- **Candidates.** `GET /api/founder/dsar/:id/subject-candidates` returns no `tenants` key. A tenant's own email finds nothing that can be acted on.
- **Export.** `POST /api/founder/dsar/:id/generate-export` with `{kind:"tenant", …}` returns **422** (selector validation). There is no export.
- **Erasure.** `POST /api/founder/dsar/:id/execute-erasure` with `{kind:"tenant", …}` returns **422** (selector validation). There is no erasure path, and so no retention refusal either.
- **Result: 11 of 11 drill and equivalence tests red. The retention unit file cannot load**, because the module does not exist on main.

So a tenant's access request had no export, and their erasure request had no path at all. That is the third of the spec's three possible answers.

## After (this branch)

Fixture:
- **Org T.**
  - A joint lease L1 (tenant TA and co-tenant TB) and a lease L2 that TA holds alone.
  - Charges on both leases.
  - Payments on L1 by TA (carrying a processor reference), by TB, and one with no payor. One payment with no payor on L2.
  - TA's deposit, maintenance ticket and move-in inspection.
  - TA's screening, denied three years ago.
  - Applicant TS, whose screening was opened today.
  - Applicant TS2, whose screening was opened three years ago but denied thirty days ago.
- **Org D.** A decoy tenant with TA's email.
- **Org H.** A tenant under an org-wide legal hold.

| # | Request | Observed |
|---|---|---|
| 1 | Candidates for TA's email | Two tenants: `orgT:TA` and `orgD:TD`. Each is ids plus an `erased` flag; the email is not echoed. |
| 2 | Export TA (ruling 2) | Six domains: profile, screenings, leases, rent ledger, deposits, property condition.<br>Leases are TA's own `lease_tenants` rows plus both leases.<br>Payments are TA's own payment plus the unattributed one on the lease TA holds alone.<br>**Left out:** TB's payment, the unattributed payment on the joint lease (it may be TB's), TB's `lease_tenants` row, TB's name and email, the decoy, and the processor reference (`stripePaymentIntentId`).<br>`co_tenant_data` is listed under exclusions. |
| 3 | Erase TS (screening opened today) | **422 `RETENTION_REQUIRED_SCREENING_RECORDS`**, naming `screeningIds: [scrS]`, `retentionDays: 730`, and `opensAt` ≈ today + 730 days. The tenant row and the screening are unchanged. |
| 3b | Erase TS2 (opened 3 years ago, decided 30 days ago) | **422**: still held. `opensAt` ≈ decision + 730 days. The window runs from the decision, not from when the screening was opened. |
| 4 | Org T set to 5000 days, then erase TA | **422**: TA's three-year-old screening is held again, with `retentionDays: 5000`. The setting is reset afterwards. |
| 5 | Erase TA (default window, lapsed) | **200.** TA's identity is anonymized (`deleted-tenant-<id>@gdpr-deleted.invalid`, `[Deleted] [Tenant]`; phone, date of birth, government-ID last 4, notes, screening summary and SMS consent cleared). The lapsed screening is **deleted**.<br>`retainedRecords` names every kept id: `lease_tenants`, `rental_leases`, `rent_charges`, `rent_payments` (TA's 2), `security_deposits`, `maintenance_tickets` and `move_inspections`.<br>Those rows still exist. TB, the decoy and TS's screening are untouched. |
| 6 | Erase TA again | **422 `SUBJECT_ALREADY_ERASED`**. Nothing changes. |
| 7 | Erase TH (org-wide legal hold) | **423**, naming the hold id. Nothing changes. |
| 8 | Erase TD's id under org T | **404**. The decoy is untouched. |

**Result: 9 of 9 drill tests green.** The registry-equivalence pin is also green, with a tenant case and a tenant-refusal case added: it observes that erasure writes only the `tenants` table (anonymize) and the `tenant_screenings` table (delete), and that the `retained` list equals the registry's retain domains.

## Falsification

Each of these 12 mutations was applied to the governed code and turned at least one test red:
- co-tenant payments exported;
- unattributed joint-lease payments exported;
- the processor key exported;
- the screening window not enforced;
- the configured days ignored;
- lapsed screenings not deleted;
- the legal hold not checked;
- already-erased not refused;
- the tenant lookup not scoped to the org;
- the candidates list leaving out tenants;
- the decision time read from the attestation;
- the ledger deleted at erasure.

The script is `c3-mut.py` in the session scratchpad. Its output is quoted in the PR.

## What this does not cover

- **The founder UI.** `DsarSubjectActions.tsx` does not yet offer a tenant pick. The founder bundle has 28 bytes of headroom, so the server path is reachable over the API only, until a bundle slice frees room.
- **`DELETE /api/tenants/:id`** (`server/routes-rentals.ts`) deletes the tenant row outright. It checks neither the screening window nor a legal hold. It is outside the DSAR path and is flagged to the desk, not changed here.
- **Tenant-specific legal holds.** `"tenant"` is now a hold resource type, but only an `org_wide` hold covers a tenant. No hold UI scopes to one tenant yet.
