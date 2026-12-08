# Bar (f) "Liability / paper pass": residential_wholesaler (Wholesale)

**Ledger status:** OWED (`residential_wholesaler(f)` in `docs/company/bar-ledger.json` on branch
`origin/docs/bar-ledger-136`, evidence pointer "promised-scorecard-2026-11.md §1", gap-sheet Step 0).
**Bar text:** "The vertical's regulated edges are named, and AcreOS stays the tool, never the regulated
actor. Terms needs are either met or listed as a founder item."
**Method:** read-only code reading at `d9598ce54` (main, 2026-12-06), container snapshot. No tests or
builds were run. Every TOOL or GAP verdict below cites a line I read. Nothing here is a legal
conclusion: each edge is named as "a regulated edge to name", and uncertain ones are marked
*(to confirm with counsel)*.

**Context.** The scorecard, gap sheets and "paper-cures-<vertical>" records that PROVEN verticals cite
(e.g. fix_and_flip "paper re-pass + rider placement") are kept COO-side. They are not in this repo.
In-repo precedent: commit `7ae4266cf` (subdivider S-F5) landed in-product copy cures and noted
"Terms Rider R.1-R.5 NOT landed (founder/paper)". The in-repo ToS (`docs/legal/terms-of-service.md`,
served as `client/src/legal/terms-of-service.html`) contains no vertical rider: a grep for "rider"
across both finds nothing.

---

## 1. Regulated edges (named, not adjudicated)

| # | Edge | The regulated act, in plain words |
|---|---|---|
| W-E1 | Assignment of a purchase contract for a fee | Marketing or assigning an equitable interest (a contract right) in property the wholesaler does not own. Some states treat this as brokerage that needs a licence, require disclosures to the seller or buyer, or both *(state by state; to confirm with counsel)*. |
| W-E2 | Advertising a property under contract | Some states restrict advertising property you hold only under contract, or require the ad to say that what is offered is a contract interest *(to confirm with counsel)*. |
| W-E3 | Seller outreach (texts, calls, email, mail) | Prospecting contact with owners: TCPA consent and DNC for texts and calls, CAN-SPAM for commercial email, and the mail sender's identity. |
| W-E4 | Buyer-list blasts | Commercial email to a cash-buyer list: sender identity, unsubscribe, and a physical address. |
| W-E5 | Contract documents and e-signature | Preparing purchase and assignment contracts, and capturing signatures from a seller who may be a consumer *(document-preparation / UPL sensitivity varies by state; to confirm with counsel)*. |
| W-E6 | Earnest money and double-close funding | Holding or moving EMD, or funding a transactional close, is escrow or lending activity. |
| W-E7 | Owner and skip-trace data | Using data-broker owner data for outreach. Permitted-use terms in the data licences (DPPA/GLBA-style restrictions; *to confirm with counsel*) bind whoever holds the licence. |

## 2. Where AcreOS touches each edge, with a verdict

### W-E1 / W-E2: assignment and advertising under contract. **Mixed: TOOL gate, GAP in what the gate says**

What makes it a TOOL:
- One authority, `checkAssignmentCompliance` (`server/routes-wholesaler-rules.ts:134-211`). An
  unseeded state **blocks** (`:156-173`). `license_required` **blocks** (`:181-190`). Restricted or
  pending states **warn** (`:193-202`).
- Every outward offer is gated by `offerComplianceGate`
  (`server/services/wholesale/offerCompliance.ts:144-148`). A warn needs an operator acknowledgement,
  and that acknowledgement is written to the hash-chained `audit_log` before the action runs
  (`:70-98`). If the write fails, the action is refused (`:160-168`). Unattended paths skip
  under-contract property in block or warn states (`:177-184`), called from
  `syndicationChannels.ts:300` and `buyerMatchingAI.ts:321,441`.
- Call sites: blast `routes-buyer-blasts.ts:177`; listings and flyers `routes-team-messaging.ts:1014,1211`
  and `routes-elite-features.ts:476`; `routes-documents.ts:273`; template generation
  `routes-doc-system.ts:936`; packages `:1825`; contract chain `routes-contract-chain.ts:200`; Pax
  `server/ai/wholesaleTools.ts:117` (preview only).
- Population ratchets exist: `tests/unit/offerCompliancePopulation.test.ts`,
  `assignmentGateCoversEveryDocumentWriter.test.ts`, `offerCompliance.realdb.test.ts`,
  `blastComplianceAck.test.tsx`.
- The operator, not AcreOS, markets and assigns. AcreOS refuses or records.

**GAP W-G1 (high): AcreOS speaks unreviewed legal conclusions, and they clear the gate silently.**
- The seed rows in `scripts/migrate.mjs:1263-1303` are inserted with `attorney_reviewed_at` NULL
  (comment at `:1260-1262`). They assert affirmative conclusions, for example:
  - `:1278` AZ "permits assignment-for-fee without licensing"
  - `:1284` FL, `:1287` GA, `:1293` NV, `:1299` NC, `:1302` TN: "permits assignment-for-fee"
  - `:1296` OH "permits wholesaling"
- Each of these rows has status `unrestricted`. That status returns `blocked:false, warn:false`
  (`routes-wholesaler-rules.ts:204-211`). The offer gate then returns `warning:null, ackId:null`
  (`offerCompliance.ts:145`). So the operator sees no warning and gives no acknowledgement.
- The rules page shows these rows as green "Unrestricted" with a ShieldCheck
  (`client/src/pages/wholesaler-state-rules.tsx:56`). It does carry a sticky "Not legal advice"
  banner and a per-state "Preliminary" label (`:100-107`, `:289-290`).
- Internal contradiction: the TX row (`migrate.mjs:1281`) is `unrestricted`, yet its own summary says
  Texas "requires the wholesaler to disclose equitable interest … when marketing". By AcreOS's own
  data, a TX blast has a duty attached, and the gate asks for no acknowledgement.
- The no-rule fallback text (`routes-wholesaler-rules.ts:92-98`) tells customers which states
  "aggressively prosecute UPL by wholesalers", with statute numbers. It is also unreviewed.

**GAP W-G2 (low): the blast warning drops the "not attorney-reviewed" fact.** The server sends
`attorneyReviewed` (`offerCompliance.ts:100-111`). The blast UI renders only message plus citation, then
"I've read this state's rule and want to send anyway" (`client/src/pages/buyer-blasts.tsx:503-509`).
A preliminary rule therefore reads like a statement of law at the point of action.

### W-E3: seller outreach. **TOOL**

- **Cold texts** need written consent: `tcpaGateForSms` (`server/services/tcpaCompliance.ts:662-680`),
  with `rails.no-cold-text-without-written-consent` (`shared/governance/constitution.ts:878`) and
  `tests/unit/noColdTextWithoutWrittenConsent.test.ts`.
- **Counterparty SMS** must go out on the org's own identity: `requireByoIdentity: true`
  (`server/services/smsService.ts:406`), pinned by `counterpartySmsStaysByo.test.ts`.
- **Counterparty email** is refused with no platform fallback
  (`server/services/emailService.ts:943-957`), pinned by `emailPurposeEnforcement.test.ts`.
- **Seller follow-ups** are drafts only: nothing is sent, and there is no recipient or channel
  (`server/services/wholesale/sellerFollowUps.ts:10-13`).
- **Pax** is told to flag state rules and TCPA duties "for them to verify with their own attorney —
  never give legal advice" (`server/services/pax/personas.ts:674-681`).

### W-E4: buyer blasts. **TOOL**, with one low GAP

- The blast is email only, on the org's own identity (`routes-buyer-blasts.ts:9-11`). A preflight
  refuses an org with no identity (`:187-240`). The send uses `purpose: 'counterparty'` (`:295`).
- A cadence cap suppresses buyers who got more than 2 blasts in 7 days (`:135-166`).
- The CAN-SPAM footer carries only the org's own name and address (`emailService.ts:130-160`).

**GAP W-G3 (low):** if the org has no address on file, the counterparty footer leaves the address
line out instead of refusing the send (`emailService.ts:39-45`, `:146-149`). The duty sits with the
customer as sender, but AcreOS lets a commercial email go out without the address.

### W-E5: contract documents and e-sign

**Contract chain: TOOL.**
- States without a reviewed config refuse by name (`server/services/contracts/contractAssembly.ts:136`,
  `:202`).
- A review-then-create step requires the operator's confirmation plus the sha256 of the reviewed text
  (`:37-50`).
- `DISCLAIMER_DOCUMENT_TEMPLATE` is in the preview (`:892`) and in the body (`:934`). The UI renders it
  (`client/src/components/deals/AssignmentPanel.tsx:651`).
- Statutory disclosures are checked (`contractAssembly.ts:822`).

**GAP W-G4 (medium): the template path emits contracts with no legend.**
- `POST /api/generated-documents` (`server/routes-doc-system.ts:906-984`) merges the system template
  text (`:959-963`) and stores it with no disclaimer appended.
- The system "Assignment Contract" template (`server/storage/documentsRepo.ts:209-247`) carries no
  not-legal-advice or attorney-review line. The same goes for the Purchase Agreement (`:96`) and the
  Quit Claim Deed (`:147`).
- The client caller is `client/src/pages/documents.tsx:288`. That page renders no
  `RequiredDisclaimer type="document"`, which is used only at `client/src/pages/offers.tsx:563`.
- The state-rule gate does run on this path (`routes-doc-system.ts:936`). Only the paper legend is
  missing.

**E-sign ceremony: known divergence, not AcreOS-attests.**
- Signatures are captured natively on AcreOS's public signing page. Consent text:
  "I agree that this electronic signature is legally binding…" (`server/routes-public-sign.ts:327`;
  `client/src/pages/sign-document.tsx:447-453`, which says "We log your IP…").
- The founder rule (`constitution.ts:585-630`, `docs/esign/PROVIDER_BOUNDARY.md:195-201`) records that
  no external rail exists yet and the native ceremony stays until one does.
- The consent sentence is the signer's own affirmation, not AcreOS's claim. The cross-vertical paper
  GAP is ToS §17; see the summary, X-G1.

### W-E6: EMD and double close. **TOOL**

- EMD holds are records: a state machine with `title_company` and `reference_number`
  (`server/routes-earnest-money.ts:1-30`; schema at `scripts/migrate.mjs:1307-1324`). No money
  primitive is present.
- Double close is a linked A→B/B→C record with a reason enum (`server/routes-double-close.ts:1-30`).
- Money custody is governed by `hard-stop.no-platform-money-custody` (`constitution.ts:231`) and
  `moneyCustodyHardStop.test.ts`.
- The assignment fee is recorded (`assignmentFeeCents`), not collected. Founder record:
  `docs/company/founder-decisions-2026-11-05-wholesale.md:45-59`.

### W-E7: owner and skip-trace data. **UNKNOWN / founder question**

- Skip trace is gated on purpose of use (`server/services/fcraAttestation.ts:53-58`, `:83`; register entry
  `shared/governance/statuteRegister.ts:541-559`).
- But the lookups run on AcreOS's own provider accounts, metered in credits. Whether "customers act on
  their own accounts" covers data lookups is recorded as **open**
  (`docs/company/founder-decisions-2026-10-20.md:31-35`).
- Whoever holds the data licence carries its permitted-use terms *(to confirm with counsel)*.

## 3. Terms needs

| Edge | What the Terms / in-product text must say | Status |
|---|---|---|
| W-E1/E2 | Licensing, assignment disclosure and advertising compliance in the wholesaler's state are the customer's own. AcreOS's state data is preliminary reference, not a legal opinion. AcreOS is not a party to the purchase contract, the assignment, or the fee. | **In-product: MET on the rules page** (`wholesaler-state-rules.tsx:100-107`). **ToS: FOUNDER ITEM.** ToS §2 says "not a broker … real estate agent" (`docs/legal/terms-of-service.md:24`) but assigns no wholesaling responsibility. No wholesale rider exists. |
| W-E1/E2 | Whether unreviewed `unrestricted` rows may keep clearing the gate silently. | **FOUNDER ITEM.** Fixing W-G1 is a legal-posture choice: get the seed attorney-reviewed, or downgrade unreviewed `unrestricted` rows to warn. |
| W-E3/E4 | The customer is the sender and owns TCPA, DNC and CAN-SPAM duties. | **MET:** ToS §8 bans TCPA and CAN-SPAM violations (`terms-of-service.md:118`). §12 indemnifies outreach (`:175`). |
| W-E5 | Generated contracts are templates for attorney review, and AcreOS does not practise law. | **MET on the contract-chain path** (`server/services/legalDisclaimers.ts:48-52`, rendered `AssignmentPanel.tsx:651`). **NOT MET on the template path** (W-G4, a code cure). |
| W-E5 | E-signature legal effect. | **FOUNDER ITEM.** ToS §17 (`terms-of-service.md:224`; served `client/src/legal/terms-of-service.html:122`) asserts that signatures "have the same legal effect as handwritten signatures" and that the flow "satisfies §101(c)". That is a legal-sufficiency claim the constitution says AcreOS should not own, and AcreOS's own checklist (`docs/legal/launch-readiness-checklist.md:187`) says the ToS should disclaim it. |
| W-E6 | AcreOS records EMD and double-close events, never holds or funds them. | **FOUNDER ITEM** for rider wording. The code is TOOL. |
| W-E7 | Who holds the data licence and the permitted-use duty for skip-trace and owner data. | **FOUNDER ITEM** (open question, `founder-decisions-2026-10-20.md:31-35`). |
| all | Counsel review of ToS v1.0. | **FOUNDER ITEM.** The ToS footer says "Not yet reviewed by outside counsel" (`terms-of-service.md:252`; checklist `:76`, `:93-95`). |

## 4. Overall verdict

**Not PROVEN.** To make (f) PROVEN for Wholesale:
1. Fix W-G1: an attorney-reviewed seed, or a founder ruling that unreviewed `unrestricted` rows warn
   and need an acknowledgement, with the TX row reconciled.
2. Cure W-G4: the template-path legend.
3. The founder lands a Wholesale Terms rider (licensing and disclosure responsibility, not a party,
   EMD records only, data-licence holder) and rewrites ToS §17.
4. Optional low cures: W-G2 and W-G3.
