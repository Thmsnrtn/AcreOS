# Bar (f) "Liability / paper pass": land_flipper (Land)

**Ledger status:** OWED (`land_flipper(f)` in `docs/company/bar-ledger.json` on branch
`origin/docs/bar-ledger-136`, evidence pointer "promised-scorecard-2026-11.md §1", gap-sheet Step 0).

**The journey that defines the surface** (`docs/evidence/2026-11-26/land-journey-walk.md:45-54`):
county targeting → parcel diligence → blind offer → deal to close → list → sell on terms. Selling on
terms is the "Close & Carry" seller-financed note, with a borrower portal and a payment link on the
org's connected Stripe account.

**Method:** read-only code reading at `d9598ce54`. Nothing was run. Every TOOL or GAP verdict cites a
line I read. Edges are named, not adjudicated. *(to confirm with counsel)* marks uncertainty.

---

## 1. Regulated edges (named, not adjudicated)

| # | Edge | The regulated act, in plain words |
|---|---|---|
| L-E1 | Owner-financed sales (seller notes on land) | Extending credit when selling land on terms. Federal mortgage-origination rules (ability-to-repay; the Dodd-Frank/SAFE Act seller-financer exclusions; loan-originator licensing) may or may not reach a note secured by vacant land, depending on dwelling status and volume *(to confirm with counsel)*. Also state usury caps. |
| L-E2 | Land contracts (contract for deed) | Installment sales where title stays with the seller. Several states impose disclosure, recording or forfeiture rules *(to confirm with counsel; scope may turn on residential use)*. |
| L-E3 | Note servicing and collection | Taking borrower payments, statements, payoff quotes and late fees; possibly servicing or collection rules depending on loan type *(to confirm with counsel)*. Plus interest reporting (Form 1098 / 1099-INT). |
| L-E4 | Direct-mail blind offers | Mailed offers to owners: sender identity and truthful content (FTC Act §5-style deception concerns). |
| L-E5 | Phone and text outreach to owners | TCPA consent and DNC, quiet hours. |
| L-E6 | Deeds and conveyance documents | Preparing deeds and notes for a customer's own transaction. Unauthorised-practice and recording-formality rules vary by state *(to confirm with counsel)*. |
| L-E7 | Selling parcels | Land-sale disclosure regimes (e.g. interstate land-sales rules for subdivided lots; state seller disclosures) *(to confirm with counsel; likely relevant only above lot-count thresholds)*. Listing on third-party channels. |
| L-E8 | Owner and skip-trace data | Data-licence permitted use, as in Wholesale W-E7. |

## 2. Where AcreOS touches each edge, with a verdict

### L-E1: owner-financed sales. **TOOL**, with rule content unreviewed

- **Activation gate.** A note cannot become active without either an ability-to-repay determination or
  a stated exemption code: `raw_land`, `business_purpose` or `commercial_borrower`
  (`server/services/notes/originationGate.ts:51-55`, `:307-317`; `server/storage/noteRepo.ts:100-106`).
  - The exemption is the **operator's recorded claim**. The gate's refusals name it as an
    "unrecorded-or-unsupported" claim rather than adjudicating it (`shared/governance/statuteRegister.ts:298`).
  - The seller-finance counts are read from the book and serialised per seller
    (`originationGate.ts:296-305`; advisory lock then `countSellerFinance`).
  - The Dodd-Frank checker page carries `RequiredDisclaimer type="legal"`
    (`client/src/pages/dodd-frank-checker.tsx:165`). The checker output carries `DISCLAIMER_WORKSHEET`
    (`server/services/doddFrankChecker.ts:199,341`).
- **Usury.** Where AcreOS's own tables disagree, the check fails to **INDETERMINATE** instead of
  picking a cap (founder ruling 2026-08-24, `server/services/usuryConsensus.ts:1-40`). It says
  "AcreOS is not asserting that the rate is either lawful or usurious"
  (`server/middleware/complianceGate.ts:139-144`). Otherwise it warns "Consult a licensed attorney"
  (`:152-166`).
- **Caveat, not a GAP:** 29 of 31 statute implementations are UNREVIEWED
  (`docs/compliance/statute-register.md:31-35`). The gate encodes positions such as "raw land means no
  dwelling" that no lawyer has read. That is visible exposure, and it is pinned by
  `tests/unit/statuteRegister.test.ts`.

### L-E2: land contracts. **GAP L-G1 (medium-high, latent): the disclosure gate does not cover the PDF path**

- AcreOS's own registry says Texas requires the §5.069/§5.072 disclosure "on every executory contract
  for the conveyance of real property" and that dispatch should be BLOCKED without it
  (`server/services/disclosureRegistry.ts:15-19`, `:77-91`, `:117-125`).
  - `checkDisclosure` runs at request-signature (`server/routes-doc-system.ts:1376`), in contract
    assembly (`server/services/contracts/contractAssembly.ts:822`) and in `complianceAI.ts:449`.
- `POST /api/documents/land-contract` (`server/routes-documents.ts:599-619`) produces a downloadable
  "CONTRACT FOR DEED (LAND CONTRACT)" PDF (`server/services/documents.ts:1147-1235`) and **never calls
  `checkDisclosure`**.
  - Its fee-simple / Indian-Country guard runs only when a `propertyId` is supplied
    (`routes-documents.ts:607-610`).
- Mitigants:
  - The PDF carries `DISCLAIMER_DOCUMENT_TEMPLATE` (`documents.ts:1235`, using `:74-77`).
  - No client caller was found: a grep for `land-contract` in `client/src` finds nothing. So this is an
    authenticated API-only surface.
- Whether §5.069 reaches raw land is *to confirm with counsel*. The GAP is measured against AcreOS's
  own stated rule, not a legal conclusion.

### L-E3: note servicing and collection. **TOOL** (shared with note_investor (f), BUILT-UNPROVEN)

- **No custody.**
  - The borrower payment link is a direct charge on the lender's own connected Stripe Standard account
    (`server/services/customerMoneyRouting.ts:339`).
  - The walk proved this: the price reads 200 on the connected account and 404 on the platform account
    (`land-journey-walk.md:54`).
  - Stripe Standard, not Express, per founder decision 2026-10-20 #5
    (`docs/company/founder-decisions-2026-10-20.md:19-20`).
- **Borrower-facing mail** goes out on the org's own identity (`server/services/emailService.ts:943`).
  Statements and worksheets carry `DISCLAIMER_WORKSHEET`
  (`server/services/periodicStatements/pdf.ts:220`).
- **1099-INT** is withheld pending review (DEFECT-0101 fence, `server/routes-accounting.ts:242-245`).
- **Paper note (not a new GAP; it is note_investor's open item):**
  - The borrower portal is AcreOS-branded ("AcreOS portal", `client/src/pages/borrower-portal.tsx:318`).
  - It says the lender "no longer services this loan through AcreOS" (`:409-410`).
  - Meanwhile ToS §2 says "AcreOS is not a … servicer" (`docs/legal/terms-of-service.md:24`) and in the
    same section lists "seller-finance note servicing" as a feature (`:22`).
  - The payee is correctly the lender (`borrower-portal.tsx:44-50`, `:476`). Rider wording should
    reconcile "servicing tool" with "not a servicer".

### L-E4: direct-mail blind offers. **TOOL** (founder carve-out)

- One lane authority (`server/services/mail/mailLane.ts:450-484`):
  - **Own key first:** the org's own Lob or PostGrid key, no credits.
  - **Otherwise AcreOS house mail:** only under the org's own **verified** return address (`:415-425`,
    refusal `:481-484`), paid only from purchased credits (`:669`, `:728-800`).
- This is the founder-decided physical-mail carve-out (2026-10-17 A+B; CLAUDE.md DO-NOT-DO list).
  Ratchets: `physicalMailLanePopulation.test.ts`, `houseMailLane.test.ts`,
  `houseMailPurchasedOnly.realdb.test.ts`.
- On the house lane, AcreOS's Lob account is the mailer of record for billing, but the sender of record
  is the org. That is exactly what the founder ruled.
- **Low note L-G2:** the deal offer-letter PDF sent to a seller prints the operator-facing legend "This
  generated document is a template for review by you and your attorney …" in its footer
  (`server/services/offerLetterPdf.ts:394-396`). It sits next to the not-binding line (`:401`). The
  seller, a counterparty, reads AcreOS's "you" disclaimer. This is a wording and audience mismatch, not
  a liability expansion.

### L-E5: phone and text outreach. **TOOL**

- Cold texts need written consent (`server/services/tcpaCompliance.ts:662-680`; constitution
  `shared/governance/constitution.ts:878`; `noColdTextWithoutWrittenConsent.test.ts`).
- Counterparty SMS must use the org's own identity (`server/services/smsService.ts:406`).
- AI voice calls need written consent (`constitution.ts:857`).

### L-E6: deeds, notes and documents. **TOOL**

- The warranty deed, promissory note and deed of trust PDFs carry `DISCLAIMER_DOCUMENT_TEMPLATE`
  (`server/services/documents.ts:250,458,1120`). Callers: `routes-documents.ts:67-122`, `:318-381`,
  `:577-588`.
- The contract chain refuses states it has no reviewed config for (`contractAssembly.ts:136,202`).
- The template-path legend gap (W-G4 in the wholesale file) also covers the system Purchase Agreement
  and Quit Claim Deed templates that land operators use (`server/storage/documentsRepo.ts:96,147`).
  It is counted once, in the summary.

### L-E7: selling parcels and listings. **TOOL** for listings; **UNKNOWN** for land-sale disclosure regimes

- **Listings.** AcreOS never posts. Craigslist publish returns `manual` with paste text, and
  "listed ≠ active" (`land-journey-walk.md:53`; `docs/evidence/2026-11-24/land-support-drills.md`,
  Drill 2; `tests/unit/listingCopyPromisesNoPosting.test.ts`). Customers act on their own accounts
  (constitution `rails.customer-acts-on-own-accounts`, `constitution.ts:935`).
- **Autopilot-published land artifacts** are blocked on fair-housing and investment-claim patterns
  (`server/services/autopilot/packs/land/regulatoryProfile.ts:52,72`).
- **Land-sale disclosure / interstate lot-sale regimes.** No code touches them. There is no gate and no
  copy. Name them in the rider *(to confirm with counsel)*.

### L-E8: owner and skip-trace data. **UNKNOWN / founder question**

- The same open question as Wholesale W-E7 (`founder-decisions-2026-10-20.md:31-35`).

## 3. Terms needs

| Edge | What the Terms / in-product text must say | Status |
|---|---|---|
| L-E1 | The operator is the creditor and owns lending-law, licensing and usury compliance. Exemptions are the operator's claims. AcreOS outputs are screening, not determinations. | **In-product: MET** (`dodd-frank-checker.tsx:165`; usury INDETERMINATE copy `complianceGate.ts:139-144`). **ToS: partly MET**, §2 "not a … lender" (`terms-of-service.md:24`). **Rider: FOUNDER ITEM.** |
| L-E2 | Land contracts are templates; state disclosure, recording and forfeiture rules are the customer's. | **PDF legend: MET** (`documents.ts:1235`). **Gate: GAP L-G1** (code cure). **Rider: FOUNDER ITEM.** |
| L-E3 | Servicing tool, not servicer of record. Money moves on the lender's own processor. Tax forms are the lender's filing. | **In-product: MET** for payee (`borrower-portal.tsx:44-50`). **ToS: FOUNDER ITEM** to reconcile §2's "note servicing" with "not a servicer" (`terms-of-service.md:22,24`). This is the same open item as note_investor (f). |
| L-E4 | House-mail terms: purchased credits only; the org's verified identity is the sender; refunds only for pieces Lob did not bill. | **FOUNDER ITEM.** ToS §5 / §5A mention credits and "mail we have already sent on your behalf" (`terms-of-service.md:63,81`) but not the house-mail lane rules. Wording is founder-only. |
| L-E5 | The customer owns TCPA and DNC. | **MET:** ToS §8 (`terms-of-service.md:118`), §12 (`:175`). |
| L-E6 | Documents are templates, not counsel work-product, and executing and recording them is the customer's job. | **In-product: MET** on PDFs. **ToS: FOUNDER ITEM.** §17's e-sign legal-effect claim cuts the other way (`terms-of-service.md:224`); see summary X-G1. AcreOS's own checklist asks for the opposite sentence (`docs/legal/launch-readiness-checklist.md:187`). |
| L-E7 | Land-sale disclosure and lot-sale registration duties are the seller's. | **FOUNDER ITEM** (rider). |
| L-E8 | Data-licence holder and permitted use. | **FOUNDER ITEM** (open question). |
| all | Counsel review of ToS v1.0. | **FOUNDER ITEM** (`terms-of-service.md:252`). |

## 4. Overall verdict

**Not PROVEN.** Money, mail and send rails are TOOL with ratchets. To make (f) PROVEN for Land:
1. Close L-G1: route the land-contract PDF through `checkDisclosure`, make the fee-simple guard
   unconditional or retire the route, and pin it in a population test.
2. Close the shared template-path legend gap (W-G4).
3. The founder lands a Land Terms rider: creditor role, land contracts, land-sale disclosures, the
   house-mail lane, and "servicing tool, not servicer".
4. The founder rewrites ToS §17.
