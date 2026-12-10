/**
 * Persona vocabulary registry — JC#7 / VERTICAL-EXPANSION-PLAN.md primitive #2.
 *
 * Maps shared-concept keys to persona-specific copy. Pages opt into
 * persona-aware labels via the `useTerm(key)` hook; pages that haven't
 * migrated keep their hardcoded copy and continue to render correctly for
 * the default land-investor persona. Gradual rollout is the point — this
 * file should grow as surfaces opt in, not all at once.
 *
 * Keys are dotted scope.concept (e.g. "entity.lead", "pipeline.stage.closed").
 * Missing key for a persona falls through to land_investor; missing key
 * everywhere returns the key string itself so it's visible in dev.
 *
 * Why a registry vs. raw t-fn: TypeScript catches typos in keys at call
 * sites, and adding a new persona is a column-of-strings exercise rather
 * than chasing every call site.
 */

import type { Persona } from "@shared/models/auth";

type VocabularyMap = Partial<Record<Persona, string>>;

const VOCABULARY = {
  // Entities — what the user calls the things in their pipeline.
  "entity.lead": {
    land_investor: "Lead",
    // Note Investor vertical (Phase 5 §5): leads → note opportunities (a
    // tape entry / a single note offered for sale) rather than note
    // sellers. The seller of the tape is a relationship, not a pipeline
    // entity for note investors.
    note_investor: "Note opportunity",
    // Pillar K sub-personas. Originators see leads as prospective
    // borrowers (people they might lend to); servicers don't have a
    // lead funnel — they service existing notes, so the term collapses
    // to the note itself.
    note_originator: "Prospective borrower",
    note_servicer: "Serviced note",
    tax_delinquent: "Tax-delinquent owner",
    wholesaler: "Motivated seller",
    subdivider: "Lead",
    fix_flipper: "Distressed owner",
    landlord: "Lead",
  },
  "entity.lead.plural": {
    land_investor: "Leads",
    note_investor: "Note opportunities",
    note_originator: "Prospective borrowers",
    note_servicer: "Serviced notes",
    tax_delinquent: "Tax-delinquent owners",
    wholesaler: "Motivated sellers",
    subdivider: "Leads",
    fix_flipper: "Distressed owners",
    landlord: "Leads",
  },
  "entity.property": {
    land_investor: "Property",
    // Note investors think of the secured asset as collateral, not a
    // property — the collateral is the parcel that backs the note.
    note_investor: "Collateral",
    note_originator: "Collateral",
    note_servicer: "Collateral",
    tax_delinquent: "Property",
    wholesaler: "Subject property",
    subdivider: "Parent parcel",
    fix_flipper: "Project",
    landlord: "Rental",
  },
  "entity.property.plural": {
    land_investor: "Properties",
    note_investor: "Collateral",
    note_originator: "Collateral",
    note_servicer: "Collateral",
    tax_delinquent: "Properties",
    wholesaler: "Subject properties",
    subdivider: "Parent parcels",
    fix_flipper: "Projects",
    landlord: "Rentals",
  },
  // The /properties list (Map door). Every key fills all nine personas.
  // The small eyebrow over the list's headline.
  "properties.eyebrow": {
    land_investor: "Inventory",
    note_investor: "Collateral",
    note_originator: "Collateral",
    note_servicer: "Collateral",
    tax_delinquent: "Properties",
    wholesaler: "Subject properties",
    subdivider: "Parent parcels",
    fix_flipper: "Projects",
    landlord: "Rentals",
  },
  // The bulk "look the parcel up" action on the list. It is how a property
  // gets its map pin, so a house keeps it, in map words rather than boundary words.
  "properties.locate.label": {
    land_investor: "Fetch Boundaries",
    note_investor: "Fetch Boundaries",
    note_originator: "Fetch Boundaries",
    note_servicer: "Fetch Boundaries",
    tax_delinquent: "Fetch Boundaries",
    wholesaler: "Locate on Map",
    subdivider: "Fetch Boundaries",
    fix_flipper: "Locate on Map",
    landlord: "Locate on Map",
  },
  "properties.locate.aria": {
    land_investor: "Fetch parcel boundaries",
    note_investor: "Fetch parcel boundaries",
    note_originator: "Fetch parcel boundaries",
    note_servicer: "Fetch parcel boundaries",
    tax_delinquent: "Fetch parcel boundaries",
    wholesaler: "Locate properties on the map",
    subdivider: "Fetch parcel boundaries",
    fix_flipper: "Locate properties on the map",
    landlord: "Locate properties on the map",
  },
  "entity.deal": {
    land_investor: "Deal",
    note_investor: "Note acquisition",
    note_originator: "Origination",
    note_servicer: "Servicing event",
    tax_delinquent: "Tax certificate",
    wholesaler: "Assignment",
    subdivider: "Deal",
    fix_flipper: "Flip",
    landlord: "Acquisition",
  },
  "entity.deal.plural": {
    land_investor: "Deals",
    note_investor: "Note acquisitions",
    note_originator: "Originations",
    note_servicer: "Servicing events",
    tax_delinquent: "Tax certificates",
    wholesaler: "Assignments",
    subdivider: "Deals",
    fix_flipper: "Flips",
    landlord: "Acquisitions",
  },
  // The priced artefact a user puts in front of a counterparty.
  "entity.offer": {
    land_investor: "Offer",
    note_investor: "Offer",
    note_originator: "Note terms",
    note_servicer: "Offer",
    tax_delinquent: "Bid",
    wholesaler: "Offer",
    subdivider: "Offer",
    fix_flipper: "Offer",
    landlord: "Offer",
  },
  "entity.offer.plural": {
    land_investor: "Offers",
    note_investor: "Offers",
    note_originator: "Note terms",
    note_servicer: "Offers",
    tax_delinquent: "Bids",
    wholesaler: "Offers",
    subdivider: "Offers",
    fix_flipper: "Offers",
    landlord: "Offers",
  },
  // The counterparty on the disposition side.
  "entity.buyer": {
    land_investor: "Buyer",
    note_investor: "Note buyer",
    note_originator: "Note buyer",
    note_servicer: "Buyer",
    tax_delinquent: "Buyer",
    wholesaler: "Cash buyer",
    subdivider: "Lot buyer",
    fix_flipper: "Buyer",
    landlord: "Buyer",
  },
  "entity.buyer.plural": {
    land_investor: "Buyers",
    note_investor: "Note buyers",
    note_originator: "Note buyers",
    note_servicer: "Buyers",
    tax_delinquent: "Buyers",
    wholesaler: "Cash buyers",
    subdivider: "Lot buyers",
    fix_flipper: "Buyers",
    landlord: "Buyers",
  },
  // Pipeline scope — what the user thinks of as "their pipeline".
  "pipeline.label": {
    land_investor: "Pipeline",
    note_investor: "Note pipeline",
    note_originator: "Origination pipeline",
    note_servicer: "Servicing book",
    tax_delinquent: "Pipeline",
    wholesaler: "Pipeline",
    subdivider: "Pipeline",
    fix_flipper: "Pipeline",
    landlord: "Pipeline",
  },
  // Pipeline stages — final-stage label varies most across personas.
  "pipeline.stage.closed": {
    land_investor: "Closed",
    note_investor: "Acquired",
    note_originator: "Originated",
    note_servicer: "Resolved",
    tax_delinquent: "Awarded",
    wholesaler: "Assigned",
    subdivider: "Closed",
    fix_flipper: "Sold",
    landlord: "Leased",
  },
  // Outreach artefacts. Yellow letters are land-flipper specific (paper
  // letters mailed to landowners) — note investors don't use them. We
  // expose the key for parity but pages should hide the surface entirely
  // when the persona is note_investor rather than translate.
  "outreach.yellow_letter": {
    land_investor: "Yellow letter",
    note_investor: "Yellow letter", // n/a — surface is hidden upstream
    note_originator: "Yellow letter",
    note_servicer: "Yellow letter",
    tax_delinquent: "Yellow letter",
    wholesaler: "Yellow letter",
    subdivider: "Yellow letter",
    fix_flipper: "Yellow letter",
    landlord: "Yellow letter",
  },
  // Discovery / enrichment actions.
  "action.skip_trace": {
    land_investor: "Skip trace",
    // Borrower-locate is the note-industry term for what land investors
    // call skip tracing. Same provider stack underneath.
    note_investor: "Borrower locate",
    note_originator: "Borrower locate",
    note_servicer: "Borrower locate",
    tax_delinquent: "Skip trace",
    wholesaler: "Skip trace",
    subdivider: "Skip trace",
    fix_flipper: "Skip trace",
    landlord: "Skip trace",
  },
  // Valuation product.
  "product.avm": {
    land_investor: "AVM",
    // BPO (Broker Price Opinion) is the note-industry equivalent of an
    // AVM — a valuation of the collateral by an independent broker.
    note_investor: "BPO",
    // Originators typically order a full appraisal (Reg-Z / Dodd-Frank
    // depend on collateral value at origination). Servicers reuse the
    // BPO the owner provides.
    note_originator: "Appraisal",
    note_servicer: "BPO",
    tax_delinquent: "AVM",
    wholesaler: "AVM",
    subdivider: "AVM",
    fix_flipper: "AVM",
    landlord: "AVM",
  },
  // Comparables — the supporting evidence under a valuation.
  "product.comp": {
    land_investor: "Comp",
    note_investor: "Recent comparable note sale",
    note_originator: "Comparable origination",
    note_servicer: "Recent comparable note sale",
    tax_delinquent: "Comp",
    wholesaler: "Comp",
    subdivider: "Comp",
    fix_flipper: "Comp",
    landlord: "Comp",
  },
  // Display names of the persona itself — for settings + onboarding.
  "persona.name": {
    land_investor: "Land Investor",
    note_investor: "Note Investor",
    note_originator: "Note Originator",
    note_servicer: "Note Servicer",
    tax_delinquent: "Tax-Delinquent Specialist",
    wholesaler: "Wholesaler",
    subdivider: "Subdivider",
    fix_flipper: "Fix-and-Flipper",
    landlord: "Buy-and-Hold Landlord",
  },

  // ── Persona fit (every surface below was land copy for every persona) ──
  // Each key fills ALL nine personas on purpose: a persona missing from a
  // key falls through to land_investor, which is exactly the defect these
  // keys exist to end (personaFit.test.ts holds the nine-column rule).

  // The sidebar's brand subtitle, under the workspace name.
  "brand.subtitle": {
    land_investor: "Land Investor OS",
    note_investor: "Note Investor OS",
    note_originator: "Note Originator OS",
    note_servicer: "Note Servicer OS",
    tax_delinquent: "Tax-Lien Investor OS",
    wholesaler: "Wholesaler OS",
    subdivider: "Subdivider OS",
    fix_flipper: "Fix-and-Flip OS",
    landlord: "Landlord OS",
  },
  // The Map door's /properties child: what that list is called.
  "nav.inventory": {
    land_investor: "Inventory",
    note_investor: "Collateral",
    note_originator: "Collateral",
    note_servicer: "Collateral",
    tax_delinquent: "Properties",
    wholesaler: "Subject properties",
    subdivider: "Parent parcels",
    fix_flipper: "Projects",
    landlord: "Rentals",
  },
  // The Finance tab's own heading and its one explanatory sentence.
  "finance.heading": {
    land_investor: "The paper side.",
    note_investor: "The paper side.",
    note_originator: "The paper side.",
    note_servicer: "The paper side.",
    tax_delinquent: "The money side.",
    wholesaler: "The money side.",
    subdivider: "The money side.",
    fix_flipper: "The money side.",
    landlord: "The money side.",
  },
  "finance.heading.soft": {
    land_investor: "Notes, payments, and statements — kept straight.",
    note_investor: "Notes, payments, and statements — kept straight.",
    note_originator: "Notes, payments, and statements — kept straight.",
    note_servicer: "Notes, payments, and statements — kept straight.",
    tax_delinquent: "Closed deals, profit, and cash flow — kept straight.",
    wholesaler: "Closed deals, profit, and cash flow — kept straight.",
    subdivider: "Closed deals, profit, and cash flow — kept straight.",
    fix_flipper: "Closed deals, profit, and cash flow — kept straight.",
    landlord: "Closed deals, profit, and cash flow — kept straight.",
  },
  // The /notes page when the book is empty. An acquirer holds notes it
  // bought; "serviced" and "originate" belong to the lender and servicer.
  "notes.empty.headline": {
    land_investor: "No notes serviced yet",
    note_investor: "No acquired notes yet",
    note_originator: "No notes serviced yet",
    note_servicer: "No notes serviced yet",
    tax_delinquent: "No notes serviced yet",
    wholesaler: "No notes serviced yet",
    subdivider: "No notes serviced yet",
    fix_flipper: "No notes serviced yet",
    landlord: "No notes serviced yet",
  },
  "notes.empty.subtitle": {
    land_investor: "Originate or import a note — AcreOS keeps the amortization schedule and each borrower's year-end interest totals, and Pax prepares each borrower payment reminder for your tap.",
    note_investor: "Import a note or a tape — AcreOS keeps each note's amortization schedule and the delinquency ladder, so you can see what is current and what is past due.",
    note_originator: "Originate or import a note — AcreOS keeps the amortization schedule and each borrower's year-end interest totals, and Pax prepares each borrower payment reminder for your tap.",
    note_servicer: "Originate or import a note — AcreOS keeps the amortization schedule and each borrower's year-end interest totals, and Pax prepares each borrower payment reminder for your tap.",
    tax_delinquent: "Originate or import a note — AcreOS keeps the amortization schedule and each borrower's year-end interest totals, and Pax prepares each borrower payment reminder for your tap.",
    wholesaler: "Originate or import a note — AcreOS keeps the amortization schedule and each borrower's year-end interest totals, and Pax prepares each borrower payment reminder for your tap.",
    subdivider: "Originate or import a note — AcreOS keeps the amortization schedule and each borrower's year-end interest totals, and Pax prepares each borrower payment reminder for your tap.",
    fix_flipper: "Originate or import a note — AcreOS keeps the amortization schedule and each borrower's year-end interest totals, and Pax prepares each borrower payment reminder for your tap.",
    landlord: "Originate or import a note — AcreOS keeps the amortization schedule and each borrower's year-end interest totals, and Pax prepares each borrower payment reminder for your tap.",
  },
  // Today's first-deal ladder: only its first step (an empty list) is the
  // persona's own words; the later steps are about leads, mail and replies,
  // which every persona that runs this ladder shares.
  "firstdeal.import.title": {
    land_investor: "Bring in your first list",
    note_investor: "Bring in your first list",
    note_originator: "Bring in your first list",
    note_servicer: "Bring in your first list",
    tax_delinquent: "Bring in your first delinquent-tax list",
    wholesaler: "Bring in your first seller list",
    subdivider: "Bring in your first list",
    fix_flipper: "Bring in your first seller list",
    landlord: "Bring in your first seller list",
  },
  "firstdeal.import.detail": {
    land_investor: "There are no owners on your list yet. Import a county list or a spreadsheet from another tool.",
    note_investor: "There are no owners on your list yet. Import a county list or a spreadsheet from another tool.",
    note_originator: "There are no owners on your list yet. Import a county list or a spreadsheet from another tool.",
    note_servicer: "There are no owners on your list yet. Import a county list or a spreadsheet from another tool.",
    tax_delinquent: "There are no owners on your list yet. Import a county delinquent-tax list or a spreadsheet from another tool.",
    wholesaler: "There are no sellers on your list yet. Import a seller list or a spreadsheet from another tool.",
    subdivider: "There are no owners on your list yet. Import a county list or a spreadsheet from another tool.",
    fix_flipper: "There are no sellers on your list yet. Import a seller list or a spreadsheet from another tool.",
    landlord: "There are no sellers on your list yet. Import a seller list or a spreadsheet from another tool.",
  },
  // Pax door: the two persona-specific starter questions. Each names a
  // thing a Pax read tool exists for (tools.ts), so the suggestion is one
  // Pax can actually answer.
  "pax.prompt.action": {
    land_investor: "Draft a blind offer on my hottest lead",
    note_investor: "Show me the delinquency ladder on my notes",
    note_originator: "Show me the delinquency ladder on my notes",
    note_servicer: "Show me the delinquency ladder on my notes",
    tax_delinquent: "Which of my tax certificates redeem soonest?",
    wholesaler: "Which of my deals clear my buy box?",
    subdivider: "What needs my attention on my deals today?",
    fix_flipper: "How are my rehab projects tracking?",
    landlord: "Who is behind on rent?",
  },
  "pax.prompt.question": {
    land_investor: "Which of my leads went quiet this week?",
    note_investor: "Which of my notes are past due?",
    note_originator: "Which of my notes are past due?",
    note_servicer: "Which of my notes are past due?",
    tax_delinquent: "What does my tax certificate ledger look like?",
    wholesaler: "Which buyers match my newest deal?",
    subdivider: "What should I work on today?",
    fix_flipper: "What does my flip analysis say about my current rehab?",
    landlord: "What does my rent roll look like?",
  },
} as const satisfies Record<string, VocabularyMap>;

export type VocabularyKey = keyof typeof VOCABULARY;

/** Every registry key — read by the vocabulary-adoption gate (tests). */
export const VOCABULARY_KEYS = Object.keys(VOCABULARY) as VocabularyKey[];

const DEFAULT_PERSONA: Persona = "land_investor";

/**
 * Label overrides for a businessType that SHARES another persona's surface.
 * `developer` derives the `subdivider` persona (persona-mapping.ts) — same
 * lots / permits / plats workspace, so every term but its own name is the
 * subdivider's. The override is keyed by businessType, not by a new persona
 * (no new persona verticals), and only for keys the businessType names
 * differently; anything absent falls through to the persona's term.
 */
const BUSINESS_TYPE_OVERRIDES: Partial<Record<string, Partial<Record<VocabularyKey, string>>>> = {
  developer: { "persona.name": "Developer" },
};

/** `getTerm`, with the org's businessType override layered over the persona's term. */
export function getTermForBusinessType(
  key: VocabularyKey,
  persona: Persona | null | undefined,
  businessType: string | null | undefined,
): string {
  const override = businessType ? BUSINESS_TYPE_OVERRIDES[businessType]?.[key] : undefined;
  return override ?? getTerm(key, persona);
}

export function getTerm(key: VocabularyKey, persona: Persona | null | undefined): string {
  const entry = VOCABULARY[key];
  const resolved = persona ?? DEFAULT_PERSONA;
  return entry[resolved] ?? entry[DEFAULT_PERSONA] ?? key;
}

/**
 * The deal pipeline's stages, in the order a deal moves, and the label each
 * renders with for a persona. Two stages carry persona vocabulary: the stage
 * after a priced proposal goes out ("Offer sent" / "Bid sent" / "Note terms
 * sent") and the terminal stage (`pipeline.stage.closed` — "Closed",
 * "Acquired", "Originated", "Assigned", "Awarded", …). Every surface that
 * names a deal stage (the board's columns, a card's status chip, the journey
 * strip, the bulk-move picker) reads it here, so a note investor never sees
 * the land-flipper word for the stage their deal is in.
 */
export const DEAL_STAGE_ORDER = [
  "negotiating",
  "offer_sent",
  "countered",
  "accepted",
  "in_escrow",
  "closed",
] as const;

const DEAL_STAGE_BASE_LABEL: Record<string, string> = {
  negotiating: "Negotiating",
  countered: "Countered",
  accepted: "Accepted",
  in_escrow: "In escrow",
  cancelled: "Cancelled",
};

export function dealStageLabel(stage: string, persona: Persona | null | undefined): string {
  if (stage === "offer_sent") return `${getTerm("entity.offer", persona)} sent`;
  if (stage === "closed") return getTerm("pipeline.stage.closed", persona);
  const base = DEAL_STAGE_BASE_LABEL[stage];
  if (base) return base;
  // An unknown stored value is humanised, never printed raw.
  const spaced = stage.replace(/_/g, " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export const PERSONAS: readonly Persona[] = [
  "land_investor",
  "note_investor",
  "note_originator",
  "note_servicer",
  "tax_delinquent",
  "wholesaler",
  "subdivider",
  "fix_flipper",
  "landlord",
];

/**
 * Map the org-level `investorType` column ('land' | 'notes' | 'both') to
 * the persona key the vocabulary registry expects. 'both' resolves to
 * note_investor on note-specific surfaces; surfaces that are mixed
 * (dashboard, founder views) call getTerm() with land_investor and
 * fall through to land copy. Surfaces that opt into note vocabulary
 * (e.g. /notes) pass note_investor explicitly.
 */
export function personaForInvestorType(
  investorType: string | null | undefined,
): Persona {
  if (investorType === "notes" || investorType === "both") return "note_investor";
  return "land_investor";
}

// ── Served-data introspection (asset generator + pin suite only) ───────
// The vocabulary TABLE ships as served data, not bundle JS (see
// personaVocabulary-runtime.ts): these tail exports let
// scripts/persona-vocabulary-asset.mts and
// tests/unit/personaVocabularyServedAsData.test.ts read the authored
// data without any client file value-importing this module. No existing
// line above moves.
export const _PERSONA_VOCABULARY = VOCABULARY;
export const _PERSONA_BUSINESS_TYPE_OVERRIDES = BUSINESS_TYPE_OVERRIDES;
export const _PERSONA_DEAL_STAGE_BASE_LABEL = DEAL_STAGE_BASE_LABEL;
