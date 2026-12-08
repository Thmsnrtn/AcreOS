/**
 * The /learn product-claim register — every sentence on a public /learn page
 * that says what AcreOS (or Pax) DOES, and the code that makes it true.
 *
 * WHY THIS EXISTS (bar (g) claims pass, 2026-12-08; founder ruling item 19)
 * -------------------------------------------------------------------------
 * `scripts/audit-learn-pages.ts` used to check only § citations, so a product
 * claim with no § token passed unread. That is how /learn/land-flipping/new-mexico
 * came to promise a 33-county assessor pre-load, a BLM master-title check, NM
 * contract servicing and a Pax water-rights watch — none of which existed — and
 * how TX claimed a transfer-tax default (Texas has no transfer tax) and AR/FL a
 * "live-verified statewide layer, every county" while every statewide source was
 * gated. See docs/evidence/2026-12-08/claims-pass-land_flipper.md.
 *
 * THE RULE (enforced by the audit, Pass 3):
 *   - POPULATION: every sentence of every page's `valueProp`, plus every
 *     sentence anywhere on the page (sources excluded) that names AcreOS or Pax.
 *     Sentences are split by LEARN_SENTENCE_SPLIT, the one splitter both sides use.
 *   - Each such sentence must appear here VERBATIM (completeness). An edited or
 *     new product sentence fails until it is reviewed and registered.
 *   - A registered sentence that no longer appears on any page fails (staleness).
 *   - `capabilities`: each named capability's proof pointers must resolve — the
 *     file exists and, comments stripped, contains the token. A proof is the code
 *     the claim rests on: a registered job, a mounted route, a gate's refusal.
 *   - `disclaimer`: a sentence that only says what AcreOS does NOT do. It must
 *     carry a negation, so a positive claim cannot be filed here to dodge proof.
 *
 * What this does NOT prove: that the proof token behaves as the sentence says.
 * It proves the claim names something that exists and was reviewed against it;
 * behaviour stays the job of each capability's own tests.
 */

export const LEARN_SENTENCE_SPLIT = /(?<=[.!?])\s+(?=[A-Z])/;
export const LEARN_PRODUCT_SUBJECT = /\b(AcreOS|Pax)\b/;

export interface LearnProof {
  file: string;
  contains: string;
}

export const LEARN_CAPABILITIES: Record<string, readonly LearnProof[]> = {
  "free-federal-parcel-check": [
    { file: "client/src/App.tsx", contains: 'path="/tools/parcel-check"' },
    { file: "server/routes-public-parcel-check.ts", contains: 'flood_zone: "FEMA NFHL"' },
    { file: "server/routes-public-parcel-check.ts", contains: 'soil: "USDA SSURGO"' },
  ],
  "county-seeds-az": [
    { file: "server/services/parcel.ts", contains: 'county: "Cochise"' },
    { file: "server/services/parcel.ts", contains: 'county: "Yuma"' },
  ],
  "county-seeds-nm": [
    { file: "server/services/parcel.ts", contains: 'county: "Bernalillo"' },
    { file: "server/services/parcel.ts", contains: 'county: "Curry"' },
  ],
  "county-discovery-weekly": [
    { file: "server/jobs/runScheduledJobs.ts", contains: "startCountyCoverageJobs(" },
  ],
  "statewide-gated": [
    { file: "server/services/openData/statewideSourceRegistry.ts", contains: "AR: gated(" },
    { file: "server/services/openData/statewideSourceRegistry.ts", contains: "FL: gated(" },
  ],
  "lcs-daily-30d-rescore": [
    { file: "server/jobs/runScheduledJobs.ts", contains: "startLandCreditScoreRecalcJob();" },
    { file: "server/jobs/landCreditScoreRecalculation.ts", contains: "STALE_DAYS = 30" },
  ],
  "closing-cost-state-defaults": [
    { file: "server/services/countyRecordingFees.ts", contains: "STATE_RECORDING_FEE_PER_PAGE" },
    { file: "server/services/closingCostEstimator.ts", contains: "proratedTaxes" },
  ],
  "fl-doc-stamps-miami-dade": [
    { file: "shared/regulatory/transferTax.ts", contains: '"FL|Miami-Dade"' },
    { file: "server/services/closingCostEstimator.ts", contains: "estimateTransferTax" },
  ],
  "tx-no-transfer-tax-recording-overrides": [
    { file: "shared/regulatory/transferTax.ts", contains: 'TX: none("TX"' },
    { file: "server/services/countyRecordingFees.ts", contains: '"TX|Harris"' },
    { file: "server/services/countyRecordingFees.ts", contains: '"TX|Travis"' },
  ],
  "tx-cfd-refused-and-dispatch-blocked": [
    { file: "server/services/documents.ts", contains: "throw new DisclosureRequiredError(requirement)" },
    { file: "server/routes-doc-system.ts", contains: "checkDisclosure(state, docType" },
  ],
  "workflow-live-triggers": [
    { file: "shared/workflow-live-triggers.ts", contains: '"lead.created"' },
    { file: "shared/workflow-live-triggers.ts", contains: '"payment.missed"' },
    { file: "shared/workflow-live-triggers.ts", contains: '"deal.stage_changed"' },
  ],
  "deal-usury-at-creation": [{ file: "server/routes-deals.ts", contains: "checkUsury(" }],
  "note-usury-with-property-state": [{ file: "server/routes-finance.ts", contains: "checkUsury(" }],
  "note-atr-pending": [{ file: "server/routes-finance.ts", contains: "claimsAtrBasis" }],
  "reg-z-monthly-statements": [
    { file: "server/jobs/runScheduledJobs.ts", contains: "startPeriodicStatementsMonthlyJob();" },
  ],
  "dunning-ladder-with-federal-notice": [
    { file: "server/services/financeAgent.ts", contains: "BORROWER_LADDER" },
    { file: "server/services/borrowerNotices.ts", contains: "This is an attempt to collect a debt" },
  ],
  "nightly-delinquency-aging": [
    { file: "server/jobs/runScheduledJobs.ts", contains: "startAcquiredNoteAgingJob();" },
  ],
  "borrower-portal-own-processor": [
    { file: "server/routes-borrower.ts", contains: "buildBorrowerCardCheckoutParams" },
    { file: "server/services/stripeConnect.ts", contains: 'type: "standard"' },
  ],
  "ach-autopay": [{ file: "server/jobs/runScheduledJobs.ts", contains: "startAchAutopayJob();" }],
  "payoff-quotes-with-inputs": [
    { file: "server/services/notes/servicedNotePayoff.ts", contains: "computePayoffQuote" },
  ],
  "loss-mit-case-files": [{ file: "server/routes-notes.ts", contains: '"/api/notes/:id/loss-mit-case"' }],
  "csv-lead-import": [
    { file: "server/routes-import-export.ts", contains: 'api.post("/api/import/:entityType/preview"' },
  ],
};

export type LearnClaimEntry =
  | { capabilities: readonly (keyof typeof LEARN_CAPABILITIES)[] }
  | { disclaimer: string };

const FED: LearnClaimEntry = { capabilities: ["free-federal-parcel-check"] };

export const LEARN_PRODUCT_CLAIMS: Record<string, LearnClaimEntry> = {
  // ── county pages ────────────────────────────────────────────────────────
  "AcreOS runs all three on every parcel — here is the county-level read, with sources.": FED,
  "Cochise County reference read, sampled at the county centroid from the same free federal datasets AcreOS runs on every parcel": FED,
  "Navajo County reference read, sampled at the county centroid from the same free federal datasets AcreOS runs on every parcel": FED,
  "Brewster County reference read, sampled at the county centroid from the same free federal datasets AcreOS runs on every parcel": FED,
  "The only reliable answer is the parcel's own FEMA NFHL zone, which the free AcreOS parcel check pulls in seconds.": FED,
  "AcreOS runs them on every parcel at no cost; you only reach for paid data providers once your deal volume earns it.": FED,
  "Statewide reference, sampled from the same free federal datasets AcreOS runs on every parcel": FED,

  // ── land-flipping / arizona ─────────────────────────────────────────────
  "AcreOS ships Arizona land flipping on verified rails: seeded county parcel services for Maricopa, Pima, Cochise, Santa Cruz, Mohave, La Paz and Yuma counties with an autonomous weekly discovery job that self-verifies new county GIS endpoints, a Land Credit Score on every parcel AcreOS touches (rescored by a daily job once a score is 30 days old), closing-cost estimates from Arizona state defaults, and workflow templates that fire on real events — lead stored, payment missed, deal closed.":
    { capabilities: ["county-seeds-az", "county-discovery-weekly", "lcs-daily-30d-rescore", "closing-cost-state-defaults", "workflow-live-triggers"] },
  "Seller-finance deals are usury-checked at creation, and the note-servicing stack (statements, dunning ladder with the federal debt-collection notice, borrower portal) takes over after the flip.":
    { capabilities: ["deal-usury-at-creation", "reg-z-monthly-statements", "dunning-ladder-with-federal-notice", "borrower-portal-own-processor"] },
  "Arizona flood risk concentrates in FEMA-mapped washes and floodplains rather than broad coastal zones; AcreOS pulls the NFHL zone for any parcel so you check it before, not after, the buy.": FED,

  // ── land-flipping / arkansas ────────────────────────────────────────────
  "AcreOS has an Arkansas statewide parcel layer seeded, but it stays gated — no lookup uses it — until its data-use clearance is recorded.":
    { capabilities: ["statewide-gated"] },
  "For the parcels AcreOS does read: a Land Credit Score on every parcel it touches (rescored by a daily job once a score is 30 days old), closing-cost estimates from Arkansas state defaults, and workflow templates firing on real events from lead stored through deal closed.":
    { capabilities: ["lcs-daily-30d-rescore", "closing-cost-state-defaults", "workflow-live-triggers"] },
  "Seller-finance deals are usury-checked before they save, and the servicing stack afterward — Reg-Z statements, the deterministic dunning ladder, the borrower portal — is the same refuse-first machinery every state gets.":
    { capabilities: ["deal-usury-at-creation", "reg-z-monthly-statements", "dunning-ladder-with-federal-notice", "borrower-portal-own-processor"] },
  "Interior-highland Ultisols are clay-rich and low-fertility; Delta Alfisols are more fertile but sit in flood-prone bottomland — AcreOS surfaces the SSURGO map unit per parcel either way.": FED,
  "Arkansas flood risk concentrates in the Mississippi Alluvial Plain and Delta; AcreOS pulls the FEMA NFHL zone for any parcel so a bottomland flag surfaces before you buy.": FED,

  // ── land-flipping / florida ─────────────────────────────────────────────
  "AcreOS has a Florida statewide parcel layer seeded, but it stays gated — no lookup uses it — until its data-use clearance is recorded.":
    { capabilities: ["statewide-gated"] },
  "Every parcel AcreOS touches gets a Land Credit Score, rescored by a daily job once a score is 30 days old.":
    { capabilities: ["lcs-daily-30d-rescore"] },
  "The closing-cost worksheet computes doc stamps on deeds (with Miami-Dade's own rate), recording fees from the state default, and prorated taxes, labeled as estimates.":
    { capabilities: ["fl-doc-stamps-miami-dade", "closing-cost-state-defaults"] },
  "Workflow templates fire on real events — lead stored, payment missed, deal closed — and seller-finance deals are usury-checked at creation before the note-servicing stack (Reg-Z statements, deterministic dunning, borrower portal) takes over.":
    { capabilities: ["workflow-live-triggers", "deal-usury-at-creation", "reg-z-monthly-statements", "dunning-ladder-with-federal-notice", "borrower-portal-own-processor"] },
  "AcreOS's closing worksheet computes recording fees from the statewide default only, with no county recording-fee override, so county surcharges are yours to verify with the clerk.":
    { capabilities: ["closing-cost-state-defaults"] },
  "Florida's flatwood Spodosols and sandy Entisols mean high water tables and drainage constraints — the buyer's septic and fill cost is real, and AcreOS surfaces the SSURGO map unit per parcel.": FED,
  "Low statewide elevation puts large areas in FEMA-mapped flood zones; AcreOS pulls the NFHL zone for any parcel so the flood flag and insurance implication surface before, not after, the buy.": FED,

  // ── land-flipping / new-mexico ──────────────────────────────────────────
  "AcreOS has county parcel services seeded for eight New Mexico counties — Bernalillo, Luna, Doña Ana, Otero, Chaves, Eddy, Lea and Curry — not all 33.":
    { capabilities: ["county-seeds-nm"] },
  "It does not check BLM master-title plats, does not track New Mexico real-estate-contract default notices, and does not watch water-rights conveyance: the checkerboard, water-rights and contract steps are your diligence and your counsel’s.":
    { disclaimer: "No master-title, NM real-estate-contract or water-rights-watch code exists (claims pass 2026-12-08, L-13)." },
  "Closing-cost estimates use the New Mexico state recording-fee default, with no per-county schedule.":
    { capabilities: ["closing-cost-state-defaults"] },
  "Arid-zone Aridisols and Entisols mean low organic matter and frequent caliche layers — perc-test and septic feasibility are the buyer's diligence cost, and AcreOS surfaces the SSURGO map unit per parcel.": FED,
  "New Mexico flood risk concentrates in arroyos and river floodplains rather than broad coastal zones; AcreOS pulls the FEMA NFHL zone for any parcel so a flash-flood corridor shows up before you buy.": FED,

  // ── land-flipping / texas ───────────────────────────────────────────────
  "AcreOS ships the Texas land-flipping toolkit as working rails, not promises: every parcel AcreOS touches gets a Land Credit Score (rescored by a daily job once a score is 30 days old), the closing-cost estimator applies no transfer tax — Texas has none — and carries Harris and Travis county recording-fee overrides, and workflow templates fire on real events — new lead stored, payment missed, deal closed.":
    { capabilities: ["lcs-daily-30d-rescore", "tx-no-transfer-tax-recording-overrides", "workflow-live-triggers"] },
  "AcreOS does not generate a Texas contract for deed: its generator refuses, because AcreOS does not author the statutory disclosure language, and a contract-for-deed document stays dispatch-blocked until that language is verified present.":
    { capabilities: ["tx-cfd-refused-and-dispatch-blocked"] },
  "Seller-finance deals are usury-checked before they save, and the dunning ladder that services your notes afterward is deterministic with the federal debt-collection notice built in.":
    { capabilities: ["deal-usury-at-creation", "dunning-ladder-with-federal-notice"] },
  "You can import each list into AcreOS as a CSV of leads.": { capabilities: ["csv-lead-import"] },
  "Vertisols are expansive shrink-swell clays common across central and coastal Texas — foundation and septic feasibility are the buyer's diligence cost, and AcreOS surfaces the SSURGO map unit per parcel.": FED,
  "Texas flood risk concentrates along the Gulf coast and river systems; AcreOS pulls the FEMA NFHL zone for any parcel so a coastal or bottomland flag shows up before you buy.": FED,

  // ── note-investing / california ─────────────────────────────────────────
  "AcreOS services California notes on the same refuse-first rails as every state: usury checked against the 50-state table when a note is created against a property with its state on file (a CSV import is not checked), Reg-Z periodic statements generated monthly with each exclusion recorded rather than guessed, and a five-rung borrower dunning ladder built from deterministic templates.":
    { capabilities: ["note-usury-with-property-state", "reg-z-monthly-statements", "dunning-ladder-with-federal-notice"] },
  "The borrower portal handles payments on your own connected processor, ACH autopay mandates, payoff quotes recorded with their inputs.":
    { capabilities: ["borrower-portal-own-processor", "ach-autopay", "payoff-quotes-with-inputs"] },
  "What AcreOS does not do is automate California foreclosure — loss-mitigation case files track that process; the filings are yours and your counsel's.":
    { capabilities: ["loss-mit-case-files"] },

  // ── note-investing / florida ────────────────────────────────────────────
  "AcreOS runs Florida note servicing mechanics-first: usury screening against the 50-state table when a note is created against a property with its state on file (a CSV import is not checked), monthly Reg-Z periodic statements with recorded skip reasons, delinquency aging recomputed nightly with alerts that fire only on real changes, and a deterministic five-rung dunning ladder with the federal debt-collection notice auto-injected.":
    { capabilities: ["note-usury-with-property-state", "reg-z-monthly-statements", "nightly-delinquency-aging", "dunning-ladder-with-federal-notice"] },
  "Borrowers pay through a portal on your own connected processor with ACH autopay; payoff quotes are recorded with the inputs that produced them.":
    { capabilities: ["borrower-portal-own-processor", "ach-autopay", "payoff-quotes-with-inputs"] },
  "Foreclosure itself stays with you and counsel — AcreOS tracks loss-mitigation case files and statuses, and does not compute foreclosure timelines.":
    { capabilities: ["loss-mit-case-files"] },

  // ── note-investing / georgia ────────────────────────────────────────────
  "AcreOS services Georgia notes on refuse-first rails: rate checked against the 50-state table when a note is created against a property with its state on file (a CSV import is not checked), monthly Reg-Z periodic statements with every exclusion recorded, nightly delinquency aging, and a five-rung deterministic dunning ladder with the federal debt-collection notice injected automatically at 30 days.":
    { capabilities: ["note-usury-with-property-state", "reg-z-monthly-statements", "nightly-delinquency-aging", "dunning-ladder-with-federal-notice"] },
  "The borrower portal covers payments on your own connected processor, ACH autopay, and recorded payoff quotes.":
    { capabilities: ["borrower-portal-own-processor", "ach-autopay", "payoff-quotes-with-inputs"] },
  "Georgia's non-judicial sale process itself is not automated — loss-mitigation case files track it while the legal steps stay with your counsel.":
    { capabilities: ["loss-mit-case-files"] },

  // ── note-investing / ohio ───────────────────────────────────────────────
  "AcreOS runs Ohio note servicing mechanics-first: usury screening against the 50-state table when a note is created against a property with its state on file (a CSV import is not checked), monthly Reg-Z periodic statements with recorded skip reasons, nightly delinquency aging with alerts only on real worsening, and a deterministic five-rung dunning ladder carrying the federal debt-collection notice automatically.":
    { capabilities: ["note-usury-with-property-state", "reg-z-monthly-statements", "nightly-delinquency-aging", "dunning-ladder-with-federal-notice"] },
  "Borrowers get a portal with payments on your own connected processor, ACH autopay, and payoff quotes recorded to a durable ledger.":
    { capabilities: ["borrower-portal-own-processor", "ach-autopay", "payoff-quotes-with-inputs"] },
  "Ohio's judicial foreclosure is not automated — AcreOS tracks the loss-mitigation case file while the filings stay with your counsel.":
    { capabilities: ["loss-mit-case-files"] },

  // ── note-investing / texas ──────────────────────────────────────────────
  "AcreOS runs the Texas note book end to end on rails that refuse before they fabricate: a note whose rate breaches the state usury table is refused when it is created against a property with its state on file, a note created with no ability-to-repay basis is saved as pending, never active, monthly Reg-Z periodic statements generate with every skip reason recorded, and the borrower dunning ladder escalates through five deterministic rungs with the federal debt-collection notice injected automatically at 30 days.":
    { capabilities: ["note-usury-with-property-state", "note-atr-pending", "reg-z-monthly-statements", "dunning-ladder-with-federal-notice"] },
  "Texas contract-for-deed paperwork is dispatch-blocked until the statutory disclosure language is verified present in the document.":
    { capabilities: ["tx-cfd-refused-and-dispatch-blocked"] },
  "Borrowers get a portal with payments on your own connected processor, ACH autopay, payoff quotes recorded to a durable ledger.":
    { capabilities: ["borrower-portal-own-processor", "ach-autopay", "payoff-quotes-with-inputs"] },
};
