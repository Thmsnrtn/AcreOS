## 2026-12-21 — A rental tenant is a DSAR subject: export of their own records, erasure that keeps the ledger

Cloud lane. This is Cure 3 for Buy-and-Hold (f). It follows Cure spec 2 in `claims-repass-buy-and-hold-f-2026-12-20.md`, with the founder's rulings 1–3 of 2026-12-21 (desk comment 7912382250, Tom directly) applied, as the desk confirmed in 7912894473:
1. Screening records are retained 2 years from the screening decision, and the period is configurable.
2. A joint-lease export covers only the requesting tenant's own data.
3. Erasure opens automatically once the window lapses.

**Before.** Tenants were listed in `DSAR_UNDECIDED_TABLES`. The founder DSAR routes accepted a user or a lead and nothing else, so a tenant's access request had no export and their erasure request had no path. The local drill recorded this on main: 422 on both routes, and no tenant among the candidates. Record: `docs/evidence/2026-12-21/tenant-dsar-drill.md`.

## What changed

**The registry (`shared/privacy/dsarDomains.ts`).**
- A third subject kind, `"tenant"`, and seven domains for it:
  - `tenant_profile`: anonymize.
  - `tenant_screenings`: delete once the window lapses.
  - `tenant_leases`, `tenant_rent_ledger`, `tenant_security_deposits` and `tenant_property_condition`: **retain**, each with its reason.
  - `co_tenant_data`: an exclusion (third-party data).
- `tenants` leaves the undecided list.

**One reader for the tenant's own rows (`server/services/privacy/tenantSubjectRecords.ts`).** Export and erasure both read through it, so what is exported and what is named as retained cannot drift apart.
- Each read is pinned to the organization.
- A payment counts as the tenant's when they are its payor. An unattributed payment counts only on a lease the tenant holds alone.
- On a joint lease, an unattributed payment may be the co-tenant's, so it is left out (ruling 2).

**The retention window (`shared/privacy/tenantScreeningRetention.ts`).**
- The default is 730 days. `organizations.settings.retentionPolicies.tenantScreenings.retentionDays` overrides it with any whole number from 1 to 36,500.
- `enabled: false` does **not** switch the hold off. It is a record-keeping floor, not an opt-in.
- **The window runs from the decision time.** That is the write that recorded the outcome (`updated_at`, written by the adverse-action route, the only writer of `outcome`). If no outcome is recorded, it is the attestation. There is no `decided_at` column yet.
- **A screening result on the tenant row is held too.** `POST /api/tenants` can write the screening columns on the tenant row (credit score, prior eviction, criminal record, income, criteria met) with only the org-level attestation, before any `tenant_screenings` row exists. The first version of this PR checked only the screening rows, so such a tenant's result would have been cleared inside the window. `tenantMirrorRetainedUntil` now holds the row from the later of `screening_completed_at` and the row's `updated_at`. Nothing writes `screening_completed_at`, so in practice it is `updated_at`. The refusal names it as `tenantRowScreeningHeld: true`. CI found the shape of this: shard 1 went red on the FCRA writer pin below.

**Gate and exporters.**
- `dsarActionGate.ts` resolves a tenant only inside the named org. The tenant's lease ids come from the tenant's OWN `lease_tenants` rows, so a co-tenant never widens the subject. `listDsarSubjectCandidates` returns `tenants` (ids and an erased flag only). That read is cross-org by design, the same founder-plane posture as the lead read beside it, and it goes through `unscopedForPlatformOps(reason)`. The first `npm run check` flagged it under the tenancy lint's rule 3. The fix routes it through the sanctioned hatch instead of adding a `RULE3_BASELINE` entry. Rule 3 stays at 68, and the hatch's exempted-by-id count stays at 18, because the read is by email.
- `dsarExporters.ts` has six tenant exporters. The rent-payment processor reference is dropped.

**Erasure (`gdprService.eraseTenantSubject`).** It runs these steps in order:
1. Check legal holds. `"tenant"` is a hold resource type now; only an org-wide hold covers it today.
2. Check whether the tenant is already erased.
3. Check the screening window. If any screening is still held, refuse the whole erasure with **`RETENTION_REQUIRED_SCREENING_RECORDS`**, naming `screeningIds`, `retentionDays` and `opensAt`.
4. Collect the ids that will be kept.
5. In one transaction, anonymize the tenant row and delete the lapsed screenings.

The report's `retainedRecords` names every kept id, per table. The rent ledger, leases, deposits, tickets and inspections are never written.

**Routes (`routes-privacy-dsar.ts`).** The selector schema accepts `{kind:"tenant", organizationId, tenantId}`. Export filename: `tenant-<org>-<id>`.

**Rulings 1 and 3 together.** The refusal names the date the window opens. On that date it stops applying, because the window is computed from the screening rows and the org's setting at request time; there is no flag to clear. Neither a job nor a person has to do anything.

## Proof

- **`tests/unit/tenantDsarDrill.realdb.test.ts`, 10 tests**, run against the real routes, services and Postgres:
  - candidates;
  - export completeness and own-data-only;
  - refusal inside the window;
  - the window running from the decision, not the opening;
  - a screening result on the tenant row with no screening row behind it, held and unchanged;
  - the configured length honoured;
  - lapsed erasure: anonymized, screening deleted, ledger kept and named by id;
  - already erased;
  - org-wide hold (423);
  - another org's tenant id (404).
- **`dsarErasureRegistryEquivalence.test.ts`.** The tenant subject's observed writes equal the registry's anonymize/delete domains, and `retained` equals its retain domains. Tenant refusals write nothing. The mock db gained `transaction` (same recorder) and `groupBy`.
- **`tenantScreeningRetention.test.ts`, 9 tests.** Three are for the tenant-row hold: nothing held without a value; `false` and `0` count as values; the window runs from the later of the two times.
- **`fcraPermissiblePurposeGate.test.ts`: the writer pin is rewritten, not deleted.** It said the screening columns are named by exactly one server file, `routes-rentals.ts`. Erasure now names them in `gdprService.ts`, which turned CI shard 1 red. Clearing a consumer-report field is not a consumer-report write, but only if clearing is all it does. So the pin now:
  - enumerates the two files, as a setter list and a clearer list;
  - takes the column population from the `tenants` schema itself, so a new screening column is covered with no edit here;
  - requires every assignment of those columns in a clearer to be `null`;
  - requires each column to be found at least once, so a scan that stops reading fails;
  - forbids a snake_case raw-SQL write, an `insert(tenants)`, and a spread into a tenants `set`.
- **Red on main.** 11 of 11 new drill and equivalence tests are red, and the retention file cannot load.
- **Mutations: 12 of 12 red.** The list is in the evidence record. **Then 7 of 7 red on the follow-up:**
  - erasure sets a screening value;
  - erasure stops clearing one column;
  - the tenant-row hold is switched off;
  - the hold reads `screening_completed_at` only;
  - the hold reads one field only;
  - a raw-SQL screening write;
  - truthiness in place of null checks, which would release a `false` or a `0`.
- **Neighbours.** The DSAR, privacy, legal-hold, retention and rental families, plus the org-deletion coverage and tenant-key pins: **51 files / 619 tests**.
- **Neighbours after the follow-up**, a wider net (every test naming gdprService, tenant screening, DSAR, routes-rentals, legal holds or retention): **88 files / 1,214 tests**.
- **CI shard 1 on `55a2666dc`** went red on `protectedTraitsNeverScore.test.ts`. Its population is every service module, and `gdprService.ts` now names `dateOfBirth` twice: once in the tenant erasure field list and once in the update that sets it to null. The erasure names the trait in order to delete it; nothing in the file decides on it. So the file joins the exemption register pinned to exactly 2 lines, with that reason. Falsified: a third line reading `tenant.dateOfBirth` turns the pin red (1 failed / 45). The gate file passes 46/46.
- **`npm run check`**: rc 0 on the follow-up. The first run flagged my new list export as internal-only (reachability 400 > 399); it is un-exported, and the baseline is untouched.

## Left open

- **The founder UI.** `DsarSubjectActions.tsx` has no tenant pick. The founder bundle has 28 B of headroom, so I did not touch it. The path is reachable through the API, which is what the drill drives. It needs a bundle slice first, or the desk's call.
- **The staging drill on a dedicated org.** This is the spec's verification leg, and it belongs to the desk.
- **A `decided_at` column on `tenant_screenings`.** It belongs in the next migration batch. Until then, `updated_at` stands in for the decision time on a decided screening; a later edit to a decided row would move its window later, never earlier.
- **`DELETE /api/tenants/:id`** (`server/routes-rentals.ts`) deletes the tenant row outright, with no window check and no hold check. It is outside the DSAR path. Whether it should refuse inside the window is for the desk, or for Tom: it is customer-data deletion.
- **No tenant-specific legal holds.** Only an org-wide hold reaches a tenant.
