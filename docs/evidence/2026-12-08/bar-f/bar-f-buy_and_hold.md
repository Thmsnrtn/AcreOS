# Bar (f) "Liability / paper pass": buy_and_hold (Buy-and-Hold)

**Ledger status:** OWED (`buy_and_hold(f)` in `docs/company/bar-ledger.json` on branch
`origin/docs/bar-ledger-136`, evidence pointer "promised-scorecard-2026-11.md §1", gap-sheet Step 0).
The buy-and-hold support-drill record carries one item forward for this pass: tenant-erasure versus
ledger retention, UNVERIFIED (`docs/evidence/2026-11-24/buy-hold-support-drills.md:14`).
**Method:** read-only code reading at `d9598ce54`. Nothing was run. Every TOOL or GAP verdict cites a
line I read. Edges are named, not adjudicated. *(to confirm with counsel)* marks uncertainty.

---

## 1. Regulated edges (named, not adjudicated)

| # | Edge | The regulated act, in plain words |
|---|---|---|
| B-E1 | Tenant screening | Getting or using consumer-report information on an applicant: permissible purpose, and the adverse-action notice on a denial (FCRA). Criminal-history criteria also carry fair-housing disparate-impact sensitivity *(to confirm with counsel)*. |
| B-E2 | Fair housing | Rental advertising and screening criteria must not state or apply a protected-class preference (federal FHA plus state and local classes). |
| B-E3 | Security deposits | Holding, accounting for, and returning deposits within state deadlines, with an itemised statement. |
| B-E4 | Rent collection and late fees | Taking tenant money, posting it, and charging late fees within state caps and grace periods. |
| B-E5 | Leases and required disclosures | Lease contents, state-required clauses, and the federal lead-based-paint disclosure for pre-1978 housing. |
| B-E6 | Notices, non-renewal, eviction, retaliation | State notice periods, and retaliation presumptions after protected tenant activity. |
| B-E7 | Tenant personal data | Holding sensitive applicant and tenant data (credit score, criminal record, eviction history, government-ID fragments); erasure versus retention. |
| B-E8 | Tenant communications | Email and SMS to tenants: consent, identity, and servicing versus marketing *(to confirm with counsel)*. |

## 2. Where AcreOS touches each edge, with a verdict

### B-E1: tenant screening. **TOOL** in code; GAP on paper

What makes the code a TOOL:
- AcreOS pulls no consumer report. There is no bureau provider in `server/`; a grep for SmartMove,
  TransUnion, Experian, Equifax and Checkr finds nothing. Screening results are entered by the
  operator (`server/services/pax/personas.ts:200-207`).
- Writes are gated:
  - Create needs the org-level annual FCRA attestation whenever a screening field or an
    approve/deny status is set (`server/routes-rentals.ts:645-669`). This was audit F-15-1.
  - A per-lookup purpose row is required (`:818-866`).
  - The attestation is recorded with IP and user agent (`:772-816`).
  - Pinned by `tests/unit/fcraPermissiblePurposeGate.test.ts`; register entry
    `shared/governance/statuteRegister.ts:541-559`.
- Adverse action is **recorded, not sent**. Delivery status is `"recorded"`, the sent-at field stays
  NULL (`routes-rentals.ts:907-912`), and the operator is told "AcreOS does not send adverse-action
  letters yet — print and deliver … manually" (`:928-932`). The landlord stays the user of the report
  and the sender of the notice.

**GAP B-G1 (medium, paper): the Terms and the risk matrix contradict the product.**
- ToS §8 forbids using "any AcreOS data as the basis for decisions regulated by the FCRA without
  AcreOS's prior written consent and appropriate FCRA certifications" (`docs/legal/terms-of-service.md:121`;
  served at `client/src/legal/terms-of-service.html:70`).
- The product ships an approve/deny screening record for exactly such decisions, with its own
  in-product attestation. Nothing says that the attestation is the "written consent" §8 requires.
- The state matrix says "FCRA … Out of scope … does not produce consumer reports"
  (`docs/legal/state-matrix-2026-06.md:33`). That is true of pulling reports, but silent on the
  screening record the product now keeps.

### B-E2: fair housing. **UNKNOWN** (no ad surface), latent GAP

- Buy-and-hold has no rental-advertising or listing surface. The client pages are `tenants.tsx`,
  `leases.tsx`, `rent-roll.tsx` and `rentals/underwrite-*.tsx`; none drafts a vacancy ad.
- The fair-housing text scanner `scanFairHousingText` (`server/services/landlordCompliance.ts:350`) has
  **zero production callers**. Grep confirms it, and so does the register note "BUILT, NOT WIRED"
  (`statuteRegister.ts:485-498`).
- So if Pax or an operator drafts vacancy copy, it is not scanned. The only wired fair-housing block
  covers autopilot **land** artifacts (`server/services/autopilot/packs/land/regulatoryProfile.ts:52,72`).
- Screening criteria such as `screeningHasCriminalRecord` and `screeningCriteriaMet`
  (`routes-rentals.ts:688-692`) are stored as structured outcomes. No criteria-policy check exists
  *(to confirm with counsel whether one is advisable)*.
- No GAP is filed, because AcreOS publishes no rental ad. Name the edge in the rider.

### B-E3: security deposits. **TOOL**

- AcreOS never holds a deposit:
  - UI: "AcreOS never holds a deposit; you refund it on your own rails"
    (`client/src/pages/rent-roll.tsx:1600-1601`).
  - The deposit clock writes dates and text only and moves no money
    (`server/services/rental/depositClock.ts:1-25`).
- One deadline registry; the dead duplicate was retired by founder ruling 2026-08-14
  (`tests/unit/depositRegistriesAgree.test.ts:1-30`).
- An unknown jurisdiction shows its reason instead of a 30-day default (`depositClock.ts:20-23`).
- Each deadline is labelled "Preliminary, not attorney-reviewed" (`rent-roll.tsx:1720`).

**GAP B-G4 (low, latent):** the itemised disposition-letter builder ends only with "Prepared from the
lease ledger … Template …" (`server/services/rental/depositDisposition.ts:201`). It has no
not-legal-advice or attorney-review line. It is served at
`POST /api/leases/:id/security-deposit/disposition-letter` (`server/routes-rent-ledger.ts:1974`), but
the client says generation "isn't available yet" (`rent-roll.tsx:1741-1745`). So this is API-only for
now.

### B-E4: rent collection and late fees. **TOOL**

- Card rent is a direct charge on the **landlord's own Stripe Standard account**:
  - `prepareCustomerMoneyCall` (`server/services/customerMoneyRouting.ts:339`), called at
    `server/routes-rent-ledger.ts:1402`.
  - It refuses with no platform fallback, takes no fee, and AcreOS is never merchant of record
    (`server/services/rental/rentCollection.ts:13-18`).
  - Ratchets: `moneyCustodyHardStop.test.ts`, `customerMoneyRouting.test.ts`, `rentCollection.test.ts`;
    constitution `hard-stop.no-platform-money-custody` (`shared/governance/constitution.ts:231`).
- Late fees are proposed from rules shown as "Preliminary — not attorney-reviewed. Confirm the cap …
  with counsel" (`rent-roll.tsx:700-701`, `:1896`). The TX cap is in the register
  (`statuteRegister.ts:410`).

### B-E5: leases and required disclosures

**Lead paint: TOOL.** Lease create, executing PATCH and renew all refuse without
`leadPaintDisclosureConfirmed` (`routes-rentals.ts:205-240`, `:1024`, `:1121`). Register residual:
rent-roll import inserts active leases with no lead-paint check (`statuteRegister.ts:503-520`).

**GAP B-G2 (medium, latent):**
- `buildLeasePacket` renders a document titled "# Residential Lease Agreement"
  (`server/services/rental/leaseSigningPacket.ts:206`). It is a bare terms sheet: premises, term, rent,
  deposits, liability, addenda, notes.
- It carries no not-legal-advice or attorney-review legend and no state-required-clauses caveat. The
  only footer is "assembled from the lease record only" (`:269`).
- The packet is signed by tenants, who are consumers, on AcreOS's native ceremony.
- `createLeaseSignaturePacket` / `buildLeasePacket` have **zero production importers**: only tests and
  the register reference them. So this is latent today and goes live the day it is wired.
- Contrast: the deal-document path carries `DISCLAIMER_DOCUMENT_TEMPLATE`
  (`server/services/legalDisclaimers.ts:48-52`).

### B-E6: notices, non-renewal, eviction, retaliation. **TOOL by absence**

- AcreOS drafts no legal notices. Pax is told to "point them to their attorney and the state statute
  rather than improvising a form" (`personas.ts:206-210`); eviction-notice generation is deferred
  (`personas.ts:138-140`).
- The notice and retaliation math in `landlordCompliance.ts` is "BUILT, NOT WIRED"
  (`statuteRegister.ts:470-483`). The lease-expiring workflow only creates a task and an in-app
  notification (`server/services/workflow-engine.ts:777-801`).

### B-E7: tenant personal data. **GAP B-G3 (medium, paper)**, plus an open verification

- The DPA lists data subjects as leads, borrowers and team members only
  (`docs/legal/data-processing-agreement.md:54-57`). It does not name tenants or applicants, although
  the product stores applicant credit score, criminal-record and eviction flags, income, date of birth
  and government-ID last 4 (`routes-rentals.ts:676-692`).
- Tenant erasure versus retention is still UNVERIFIED
  (`docs/evidence/2026-11-24/buy-hold-support-drills.md:14`).

### B-E8: tenant communications. **TOOL**

- The rent receipt workflow emails the tenant (`workflow-engine.ts:1234-1258`) through
  `purpose: "counterparty"`, which needs the org's own identity (`workflow-engine.ts:2594-2658`;
  `server/services/emailService.ts:943`).
- No rental code sends SMS. A grep of the rental routes and services for `sendEmail`, `sendOrgSMS` and
  `commsRouter` finds nothing.

**Low note:** the Pax rental persona states FCRA penalty figures as fact ("$100-1,000 per violation
plus attorney fees", `personas.ts:163`). It is a legal assertion Pax may repeat. Suggest phrasing it as
"statutory damages can apply; ask counsel".

## 3. Terms needs

| Edge | What the Terms / in-product text must say | Status |
|---|---|---|
| B-E1 | AcreOS is not a consumer reporting agency and does not furnish reports. Screening data is the landlord's own entry. The landlord is the FCRA user, owns the permissible purpose and delivers adverse-action notices. | **In-product: MET** (`tenants.tsx:127-129`; adverse-action message `routes-rentals.ts:928-932`). **ToS: FOUNDER ITEM.** Reconcile §8 (`terms-of-service.md:121`) with the screening feature, and add "not a consumer reporting agency" to the §2 role list (`:24`). |
| B-E2 | Fair-housing compliance in advertising and screening is the landlord's. | **MET (general):** ToS §8 Fair Housing and anti-discrimination bans (`terms-of-service.md:120,122`). **Rider wording: FOUNDER ITEM.** |
| B-E3/E4 | AcreOS never holds deposits or rent. Collection runs on the landlord's own processor account. Deadlines and caps shown are preliminary. | **In-product: MET** (`rent-roll.tsx:700-701,1600-1601,1720`). **ToS: FOUNDER ITEM.** §2 names only "seller-finance note servicing" and "primarily land investors" (`terms-of-service.md:22`). Nothing covers landlords, rent or deposits. |
| B-E5 | Lease documents are the landlord's. Any AcreOS-assembled lease is a template for attorney review. | **FOUNDER ITEM** (rider). **Code cure:** add the legend to the lease packet before it is wired (B-G2). |
| B-E5/E7 | E-sign legal effect for tenant signatures. | **FOUNDER ITEM:** ToS §17 claim (`terms-of-service.md:224`). See summary X-G1. |
| B-E6 | AcreOS does not prepare notices or eviction filings. | **FOUNDER ITEM** (rider sentence). The code is TOOL. |
| B-E7 | The landlord is controller of tenant and applicant data, and the DPA covers that category. | **FOUNDER ITEM:** DPA §2.4 (`data-processing-agreement.md:54-57`). |
| all | Counsel review of ToS v1.0. | **FOUNDER ITEM** (`terms-of-service.md:252`). |

## 4. Overall verdict

**Not PROVEN.** The money and send rails are genuinely TOOL. What is missing:
1. A Buy-and-Hold Terms rider: not a CRA or property manager, landlord owns FCRA, fair-housing,
   deposit, notice and lease duties.
2. Reconcile ToS §8 FCRA with the screening feature, and rewrite §17.
3. Add tenants and applicants to the DPA.
4. Two small code cures before wiring: the lease-packet legend (B-G2) and the disposition-letter legend
   (B-G4).
5. Close the open tenant-erasure verification.
