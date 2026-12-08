# Bar (f) "Liability / paper pass": note_investor (Notes)

> **Status on the branch that adds this record (2026-12-08).** A read-only reading at `03c7d0f29`,
> not a re-score; the desk grades (f). This change cures three code gaps, each driven by a test:
> **N-G3** (an SCRA check now records an explicit result and is refused without one; the note text
> no longer sets the case — `scraResultIsRecorded.test.ts`), **N-G4** (the lien release carries the
> standing document legend — `settlementRail.test.ts`), and **N-G10** (the statute register and the
> acquired-schedule header now say the late-fee guard is wired for the serviced book). N-G2 turned out
> to be a posture question, not a pure code cure: the statement predicate itself says originated
> notes always qualify, which conflicts with the ruling memo. It is listed for the founder with N-G1,
> N-G5 and N-G6. N-G7, N-G8 and N-G9 are open. Line numbers are as read and may have moved.

**Ledger status:** BUILT-UNPROVEN (`note_investor(f)` in `docs/company/bar-ledger.json:72-78`, evidence
pointer "promised-scorecard-2026-11.md §1"). The scorecard and gap sheet live COO-side.

**The surface:** two books. The ORIGINATED book (`notes`, integer ids) is the seller-financed note,
serviced in-product: borrower portal, card/ACH payment on the lender's processor, reminder ladder,
Reg Z periodic statements, late fees, payoff, 1098. The ACQUIRED book (`acquired_notes`, uuid ids) is
bought paper: tape import, delinquency ladder (record only), loss-mit, assignment/allonge on sale.
Origination overlap (ATR gate, Dodd-Frank screen, usury INDETERMINATE, land contracts) is in
`bar-f-land_flipper.md` L-E1/L-E2/L-E6 and is not repeated; one new origination finding is N-G1.

**Method:** read-only code reading at `03c7d0f29` (origin/main + the bar (f) branch). Nothing was run.
Every TOOL or GAP verdict cites a line I read. Edges are named, not adjudicated. *(to confirm with
counsel)* marks uncertainty. "Beatrice" rulings cited in code are an internal CRO role, not counsel:
0 of 31 statute entries are attorney-reviewed (`docs/compliance/statute-register.md:31-35`).

---

## 1. Regulated edges (named, not adjudicated)

| # | Edge | The regulated act, in plain words |
|---|---|---|
| N-E1 | Origination / RMLO posture | Seller-financer exclusions, creditor threshold (more than 5 dwelling-secured consumer extensions a year), loan-originator licensing *(to confirm with counsel)*. See L-E1. |
| N-E2 | Servicing duties | Periodic statements, early-intervention contact, escrow analysis/statements, payoff statements, error notices / information requests, e-delivery consent — RESPA/Reg X and Reg Z-type duties that attach to whoever services *(to confirm with counsel; scope turns on consumer purpose + dwelling)*. |
| N-E3 | Servicing transfer | Notices to the borrower when servicing or ownership moves (sale, assignment, wind-down) *(to confirm with counsel)*. |
| N-E4 | Collection conduct | Delinquency/default communications: FDCPA-type disclosures (a buyer of paper already in default may be a "debt collector"), state collection law, bankruptcy-stay and cease-contact rules *(to confirm with counsel)*. |
| N-E5 | Late fees | State late-fee caps and grace rules on mortgage notes; Reg Z non-pyramiding. |
| N-E6 | Usury / TILA / ATR | Rate ceilings and ability-to-repay at origination (land file L-E1). |
| N-E7 | SCRA | Servicemember rate cap and default/foreclosure protections. |
| N-E8 | Borrower privacy | GLBA-type privacy notice and safeguards (lender's duty); AcreOS as processor (DPA). |
| N-E9 | Payment processing / custody | Borrower money must move only on the lender's own connected account (founder ruling 2026-07-29; Stripe Standard, 2026-10-20). |
| N-E10 | Tax reporting | Form 1098 to borrowers (26 U.S.C. §6050H); 1099-INT to private lenders; IRS e-file transmitter identity. |
| N-E11 | Note sale / assignment paper | Allonge, assignment of mortgage, recording; lien release on payoff *(recordability varies by state)*. |
| N-E12 | Credit reporting | Furnishing payment data to consumer reporting agencies (FCRA furnisher duties). |
| N-E13 | Third-party servicing by the customer | A customer servicing notes owned by others may need state servicer licences *(to confirm with counsel)*. |

## 2. Where AcreOS touches each edge, with a verdict

### N-E1: origination / RMLO. **TOOL** (see L-E1), with **GAP N-G1 (posture)**
- RMLO records say plainly the licence is never looked up (`server/routes-note-origination.ts:52-53`).
- **N-G1.** Above 5 dwelling-secured consumer extensions in a calendar year, activation is refused
  unless **AcreOS's founder** records a `threshold_release` (`shared/notes/sellerFinanceGate.ts:45-48`,
  `:418-428`; writable only by a founder, `server/routes-note-origination.ts:293-310`). The refusal tells
  the customer the cure is "A founder threshold release recorded for this organization" (`:426`). The
  only path for a customer to become a Reg Z creditor runs through an AcreOS person's approval: AcreOS
  becomes a party to the customer's regulated lending decision. The ruling is a build-coordinator ruling
  (`docs/evidence/2026-11-09/notes-v2-leg3-step0.md:474-477`), not a founder posture decision on this
  question. Either the cure becomes the operator's own recorded attestation (creditor duties accepted),
  or AcreOS refuses outright. **Founder ruling.**

### N-E2: servicing duties. **TOOL** on identity and sends; **GAP N-G2** (statute claim), **N-G7** (legend audience)
- **Statements go out as the lender.** `purpose: "counterparty"` (`server/services/periodicStatements/delivery.ts:19-26`, `:628`);
  without the org's own identity the send is refused and terminal (`orgIdentityBlock.ts:11-17`). The PDF
  names the org as "Servicer" (`periodicStatements/pdf.ts:202`).
- **N-G2.** Every statement's footer says "This statement is provided pursuant to 12 C.F.R. §1026.41"
  (`pdf.ts:211-213`). For the originated book the predicate always qualifies — "AcreOS is always the
  servicer for this vertical" (`predicate.ts:68-80`) — so raw-land and business-purpose notes print the
  citation too. AcreOS's own ruling says raw-land contracts-for-deed, "the typical AcreOS originated
  note", are **outside** §1026.41 (`docs/legal/acquired-notes-1026-41-ruling.md:25`). AcreOS-authored text
  asserts a regulatory basis its own record contradicts. Pure code cure: print the citation only when the
  predicate found the loan in scope (consumer purpose + dwelling), else a neutral "monthly statement".
- **Early intervention (day 36) is a flag, never a send**: "NO message has been sent… THE OPERATOR MUST
  MAKE THE CONTACT" (`server/services/respa/earlyIntervention.ts:9-20`, `:212`). TOOL.
- **Escrow.** AcreOS holds no escrow funds; the §1024.17 analysis is a read-only worksheet, the annual
  statement builder is deliberately unwired, "nothing here discharges the delivery duty — the operator
  does that" (`server/routes-notes.ts:3684-3689`); acquired book refused rather than fabricated
  (`:3699-3705`). No client caller (grep `escrow-analysis` in `client/src`: none). TOOL. Caveat: its
  output phrases duties as imperatives ("Servicer MUST spread…", `server/services/respaEscrowAnalysis.ts:289`)
  under the federal cap only (`statuteRegister.ts:341`).
- **Payoff.** One canonical engine (`server/services/notes/servicedNotePayoff.ts:1-16`). The payoff
  letter is signed by the lender and says "AcreOS does not receive or hold payoff funds"
  (`server/services/settlementRail/documents.ts:126-155`, `:149`). TOOL.
- **Borrower messages** route to the lender's team (`server/services/borrowerMessageNotify.ts:4-22`).
  No error-notice / information-request classification exists (grep for "notice of error",
  "qualified written request", "1024.35": none). **UNKNOWN**: name the duty as the lender's.
- **E-delivery consent:** the statement notice is emailed automatically each cycle; the delivery path
  reads no borrower consent to electronic delivery (grep `consent|electronic` in `delivery.ts`: only
  `:626`, unrelated). **UNKNOWN** *(to confirm with counsel)*; the lender's duty, name it in the rider.
- Posture note: the ruling says "AcreOS does **not** elect this exemption; we generate statements
  regardless" (`acquired-notes-1026-41-ruling.md:22`). The small-servicer election is the lender's,
  not AcreOS's. Wording, founder item.

### N-E3: servicing transfer. **TOOL** for wind-down; **UNKNOWN** for sale
- Wind-down: the borrower is told to pay the lender directly, on the lender's own identity, refused
  without one (`server/services/borrower/servicingWindDownBorrowerNotice.ts:1-10`, `:28-36`).
- Note sale: the assignment route generates paper and records metadata only
  (`server/routes-notes.ts:2721-2808`); nothing produces or reminds about a transfer notice to the
  borrower (grep "goodbye letter|1024.33|notice of transfer": only `legalIntelligence.ts`). Name it as
  the seller's/buyer's duty in the rider.

### N-E4: collection conduct. **TOOL**
- Every borrower collection notice waits for a human tap at every stance (`server/services/financeAgent.ts:617-632`,
  founder decision 2026-09-02 #3). Email needs the org's own identity (`:663-668`); every send goes
  through the comms chokepoint as `purpose: "servicing"` (`:682-698`). SMS servicing texts must reach the
  borrower of record, honour STOP and recipient quiet hours (`server/services/smsService.ts:287-309`)
  and the org's own Twilio (`:406`).
- Notice content is deterministic, no LLM; a missing amount is said in words, never "$0.00"
  (`server/services/borrowerNotices.ts:144-151`). From 30 days late the mini-Miranda is injected and
  cannot be switched off (`:41-50`, `:110-113`). The demand letter defers cure periods to state law
  (`:212-217`). The letter rung is a document, never claimed as mailed (`:57-61`; `financeAgent.ts:652-654`).
- The acquired book sends nothing: "THE NO-SENDS FENCE" (`server/services/notes/delinquencyLadder.ts:25-30`);
  default review is an operator act (`:9-12`). So for bought non-performing paper, AcreOS never
  speaks to the borrower.
- **Low N-G9:** with a blank org name the notice signs off "Your note servicer"
  (`borrowerNotices.ts:139-142`): a collection notice with no identified creditor. Code cure: refuse.
- Not modelled: bankruptcy stay, cease-contact and dispute holds (no flag found). Mitigated by the tap.
  Name as the lender's duty.

### N-E5: late fees. **TOOL** for non-pyramiding; **GAP N-G5** (no cap check)
- AcreOS assesses fees itself, daily, from the note's configured fee (`server/services/notes/servicedLateFees.ts:1-29`,
  `:89`, `:112`), and the fee flows into payoff and statements (`:24-25`). No state late-fee cap or
  warning is read on this book (grep `late.fee.cap|maxLateFee` in `server/`: rental hits only). The rental
  book caps to the statutory maximum (`server/routes-rent-ledger.ts:1739-1740`).
- **N-G5.** An over-cap contractual fee is assessed and billed automatically. Cure in two parts: a
  code-side warning/acknowledgement at note activation that caps are state-set and unchecked (pure code),
  and cap data (counsel/founder).
- **Low N-G10:** the statute register still calls the non-pyramiding guard "BUILT, NOT WIRED… pending
  owner decision OD-8" (`shared/governance/statuteRegister.ts:228`), but production calls it
  (`servicedLateFees.ts:38`, `:112`; founder ruling 2026-09-29 #6, `:2-3`). The visible-exposure register
  has drifted.

### N-E6: usury / TILA / ATR. **TOOL** (land file L-E1)
- Unchanged: `originationGate.ts:51-55`; usury INDETERMINATE `complianceGate.ts:139-144`. Not re-read beyond
  `originationGate.ts:51-55`.

### N-E7: SCRA. **GAP N-G3**
- Recording an `scra_checked` action sets `scraActiveDuty` from a regex over the operator's free-text
  note: `/active.duty/i` (`server/routes-notes.ts:3060-3068`). "DMDC: AD confirmed" or "on active
  service" records **not** active duty; the loss-mit card then shows a green check and "Cleared"
  (`client/src/components/note-loss-mit-card.tsx:206-215`). AcreOS derives a protected legal status from
  prose and badges it. Pure code cure: an explicit operator-chosen boolean (the case-create route already
  takes one, `routes-notes.ts:2965-2966`), and a "recorded by you" label instead of "Cleared".
- No note-side foreclosure tool exists to gate; the tax-side hold is real (`statuteRegister.ts:576`).

### N-E8: borrower privacy and the DPA. **MET in part; GAP (paper)**
- DPA §2.4 names "The Controller's borrowers (seller-finance note obligors)"
  (`docs/legal/data-processing-agreement.md:56`), and §2.1 names servicing (`:42`). MET for borrowers as
  data subjects.
- Not covered: §2.3's categories (`:47-52`) omit government identifiers, yet borrower SSN/EIN/ITIN are
  stored encrypted (`shared/schema/notes-vertical.ts:167-170`; `shared/schema.ts:662-663`). "Seller-finance
  note obligors" does not plainly cover obligors on **acquired** paper. **FOUNDER ITEM.**
- The AcreOS-branded borrower portal (`client/src/pages/borrower-portal.tsx:318`, `:418-427`) shows the
  borrower no privacy notice or terms (grep `privacy|terms` in the page: none). The privacy policy speaks
  only to customers and their leads (`docs/legal/privacy-policy.md:19`). Who gives the borrower a
  privacy notice is the lender's GLBA-type duty; the portal's own collection of borrower data needs a
  stated basis. **FOUNDER ITEM.**

### N-E9: payment processing. **TOOL**
- Every customer-money Stripe call is scoped to the lender's connected account and refuses a platform
  take (`server/services/customerMoneyRouting.ts:339-351`); borrower card checkout at
  `server/routes-borrower.ts:837`, `:929`, read-side `:984`; ACH mandates and debits on the lender's
  account (`server/services/achMandateSetup.ts:267`; `server/services/achAutopay.ts:1302`). The line item
  names who collects: "Collected by {lender}; AcreOS is the software your lender uses and does not take a
  cut" (`customerMoneyRouting.ts:408-409`), repeated at the pay button (`borrower-portal.tsx:1115-1116`).
- Servicer remittances to note owners are draft records only; no money moves
  (`server/services/servicerRemittance.ts:1-21`; no payout/transfer call in that file or `routes-servicer.ts`).

### N-E10: tax reporting. **TOOL** for 1099-INT; **GAP N-G6** (borrower 1098), **N-G8** (transmitter)
- 1099-INT batch is withheld pending review (`server/routes-accounting.ts:241-245`).
- **N-G6.** A borrower can download a "Form 1098 - Mortgage Interest Statement" from the portal on
  demand (`server/routes-borrower.ts:1842-1845`; `server/services/borrower/statementPdf.ts:121-179`),
  gated only on the lender having a tax identity on file (`server/services/form1098Batch.ts:1657-1671`).
  The lender-side batch returns counts only, no artifact (`routes-accounting.ts:354-382`), and has no
  client caller (grep `1098-batch` in `client/src`: none). AcreOS furnishes a tax statement in the
  lender's name with no lender act, and nothing ties it to what the lender files. The copy does say
  "for informational purposes… consult your tax advisor" (`statementPdf.ts:179`). **Founder posture,
  then code** (e.g. borrower copy only after the lender marks the year's 1098s issued).
- **N-G8 (latent).** The FIRE transmitter record uses the lender's name and TIN but the Transmitter
  Control Code from one platform env var, defaulting to "00000" (`form1098Batch.ts:1124-1137`; same in
  `form1099Batch.ts:556`). Set, it is AcreOS's TCC under the lender's identity (AcreOS as transmitter);
  unset, a placeholder in a filing artifact. The 1098 route discards the file; the 1099 path is fenced.
  Pure code cure: refuse without an org-supplied TCC.

### N-E11: note sale / assignment / lien release. **TOOL** for assignment; **GAP N-G4** (lien release)
- The Allonge + Assignment PDF carries `DISCLAIMER_DOCUMENT_TEMPLATE` (`server/services/noteAssignmentPdf.ts:28`,
  `:172`) and states it is not county-recordable as generated (`:9-16`). Assignor is the org
  (`routes-notes.ts:2756-2764`).
- **N-G4 (latent).** The lien release — a recordable "SATISFACTION OF MORTGAGE / RELEASE OF LIEN"
  that "certifies" satisfaction and directs the recorder (`settlementRail/documents.ts:205-247`) —
  carries no legend: `settlementRail/` imports nothing from `legalDisclaimers` (grep: none). The W-G4
  cure (`f8c97ea53`) did not reach this generator. Route `POST /api/notes/:id/lien-release`
  (`settlementRail/routes.ts:164-195`), owner/admin; no client caller. Pure code cure.
- Physical mail of rail letters goes through the one mail lane under the org's verified identity
  (`settlementRail/delivery.ts:8-20`). TOOL.

### N-E12: credit reporting. **TOOL (not touched)**
- No furnishing code: a grep for Metro 2 / bureau names across `server`, `shared`, `client/src` finds
  only a rental screening field (`shared/schema/rental.ts:123`). AcreOS does not furnish. Name it in the
  rider so a lender knows furnishing is theirs.

### N-E13: third-party servicing by the customer. **UNKNOWN**
- The servicer module records owners of record, remittances and per-state licences
  (`server/routes-servicer.ts:1-25`); `servicer_licenses` is read by nothing outside its own routes, and
  there is no client caller of `/api/servicer`. Built-but-unwired; whether a customer needs a licence is
  theirs *(to confirm with counsel)*.

### Pax. **TOOL**
- Note tools never contact a borrower: "no reminder, no payoff letter, no lien release, no notice"
  (`server/ai/notesTools.ts:24-27`). Persona: "Compliance posture is a flag, not advice… never give
  legal advice" (`server/services/pax/personas.ts:333-335`). The reminder ask a tap replays is the same
  gated path (`financeAgent.ts:617-632`).

### Borrower-facing artifact sweep (legend / sufficiency claim / identity)

| Artifact | (i) Legend | (ii) Sufficiency claim | (iii) Sent as |
|---|---|---|---|
| §1026.41 statement PDF | `DISCLAIMER_WORKSHEET`, operator-addressed (`pdf.ts:220`) | "provided pursuant to §1026.41" (N-G2) | Lender (`delivery.ts:628`) |
| Reminder / late / final / demand notices | none (lender's letter) | none; defers to state law (`borrowerNotices.ts:216`) | Lender, after a tap |
| Payoff letter | none | none | Lender signature (`documents.ts:153-154`); mail lane = org's verified sender |
| Lien release | **none** (N-G4) | "certifies… hereby RELEASED" is the lender's words | Operator records it |
| Portal account statement PDF | **none** (`statementPdf.ts:180-262`) | none | Download |
| Portal Form 1098 copy | "informational… consult your tax advisor" (`:179`) | none | Download, no lender act (N-G6) |
| Batch Form 1098 PDF | none; "being reported to the IRS" (`form1098Batch.ts:1035-1041`) | IRS Copy B wording | Not returned by route |
| Assignment + allonge | `DISCLAIMER_DOCUMENT_TEMPLATE` (`noteAssignmentPdf.ts:172`) | none | Download |
| Wind-down notice | n/a | none | Lender (`servicingWindDownBorrowerNotice.ts:30`) |
| Portal page | `RequiredDisclaimer type="worksheet"` (`borrower-portal.tsx:1008`) | none | — |

No artifact says "compliant", "RESPA-compliant", "legally binding", "meets requirements" or
"attorney-approved" (grep over the notes services, settlement rail, borrower routes and client pages:
code comments only, e.g. `routes-borrower.ts:1926`).

**N-G7 (low-medium, code).** The legends are written to the operator, and borrowers read them. The
portal tells the borrower the figures were "computed from data you provided. Verify… with your attorney
or CPA" (`client/src/components/required-disclaimer.tsx:38`). The lender's §1026.41 statement tells the
borrower it "may be incomplete or contain errors" (`legalDisclaimers.ts:38-42` via `pdf.ts:220`). The
portal account statement and payoff letter say nothing about who AcreOS is. Cure: one borrower-addressed
constant, built from the sentence the portal already uses ("AcreOS is the software your lender uses",
`borrower-portal.tsx:1115`), on every borrower artifact.

## 3. Terms needs

| Edge | What the Terms / in-product text must say | Status |
|---|---|---|
| N-E1 | The operator is the creditor; exclusions and RMLO engagement are the operator's claims. | In-product **MET** (`routes-note-origination.ts:52-53`). Creditor-threshold release posture: **FOUNDER ITEM** (N-G1). Rider: **FOUNDER ITEM** (FI-6). |
| N-E2 | Servicing tool, not servicer of record; the lender owns statements, early-intervention contact, escrow, payoff accuracy, error/information requests, e-delivery consent, the small-servicer election. | In-product **MET** for identity (`pdf.ts:202`; `earlyIntervention.ts:9-20`). ToS **FOUNDER ITEM**: §2 lists "note servicing" (`terms-of-service.md:22`) beside "not a … servicer" (`:24`); no allocation of servicing duties. N-G2 is code. |
| N-E3 | Transfer notices on sale/assignment are the parties'. | **FOUNDER ITEM** (rider). |
| N-E4 | The lender owns collection-law compliance, cure periods, bankruptcy and cease-contact holds. | In-product **MET** (`borrowerNotices.ts:216`; tap gate). ToS §12 indemnity covers "communications" generally (`terms-of-service.md:175`). Rider: **FOUNDER ITEM**. |
| N-E5 | Late-fee terms and state caps are the lender's. | **GAP N-G5** (code warning) + **FOUNDER ITEM** (cap data / rider). |
| N-E7 | SCRA checks and protections are the lender's. | **GAP N-G3** (code). Rider: **FOUNDER ITEM**. |
| N-E8 | DPA covers borrowers, acquired-note obligors and government IDs; borrower privacy notice is the lender's. | Borrowers **MET** (`data-processing-agreement.md:56`). IDs and acquired obligors: **FOUNDER ITEM**. Portal privacy/terms for borrowers: **FOUNDER ITEM**. |
| N-E9 | Money moves only on the lender's own account. | **MET** in product (`borrower-portal.tsx:1115-1116`; `customerMoneyRouting.ts:408-409`). ToS: **FOUNDER ITEM** (FI-6). |
| N-E10 | Tax forms are the lender's filing; AcreOS is not a transmitter. | 1099-INT fence **MET**. N-G6 posture **FOUNDER ITEM**; N-G8 code. |
| N-E11 | Assignment, allonge and release are templates; recording is the customer's. | Assignment **MET** (`noteAssignmentPdf.ts:172`). Lien release **GAP N-G4** (code). |
| N-E12 | AcreOS does not furnish to credit bureaus; furnishing is the lender's. | **FOUNDER ITEM** (one rider line). |
| N-E13 | Licensing to service others' notes is the customer's. | **FOUNDER ITEM** (rider). |
| all | Counsel review of ToS v1.0; §17 rewrite. | **FOUNDER ITEM** FI-1, FI-2 (`terms-of-service.md:252`, `:224`). |

## 4. Ranked GAP list

| Rank | ID | Severity | Defect | Where | Cure |
|---|---|---|---|---|---|
| 1 | N-G1 | **MED-HIGH (posture)** | A customer's 6th+ dwelling-secured consumer extension in a year is cured only by an AcreOS founder "threshold release": AcreOS approves a regulated credit decision. | `shared/notes/sellerFinanceGate.ts:418-428`; `server/routes-note-origination.ts:293-310` | Founder ruling |
| 2 | N-G2 | **MEDIUM** | Every originated-note statement says "provided pursuant to 12 C.F.R. §1026.41", including raw-land notes AcreOS's own ruling puts outside §1026.41. | `periodicStatements/pdf.ts:211-213`; `predicate.ts:68-80`; ruling `:25` | Code |
| 3 | N-G3 | **MEDIUM** | SCRA active-duty status inferred by regex from free text; UI badges "Cleared". | `server/routes-notes.ts:3060-3068`; `note-loss-mit-card.tsx:206-215` | Code |
| 4 | N-G6 | **MEDIUM (posture)** | Borrower can pull a "Form 1098" in the lender's name with no lender act; lender batch returns no artifact. | `routes-borrower.ts:1842-1845`; `statementPdf.ts:121-179`; `routes-accounting.ts:354-382` | Founder, then code |
| 5 | N-G5 | **MEDIUM** | Late fees auto-assessed from the note's term with no state-cap check or warning (rental book caps). | `notes/servicedLateFees.ts:89`, `:112` | Code (warning) + founder/counsel (data) |
| 6 | N-G4 | **MEDIUM (latent)** | Lien release (recordable, "certifies") has no legend; W-G4 cure missed the settlement rail. API-only. | `settlementRail/documents.ts:205-247`; `routes.ts:164-195` | Code |
| 7 | N-G7 | LOW-MED | Operator-addressed legends shown to borrowers ("data you provided", "may contain errors"); account statement and payoff letter say nothing of AcreOS's role. | `required-disclaimer.tsx:38`; `pdf.ts:220`; `statementPdf.ts:180-262` | Code |
| 8 | N-G8 | LOW (latent) | FIRE transmitter: platform `IRS_TCC` env (default "00000") paired with the lender's name/TIN. | `form1098Batch.ts:1124-1137`; `form1099Batch.ts:556` | Code |
| 9 | N-G9 | LOW | Blank org name → notice signed "Your note servicer". | `borrowerNotices.ts:139-142` | Code |
| 10 | N-G10 | LOW | Statute register says the late-fee guard is unwired / OD-8 pending; production calls it. | `statuteRegister.ts:228` vs `servicedLateFees.ts:38`, `:112` | Code/doc |
| — | N-E2/E3/E13 | UNKNOWN | No error-notice handling, no e-delivery consent read, no sale transfer notice, unwired servicer licences. | see §2 | Rider naming |

**Pure code cures (no ruling needed):** N-G2, N-G3, N-G4, N-G7, N-G8, N-G9, N-G10, and the warning half
of N-G5. **Founder rulings first:** N-G1, N-G6, and the cap-data half of N-G5.

**Founder items (legal text is founder-only):**
- **FI-N1. Notes Terms rider** (joins FI-6): servicing tool, not servicer of record. The lender owns
  statement, early-intervention, escrow, payoff, error-notice, e-delivery-consent and transfer-notice
  duties; collection law, bankruptcy and cease-contact holds; late-fee caps; SCRA; 1098 / 1099 filing;
  credit furnishing; servicer licensing when servicing for others. Money never touches AcreOS.
- **FI-N2.** DPA §2.3 / §2.4: add government identifiers and acquired-note obligors (joins FI-8).
- **FI-N3.** Borrower-facing privacy notice and terms of use for the portal, or a stated lender-supplied
  basis.
- **FI-N4.** N-G1 posture (threshold release) and the ruling memo's "AcreOS does not elect this exemption"
  wording (`acquired-notes-1026-41-ruling.md:22`).
- **FI-N5.** N-G6 posture (borrower 1098 copy without a lender act).
- Shared: FI-1 (counsel review), FI-2 (§17), FI-6's "servicing tool, not servicer" line, FI-10 (versioned
  acceptance).

## 5. Overall verdict

**Not PROVEN.** Money custody, send identity, the tap on every collection notice and the acquired-book
no-sends fence keep AcreOS the tool on the rails that move money and speak to borrowers. To make (f)
PROVEN for note_investor: rule N-G1 and N-G6; ship the code cures N-G2, N-G3, N-G4, N-G7 and the N-G5
warning; land FI-N1 to FI-N3 with FI-1, FI-2 and FI-6.
