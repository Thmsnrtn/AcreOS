# Bar (f) "Liability / paper pass": cross-vertical summary (wholesale, buy-and-hold, land)

> **Status on the branch that adds this record (2026-12-08).** These four files are a read-only
> code reading at `d9598ce54`, not a re-score; the desk grades (f). The same change cures four code
> gaps on current main and drives each with a test (`tests/unit/acreosDocumentsCarryLegend.test.ts`):
> **L-G1** (the land-contract generator refuses wherever the disclosure registry names a
> contract-for-deed requirement), **W-G4** (both template writers, single and package, add the
> standing document legend to system-template documents; the plain-text generator does too), and
> **B-G2** (the lease packet ends with the legend); **W-G2** is cured too (the blast warning now says
> when a state's rule is preliminary; `blastComplianceAck.test.tsx`). Everything ranked as founder-first (W-G1, X-G1,
> B-G1, B-G3) and every founder item below is unchanged and waits on Tom. Line numbers are as read at
> `d9598ce54` and may have moved.


**Scope:** the three launch verticals whose (f) is OWED in `docs/company/bar-ledger.json`
(now on main; transcription through Entry 47): `residential_wholesaler`,
`buy_and_hold`, `land_flipper`.
**Method:** read-only code reading of the repository at `d9598ce54`. Nothing was run.
**Per-vertical files:**
- `docs/evidence/2026-12-08/bar-f/bar-f-residential_wholesaler.md`
- `docs/evidence/2026-12-08/bar-f/bar-f-buy_and_hold.md`
- `docs/evidence/2026-12-08/bar-f/bar-f-land_flipper.md`

**Precedent, and what is not in the repo.**
- `note_investor(f)` is BUILT-UNPROVEN and `tax_lien_deed(f)` is PROVEN, citing the scorecard's §1 and
  §9 records. The scorecard, gap sheets and `paper-cures-<vertical>-2026-11.md` live COO-side; none is
  in `docs/`.
- In-repo, the PROVEN (f) items left two traces:
  - copy-cure commits: `c701acfcb` fix-and-flip, `7ae4266cf` subdivider, `437751485` / `b3a0cae1f`
    creative finance;
  - "rider placement", which the subdivider commit says was "NOT landed (founder/paper)".
- The in-repo ToS v1.0 (`docs/legal/terms-of-service.md`, served `client/src/legal/terms-of-service.html`)
  has **no vertical rider**: a grep for "rider" finds nothing.
- The ToS's own footer says "Not yet reviewed by outside counsel" (`terms-of-service.md:252`).

**What is solidly TOOL across all three** (cited in the per-vertical files):
- no platform money custody: `customerMoneyRouting.ts:339`, rent at `routes-rent-ledger.ts:1402`;
- BYO email and SMS identity: `emailService.ts:943`, `smsService.ts:406`;
- no cold text without written consent: `tcpaCompliance.ts:662`;
- the physical-mail lane under the org's verified identity: `mailLane.ts:415-484`;
- manual-only listing posting;
- FCRA screening that AcreOS records but never pulls: `routes-rentals.ts:645-669`, `:818-932`;
- EMD and double close as records only;
- the assignment state-rule gate population: `offerCompliance.ts:144-148` plus three ratchets.

---

## GAP list, ranked by severity

| Rank | ID | Vertical | Severity | Defect | Where |
|---|---|---|---|---|---|
| 1 | W-G1 | Wholesale | **HIGH** | AcreOS speaks unreviewed affirmative legal conclusions ("permits assignment-for-fee without licensing") for 8 states, and the gate silently clears them: status `unrestricted` → no warning, no acknowledgement. The rules page shows them green "Unrestricted". The TX row's own summary names a marketing-disclosure duty but is `unrestricted`. The no-rule fallback text names states that "aggressively prosecute UPL" with statute cites, also unreviewed. | `scripts/migrate.mjs:1260-1303` (TX `:1281`); `server/routes-wholesaler-rules.ts:204-211`, `:92-98`; `server/services/wholesale/offerCompliance.ts:145`; `client/src/pages/wholesaler-state-rules.tsx:56` |
| 2 | X-G1 | All three | **HIGH (paper)** | ToS §17 asserts e-signatures "have the same legal effect as handwritten signatures" and that the consent flow "satisfies §101(c)". That is a legal-sufficiency claim AcreOS makes for itself. It conflicts with the founder rule that the ceremony belongs to an external rail (constitution `rails.esign-ceremony-is-external`) and with AcreOS's own launch checklist, which says the ToS should disclaim valid execution. The native ceremony is live for assignment and purchase contracts and latent for leases. | `docs/legal/terms-of-service.md:224`; `client/src/legal/terms-of-service.html:122`; `shared/governance/constitution.ts:585-630`; `docs/legal/launch-readiness-checklist.md:187`; ceremony `server/routes-public-sign.ts:327` |
| 3 | L-G1 | Land | **MED-HIGH (latent)** | The land-contract PDF route never calls `checkDisclosure`, although AcreOS's own registry says TX §5.069/§5.072 disclosure is required on every executory contract and dispatch must block without it. The fee-simple guard runs only if a `propertyId` is sent. No client caller, so it is API-only. Statute reach to raw land: *to confirm with counsel*. | `server/routes-documents.ts:599-619` (guard `:607-610`); `server/services/disclosureRegistry.ts:15-19`, `:77-91`, `:117-125`; other callers `routes-doc-system.ts:1376`, `contractAssembly.ts:822` |
| 4 | W-G4 | Wholesale + Land | **MEDIUM** | The template path (`POST /api/generated-documents`) emits Assignment Contract, Purchase Agreement and Quit Claim Deed documents with **no** template / not-legal-advice legend. The documents page renders no `RequiredDisclaimer type="document"`. The contract-chain path does carry the legend. | `server/routes-doc-system.ts:906-984` (merge `:959-963`); `server/storage/documentsRepo.ts:96,147,209-247`; caller `client/src/pages/documents.tsx:288`; contrast `contractAssembly.ts:892,934` |
| 5 | B-G1 | Buy-and-Hold | **MEDIUM (paper)** | ToS §8 forbids using AcreOS data for FCRA-regulated decisions without AcreOS's prior written consent, while the product ships an approve/deny tenant-screening record with its own attestation. The state matrix calls FCRA "Out of scope". The paper and the product disagree. | `terms-of-service.md:121` (html `:70`); `docs/legal/state-matrix-2026-06.md:33`; `server/routes-rentals.ts:645-669`, `:818-866` |
| 6 | B-G3 | Buy-and-Hold | **MEDIUM (paper)** | The DPA's data-subject categories omit tenants and applicants, yet the product stores credit score, criminal-record and eviction flags, income, date of birth and ID last 4. Tenant erasure versus retention is still UNVERIFIED. | `docs/legal/data-processing-agreement.md:54-57`; `routes-rentals.ts:676-692`; `docs/evidence/2026-11-24/buy-hold-support-drills.md:14` |
| 7 | B-G2 | Buy-and-Hold | **MEDIUM (latent)** | The lease packet is titled "Residential Lease Agreement". It is a bare terms sheet with no attorney-review or not-legal-advice legend, meant to be signed by tenants on the native ceremony. It has zero production importers today, so it is a gap waiting for its wiring PR. | `server/services/rental/leaseSigningPacket.ts:206-269` |
| 8 | W-G2 | Wholesale | LOW | The blast compliance warning drops the `attorneyReviewed` flag. A preliminary rule reads as law at the moment of sending. | `client/src/pages/buyer-blasts.tsx:503-509`; server sends it at `offerCompliance.ts:100-111` |
| 9 | W-G3 | Wholesale | LOW | The counterparty email footer leaves out the postal address when the org has none on file, instead of refusing the commercial send. | `server/services/emailService.ts:39-45`, `:146-149` |
| 10 | B-G4 | Buy-and-Hold | LOW (latent) | The deposit disposition letter has no legend. The route is API-only; the client says it is not available. | `server/services/rental/depositDisposition.ts:201`; `server/routes-rent-ledger.ts:1974`; `client/src/pages/rent-roll.tsx:1741-1745` |
| 11 | L-G2 | Land | LOW | The seller-facing offer-letter PDF prints the operator-addressed "review by you and your attorney" AcreOS legend: an audience mismatch. | `server/services/offerLetterPdf.ts:394-396` |
| 12 | B-n1 | Buy-and-Hold | LOW | The Pax rental persona states FCRA penalty amounts as fact, so Pax may repeat a legal assertion. | `server/services/pax/personas.ts:163` |
| — | B-E2 | Buy-and-Hold | UNKNOWN | The fair-housing scanner is BUILT, NOT WIRED (zero callers). No rental-ad surface exists, so nothing is filed. Pax-drafted vacancy copy would go unscanned. | `server/services/landlordCompliance.ts:350`; `shared/governance/statuteRegister.ts:485-498` |

**Pure code cures that need no founder ruling:** L-G1, W-G4, B-G2, B-G4, W-G2, L-G2, B-n1. W-G3 is a
posture choice, not a pure cure.

**Founder rulings first:** W-G1 (attorney-reviewed seed, or downgrade unreviewed `unrestricted` to
warn), X-G1, B-G1, B-G3.

## Founder items (legal text and posture are founder-only)

1. **FI-1. Counsel review of ToS v1.0** (`terms-of-service.md:252`; checklist `:76`, `:93-95`). This
   gates every rider below.
2. **FI-2. Rewrite ToS §17** (X-G1). Swap the legal-effect claim for a "tool, not a guarantee of valid
   execution or recording" sentence, per checklist `:187`.
3. **FI-3. Wholesale Terms rider:**
   - the wholesaler owns licensing, assignment disclosure and advertising compliance in their state;
   - state-rule data is a preliminary reference, not a legal opinion;
   - AcreOS is not a party to the contract, the assignment or the fee;
   - EMD and double close are records only.
4. **FI-4. W-G1 posture:** get the `wholesaler_state_rules` seed attorney-reviewed, or rule that
   unreviewed `unrestricted` rows warn and need an acknowledgement. Reconcile the TX row.
5. **FI-5. Buy-and-Hold Terms rider:**
   - not a consumer reporting agency or property manager;
   - the landlord owns FCRA permissible purpose and adverse action, fair housing, deposit deadlines,
     late-fee caps, notices and lease contents;
   - rent and deposits never touch AcreOS.
   Also reconcile ToS §8's FCRA bullet (B-G1) and add "not a consumer reporting agency" to the §2 role
   list (`terms-of-service.md:24`).
6. **FI-6. Land Terms rider:**
   - the operator is the creditor and owns ability-to-repay, exemption and usury calls;
   - land-contract and land-sale disclosure duties are the seller's;
   - "servicing tool, not servicer of record", reconciling §2's "note servicing" (`:22`) with
     "not a … servicer" (`:24`); this is shared with note_investor (f);
   - house-mail lane terms: purchased credits only, the org's verified identity as sender, the refund
     rule.
7. **FI-7. Widen ToS §2.** It reads "primarily land investors" (`:22`; `client/src/pages/terms.tsx:26`
   says "for land investors"). It does not describe landlords or wholesalers, the two other launch
   verticals.
8. **FI-8. Update DPA §2.4** to cover tenants and applicants and cash buyers (B-G3).
9. **FI-9. Data-licence question:** does "customers act on own accounts" cover skip-trace and owner
   data supplied on AcreOS's provider accounts? Recorded open in
   `docs/company/founder-decisions-2026-10-20.md:31-35`. Who holds permitted-use duties is *to confirm
   with counsel*.
10. **FI-10. Versioned acceptance.** Rider acceptance needs a versioned record. Today only
    `users.tosAcceptedAt` exists (`shared/models/auth.ts:220`, written at `server/auth/clerkAuth.ts:276-286`).
    There is no terms-version column, so a rider cannot be shown to have been accepted.

## One line per vertical

- **Wholesale:** PROVEN needs W-G1 resolved (FI-4), the W-G4 cure, FI-2 and FI-3.
- **Buy-and-Hold:** PROVEN needs FI-5 (with the B-G1 reconciliation), FI-8, FI-2, the B-G2 and B-G4
  legend cures, and tenant-erasure verification.
- **Land:** PROVEN needs the L-G1 cure, the W-G4 cure, FI-6 and FI-2.
