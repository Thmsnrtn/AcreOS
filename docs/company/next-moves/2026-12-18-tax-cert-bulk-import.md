## 2026-12-18 — Tax T-2: bulk certificate import (CSV)

**What landed in this PR.** An operator with a list of certificates can import them in one step from the redemption clock ("Import certificates", next to "Add certificate"):

- `POST /api/tax-certificates/import/preview` judges every row and writes nothing.
- `POST /api/tax-certificates/import` is all-or-nothing. It writes in one transaction, and the cert.acquired announcements go out only after commit.

Every row is decided by the same rule as the single create. `server/services/tax/createTaxCertificate.ts` holds `decideTaxCertificate`, the three-way redemption-deadline decision of 2026-10-28. Duplicates are checked on (state, county, APN, sale date), both within the file and against the org's own certificates.

**Narrower than the single create, on purpose.**
- An import row carries no owner mailing address and no listing or property link. Those columns are refused by name, because the row schema is `.strict()`.
- That kept the purpose-ledger census at its baseline. The import routes never touch owner contact data, so they are not candidates.
- Owner address can be added on the certificate after import, through the single edit path, which is already in the census debt register.

**Left alone (noticed):**
- The won-bid handoff (`routes-tax-researcher.ts`, `buildCertificateFromWonLot`) has its own deadline logic and differs on no-redemption states.
- The single create still validates `saleDate` as any non-empty string. The import requires YYYY-MM-DD and a real calendar day.
- County matching is exact and case-sensitive, matching the unique index.

**Next.** The onboarding/tax copy may now say bulk import exists. Register that line in `scripts/audit-public-claims.ts` only after this lands.
