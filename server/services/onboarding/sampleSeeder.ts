/**
 * Sample-data seeder — the SINGLE sample-data path for onboarding.
 *
 * Consolidates the three previously uncoordinated seeders:
 *   1. `OnboardingService.generateSampleData` ("Try with sample data") — now
 *      delegates here.
 *   2. `OnboardingService.completeOnboarding`'s inline seeds — which used real
 *      lead sources ("direct_mail", "cold_call") and were therefore
 *      UNCLEARABLE. completeOnboarding now delegates here too.
 *   3. `OnboardingService.clearSampleData` — now delegates to
 *      `clearSampleDataForOrg`.
 * (Workflow/campaign TEMPLATE provisioning — `provisionTemplates` — is NOT
 * sample data and deliberately stays in onboarding.ts.)
 *
 * ── Marker / labeling convention (the cleanup contract) ────────────────────
 * Every seeded row is identifiable as sample data:
 *   - every lead carries source = "sample_data" (SAMPLE_LEAD_SOURCE) and a
 *     "sample" tag;
 *   - every property's apn starts with "SAMPLE-" (SAMPLE_APN_PREFIX) and its
 *     description starts with "Sample";
 *   - deals and notes have no flag column, so they attach ONLY to sample
 *     properties (propertyId → a SAMPLE- apn) and their free-text starts with
 *     "Sample". But attachment is not identity for deals, notes or rehabs: a
 *     customer can build their OWN deal, note or rehab on a sample parcel, so
 *     both seed paths record the ids they create in the org's onboardingData
 *     (`sampleSeedIds`) and the clear path deletes ONLY those recorded ids,
 *     keeping and warn-logging anything else on the parcel (TAX-03 / LF-1 /
 *     FF-01). The clear path's `deleteProperty` / `deleteLead` are SOFT deletes
 *     (status = 'deleted' / deletedAt), so a DB cascade never fires: anything
 *     this seeder adds that a soft-deleted parcel would leave visible (rental
 *     units, leases, the rent ledger, the expense ledger, tenants) is deleted
 *     explicitly by `clearSampleDataForOrg`.
 *   - the vertical-deep rows (rental units/leases/expenses, rehabs, permit
 *     checklists/gates — MF-DEF-2 / FF-DEF-4 / DEV-DEF-2) likewise attach
 *     ONLY to sample properties; sample tenants are marked
 *     sourceChannel = "sample_data". Tenants carry no property FK, and the
 *     property delete is soft, so the clear path removes the rental rows
 *     (tenants, leases, units, expenses) explicitly.
 *   - the rent ledger of a sample lease (rent charges, rent payments, their
 *     allocation lines and the security-deposit record) is keyed on the lease
 *     id, so a property delete never reaches it: the clear path deletes it
 *     explicitly. It is "sample" by lineage — it hangs off a lease on a
 *     SAMPLE- parcel (`realLease` / `realRentPayment` in sampleFilters.ts) —
 *     and the nightly rent cycle, the lease-expiry scan and the revenue
 *     roll-up all use those predicates.
 *   - a commission record (commissionService's sealed records blob) is keyed
 *     on its dealId with no property link at all, and is recorded only when
 *     a deal CLOSES — it does not exist at seed time, so it cannot be
 *     marker- or manifest-identified. The clear path removes exactly the
 *     records whose deal this clear deleted (derived from post-clear deal
 *     state), so a surviving deal's commission is never touched (AG5-3).
 * This is the SAME convention the existing demo-data clear flow
 * (DELETE /api/onboarding/sample-data → clearSampleData) has always keyed on,
 * so both paths agree on what "sample" means.
 *
 * ── Idempotency ────────────────────────────────────────────────────────────
 * `seedSampleDataForOrg` first scans the org for existing marker rows (any
 * lead with source="sample_data" OR any property with a "SAMPLE-" apn). If
 * any exist, it returns `{ seeded: false }` with the CURRENT sample counts
 * and creates nothing — calling seed twice never duplicates.
 *
 * ── Honesty ────────────────────────────────────────────────────────────────
 * Every figure is a fixed, labeled fixture value — NO Math.random(), no
 * invented market numbers presented as real. All 15 registered business
 * types (shared/business-types.ts) get a tailored builder speaking that
 * vertical's vocabulary (shared/models/persona-mapping.ts).
 *
 * Note: the storage layer keys organizations by numeric id; the contract
 * takes `orgId: string` and this module coerces (and validates) internally.
 */

import { storage } from "../../storage";
import { dealsOnParcels, listedDealIds, notesOnParcels, sampleLeadsInBook, samplePropertiesInBook } from "../../storage/sampleBookReads";
import { removeCommissionsForDeals } from "../commissionService";
import { logger } from "../../utils/logger";
import { addMonths } from "../../utils/dateUtils";
import { clock } from "../../utils/clock";
import { buildSampleTaxFixtures, type SampleTaxFixtures } from "./sampleTaxFixtures";
import { isOperatingCategory, type PropertyExpenseCategory } from "@shared/rental/propertyExpense";
import { ALLOCATION_ORDER_RULE } from "@shared/rental/paymentAllocation";
import { QUIET_TITLE_STEP_KEYS, type PermitGateStatus, type RehabLineCategory, type RehabStatus } from "@shared/schema";

export const SAMPLE_LEAD_SOURCE = "sample_data" as const;
export const SAMPLE_APN_PREFIX = "SAMPLE-" as const;
// The recorded_by signature a sample seed writes on the note-origination
// activation record (noteRepo.createNote's opts). The seller-finance
// counter reads recorded_by to tell a deleted SAMPLE note's orphaned
// activation record from a real deleted note's — an unsigned sample note
// leaves a phantom seller-finance deal behind after the clear. Defined
// here so every seed path signs identically (the phantom-deal fix,
// PR #1114, introduces this constant and signs this file's createNote
// call; the demo seeder's signing is the N1 fold-in in demoDataSeeder.ts).
export const SAMPLE_SEEDER_RECORDED_BY = "system:sampleSeeder" as const;

// ── The recorded-ids contract (TAX-03 / LF-1 / FF-01 / HYB-1 / STR-1 /
// COM-1) ──────────────────────────────────────────────────────────────────
// Deals, notes, rehabs, reservations, rental units, property expenses, CAM
// pools and permit checklists carry no sample flag the clear path can key
// on, and "attached to a sample property" is not proof the seeder made a
// row: a customer can build a real deal, originate a real seller-financed
// note, run a real rehab project, take a real booking, or open a real CAM
// pool on a sample parcel. So both seed paths (seedSampleDataForOrg here
// and seedDemoDataForOrg in demoDataSeeder.ts) record the ids they create
// — and, for deals/notes/rehabs on the resume path, the ids they match to
// fixtures — in the org's onboardingData, and clearSampleDataForOrg
// deletes ONLY those recorded ids. Anything else found on a sample parcel
// is kept and warn-logged. (Leases are the one family not recorded here:
// the lease leg positively identifies the seeder's leases by their
// sample-marked tenancy — the BH-3 rule — which adjudicates buy-and-hold,
// multifamily and commercial leases alike, since every seeded lease is
// linked to sample-marked tenants and a customer's lease is not.)
export interface SampleSeedIds {
  deals: number[];
  notes: number[];
  rehabs: string[];
  reservations: string[];
  rentalUnits: string[];
  propertyExpenses: string[];
  camPools: string[];
  permitChecklists: string[];
}

const EMPTY_SAMPLE_SEED_IDS: SampleSeedIds = {
  deals: [], notes: [], rehabs: [], reservations: [],
  rentalUnits: [], propertyExpenses: [], camPools: [], permitChecklists: [],
};

/**
 * Read the recorded seeded ids off an org's onboardingData. Tolerant by
 * design: an org seeded before the record existed has none, which reads as
 * an empty record — for such an org the clear deletes none of these rows
 * by inference (the safe direction: keeping a customer's records over
 * clearing sample rows nobody can positively identify).
 */
export function readRecordedSampleSeedIds(onboardingData: unknown): SampleSeedIds {
  const raw = (onboardingData as Record<string, unknown> | null)?.sampleSeedIds as
    | Partial<Record<keyof SampleSeedIds, unknown>>
    | undefined;
  if (!raw || typeof raw !== "object") return { ...EMPTY_SAMPLE_SEED_IDS };
  const numbers = (v: unknown): number[] =>
    Array.isArray(v) ? v.map((n) => Number(n)).filter((n) => Number.isFinite(n)) : [];
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((s) => String(s)).filter((s) => s.length > 0) : [];
  return {
    deals: numbers(raw.deals),
    notes: numbers(raw.notes),
    rehabs: strings(raw.rehabs),
    reservations: strings(raw.reservations),
    rentalUnits: strings(raw.rentalUnits),
    propertyExpenses: strings(raw.propertyExpenses),
    camPools: strings(raw.camPools),
    permitChecklists: strings(raw.permitChecklists),
  };
}

/**
 * Union two recorded-id sets: a resume adds what it created/matched to what
 * an earlier seed recorded. Ids of rows the customer has since deleted are
 * inert — the clear intersects the record with the rows actually present.
 */
export function mergeSampleSeedIds(a: SampleSeedIds, b: SampleSeedIds): SampleSeedIds {
  function union<T>(x: T[], y: T[]): T[] {
    return [...new Set([...x, ...y])];
  }
  return {
    deals: union(a.deals, b.deals),
    notes: union(a.notes, b.notes),
    rehabs: union(a.rehabs, b.rehabs),
    reservations: union(a.reservations, b.reservations),
    rentalUnits: union(a.rentalUnits, b.rentalUnits),
    propertyExpenses: union(a.propertyExpenses, b.propertyExpenses),
    camPools: union(a.camPools, b.camPools),
    permitChecklists: union(a.permitChecklists, b.permitChecklists),
  };
}

// ───────────────────────────────────────────────────────────────────────────
// Fixture shapes (properties/notes reference related rows by INDEX so we
// never hand-wire ids; the seeder resolves them against just-created rows).
// ───────────────────────────────────────────────────────────────────────────

export interface SampleLeadFixture {
  organizationId: number;
  type: "seller" | "buyer";
  firstName: string;
  lastName: string;
  email: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  zip: string;
  status: string;
  source: typeof SAMPLE_LEAD_SOURCE;
  tags: string[];
  notes?: string;
}

export interface SamplePropertyFixture {
  organizationId: number;
  /** MUST start with "SAMPLE-" so the clear path removes it. */
  apn: string;
  legalDescription: string;
  county: string;
  state: string;
  address: string;
  city: string;
  zip: string;
  sizeAcres: string;
  zoning: string;
  terrain: string;
  roadAccess: string;
  status: string;
  assessedValue: string;
  marketValue: string;
  purchasePrice: string;
  listPrice: string;
  description: string;
  highlights: string[];
  /**
   * Representative coordinates of the fixture's stated locality. REQUIRED:
   * the Map door filters out coordinate-less parcels, and the onboarding
   * finish CTA lands on /maps — a sample parcel without lat/lng renders zero
   * pins and dead-ends the activation moment.
   */
  latitude: string;
  longitude: string;
  /** Index into the fixture leads array that owns/sells this property. */
  sellerLeadIndex?: number;
}

export interface SampleDealFixture {
  organizationId: number;
  type: string;
  status: string;
  offerAmount: string;
  acceptedAmount?: string;
  notes: string;
  /** Index into the fixture properties array this deal is on. */
  propertyIndex?: number;
  /** 'client' | 'own_investment' — which book the deal belongs to (`deals.deal_book`). */
  dealBook?: "client" | "own_investment";
  /**
   * Assign the deal to the org's first ACTIVE team member (`deals.assigned_to`
   * stores a `team_members.id`). The id is resolved at seed time from the org's
   * own roster; an org with no active member gets an unassigned deal — an id is
   * never invented.
   */
  assignToFirstActiveMember?: boolean;
}

export interface SampleNoteFixture {
  organizationId: number;
  originalPrincipal: string;
  currentBalance: string;
  interestRate: string;
  termMonths: number;
  monthlyPayment: string;
  serviceFee: string;
  lateFee: string;
  gracePeriodDays: number;
  startDate: Date;
  firstPaymentDate: Date;
  nextPaymentDate: Date;
  maturityDate: Date;
  status: string;
  downPayment: string;
  downPaymentReceived: boolean;
  notes_text: string;
  // Reg-Z §1026.43 hard gate. Sample onboarding data is synthetic /
  // non-consumer — flagged exempt so the gate constraint doesn't reject the
  // seed insert. Real consumer originations must go through
  // POST /api/notes/:id/originate with a full ATR.
  atrExemptionCode: "business_purpose";
  /** Index into the fixture properties array secured by this note. */
  propertyIndex?: number;
  /** Index into the fixture leads array that is the borrower. */
  borrowerLeadIndex?: number;
  /**
   * Index into the fixture deals array of the disposition this note was
   * carried out of. Resolved to `notes.originatingDealId` at seed time, so
   * the sample paper links back to the deal it came from the way a note made
   * by POST /api/notes/from-deal does.
   */
  originatingDealIndex?: number;
}

/**
 * A rentable unit on a sample property (multifamily MF-DEF-2). A null
 * `tenant` is a vacant unit in turn — it carries a market rent but no
 * lease, so occupancy and loss-to-lease read honestly.
 */
export interface SampleRentalUnitFixture {
  /** Index into the fixture properties array this unit belongs to. */
  propertyIndex: number;
  label: string;
  bedrooms: number;
  bathrooms: string;
  squareFeet: number;
  marketRentCents: number | null;
  /**
   * The sample tenant. `email` / `phone` are null for a tenant with no
   * contact details at all (buy-and-hold): nothing the platform could ever
   * message. `null` for the whole object is a vacant unit.
   */
  tenant: { firstName: string; lastName: string; email: string | null; phone: string | null } | null;
  /** In-place lease rent; null exactly when `tenant` is null. */
  leaseMonthlyRentCents: number | null;
  /**
   * The lease's posted rent history, when the fixture carries one. Absent for
   * the multifamily roll (which seeds leases only).
   */
  rentHistory?: SampleRentHistoryFixture;
  /**
   * 'pad' for a mobile-home lot (default 'unit'). A pad carries the one fact
   * a unit does not: who owns the home standing on it.
   */
  kind?: "unit" | "pad";
  /** Pads only: park-owned (POH) or tenant-owned (TOH) home. */
  homeOwnership?: "park_owned" | "tenant_owned";
}

/**
 * A sample lease's rent ledger. One rent charge is posted for every month from
 * `firstMonthsAgo` down to `lastMonthsAgo` (0 = this month) at the lease rent,
 * due on the 1st. Every posted month NOT in `openMonthsAgo` is paid in full by
 * one tenant payment on day `receivedOnDay` of that month; each open month has
 * no payment at all. Because the product applies a payment to the OLDEST open
 * charge first, every open month must be NEWER than every paid month — the
 * builder's invariant, pinned by a test, so the seeded ledger is one the
 * allocation engine could have produced.
 */
export interface SampleRentHistoryFixture {
  firstMonthsAgo: number;
  lastMonthsAgo: number;
  openMonthsAgo: number[];
  receivedOnDay: number;
  paymentMethod: string;
  /** Held security deposit, in cents (also the lease's `securityDepositCents`). */
  securityDepositCents: number;
}

/**
 * One operating-expense row for a sample property (MF-DEF-2). The seeder
 * files it on the 10th of the month `monthsAgo` months before the seed
 * month, so a 0..11 spread covers the whole trailing-12 NOI window.
 * `isOperating` is derived from the category at creation, exactly as the
 * product's expense write path derives it.
 */
export interface SamplePropertyExpenseFixture {
  propertyIndex: number;
  category: string;
  amountCents: number;
  monthsAgo: number;
  description: string;
}

/** A rehab project + its priced lines on a sample property (FF-DEF-4). */
export interface SampleRehabFixture {
  propertyIndex: number;
  name: string;
  status: string;
  purchasePriceCents: number;
  budgetTotalCents: number;
  arvCents: number;
  holdingCostMonthlyCents: number;
  notes: string;
  lines: Array<{
    category: string;
    scope: string;
    budgetCents: number;
    committedCents: number;
    spentCents: number;
    /** Started but not finished — the "in progress" lines of the copy. */
    inProgress: boolean;
  }>;
}

/**
 * A permit checklist + gates on a sample property (DEV-DEF-2), mirroring
 * the entity shape POST /api/parcels/:id/permits instantiates from the
 * `generic_residential_subdivision_v1` template (7 gates at HEAD; the
 * 14-gate template in the developer walk was tn_williamson).
 */
export interface SamplePermitFixture {
  propertyIndex: number;
  templateKey: string;
  title: string;
  gates: Array<{
    gateKey: string;
    label: string;
    status: string;
    feeCents?: number;
    submittedDaysAgo?: number;
    expectedReturnInDays?: number;
    completedDaysAgo?: number;
  }>;
}

/**
 * One recorded nightly stay on a sample property (STR-DEF-2). Dates are
 * offsets from the seed day so the stays always straddle "now" and the
 * Bookings tab's default trailing-30-day window has real figures. Money is
 * what an operator would have RECORDED off a channel payout; nothing here is
 * a market or suggested rate.
 */
export interface SampleReservationFixture {
  propertyIndex: number;
  guestName: string;
  channel: "airbnb" | "vrbo" | "direct";
  /** Days from the seed day to check-in (negative = in the past). */
  checkInOffsetDays: number;
  nights: number;
  /** The nightly rate the stay was booked at, cents (room revenue = rate × nights). */
  roomCentsPerNight: number;
  status: "booked" | "checked_in" | "checked_out" | "cancelled";
}

/**
 * A commercial lease on a sample property (COM-DEF-1): the suite it
 * occupies, the tenant, and the commercial terms the Leases → Commercial
 * tab renders (lease type, rentable sqft, CAM estimate, percentage rent,
 * contractual late fee) plus its recorded rent-escalation steps. Every
 * figure is a fixed fixture value; nothing here is a market figure.
 */
export interface SampleCommercialLeaseFixture {
  propertyIndex: number;
  suite: string;
  tenant: { firstName: string; lastName: string; email: string; phone: string };
  rentableSqft: number;
  monthlyRentCents: number;
  leaseType: "gross" | "nnn" | "modified_gross";
  camEstimateMonthlyCents: number | null;
  /** Percentage rent: a rate in bps, natural breakpoint, reconciled annually. */
  pctRentBps: number | null;
  /** Contractual late fee: a flat fee after a grace period. */
  lateFeeFlatCents: number | null;
  lateFeeGraceDays: number | null;
  /** Escalation steps, each effective on the 1st of the month `monthsFromNow` from now. */
  rentSteps: Array<
    | { monthsFromNow: number; stepType: "fixed_pct"; pctBps: number }
    | { monthsFromNow: number; stepType: "fixed_amount"; amountCents: number }
  >;
}

/** A CAM pool definition on a sample property; the period is the trailing 12 months. */
export interface SampleCamPoolFixture {
  propertyIndex: number;
  poolKind: "cam" | "property_tax" | "insurance" | "all_in";
  recoverableCategories: PropertyExpenseCategory[];
  totalRentableSqft: number;
  adminFeeBps: number | null;
  capNote: string | null;
}

export interface SampleFixtureSet {
  leads: SampleLeadFixture[];
  properties: SamplePropertyFixture[];
  deals: SampleDealFixture[];
  notes: SampleNoteFixture[];
  rentalUnits?: SampleRentalUnitFixture[];
  propertyExpenses?: SamplePropertyExpenseFixture[];
  rehabs?: SampleRehabFixture[];
  permits?: SamplePermitFixture[];
  reservations?: SampleReservationFixture[];
  commercialLeases?: SampleCommercialLeaseFixture[];
  camPools?: SampleCamPoolFixture[];
  /** tax_lien_deed only: certificates, one sale with lots, a quiet-title case. */
  tax?: SampleTaxFixtures;
}

/** The one rent the owned buy-and-hold sample house is leased at, in cents. */
const BH_RENT_CENTS = 115000;
/** The unit label the product gives a single-family lease ("Whole property"). */
const BH_UNIT_LABEL = "Whole property";

/** "$1,150" — whole dollars, for the fixture's own copy. */
function usdWhole(cents: number): string {
  return `$${Math.round(cents / 100).toLocaleString("en-US")}`;
}

function noteDates(monthsPaid: number, nextPaymentInDays = 12): {
  startDate: Date;
  firstPaymentDate: Date;
  nextPaymentDate: Date;
  maturityDate: Date;
} {
  // Anchor on "now" but back-date the start so a seasoned book reads honestly.
  const now = clock.now();
  const startDate = new Date(now);
  startDate.setMonth(startDate.getMonth() - monthsPaid);
  const firstPaymentDate = addMonths(new Date(startDate), 1);
  // Explicit day offset: keeps the next payment INSIDE Today's 30-day cash
  // window. Negative = past due (a delinquent note's next payment is BEHIND
  // it, not ahead).
  const nextPaymentDate = new Date(now.getTime() + nextPaymentInDays * 24 * 60 * 60 * 1000);
  const maturityDate = new Date(startDate);
  maturityDate.setFullYear(maturityDate.getFullYear() + 5);
  return { startDate, firstPaymentDate, nextPaymentDate, maturityDate };
}

// ───────────────────────────────────────────────────────────────────────────
// Per-business-type builders — one for each of the 15 registered ids.
// ───────────────────────────────────────────────────────────────────────────

/**
 * Land flipper — vacant-parcel acquisition + seller-financed exit. Preserves
 * the canonical fixture set (apns pinned by personaSampleData.test.ts).
 */
function buildLandFlipperFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "John", lastName: "Anderson", email: "john.anderson@example.com", phone: "(555) 123-4567", address: "123 Oak Street", city: "Austin", state: "TX", zip: "78701", status: "new", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "hot lead"] },
    { organizationId: orgId, type: "seller", firstName: "Maria", lastName: "Garcia", email: "maria.garcia@example.com", phone: "(555) 234-5678", address: "456 Pine Avenue", city: "Phoenix", state: "AZ", zip: "85001", status: "contacted", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "motivated seller"] },
    { organizationId: orgId, type: "buyer", firstName: "Robert", lastName: "Smith", email: "robert.smith@example.com", phone: "(555) 345-6789", address: "789 Maple Drive", city: "Denver", state: "CO", zip: "80202", status: "qualified", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "cash buyer"] },
    { organizationId: orgId, type: "seller", firstName: "Linda", lastName: "Williams", email: "linda.williams@example.com", phone: "(555) 456-7890", address: "321 Cedar Lane", city: "Tampa", state: "FL", zip: "33601", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "inherited property"] },
    { organizationId: orgId, type: "buyer", firstName: "Michael", lastName: "Johnson", email: "michael.johnson@example.com", phone: "(555) 567-8901", address: "654 Birch Road", city: "Nashville", state: "TN", zip: "37201", status: "new", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "terms buyer"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-001-234", latitude: "30.3752", longitude: "-97.8331", legalDescription: "Lot 5, Block A, Sunset Acres", county: "Travis", state: "TX", address: "Tract 5 FM 2222", city: "Austin", zip: "78730", sizeAcres: "5.25", zoning: "Agricultural", terrain: "rolling", roadAccess: "paved", status: "owned", assessedValue: "15000", marketValue: "25000", purchasePrice: "12000", listPrice: "29900", description: "Sample — 5+ acre parcel with mature trees and rolling terrain. Great for homesite or recreational use.", highlights: ["Road frontage", "Mature trees", "Electric available"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-002-567", latitude: "33.6529", longitude: "-112.3830", legalDescription: "Lot 12, Desert Vista Estates", county: "Maricopa", state: "AZ", address: "N Desert Vista Road", city: "Surprise", zip: "85374", sizeAcres: "2.5", zoning: "Residential", terrain: "flat", roadAccess: "gravel", status: "listed", assessedValue: "8000", marketValue: "18000", purchasePrice: "6500", listPrice: "19900", description: "Sample — level 2.5 acre lot for a manufactured or stick-built home. Mountain views.", highlights: ["Mountain views", "Level lot", "Near town"], sellerLeadIndex: 1 },
    { organizationId: orgId, apn: "SAMPLE-003-890", latitude: "38.9958", longitude: "-104.4836", legalDescription: "Parcel B, Mountain Creek Ranch", county: "El Paso", state: "CO", address: "County Road 47", city: "Peyton", zip: "80831", sizeAcres: "10.0", zoning: "Agricultural", terrain: "mountainous", roadAccess: "dirt", status: "under_contract", assessedValue: "22000", marketValue: "45000", purchasePrice: "18000", listPrice: "49900", description: "Sample — 10 acre mountain property with Pikes Peak views.", highlights: ["Pikes Peak views", "Creek frontage", "Wildlife"] },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "closed", offerAmount: "10000", acceptedAmount: "12000", notes: "Sample acquisition deal - good margin on this one", propertyIndex: 0 },
    { organizationId: orgId, type: "disposition", status: "in_escrow", offerAmount: "45000", notes: "Sample disposition - cash buyer, closing next week", propertyIndex: 2 },
  ];

  const d = noteDates(0);
  const notes: SampleNoteFixture[] = [
    { organizationId: orgId, originalPrincipal: "19900", currentBalance: "18500", interestRate: "9.9", termMonths: 60, monthlyPayment: "419.52", serviceFee: "0", lateFee: "25", gracePeriodDays: 10, ...d, status: "active", downPayment: "1990", downPaymentReceived: true, notes_text: "Sample seller-financed note. Buyer is paying on time.", atrExemptionCode: "business_purpose", propertyIndex: 1, borrowerLeadIndex: 2 },
  ];

  return { leads, properties, deals, notes };
}

/**
 * Note investor — a small SERVICED note book (borrowers, payment cadence,
 * mixed performance), not parcel hunting.
 */
function buildNoteInvestorFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "buyer", firstName: "Dana", lastName: "Phillips", email: "dana.phillips@example.com", phone: "(555) 201-3300", address: "44 Sandhill Trail", city: "Ocala", state: "FL", zip: "34470", status: "active", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "borrower", "current"] },
    { organizationId: orgId, type: "buyer", firstName: "Marcus", lastName: "Reed", email: "marcus.reed@example.com", phone: "(555) 202-4411", address: "1208 Mesquite Way", city: "Lubbock", state: "TX", zip: "79410", status: "active", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "borrower", "watch"] },
    { organizationId: orgId, type: "buyer", firstName: "Tyra", lastName: "Coleman", email: "tyra.coleman@example.com", phone: "(555) 203-5522", address: "9 Red Rock Loop", city: "Cortez", state: "CO", zip: "81321", status: "active", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "borrower", "delinquent"] },
    { organizationId: orgId, type: "seller", firstName: "Greenline", lastName: "Capital", email: "desk@greenline-notes.example.com", phone: "(555) 204-6633", address: "500 Note Exchange Blvd", city: "Dallas", state: "TX", zip: "75201", status: "qualified", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "note seller", "wholesale tape"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-N01-118", latitude: "29.1992", longitude: "-82.0931", legalDescription: "Lot 7, Block C, Sandhill Acres", county: "Marion", state: "FL", address: "44 Sandhill Trail", city: "Ocala", zip: "34470", sizeAcres: "1.25", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "owned", assessedValue: "9000", marketValue: "16000", purchasePrice: "7000", listPrice: "0", description: "Sample — collateral parcel for a performing seller-financed note. Borrower current.", highlights: ["Performing note collateral", "Paved access"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-N02-227", latitude: "33.5670", longitude: "-101.8783", legalDescription: "Tract 3, Mesquite Flats", county: "Lubbock", state: "TX", address: "1208 Mesquite Way", city: "Lubbock", zip: "79410", sizeAcres: "3.0", zoning: "Agricultural", terrain: "flat", roadAccess: "gravel", status: "owned", assessedValue: "11000", marketValue: "21000", purchasePrice: "8500", listPrice: "0", description: "Sample — collateral parcel for a note on the watch list; borrower paid 9 days late twice this year.", highlights: ["Note collateral", "Watch-list borrower"], sellerLeadIndex: 1 },
    { organizationId: orgId, apn: "SAMPLE-N03-336", latitude: "37.3528", longitude: "-108.5773", legalDescription: "Parcel A, Red Rock Mesa", county: "Montezuma", state: "CO", address: "9 Red Rock Loop", city: "Cortez", zip: "81321", sizeAcres: "5.0", zoning: "Agricultural", terrain: "rolling", roadAccess: "dirt", status: "owned", assessedValue: "14000", marketValue: "27000", purchasePrice: "10000", listPrice: "0", description: "Sample — collateral parcel for a delinquent note; 38 days past due, loss-mitigation outreach in progress.", highlights: ["Note collateral", "Delinquent — loss mit"], sellerLeadIndex: 2 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "closed", offerAmount: "14200", acceptedAmount: "14200", notes: "Sample note purchase - bought a single performing note off a wholesale tape at ~0.78 of UPB.", propertyIndex: 0 },
  ];

  const dCurrent = noteDates(14, 12); // seasoned, performing — due in 12 days
  const dWatch = noteDates(8, 25); // due toward the end of the 30-day window
  const dDelinquent = noteDates(20, -38); // 38 days PAST due — matches the copy
  const notes: SampleNoteFixture[] = [
    { organizationId: orgId, originalPrincipal: "15500", currentBalance: "13100", interestRate: "10.5", termMonths: 84, monthlyPayment: "258.61", serviceFee: "15", lateFee: "25", gracePeriodDays: 10, ...dCurrent, status: "active", downPayment: "1550", downPaymentReceived: true, notes_text: "Sample performing note. Borrower current, 14 payments in. Yield holding.", atrExemptionCode: "business_purpose", propertyIndex: 0, borrowerLeadIndex: 0 },
    { organizationId: orgId, originalPrincipal: "18000", currentBalance: "16400", interestRate: "9.75", termMonths: 96, monthlyPayment: "246.18", serviceFee: "15", lateFee: "25", gracePeriodDays: 10, ...dWatch, status: "active", downPayment: "1800", downPaymentReceived: true, notes_text: "Sample watch-list note. Paid 9 days late twice — inside grace but trending. Worth a check-in call.", atrExemptionCode: "business_purpose", propertyIndex: 1, borrowerLeadIndex: 1 },
    { organizationId: orgId, originalPrincipal: "22000", currentBalance: "20950", interestRate: "11.0", termMonths: 120, monthlyPayment: "303.12", serviceFee: "15", lateFee: "25", gracePeriodDays: 10, ...dDelinquent, status: "delinquent", downPayment: "2200", downPaymentReceived: true, notes_text: "Sample delinquent note. 38 days past due. Loss-mitigation outreach started; do NOT proceed to remedy without notice + cure period.", atrExemptionCode: "business_purpose", propertyIndex: 2, borrowerLeadIndex: 2 },
  ];

  return { leads, properties, deals, notes };
}

/**
 * Hybrid — both books in one workspace: a land acquisition in flight AND a
 * small serviced-note position, so both the Map and Finance doors light up.
 */
function buildHybridFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Evelyn", lastName: "Marsh", email: "evelyn.marsh@example.com", phone: "(555) 210-1100", address: "Route 6 Tract", city: "Alamogordo", state: "NM", zip: "88310", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "motivated seller", "land book"] },
    { organizationId: orgId, type: "buyer", firstName: "Colin", lastName: "Reyes", email: "colin.reyes@example.com", phone: "(555) 211-2200", address: "18 Juniper Flat Rd", city: "Deming", state: "NM", zip: "88030", status: "active", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "borrower", "current", "note book"] },
    { organizationId: orgId, type: "buyer", firstName: "Priscilla", lastName: "Odom", email: "priscilla.odom@example.com", phone: "(555) 212-3300", address: "902 Vista Ln", city: "El Paso", state: "TX", zip: "79901", status: "new", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "terms buyer"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-HY1-101", latitude: "32.8995", longitude: "-105.9603", legalDescription: "Tract 2, Sacramento Foothills", county: "Otero", state: "NM", address: "Route 6 Tract", city: "Alamogordo", zip: "88310", sizeAcres: "8.0", zoning: "Agricultural", terrain: "rolling", roadAccess: "gravel", status: "prospect", assessedValue: "12000", marketValue: "24000", purchasePrice: "0", listPrice: "0", description: "Sample — land-book prospect: 8-acre foothills tract, offer out to the seller.", highlights: ["Land book", "Offer out"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-HY2-202", latitude: "32.2687", longitude: "-107.7586", legalDescription: "Lot 4, Juniper Flat", county: "Luna", state: "NM", address: "18 Juniper Flat Rd", city: "Deming", zip: "88030", sizeAcres: "2.0", zoning: "Residential", terrain: "flat", roadAccess: "gravel", status: "owned", assessedValue: "6000", marketValue: "14000", purchasePrice: "5000", listPrice: "0", description: "Sample — note-book collateral: parcel conveyed on seller financing, borrower current.", highlights: ["Note book", "Performing collateral"], sellerLeadIndex: 1 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "negotiating", offerAmount: "17500", notes: "Sample land-book acquisition. Offered $17.5k on the 8-acre tract; seller countered $21k.", propertyIndex: 0 },
  ];

  const dCurrent = noteDates(10, 14);
  const notes: SampleNoteFixture[] = [
    { organizationId: orgId, originalPrincipal: "13900", currentBalance: "12300", interestRate: "9.9", termMonths: 72, monthlyPayment: "230.05", serviceFee: "0", lateFee: "25", gracePeriodDays: 10, ...dCurrent, status: "active", downPayment: "1390", downPaymentReceived: true, notes_text: "Sample note-book position. Seller-financed exit on the Deming lot, 10 payments in, borrower current.", atrExemptionCode: "business_purpose", propertyIndex: 1, borrowerLeadIndex: 1 },
  ];

  return { leads, properties, deals, notes };
}

/**
 * Residential wholesaler — motivated-seller lead flow + a cash-buyer list +
 * an assignment in flight. No notes (wholesalers flip contracts, not paper).
 */
function buildWholesalerFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Carla", lastName: "Nguyen", email: "carla.nguyen@example.com", phone: "(555) 301-1010", address: "812 Harwood St", city: "Columbus", state: "OH", zip: "43201", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "motivated seller", "pre-foreclosure"] },
    { organizationId: orgId, type: "seller", firstName: "Devon", lastName: "Brooks", email: "devon.brooks@example.com", phone: "(555) 302-2020", address: "55 Lakeview Ct", city: "Memphis", state: "TN", zip: "38103", status: "contacted", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "motivated seller", "tired landlord"] },
    { organizationId: orgId, type: "buyer", firstName: "Anita", lastName: "Powell", email: "anita.powell@example.com", phone: "(555) 303-3030", address: "9001 Investor Row", city: "Atlanta", state: "GA", zip: "30303", status: "qualified", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "cash buyer", "buyer list"] },
    { organizationId: orgId, type: "buyer", firstName: "Hector", lastName: "Vega", email: "hector.vega@example.com", phone: "(555) 304-4040", address: "210 Rehab Ave", city: "Atlanta", state: "GA", zip: "30310", status: "qualified", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "cash buyer", "buyer list"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-W01-441", latitude: "39.9900", longitude: "-82.9990", legalDescription: "Lot 9, Block 2, Harwood Addition", county: "Franklin", state: "OH", address: "812 Harwood St", city: "Columbus", zip: "43201", sizeAcres: "0.18", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "under_contract", assessedValue: "78000", marketValue: "135000", purchasePrice: "92000", listPrice: "104000", description: "Sample wholesale deal. 3/1 needing cosmetic rehab. Under contract at $92k, assigning to a cash buyer.", highlights: ["Under contract", "Assignment in flight", "ARV ~$165k"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-W02-552", latitude: "35.1421", longitude: "-90.0520", legalDescription: "Unit 4, Lakeview Court Condos", county: "Shelby", state: "TN", address: "55 Lakeview Ct", city: "Memphis", zip: "38103", sizeAcres: "0.05", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "lead", assessedValue: "61000", marketValue: "98000", purchasePrice: "0", listPrice: "0", description: "Sample lead. Tired-landlord condo, seller exploring a quick cash exit. Pre-offer.", highlights: ["Tired landlord", "Pre-offer"], sellerLeadIndex: 1 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "assignment", status: "in_escrow", offerAmount: "92000", acceptedAmount: "92000", notes: "Sample assignment. Locked at $92k, assigning to cash buyer at $104k — $12k assignment fee. EMD received.", propertyIndex: 0 },
    { organizationId: orgId, type: "acquisition", status: "negotiating", offerAmount: "58000", notes: "Sample offer out. Tired-landlord condo, countered at $66k. Working toward a contract-to-close.", propertyIndex: 1 },
  ];

  return { leads, properties, deals, notes: [] };
}

/**
 * Fix-and-flipper — acquisition + rehab + resale. Properties carry rehab
 * framing (ARV, holding cost); deals show an in-rehab and a listed resale.
 */
function buildFixAndFlipFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Priya", lastName: "Raman", email: "priya.raman@example.com", phone: "(555) 401-7000", address: "330 Birchwood Dr", city: "Raleigh", state: "NC", zip: "27601", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "motivated seller", "estate sale"] },
    { organizationId: orgId, type: "seller", firstName: "Owen", lastName: "Fletcher", email: "owen.fletcher@example.com", phone: "(555) 402-8000", address: "77 Magnolia St", city: "Charlotte", state: "NC", zip: "28202", status: "contacted", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "motivated seller"] },
    { organizationId: orgId, type: "buyer", firstName: "Sasha", lastName: "Klein", email: "sasha.klein@example.com", phone: "(555) 403-9000", address: "12 Retail Buyer Ln", city: "Raleigh", state: "NC", zip: "27604", status: "qualified", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "retail buyer"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-F01-771", latitude: "35.7743", longitude: "-78.6336", legalDescription: "Lot 14, Birchwood Estates", county: "Wake", state: "NC", address: "330 Birchwood Dr", city: "Raleigh", zip: "27601", sizeAcres: "0.25", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "owned", assessedValue: "188000", marketValue: "245000", purchasePrice: "165000", listPrice: "0", description: "Sample flip mid-rehab. Bought at $165k, ~$38k rehab budget, ARV ~$285k. Kitchen + 2 baths in progress.", highlights: ["Mid-rehab", "ARV ~$285k", "Holding cost ~$1.4k/mo"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-F02-882", latitude: "35.2271", longitude: "-80.8431", legalDescription: "Lot 6, Magnolia Court", county: "Mecklenburg", state: "NC", address: "77 Magnolia St", city: "Charlotte", zip: "28202", sizeAcres: "0.21", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "listed", assessedValue: "210000", marketValue: "299000", purchasePrice: "182000", listPrice: "299000", description: "Sample completed flip, listed for resale. Rehab done, on market 11 days, 2 showings scheduled.", highlights: ["Rehab complete", "Listed for resale", "11 days on market"], sellerLeadIndex: 1 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "closed", offerAmount: "160000", acceptedAmount: "165000", notes: "Sample acquisition. Closed at $165k. Rehab scope locked at $38k. Target exit $285k.", propertyIndex: 0 },
    { organizationId: orgId, type: "disposition", status: "negotiating", offerAmount: "299000", notes: "Sample resale. Listed at $299k after a $41k rehab. Watching days-on-market against the $182k basis.", propertyIndex: 1 },
  ];

  // FF-DEF-4 cure: the property copy describes a flip mid-rehab, so the
  // seed carries the rehab itself — purchase $165k, ARV $285k, and priced
  // lines summing to exactly the described $38k budget, with the kitchen
  // and both baths (the scopes the copy names) in progress.
  const rehabs: SampleRehabFixture[] = [
    {
      propertyIndex: 0,
      name: "330 Birchwood Dr — Sample flip",
      status: "finishes",
      purchasePriceCents: 16500000,
      budgetTotalCents: 3800000,
      arvCents: 28500000,
      holdingCostMonthlyCents: 140000,
      notes: "Sample rehab — mid-rehab flip. Kitchen + 2 baths in progress; lines sum to the $38k scope in the property copy.",
      lines: [
        { category: "kitchen", scope: "Kitchen — mid-grade gut + cabinets + counters", budgetCents: 1450000, committedCents: 1450000, spentCents: 600000, inProgress: true },
        { category: "bathroom", scope: "Bath 1 — full gut, tile + fixtures", budgetCents: 650000, committedCents: 650000, spentCents: 250000, inProgress: true },
        { category: "bathroom", scope: "Bath 2 — full gut, tile + fixtures", budgetCents: 550000, committedCents: 550000, spentCents: 180000, inProgress: true },
        { category: "flooring", scope: "Flooring — LVP throughout main level", budgetCents: 450000, committedCents: 0, spentCents: 0, inProgress: false },
        { category: "interior_paint", scope: "Interior paint — walls + trim, two coats", budgetCents: 300000, committedCents: 0, spentCents: 0, inProgress: false },
        { category: "appliances", scope: "Appliances — kitchen suite, mid-grade", budgetCents: 250000, committedCents: 0, spentCents: 0, inProgress: false },
        { category: "permits", scope: "Permits — kitchen + bath rough-in permits", budgetCents: 80000, committedCents: 80000, spentCents: 80000, inProgress: false },
        { category: "punch_list", scope: "Punch list — final walk + touch-ups", budgetCents: 70000, committedCents: 0, spentCents: 0, inProgress: false },
      ],
    },
  ];

  return { leads, properties, deals, notes: [], rehabs };
}

/**
 * Buy-and-hold landlord — a small rental book: an owned cash-flowing SFR and
 * an acquisition prospect. Vocabulary: rent, cap rate. No notes.
 */
function buildBuyAndHoldFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Pat", lastName: "Sullivan", email: "pat.sullivan@example.com", phone: "(555) 501-1000", address: "77 Maple Blvd", city: "Columbus", state: "OH", zip: "43201", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "tired landlord", "SFR"] },
    { organizationId: orgId, type: "seller", firstName: "June", lastName: "Okafor", email: "june.okafor@example.com", phone: "(555) 502-2000", address: "410 Sycamore St", city: "Dayton", state: "OH", zip: "45402", status: "contacted", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "duplex", "value-add"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-BH1-611", latitude: "39.9750", longitude: "-83.0030", legalDescription: "Lot 3, Maple Grove Addition", county: "Franklin", state: "OH", address: "77 Maple Blvd", city: "Columbus", zip: "43201", sizeAcres: "0.17", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "owned", assessedValue: "112000", marketValue: "145000", purchasePrice: "118000", listPrice: "0", description: `Sample rental — owned SFR renting at ${usdWhole(BH_RENT_CENTS)}/mo on the fixture rent roll (last month's rent still open); basis $118k.`, highlights: ["Owned rental", `Rented ${usdWhole(BH_RENT_CENTS)}/mo`, "Long-term hold"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-BH2-622", latitude: "39.7589", longitude: "-84.1916", legalDescription: "Lot 11, Sycamore Row", county: "Montgomery", state: "OH", address: "410 Sycamore St", city: "Dayton", zip: "45402", sizeAcres: "0.15", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "prospect", assessedValue: "88000", marketValue: "132000", purchasePrice: "0", listPrice: "0", description: "Sample prospect — duplex with below-market fixture rents ($700 + $725); value-add on renewal.", highlights: ["Duplex", "Below-market rents", "Value-add"], sellerLeadIndex: 1 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "closed", offerAmount: "115000", acceptedAmount: "118000", notes: `Sample acquisition — closed the Maple Blvd SFR at $118k; rented within 3 weeks at ${usdWhole(BH_RENT_CENTS)}/mo.`, propertyIndex: 0 },
    { organizationId: orgId, type: "acquisition", status: "negotiating", offerAmount: "108000", notes: "Sample offer out — Dayton duplex at $108k; underwriting to a 7% cap on stabilized fixture rents.", propertyIndex: 1 },
  ];

  // The owned Maple Blvd house is a RENTAL, so the seed carries the rental job
  // the "Leased" deal stage promises: one rentable unit, one ACTIVE lease at the
  // rent the property copy and the deal note state, a year of posted rent
  // charges with the payments that cleared them (the last full month is still
  // open — the one late charge), the held security deposit, and a year of
  // operating expenses. Every surface that shows rent reads these same rows.
  // The tenant carries NO contact details: there is nobody to email, text or
  // bill, whatever a scheduled job decides to do.
  const rentalUnits: SampleRentalUnitFixture[] = [
    {
      propertyIndex: 0,
      label: BH_UNIT_LABEL,
      bedrooms: 3,
      bathrooms: "1.5",
      squareFeet: 1380,
      marketRentCents: BH_RENT_CENTS,
      tenant: { firstName: "Sample", lastName: "Tenant", email: null, phone: null },
      leaseMonthlyRentCents: BH_RENT_CENTS,
      rentHistory: {
        firstMonthsAgo: 11,
        lastMonthsAgo: 1,
        openMonthsAgo: [1],
        receivedOnDay: 3,
        paymentMethod: "check",
        securityDepositCents: BH_RENT_CENTS,
      },
    },
  ];

  // Trailing-12 operating expenses on the owned house. Taxes and insurance
  // are monthly set-asides; management is 8% of the rent actually COLLECTED
  // that month (so none in the two months with no payment); repairs and lawn
  // care are the irregular lines. All categories are operating — none is
  // mortgage_interest / depreciation, which never enter NOI.
  const propertyExpenses: SamplePropertyExpenseFixture[] = [];
  for (let monthsAgo = 0; monthsAgo < 12; monthsAgo++) {
    propertyExpenses.push(
      { propertyIndex: 0, category: "taxes", amountCents: 24500, monthsAgo, description: "Sample — property tax set-aside" },
      { propertyIndex: 0, category: "insurance", amountCents: 9500, monthsAgo, description: "Sample — landlord policy premium" },
    );
    if (monthsAgo >= 2) {
      propertyExpenses.push({ propertyIndex: 0, category: "management_fees", amountCents: Math.round(BH_RENT_CENTS * 0.08), monthsAgo, description: "Sample — management fee (8% of rent collected)" });
    }
  }
  for (const monthsAgo of [8, 7, 6, 5, 4]) {
    propertyExpenses.push({ propertyIndex: 0, category: "cleaning_maintenance", amountCents: 4000, monthsAgo, description: "Sample — lawn care" });
  }
  propertyExpenses.push(
    { propertyIndex: 0, category: "repairs", amountCents: 14000, monthsAgo: 9, description: "Sample — water heater service" },
    { propertyIndex: 0, category: "repairs", amountCents: 31500, monthsAgo: 5, description: "Sample — furnace repair" },
    { propertyIndex: 0, category: "repairs", amountCents: 9500, monthsAgo: 2, description: "Sample — gutter and downspout repair" },
  );

  return { leads, properties, deals, notes: [], rentalUnits, propertyExpenses };
}

/**
 * Short-term rental operator — an owned cabin in service plus an acquisition
 * prospect from a tired host. Vocabulary: occupancy, nightly rate. No notes.
 */
function buildShortTermRentalFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Heather", lastName: "Brooks", email: "heather.brooks@example.com", phone: "(555) 701-1000", address: "42 Lakefront Dr", city: "Gatlinburg", state: "TN", zip: "37738", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "tired host", "STR"] },
    { organizationId: orgId, type: "seller", firstName: "Ray", lastName: "Delgado", email: "ray.delgado@example.com", phone: "(555) 702-2000", address: "8 Summit View Way", city: "Sevierville", state: "TN", zip: "37862", status: "contacted", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "cabin", "off-market"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-ST1-711", latitude: "35.7143", longitude: "-83.5102", legalDescription: "Lot 5, Lakefront Cabins", county: "Sevier", state: "TN", address: "42 Lakefront Dr", city: "Gatlinburg", zip: "37738", sizeAcres: "0.40", zoning: "Residential", terrain: "mountainous", roadAccess: "paved", status: "prospect", assessedValue: "310000", marketValue: "425000", purchasePrice: "0", listPrice: "0", description: "Sample STR prospect — 2/2 cabin from a burning-out host. The host says it books around 82% at a $189 nightly rate; that is their claim, not a recorded history, so ask for the channel payout statements before underwriting to it.", highlights: ["Tired host", "Turn-key listing", "Hot tub + view"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-ST2-722", latitude: "35.8681", longitude: "-83.5619", legalDescription: "Lot 2, Summit View", county: "Sevier", state: "TN", address: "8 Summit View Way", city: "Sevierville", zip: "37862", sizeAcres: "0.55", zoning: "Residential", terrain: "mountainous", roadAccess: "paved", status: "owned", assessedValue: "265000", marketValue: "360000", purchasePrice: "298000", listPrice: "0", description: "Sample STR in service — owned 3/2 cabin with sample stays on its Bookings tab: recent checked-out stays on Airbnb, VRBO and direct, one cancelled, and two upcoming.", highlights: ["In service", "Sample stays recorded", "Self-managed"], sellerLeadIndex: 1 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "negotiating", offerAmount: "380000", notes: "Sample STR acquisition — offered $380k on the Lakefront cabin; underwriting on the host's actual booking history, not projections.", propertyIndex: 0 },
    { organizationId: orgId, type: "acquisition", status: "closed", offerAmount: "292000", acceptedAmount: "298000", notes: "Sample closed acquisition — Summit View cabin at $298k; furnished and listed within 6 weeks.", propertyIndex: 1 },
  ];

  // STR-DEF-2 cure: the owned sample cabin carries one rentable unit (the
  // occupancy denominator) and a spread of recorded stays, so the Bookings
  // tab, occupancy, ADR and RevPAR render real figures on first load.
  // Six checked-out stays fall inside the default trailing-30-day window
  // (4+3+5+2+3+3 = 20 booked nights); one cancelled stay is kept in the
  // list but excluded from every metric; two stays are upcoming.
  const rentalUnits: SampleRentalUnitFixture[] = [
    {
      propertyIndex: 1,
      label: "Cabin",
      bedrooms: 3,
      bathrooms: "2.0",
      squareFeet: 1600,
      marketRentCents: null,
      tenant: null,
      leaseMonthlyRentCents: null,
    },
  ];
  const reservations: SampleReservationFixture[] = [
    { propertyIndex: 1, guestName: "Sample guest 1", channel: "airbnb", checkInOffsetDays: -29, nights: 4, roomCentsPerNight: 18500, status: "checked_out" },
    { propertyIndex: 1, guestName: "Sample guest 2", channel: "vrbo", checkInOffsetDays: -24, nights: 3, roomCentsPerNight: 19500, status: "checked_out" },
    { propertyIndex: 1, guestName: "Sample guest 3", channel: "airbnb", checkInOffsetDays: -19, nights: 5, roomCentsPerNight: 17900, status: "checked_out" },
    { propertyIndex: 1, guestName: "Sample guest 4", channel: "direct", checkInOffsetDays: -12, nights: 2, roomCentsPerNight: 20500, status: "checked_out" },
    { propertyIndex: 1, guestName: "Sample guest 5", channel: "airbnb", checkInOffsetDays: -8, nights: 3, roomCentsPerNight: 18900, status: "checked_out" },
    { propertyIndex: 1, guestName: "Sample guest 6", channel: "vrbo", checkInOffsetDays: -4, nights: 3, roomCentsPerNight: 19900, status: "checked_out" },
    { propertyIndex: 1, guestName: "Sample guest 7", channel: "airbnb", checkInOffsetDays: -45, nights: 3, roomCentsPerNight: 17500, status: "cancelled" },
    { propertyIndex: 1, guestName: "Sample guest 8", channel: "airbnb", checkInOffsetDays: 3, nights: 4, roomCentsPerNight: 19500, status: "booked" },
    { propertyIndex: 1, guestName: "Sample guest 9", channel: "vrbo", checkInOffsetDays: 9, nights: 5, roomCentsPerNight: 20900, status: "booked" },
  ];

  return { leads, properties, deals, notes: [], rentalUnits, reservations };
}

/**
 * Commercial — an off-market NNN retail strip prospect and a retiring-owner
 * lead. Vocabulary: NNN, cap rate, tenants. No notes.
 */
function buildCommercialFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Lynn", lastName: "Park", email: "lynn.park@example.com", phone: "(555) 601-1000", address: "1200 Commerce Pkwy", city: "Dallas", state: "TX", zip: "75201", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "retiring owner", "NNN"] },
    { organizationId: orgId, type: "buyer", firstName: "Harold", lastName: "Simms", email: "harold.simms@example.com", phone: "(555) 602-2000", address: "300 Capital Ct", city: "Fort Worth", state: "TX", zip: "76102", status: "qualified", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "1031 buyer"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-C01-811", latitude: "32.7767", longitude: "-96.7970", legalDescription: "Tract 1, Commerce Park Addition", county: "Dallas", state: "TX", address: "1200 Commerce Pkwy", city: "Dallas", zip: "75201", sizeAcres: "1.10", zoning: "Commercial", terrain: "flat", roadAccess: "paved", status: "prospect", assessedValue: "1650000", marketValue: "2100000", purchasePrice: "0", listPrice: "0", description: "Sample commercial prospect — 3-tenant NNN retail strip, 10,000 sqft; owner retiring, open to seller financing. Fixture base rents total $148,200/yr, 8.0% of the $1.85M offer before operating expenses.", highlights: ["NNN", "3 tenants", "Seller-finance open"], sellerLeadIndex: 0 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "negotiating", offerAmount: "1850000", notes: "Sample commercial acquisition — offered $1.85M on the Commerce Pkwy strip; targeting an 8% cap on in-place NNN fixture leases.", propertyIndex: 0 },
  ];

  // COM-DEF-1 cure: a seeded commercial org used to open Leases → Commercial
  // on an empty board (0 leases, 0 CAM pools, 0 rent steps). The strip is
  // 10,000 rentable sqft over three suites; base rents are fixed fixture
  // figures totalling $148,200/yr ($12,350/mo):
  //   Suite A  5,000 sqft  $6,000/mo  NNN  CAM est. $1,000/mo  +3% step
  //   Suite B  3,000 sqft  $3,750/mo  NNN  CAM est.   $600/mo  +3% step, $250 late fee
  //   Suite C  2,000 sqft  $2,600/mo  NNN  CAM est.   $400/mo  → $2,700 step,
  //                                       6% percentage rent, $250 late fee
  // The pool's actuals are the trailing-12 recoverable expenses below
  // ($2,475/mo, $29,700/yr). No tenant sales are seeded: percentage rent
  // needs a tenant-reported figure and none is invented. The CAM
  // reconciliation itself is NOT seeded — the operator generates it on the
  // tab with the billed estimates they recorded, so the true-up is the
  // engine's output, never a fixture.
  const suiteTenants: Array<SampleCommercialLeaseFixture["tenant"]> = [
    { firstName: "Corner", lastName: "Pharmacy LLC", email: "sample.suite-a@example.com", phone: "(555) 601-2001" },
    { firstName: "Brightside", lastName: "Dental PLLC", email: "sample.suite-b@example.com", phone: "(555) 601-2002" },
    { firstName: "Parkway", lastName: "Coffee Co", email: "sample.suite-c@example.com", phone: "(555) 601-2003" },
  ];
  const commercialLeases: SampleCommercialLeaseFixture[] = [
    {
      propertyIndex: 0, suite: "Suite A", tenant: suiteTenants[0], rentableSqft: 5000,
      monthlyRentCents: 600000, leaseType: "nnn", camEstimateMonthlyCents: 100000,
      pctRentBps: null, lateFeeFlatCents: null, lateFeeGraceDays: null,
      rentSteps: [{ monthsFromNow: 10, stepType: "fixed_pct", pctBps: 300 }],
    },
    {
      propertyIndex: 0, suite: "Suite B", tenant: suiteTenants[1], rentableSqft: 3000,
      monthlyRentCents: 375000, leaseType: "nnn", camEstimateMonthlyCents: 60000,
      pctRentBps: null, lateFeeFlatCents: 25000, lateFeeGraceDays: 5,
      rentSteps: [{ monthsFromNow: 10, stepType: "fixed_pct", pctBps: 300 }],
    },
    {
      propertyIndex: 0, suite: "Suite C", tenant: suiteTenants[2], rentableSqft: 2000,
      monthlyRentCents: 260000, leaseType: "nnn", camEstimateMonthlyCents: 40000,
      pctRentBps: 600, lateFeeFlatCents: 25000, lateFeeGraceDays: 5,
      rentSteps: [{ monthsFromNow: 10, stepType: "fixed_amount", amountCents: 270000 }],
    },
  ];

  // $2,475/mo of CAM-recoverable operating spend in each of the trailing 12
  // months — the pool's actuals. Every category is operating.
  const monthlyCamExpenses: Array<[PropertyExpenseCategory, number, string]> = [
    ["cleaning_maintenance", 85000, "Sample — common-area cleaning + grounds"],
    ["utilities", 60000, "Sample — common-area electric + water"],
    ["repairs", 40000, "Sample — common-area repairs"],
    ["supplies", 12500, "Sample — janitorial supplies"],
    ["management_fees", 50000, "Sample — property management fee"],
  ];
  const propertyExpenses: SamplePropertyExpenseFixture[] = [];
  for (let monthsAgo = 0; monthsAgo < 12; monthsAgo++) {
    for (const [category, amountCents, description] of monthlyCamExpenses) {
      propertyExpenses.push({ propertyIndex: 0, category, amountCents, monthsAgo, description });
    }
  }
  const camPools: SampleCamPoolFixture[] = [
    {
      propertyIndex: 0,
      poolKind: "cam",
      recoverableCategories: monthlyCamExpenses.map(([category]) => category),
      totalRentableSqft: 10000,
      adminFeeBps: 1000,
      capNote: "Sample pool — no expense cap in the fixture leases.",
    },
  ];

  return { leads, properties, deals, notes: [], propertyExpenses, commercialLeases, camPools };
}

/**
 * Creative finance — subject-to / wrap / lease-option pipeline plus one
 * CARRIED note (the Close & Carry deal→note bridge is this vertical's center).
 */
function buildCreativeFinanceFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Derek", lastName: "Nguyen", email: "derek.nguyen@example.com", phone: "(555) 801-1000", address: "1515 Sunset Blvd", city: "Orlando", state: "FL", zip: "32801", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "pre-foreclosure", "subject-to candidate"] },
    { organizationId: orgId, type: "buyer", firstName: "Alisha", lastName: "Grant", email: "alisha.grant@example.com", phone: "(555) 802-2000", address: "77 Terms Ave", city: "Kissimmee", state: "FL", zip: "34741", status: "active", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "borrower", "wrap buyer"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-CF1-911", latitude: "28.5384", longitude: "-81.3789", legalDescription: "Lot 8, Sunset Park", county: "Orange", state: "FL", address: "1515 Sunset Blvd", city: "Orlando", zip: "32801", sizeAcres: "0.20", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "prospect", assessedValue: "255000", marketValue: "310000", purchasePrice: "0", listPrice: "0", description: "Sample subject-to prospect — seller 2 months behind; fixture terms: existing $245k mortgage at 3.5%, PITI $1,450/mo, ~$65k equity.", highlights: ["Subject-to candidate", "Pre-foreclosure", "Low-rate loan in place"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-CF2-922", latitude: "28.2920", longitude: "-81.4076", legalDescription: "Lot 3, Terms Grove", county: "Osceola", state: "FL", address: "77 Terms Ave", city: "Kissimmee", zip: "34741", sizeAcres: "0.18", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "owned", assessedValue: "198000", marketValue: "262000", purchasePrice: "205000", listPrice: "0", description: "Sample wrap collateral — sold on an owner-carry wrap; buyer 6 payments in and current.", highlights: ["Owner-carry wrap", "Performing"], sellerLeadIndex: 1 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "negotiating", offerAmount: "0", notes: "Sample subject-to — taking over the existing $245k @ 3.5% loan; seller keeps credit intact, no cash to seller beyond arrears cure.", propertyIndex: 0 },
    { organizationId: orgId, type: "disposition", status: "closed", offerAmount: "262000", acceptedAmount: "262000", notes: "Sample wrap exit — sold on owner-carry terms and carried the paper (see the serviced note in Finance).", propertyIndex: 1 },
  ];

  const dWrap = noteDates(6, 15);
  const notes: SampleNoteFixture[] = [
    { organizationId: orgId, originalPrincipal: "249000", currentBalance: "246800", interestRate: "7.5", termMonths: 360, monthlyPayment: "1741.02", serviceFee: "0", lateFee: "50", gracePeriodDays: 10, ...dWrap, status: "active", downPayment: "13000", downPaymentReceived: true, notes_text: "Sample carried wrap note — owner-carry exit on the Kissimmee house; buyer 6 payments in, current. Balloon review at year 5.", atrExemptionCode: "business_purpose", propertyIndex: 1, borrowerLeadIndex: 1, originatingDealIndex: 1 },
  ];

  return { leads, properties, deals, notes };
}

/**
 * The sample entitlement checklist both subdivision-family verticals seed
 * (developer and subdivider run the same lots/permits/plats surface). A permit
 * checklist in the exact shape POST /api/parcels/:id/permits instantiates from
 * the generic template, with gates in mixed states: one approved, one in
 * review with an expected return, the rest not started. Records only — it
 * mirrors what an operator would track; nothing here files with a county.
 */
function buildSampleEntitlementPermits(propertyIndex: number, title: string): SamplePermitFixture[] {
  return [
    {
      propertyIndex,
      templateKey: "generic_residential_subdivision_v1",
      title,
      gates: [
        { gateKey: "pre_application_meeting", label: "Pre-application meeting", status: "approved", submittedDaysAgo: 34, completedDaysAgo: 20 },
        { gateKey: "preliminary_plat_submitted", label: "Preliminary plat submitted", status: "in_review", submittedDaysAgo: 12, expectedReturnInDays: 14 },
        { gateKey: "soil_percolation_tests", label: "Soil percolation tests", status: "not_started" },
        { gateKey: "stormwater_noi", label: "Stormwater NOI", status: "not_started" },
        { gateKey: "final_plat_submitted", label: "Final plat submitted", status: "not_started" },
        { gateKey: "plat_recorded", label: "Plat recorded", status: "not_started" },
        { gateKey: "assessor_split", label: "Assessor parcel split", status: "not_started" },
      ],
    },
  ];
}

/**
 * Developer / builder — a parent tract under negotiation and a builder
 * lot-buyer lead. Vocabulary: entitlement, utilities, lots. No notes.
 */
function buildDeveloperFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Margaret", lastName: "Ellis", email: "margaret.ellis@example.com", phone: "(555) 901-1000", address: "Hwy 290 Tract", city: "Dripping Springs", state: "TX", zip: "78620", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "subdividable", "utilities available"] },
    { organizationId: orgId, type: "buyer", firstName: "Tom", lastName: "Barrera", email: "tom.barrera@example.com", phone: "(555) 902-2000", address: "14 Builder Row", city: "Austin", state: "TX", zip: "78704", status: "qualified", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "lot buyer", "builder"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-D01-131", latitude: "30.1902", longitude: "-98.0867", legalDescription: "20-acre tract, Hwy 290 frontage", county: "Hays", state: "TX", address: "Hwy 290 Tract", city: "Dripping Springs", zip: "78620", sizeAcres: "20.0", zoning: "Residential", terrain: "rolling", roadAccess: "paved", status: "prospect", assessedValue: "520000", marketValue: "800000", purchasePrice: "0", listPrice: "0", description: "Sample development prospect — 20-acre tract zoned residential, city water at the road; fixture pro-forma: 40 half-acre lots.", highlights: ["Hwy frontage", "City water at road", "Zoned residential"], sellerLeadIndex: 0 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "negotiating", offerAmount: "650000", notes: "Sample development acquisition — offered $650k on the 20-acre tract; fixture pro-forma shows 40 half-acre lots at ~$45k retail.", propertyIndex: 0 },
  ];

  // DEV-DEF-2 cure: the tract carries the entitlement project the vertical is
  // for — one shared checklist (see buildSampleEntitlementPermits), so the
  // developer and subdivider samples can never drift apart.
  const permits = buildSampleEntitlementPermits(0, "Sample — Hwy 290 Tract entitlement (Hays County, TX)");

  return { leads, properties, deals, notes: [], permits };
}

/**
 * Subdivider — a parent parcel owned mid-split (plat submitted) plus the
 * first lot in escrow. Vocabulary: plat, phase, lots. No notes.
 */
function buildSubdividerFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Nora", lastName: "Whitfield", email: "nora.whitfield@example.com", phone: "(555) 121-1000", address: "CR 220 Parent Tract", city: "Burnet", state: "TX", zip: "78611", status: "closed", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "parent parcel seller"] },
    { organizationId: orgId, type: "buyer", firstName: "Felix", lastName: "Amado", email: "felix.amado@example.com", phone: "(555) 122-2000", address: "6 Lot Buyer Ln", city: "Marble Falls", state: "TX", zip: "78654", status: "qualified", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "lot buyer"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-SD1-141", latitude: "30.7582", longitude: "-98.2284", legalDescription: "Parent tract, CR 220 (plat pending)", county: "Burnet", state: "TX", address: "CR 220 Parent Tract", city: "Burnet", zip: "78611", sizeAcres: "12.0", zoning: "Agricultural", terrain: "rolling", roadAccess: "gravel", status: "owned", assessedValue: "96000", marketValue: "180000", purchasePrice: "105000", listPrice: "0", description: "Sample parent parcel — 12 acres mid-split into 6 two-acre lots; preliminary plat submitted to the county, survey complete.", highlights: ["Plat submitted", "6-lot split", "Survey complete"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-SD2-142", latitude: "30.7601", longitude: "-98.2251", legalDescription: "Lot 1 of pending plat, CR 220", county: "Burnet", state: "TX", address: "Lot 1, CR 220", city: "Burnet", zip: "78611", sizeAcres: "2.0", zoning: "Residential", terrain: "rolling", roadAccess: "gravel", status: "under_contract", assessedValue: "16000", marketValue: "42000", purchasePrice: "17500", listPrice: "44900", description: "Sample first lot — Lot 1 of the split, under contract to a lot buyer contingent on plat recording.", highlights: ["Lot 1", "Contingent on recording"], sellerLeadIndex: 0 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "closed", offerAmount: "98000", acceptedAmount: "105000", notes: "Sample parent-tract acquisition — closed at $105k; fixture split economics: 6 lots at ~$45k retail against ~$38k of road + survey + plat cost.", propertyIndex: 0 },
    { organizationId: orgId, type: "disposition", status: "in_escrow", offerAmount: "44900", acceptedAmount: "43500", notes: "Sample lot sale — Lot 1 in escrow at $43.5k, closing contingent on the plat recording.", propertyIndex: 1 },
  ];

  // The parent parcel's plat is pending at the county, so its entitlement
  // checklist is the same shared one the developer sample carries.
  const permits = buildSampleEntitlementPermits(0, "Sample — CR 220 Parent Tract entitlement (Burnet County, TX)");

  return { leads, properties, deals, notes: [], permits };
}

/**
 * Tax lien / deed — a certificate on the redemption clock and a deed held
 * pending quiet title. Vocabulary: redemption, auction, quiet title. No notes.
 */
function buildTaxLienDeedFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Roy", lastName: "Watkins", email: "roy.watkins@example.com", phone: "(555) 131-1000", address: "8800 County Rd 12", city: "Ocala", state: "FL", zip: "34470", status: "contacted", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "delinquent owner", "redemption window"] },
    { organizationId: orgId, type: "buyer", firstName: "Selma", lastName: "Ortiz", email: "selma.ortiz@example.com", phone: "(555) 132-2000", address: "41 Exit Buyer Rd", city: "Gainesville", state: "FL", zip: "32601", status: "qualified", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "cash buyer", "post-quiet-title exit"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-TX1-151", latitude: "29.1992", longitude: "-82.1401", legalDescription: "Parcel 12, County Rd 12", county: "Marion", state: "FL", address: "8800 County Rd 12", city: "Ocala", zip: "34470", sizeAcres: "1.50", zoning: "Residential", terrain: "flat", roadAccess: "gravel", status: "prospect", assessedValue: "38000", marketValue: "55000", purchasePrice: "0", listPrice: "0", description: "Sample tax-certificate position — cert bought at auction for $3,100; owner inside the redemption window at the fixture statutory rate.", highlights: ["Certificate held", "Redemption clock running"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-TX2-152", latitude: "29.6516", longitude: "-82.3248", legalDescription: "Lot 4, Pine Hollow", county: "Alachua", state: "FL", address: "220 Pine Hollow Rd", city: "Gainesville", zip: "32601", sizeAcres: "0.90", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "owned", assessedValue: "31000", marketValue: "48000", purchasePrice: "5200", listPrice: "0", description: "Sample tax deed held — deed acquired at auction for $5,200; quiet-title action filed, exit blocked until it clears.", highlights: ["Deed held", "Quiet title filed"], sellerLeadIndex: 0 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "closed", offerAmount: "5200", acceptedAmount: "5200", notes: "Sample tax-deed acquisition — won at auction for $5,200 against a $48k fixture market value; quiet title filed, $2.5k legal budget.", propertyIndex: 1 },
    { organizationId: orgId, type: "disposition", status: "negotiating", offerAmount: "39000", notes: "Sample exit in waiting — cash buyer offering $39k on the Pine Hollow deed, contingent on quiet title clearing.", propertyIndex: 1 },
  ];

  return { leads, properties, deals, notes: [], tax: buildSampleTaxFixtures() };
}

/**
 * Multifamily — a 12-unit value-add prospect from a retiring owner.
 * Vocabulary: units, NOI, cap rate. No notes.
 */
function buildMultifamilyFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Gloria", lastName: "Reeves", email: "gloria.reeves@example.com", phone: "(555) 141-1000", address: "2200 Park Ave", city: "Kansas City", state: "MO", zip: "64108", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "retiring owner", "12 units"] },
    { organizationId: orgId, type: "seller", firstName: "Stan", lastName: "Hubbard", email: "stan.hubbard@example.com", phone: "(555) 142-2000", address: "615 Quincy St", city: "Topeka", state: "KS", zip: "66603", status: "contacted", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "8 units", "deferred maintenance"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-MF1-161", latitude: "39.0842", longitude: "-94.5800", legalDescription: "Lots 5-6, Park Avenue Addition", county: "Jackson", state: "MO", address: "2200 Park Ave", city: "Kansas City", zip: "64108", sizeAcres: "0.45", zoning: "Multifamily", terrain: "flat", roadAccess: "paved", status: "prospect", assessedValue: "740000", marketValue: "960000", purchasePrice: "0", listPrice: "0", description: "Sample multifamily prospect — 12 units, below-market rents; fixture underwriting: current NOI $62k, stabilized $96k after unit turns.", highlights: ["12 units", "Value-add", "Below-market rents"], sellerLeadIndex: 0 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "negotiating", offerAmount: "820000", notes: "Sample multifamily acquisition — offered $820k on the 12-unit; fixture underwriting targets a 7.2% cap on stabilized NOI after renovating 6 units.", propertyIndex: 0 },
  ];

  // MF-DEF-2 cure: the copy promises "12 units… current NOI $62k", so the
  // seed now carries the rent roll and the expense ledger that MEASURE
  // that NOI through the product's own path (active-lease rent collected
  // minus measured operating expenses, shared/rental/noi.ts):
  //   rent collected  11 leases — 6 × $800 + 5 × $850 = $9,050/mo
  //                   (unit 12 is vacant, in turn, at a $950 asking rent)
  //   operating exp.  $46,600 over the trailing 12 months (below)
  //   measured NOI    ($9,050 − round($46,600/12)) × 12 = $62,004/yr ≈ $62k
  const tenantNames: Array<[string, string]> = [
    ["Alex", "Morgan"], ["Jordan", "Lee"], ["Taylor", "Brooks"], ["Casey", "Nguyen"],
    ["Robin", "Patel"], ["Jamie", "Ortiz"], ["Sam", "Kowalski"], ["Drew", "Hassan"],
    ["Quinn", "Murphy"], ["Avery", "Singh"], ["Riley", "Ford"],
  ];
  const rentalUnits: SampleRentalUnitFixture[] = [];
  for (let i = 0; i < 12; i++) {
    const vacant = i === 11;
    const rent = i < 6 ? 80000 : i < 11 ? 85000 : 95000;
    rentalUnits.push({
      propertyIndex: 0,
      label: `Unit ${i + 1}`,
      bedrooms: i % 3 === 2 ? 1 : 2,
      bathrooms: "1.0",
      squareFeet: i % 3 === 2 ? 650 : 825,
      marketRentCents: vacant ? 95000 : rent,
      tenant: vacant
        ? null
        : {
            firstName: tenantNames[i][0],
            lastName: tenantNames[i][1],
            email: `sample.tenant${i + 1}@example.com`,
            phone: `(555) 141-10${String(i + 1).padStart(2, "0")}`,
          },
      leaseMonthlyRentCents: vacant ? null : rent,
    });
  }

  // $3,883/mo of operating expenses in every one of the trailing 12
  // months, plus $4 of extra repairs in the current month: $46,600/yr,
  // 12/12 months covered, every category operating (none is
  // mortgage_interest / depreciation, which never enter NOI).
  const monthlyExpenses: Array<[string, number, string]> = [
    ["taxes", 90000, "Sample — property tax installment"],
    ["insurance", 55000, "Sample — landlord policy premium"],
    ["utilities", 105000, "Sample — water/sewer + common-area electric"],
    ["management_fees", 72500, "Sample — management fee (8% of collections)"],
    ["cleaning_maintenance", 30000, "Sample — common-area cleaning + grounds"],
    ["supplies", 15800, "Sample — maintenance supplies"],
    ["repairs", 20000, "Sample — unit repairs"],
  ];
  const propertyExpenses: SamplePropertyExpenseFixture[] = [];
  for (let monthsAgo = 0; monthsAgo < 12; monthsAgo++) {
    for (const [category, amountCents, description] of monthlyExpenses) {
      propertyExpenses.push({
        propertyIndex: 0,
        category,
        amountCents: category === "repairs" && monthsAgo === 0 ? amountCents + 400 : amountCents,
        monthsAgo,
        description,
      });
    }
  }

  return { leads, properties, deals, notes: [], rentalUnits, propertyExpenses };
}

/**
 * Mobile home / park — a park acquisition prospect, one park-owned home sold
 * on payments (a small carried note is idiomatic for this vertical), and a
 * small sample park of pads (a mix of park-owned and tenant-owned homes) so the
 * pad roll, POH/TOH mix and lot-rent surfaces have something to show.
 */
function buildMobileHomeFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Earl", lastName: "Dixon", email: "earl.dixon@example.com", phone: "(555) 151-1000", address: "Pine Ridge MHP", city: "Fayetteville", state: "NC", zip: "28301", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "retiring park owner", "25 lots"] },
    { organizationId: orgId, type: "buyer", firstName: "Wanda", lastName: "Pruitt", email: "wanda.pruitt@example.com", phone: "(555) 152-2000", address: "Lot 14, Pine Ridge MHP", city: "Fayetteville", state: "NC", zip: "28301", status: "active", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "borrower", "home buyer"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-MH1-171", latitude: "35.0527", longitude: "-78.8784", legalDescription: "Pine Ridge MHP, 25 lots", county: "Cumberland", state: "NC", address: "Pine Ridge MHP", city: "Fayetteville", zip: "28301", sizeAcres: "6.50", zoning: "Manufactured Housing", terrain: "flat", roadAccess: "paved", status: "prospect", assessedValue: "480000", marketValue: "625000", purchasePrice: "0", listPrice: "0", description: "Sample park prospect — 25 lots, 20 occupied at $350/lot fixture rent on city water/sewer; fixture gross $7k/mo.", highlights: ["25 lots", "80% occupancy", "City water/sewer"], sellerLeadIndex: 0 },
    { organizationId: orgId, apn: "SAMPLE-MH2-172", latitude: "35.0533", longitude: "-78.8771", legalDescription: "1998 single-wide, Lot 14, Pine Ridge MHP", county: "Cumberland", state: "NC", address: "Lot 14, Pine Ridge MHP", city: "Fayetteville", zip: "28301", sizeAcres: "0.10", zoning: "Manufactured Housing", terrain: "flat", roadAccess: "paved", status: "owned", assessedValue: "14000", marketValue: "28000", purchasePrice: "11000", listPrice: "0", description: "Sample park-owned home — 1998 single-wide sold on payments to the lot-14 resident; buyer current.", highlights: ["Sold on payments", "Performing"], sellerLeadIndex: 0 },
  ];

  properties.push({
    organizationId: orgId, apn: "SAMPLE-MH3-173", latitude: "35.0489", longitude: "-78.8852", legalDescription: "Maple Court MHP, 8 lots (sample)", county: "Cumberland", state: "NC", address: "Maple Court MHP", city: "Fayetteville", zip: "28303", sizeAcres: "2.10", zoning: "Manufactured Housing", terrain: "flat", roadAccess: "paved", status: "owned", assessedValue: "190000", marketValue: "240000", purchasePrice: "0", listPrice: "0",
    description: "Sample small park you operate — 8 pads (illustrative sample data, not a real park): 3 park-owned homes, 4 tenant-owned homes, 1 vacant pad.",
    highlights: ["8 pads", "Mixed park-owned / tenant-owned homes", "Sample data"],
  });

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "negotiating", offerAmount: "500000", notes: "Sample park acquisition — offered $500k on Pine Ridge (25 lots, 20 occupied); fixture upside is filling the 5 vacant lots.", propertyIndex: 0 },
  ];

  const dHome = noteDates(7, 10);
  const notes: SampleNoteFixture[] = [
    { organizationId: orgId, originalPrincipal: "24500", currentBalance: "22900", interestRate: "10.0", termMonths: 84, monthlyPayment: "406.71", serviceFee: "0", lateFee: "25", gracePeriodDays: 10, ...dHome, status: "active", downPayment: "2450", downPaymentReceived: true, notes_text: "Sample home note — 1998 single-wide on Lot 14 sold on payments; buyer 7 payments in and current.", atrExemptionCode: "business_purpose", propertyIndex: 1, borrowerLeadIndex: 1 },
  ];

  // A small sample park (Maple Court, property index 2): a mix of park-owned
  // homes (POH — the park collects lot AND home rent) and tenant-owned homes
  // (TOH — the park collects lot rent only), plus one vacant pad. The lease's
  // monthly rent is the lump sum only: NO lot/home component charges are
  // seeded, so the lot-vs-home split honestly shows "not recorded" until the
  // operator records it — the sample invents no split.
  const padRoll: Array<{ own: "park_owned" | "tenant_owned" | null; rentCents: number | null }> = [
    { own: "park_owned", rentCents: 95000 },
    { own: "park_owned", rentCents: 95000 },
    { own: "park_owned", rentCents: 100000 },
    { own: "tenant_owned", rentCents: 40000 },
    { own: "tenant_owned", rentCents: 40000 },
    { own: "tenant_owned", rentCents: 42500 },
    { own: "tenant_owned", rentCents: 42500 },
    { own: null, rentCents: null }, // vacant pad — no home recorded, no lease
  ];
  const padTenants: Array<[string, string]> = [
    ["Pat", "Rivera"], ["Lee", "Okafor"], ["Chris", "Dalton"], ["Jo", "Baptiste"],
    ["Mel", "Hargrove"], ["Ray", "Tran"], ["Dana", "Whitfield"],
  ];
  const rentalUnits: SampleRentalUnitFixture[] = padRoll.map((pad, i) => ({
    propertyIndex: 2,
    label: `Pad ${i + 1}`,
    kind: "pad" as const,
    ...(pad.own ? { homeOwnership: pad.own } : {}),
    bedrooms: 0,
    bathrooms: "0",
    squareFeet: 0,
    marketRentCents: pad.rentCents ?? 42500,
    tenant: pad.rentCents == null
      ? null
      : {
          firstName: padTenants[i][0],
          lastName: padTenants[i][1],
          email: `sample.padtenant${i + 1}@example.com`,
          phone: `(555) 153-30${String(i + 1).padStart(2, "0")}`,
        },
    leaseMonthlyRentCents: pad.rentCents,
  }));

  return { leads, properties, deals, notes, rentalUnits };
}

/**
 * Agent-investor — an expired-listing seller, an investor-buyer client, and a
 * deal that could list OR join the own book. Vocabulary: listing, ARV. No notes.
 */
function buildAgentInvestorFixtures(orgId: number): SampleFixtureSet {
  const leads: SampleLeadFixture[] = [
    { organizationId: orgId, type: "seller", firstName: "Tamara", lastName: "Wells", email: "tamara.wells@example.com", phone: "(555) 161-1000", address: "900 Cherry Ln", city: "Raleigh", state: "NC", zip: "27601", status: "negotiating", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "expired listing", "motivated"] },
    { organizationId: orgId, type: "buyer", firstName: "Jason", lastName: "Park", email: "jason.park@example.com", phone: "(555) 162-2000", address: "220 Investor Way", city: "Raleigh", state: "NC", zip: "27602", status: "qualified", source: SAMPLE_LEAD_SOURCE, tags: ["sample", "investor client", "cash buyer"] },
  ];

  const properties: SamplePropertyFixture[] = [
    { organizationId: orgId, apn: "SAMPLE-AG1-181", latitude: "35.7796", longitude: "-78.6382", legalDescription: "Lot 22, Cherry Lane Addition", county: "Wake", state: "NC", address: "900 Cherry Ln", city: "Raleigh", zip: "27601", sizeAcres: "0.22", zoning: "Residential", terrain: "flat", roadAccess: "paved", status: "prospect", assessedValue: "236000", marketValue: "285000", purchasePrice: "0", listPrice: "0", description: "Sample dual-track prospect — listing expired after 90 days; fixture math: buy at $255k for the own book (ARV ~$310k) or re-list with a new plan.", highlights: ["Expired listing", "List-or-buy decision", "ARV ~$310k"], sellerLeadIndex: 0 },
  ];

  const deals: SampleDealFixture[] = [
    { organizationId: orgId, type: "acquisition", status: "negotiating", offerAmount: "255000", notes: "Sample own-book offer — $255k on the expired listing; fallback is a re-list agreement if the seller declines.", propertyIndex: 0, dealBook: "own_investment", assignToFirstActiveMember: true },
  ];

  return { leads, properties, deals, notes: [] };
}

/**
 * Dispatch to the right builder for each of the 15 registered business types
 * (shared/business-types.ts BUSINESS_TYPE_IDS). Unknown / future ids fall
 * back to the land flipper set (never blank, never mismatched).
 */
export function buildSampleFixtures(
  orgId: number,
  businessType: string,
): SampleFixtureSet {
  switch (businessType) {
    case "note_investor":
      return buildNoteInvestorFixtures(orgId);
    case "hybrid":
      return buildHybridFixtures(orgId);
    case "residential_wholesaler":
      return buildWholesalerFixtures(orgId);
    case "fix_and_flip":
      return buildFixAndFlipFixtures(orgId);
    case "buy_and_hold":
      return buildBuyAndHoldFixtures(orgId);
    case "short_term_rental":
      return buildShortTermRentalFixtures(orgId);
    case "commercial":
      return buildCommercialFixtures(orgId);
    case "creative_finance":
      return buildCreativeFinanceFixtures(orgId);
    case "developer":
      return buildDeveloperFixtures(orgId);
    case "subdivider":
      return buildSubdividerFixtures(orgId);
    case "tax_lien_deed":
      return buildTaxLienDeedFixtures(orgId);
    case "multifamily":
      return buildMultifamilyFixtures(orgId);
    case "mobile_home":
      return buildMobileHomeFixtures(orgId);
    case "agent_investor":
      return buildAgentInvestorFixtures(orgId);
    case "land_flipper":
    default:
      return buildLandFlipperFixtures(orgId);
  }
}

// ───────────────────────────────────────────────────────────────────────────
// The service contract
// ───────────────────────────────────────────────────────────────────────────

function toNumericOrgId(orgId: string | number): number {
  const id = Number(orgId);
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error(`Invalid organization id: ${orgId}`);
  }
  return id;
}

/** YYYY-MM-DD on day 10 of the month `monthsAgo` months before now (day 10
 * keeps the month bucket stable across timezone edges). */
function isoDateMonthsAgo(monthsAgo: number): string {
  const now = clock.now();
  const d = new Date(now.getFullYear(), now.getMonth() - monthsAgo, 10);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

/** YYYY-MM-DD on the 1st of the month `monthsFromNow` months from now (negative = past). */
function isoFirstOfMonth(monthsFromNow: number): string {
  const now = clock.now();
  const d = new Date(now.getFullYear(), now.getMonth() + monthsFromNow, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-01`;
}

/** YYYY-MM-DD on the last day of the current month. */
function isoLastOfCurrentMonth(): string {
  const now = clock.now();
  const d = new Date(now.getFullYear(), now.getMonth() + 1, 0);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/**
 * YYYY-MM-DD on `day` of the UTC month `monthsAgo` months before now (negative =
 * ahead). UTC on purpose: the T-12 window and the rent-ledger reads bucket by
 * the UTC calendar, so a ledger dated in server-local time could land a
 * boundary payment one month off.
 */
function utcDateMonthsAgo(monthsAgo: number, day: number): string {
  const now = clock.now();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsAgo, day)).toISOString().slice(0, 10);
}

/** YYYY-MM-DD `days` days from now (negative = in the past). */
function isoDateInDays(days: number): string {
  const d = new Date(clock.now().getTime() + days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * The amounts a channel payout would have recorded for a sample stay. Room
 * revenue is rate × nights; the cleaning fee and lodging tax are pass-throughs
 * on top (the Bookings tab's room revenue subtracts both back out); the
 * channel fee is the host-side fee on room + cleaning. All integer cents,
 * all derived from the fixture's own rate — never a market figure.
 */
function sampleStayMoney(stay: Pick<SampleReservationFixture, "channel" | "nights" | "roomCentsPerNight">): {
  grossBookingCents: number;
  channelFeeCents: number;
  cleaningFeeCents: number;
  taxesCents: number;
  payoutCents: number;
} {
  const cleaningFeeCents = 9500;
  const room = stay.roomCentsPerNight * stay.nights;
  const taxesCents = Math.round(room * 0.09);
  const grossBookingCents = room + cleaningFeeCents + taxesCents;
  const feePct = stay.channel === "airbnb" ? 0.03 : stay.channel === "vrbo" ? 0.05 : 0;
  const channelFeeCents = Math.round((room + cleaningFeeCents) * feePct);
  return {
    grossBookingCents,
    channelFeeCents,
    cleaningFeeCents,
    taxesCents,
    payoutCents: grossBookingCents - channelFeeCents,
  };
}

export interface SampleExtendedCounts {
  rentalUnits: number;
  rentalLeases: number;
  tenants: number;
  propertyExpenses: number;
  reservations: number;
  rentCharges: number;
  rentPayments: number;
  securityDeposits: number;
  rehabs: number;
  rehabLineItems: number;
  permitChecklists: number;
  permitGates: number;
  camPools: number;
  rentScheduleSteps: number;
  taxCertificates: number;
  taxSaleAuctions: number;
  taxSaleListings: number;
  quietTitleCases: number;
  quietTitleSteps: number;
}

/**
 * Counts of the vertical-deep sample rows (MF-DEF-2 / FF-DEF-4 /
 * DEV-DEF-2) attached to the given sample properties. Every one of these
 * entities hangs off a sample property (units/leases/expenses/rehabs by
 * propertyId, checklists by parentParcelId; tenants and gates one hop
 * further, via their lease / checklist), so the explicit by-property
 * deletes in clearSampleDataForOrg remove exactly this set.
 */
async function countExtendedRows(
  id: number,
  samplePropertyIds: number[],
): Promise<SampleExtendedCounts> {
  const counts: SampleExtendedCounts = {
    rentalUnits: 0, rentalLeases: 0, tenants: 0, propertyExpenses: 0, reservations: 0,
    rentCharges: 0, rentPayments: 0, securityDeposits: 0,
    rehabs: 0, rehabLineItems: 0, permitChecklists: 0, permitGates: 0,
    camPools: 0, rentScheduleSteps: 0,
    taxCertificates: 0, taxSaleAuctions: 0, taxSaleListings: 0, quietTitleCases: 0, quietTitleSteps: 0,
  };
  // Tax rows hang off the org by the SAMPLE- APN marker, not off a property.
  Object.assign(counts, await storage.countSampleTaxRows(id));
  if (samplePropertyIds.length === 0) return counts;
  const leaseIds = new Set<string>();
  for (const propertyId of samplePropertyIds) {
    const [units, leases, expenses, stays, rehabsForProperty, checklists, pools] = await Promise.all([
      storage.getRentalUnits(id, propertyId),
      storage.getRentalLeases(id, propertyId),
      storage.getPropertyExpenses(id, propertyId),
      storage.getReservations(id, propertyId),
      storage.getRehabs(id, propertyId),
      storage.getPermitChecklists(id, propertyId),
      storage.getCamExpensePools(id, propertyId),
    ]);
    counts.rentalUnits += units.length;
    counts.rentalLeases += leases.length;
    counts.camPools += pools.length;
    for (const lease of leases) {
      leaseIds.add(String(lease.id));
      counts.rentScheduleSteps += (await storage.getLeaseRentSchedule(id, String(lease.id))).length;
    }
    counts.propertyExpenses += expenses.length;
    counts.reservations += stays.length;
    counts.rehabs += rehabsForProperty.length;
    for (const rehab of rehabsForProperty) {
      counts.rehabLineItems += (await storage.getRehabLineItems(id, String(rehab.id))).length;
    }
    counts.permitChecklists += checklists.length;
    for (const checklist of checklists) {
      counts.permitGates += (await storage.getPermitGates(id, String(checklist.id))).length;
    }
  }
  if (leaseIds.size > 0) {
    const links = await storage.getLeaseTenants(id);
    counts.tenants = links.filter((lt) => leaseIds.has(String(lt.leaseId))).length;
    const ledger = await storage.getRentLedgerForLeases(id, [...leaseIds]);
    counts.rentCharges = ledger.charges.length;
    counts.rentPayments = ledger.payments.length;
    counts.securityDeposits = ledger.deposits.length;
  }
  return counts;
}

function hasExtendedRows(counts: SampleExtendedCounts): boolean {
  return Object.values(counts).some((n) => n > 0);
}

/** What one seed call wrote, as opposed to the set present after it. */
interface SampleCreatedCounts {
  leads: number;
  properties: number;
  deals: number;
  notes: number;
}

/** Current sample-row counts for an org (marker-based, storage-backed). */
async function findSampleRows(id: number): Promise<{
  leads: number;
  properties: number;
  deals: number;
  notes: number;
  extended: SampleExtendedCounts;
  samplePropertyIds: number[];
  sampleLeadIds: number[];
  sampleDealIds: number[];
  sampleNoteIds: number[];
}> {
  // Read whole (DEFECT-0171): sample rows are the org's OLDEST, the rows a
  // capped list drops first.
  const [sampleLeads, sampleProperties] = await Promise.all([
    sampleLeadsInBook(id, SAMPLE_LEAD_SOURCE),
    samplePropertiesInBook(id, SAMPLE_APN_PREFIX),
  ]);
  const sampleLeadIds = sampleLeads.map((l) => l.id);
  const samplePropertyIds = sampleProperties.map((p) => p.id);

  let notes = 0;
  let sampleDealIds: number[] = [];
  let sampleNoteIds: number[] = [];
  if (samplePropertyIds.length > 0) {
    const [dealsOnSample, notesOnSample] = await Promise.all([
      dealsOnParcels(id, samplePropertyIds),
      notesOnParcels(id, samplePropertyIds),
    ]);
    sampleDealIds = dealsOnSample.map((d) => d.id);
    sampleNoteIds = notesOnSample.map((n) => n.id);
    notes = sampleNoteIds.length;
  }

  const extended = await countExtendedRows(id, samplePropertyIds);

  return {
    leads: sampleLeadIds.length,
    properties: samplePropertyIds.length,
    deals: sampleDealIds.length,
    notes,
    extended,
    samplePropertyIds,
    sampleLeadIds,
    sampleDealIds,
    sampleNoteIds,
  };
}

/**
 * Write one sample lease's rent ledger from its history fixture: a charge per
 * posted month, a full payment (+ its one allocation line) for every paid month,
 * and the held deposit record. Bookkeeping rows only — no payment rail is
 * touched, no money moves, nothing is sent.
 */
async function seedRentLedger(
  orgId: number,
  leaseId: string,
  tenantId: string,
  rentCents: number,
  history: SampleRentHistoryFixture,
): Promise<void> {
  for (let monthsAgo = history.firstMonthsAgo; monthsAgo >= history.lastMonthsAgo; monthsAgo--) {
    const open = history.openMonthsAgo.includes(monthsAgo);
    const dueDate = utcDateMonthsAgo(monthsAgo, 1);
    const charge = await storage.createRentCharge({
      organizationId: orgId,
      leaseId,
      chargedForMonth: dueDate,
      dueDate,
      amountCents: rentCents,
      chargeType: "base_rent",
      paidCents: open ? 0 : rentCents,
      balanceCents: open ? rentCents : 0,
      lateFeeCents: 0,
      legalPosture: "ok",
      notes: "Sample rent charge — seeded with the sample rent roll.",
    });
    if (open) continue;
    const payment = await storage.createRentPayment({
      organizationId: orgId,
      leaseId,
      rentChargeId: charge.id,
      payorType: "tenant",
      payorTenantId: tenantId,
      amountCents: rentCents,
      receivedAt: utcDateMonthsAgo(monthsAgo, history.receivedOnDay),
      method: history.paymentMethod,
      isPartial: false,
      allocatedCents: rentCents,
      unappliedCents: 0,
      allocationOrderRule: ALLOCATION_ORDER_RULE,
      notes: "Sample payment — a seeded ledger entry; no money moved.",
    });
    await storage.createRentPaymentAllocation({
      organizationId: orgId,
      paymentId: payment.id,
      rentChargeId: charge.id,
      leaseId,
      sequence: 1,
      appliedToRentCents: rentCents,
      appliedToLateFeeCents: 0,
      appliedCents: rentCents,
      balanceBeforeCents: rentCents,
      balanceAfterCents: 0,
      orderRule: ALLOCATION_ORDER_RULE,
    });
  }
  await storage.createSecurityDeposit({
    organizationId: orgId,
    leaseId,
    tenantId,
    heldCents: history.securityDepositCents,
    receivedAt: utcDateMonthsAgo(history.firstMonthsAgo, 1),
  });
}

/**
 * Seed the tailored sample set for an org's business type. Idempotent: if a
 * COMPLETED sample set exists (marker rows AND the `sampleDataLoaded` flag
 * this function sets as its last write), returns `{ seeded: false }` with the
 * current counts and creates nothing.
 *
 * Resumable (quality directive 2026-09-29): the creates are sequential, so a
 * failure after the first write left marker rows without the flag — and the
 * old "any marker exists → skip" guard then refused every retry, leaving a
 * partial fixture for good. Markers without the flag are now a partial seed:
 * exactly the sample rows are cleared (clearSampleDataForOrg — marked rows
 * only) and the full set is seeded again, reported as `repaired`.
 */
export async function seedSampleDataForOrg(
  orgId: string,
  businessType: string,
  opts?: { userId?: string },
): Promise<{ seeded: boolean; counts: Record<string, number>; created: SampleCreatedCounts; repaired?: boolean }> {
  const id = toNumericOrgId(orgId);
  const org = await storage.getOrganization(id);
  if (!org) {
    throw new Error("Organization not found");
  }

  const existing = await findSampleRows(id);
  const hasMarkers = existing.leads > 0 || existing.properties > 0;
  const completed = (org.onboardingData as Record<string, unknown> | null)?.sampleDataLoaded === true;
  if (hasMarkers && completed) {
    logger.info("[sampleSeeder] Sample data already present; skipping seed", {
      metadata: {
        orgId: id,
        businessType,
        userId: opts?.userId,
        existing: { leads: existing.leads, properties: existing.properties },
      },
    });
    return {
      seeded: false,
      counts: {
        leads: existing.leads,
        properties: existing.properties,
        deals: existing.deals,
        notes: existing.notes,
        ...(hasExtendedRows(existing.extended) ? existing.extended : {}),
      },
      created: { leads: 0, properties: 0, deals: 0, notes: 0 },
    };
  }

  // Markers without the flag: a seed that did not finish — or a finished one
  // whose flag was lost (a reset nulls onboardingData; concurrent onboarding
  // writes can drop keys). Either way the seed RESUMES: each fixture row is
  // matched to the sample row already there and only what is missing is
  // created. Nothing is deleted, so no real row can be touched and a
  // complete set is never duplicated (audit of 224a5c0: the earlier
  // clear-and-reseed cascaded to every deal on a demo parcel, left
  // soft-deleted sample leads listed, and duplicated sample notes).
  const repaired = hasMarkers;
  if (repaired) {
    logger.warn("[sampleSeeder] Sample set without its completion flag — resuming (creating only what is missing)", {
      metadata: { orgId: id, businessType, existing: { leads: existing.leads, properties: existing.properties } },
    });
  }

  const fixtures = buildSampleFixtures(id, businessType);
  const [presentLeads, presentProperties] = await Promise.all([
    sampleLeadsInBook(id, SAMPLE_LEAD_SOURCE),
    samplePropertiesInBook(id, SAMPLE_APN_PREFIX),
  ]);
  const sampleLeadByEmail = new Map<string, { id: number }>();
  for (const l of presentLeads) {
    if (l.email) sampleLeadByEmail.set(l.email, l);
  }
  const samplePropertyByApn = new Map<string, { id: number }>();
  for (const p of presentProperties) {
    if (p.apn) samplePropertyByApn.set(p.apn, p);
  }

  // Create leads first; properties/deals/notes resolve their relations by
  // index against the created (or already present) rows so FKs are valid.
  const createdLeads: Array<{ id: number }> = [];
  let leadsCreated = 0;
  for (const leadData of fixtures.leads) {
    const present = leadData.email ? sampleLeadByEmail.get(leadData.email) : undefined;
    if (present) {
      createdLeads.push(present);
      continue;
    }
    createdLeads.push(await storage.createLead(leadData as any));
    leadsCreated++;
  }

  const createdProperties: Array<{ id: number }> = [];
  let propertiesCreated = 0;
  for (const propSpec of fixtures.properties) {
    const { sellerLeadIndex, ...propData } = propSpec;
    const present = samplePropertyByApn.get(propData.apn);
    if (present) {
      createdProperties.push(present);
      continue;
    }
    const property = await storage.createProperty({
      ...propData,
      sellerId: sellerLeadIndex != null ? createdLeads[sellerLeadIndex]?.id : undefined,
    } as any);
    createdProperties.push(property);
    propertiesCreated++;
  }

  // Deals and notes already on a sample parcel, to match fixtures against.
  const sampleParcelIds = new Set(createdProperties.map((p) => p.id));
  const [presentDeals, presentNotes] = repaired
    ? await Promise.all([dealsOnParcels(id, [...sampleParcelIds]), notesOnParcels(id, [...sampleParcelIds])])
    : [[], []];
  const dealsOnSampleParcels = (presentDeals as Array<{ id: number; propertyId?: number | null; type?: string | null; notes?: string | null }>)
    .filter((d) => d.propertyId != null && sampleParcelIds.has(d.propertyId));
  const notesOnSampleParcels = (presentNotes as Array<{ id: number; propertyId?: number | null; originalPrincipal?: string | null; notes_text?: string | null }>)
    .filter((n) => n.propertyId != null && sampleParcelIds.has(n.propertyId));

  // The recorded-ids contract (see the header): everything this seed
  // creates — and, on the resume path, everything it matches to a fixture —
  // is recorded, so the clear path can delete exactly this set and nothing
  // else. When several rows fit a fixture's signature, prefer the row
  // already recorded, then one whose free text still starts with "Sample",
  // then the first: a customer's same-type deal on a demo parcel is not the
  // row recorded while the seeder's own row is there to pick.
  const recorded: SampleSeedIds = {
    deals: [], notes: [], rehabs: [], reservations: [],
    rentalUnits: [], propertyExpenses: [], camPools: [], permitChecklists: [],
  };
  const alreadyRecorded = readRecordedSampleSeedIds(org.onboardingData);
  const pickFixtureMatch = <T extends { id: number | string }>(
    candidates: T[],
    recordedIds: ReadonlySet<number | string>,
    textOf: (row: T) => string | null | undefined,
  ): T | undefined => {
    if (candidates.length === 0) return undefined;
    return (
      candidates.find((c) => recordedIds.has(c.id)) ??
      candidates.find((c) => String(textOf(c) ?? "").startsWith("Sample")) ??
      candidates[0]
    );
  };

  let dealsCreated = 0;
  // Fixture deal index -> persisted deal id (created now, or already on the
  // parcel from an earlier partial seed), so a note can name its origin deal.
  const dealIdByIndex = new Map<number, number>();
  for (const [dealIndex, dealSpec] of fixtures.deals.entries()) {
    const { propertyIndex, assignToFirstActiveMember, ...dealData } = dealSpec;
    const propertyId = propertyIndex != null ? createdProperties[propertyIndex]?.id : undefined;
    if (propertyIndex != null && propertyId == null) continue;
    // Matched on the parcel and the deal type, not the notes text: a
    // customer who edited a demo deal's notes would otherwise get a second
    // one (audit of 7cc7345). No fixture set has two deals of one type on
    // one parcel.
    const matches = dealsOnSampleParcels.filter(
      (d) => d.propertyId === propertyId && d.type === dealData.type,
    );
    if (matches.length > 0) {
      const match = pickFixtureMatch(matches, new Set(alreadyRecorded.deals), (d) => d.notes);
      if (match) {
        recorded.deals.push(match.id);
        dealIdByIndex.set(dealIndex, match.id);
      }
      continue;
    }
    let assignedTo: number | undefined;
    if (assignToFirstActiveMember) {
      const roster = await storage.getTeamMembers(id);
      assignedTo = roster.find((m) => m.isActive)?.id;
    }
    const createdDeal = (await storage.createDeal(
      { ...dealData, propertyId, ...(assignedTo != null ? { assignedTo } : {}) } as any,
      undefined,
      { source: "sample_fixture" },
    )) as { id?: number } | undefined;
    if (createdDeal?.id != null) {
      dealIdByIndex.set(dealIndex, createdDeal.id);
      recorded.deals.push(createdDeal.id);
    }
    dealsCreated++;
  }

  let notesCreated = 0;
  for (const noteSpec of fixtures.notes) {
    const { propertyIndex, borrowerLeadIndex, originatingDealIndex, ...noteData } = noteSpec;
    const propertyId = propertyIndex != null ? createdProperties[propertyIndex]?.id : undefined;
    const borrowerId = borrowerLeadIndex != null ? createdLeads[borrowerLeadIndex]?.id : undefined;
    const originatingDealId =
      originatingDealIndex != null ? dealIdByIndex.get(originatingDealIndex) : undefined;
    if (propertyIndex != null && propertyId == null) continue;
    const matches = notesOnSampleParcels.filter(
      (n) => n.propertyId === propertyId && String(n.originalPrincipal) === String(noteData.originalPrincipal),
    );
    if (matches.length > 0) {
      const match = pickFixtureMatch(matches, new Set(alreadyRecorded.notes), (n) => n.notes_text);
      if (match) recorded.notes.push(match.id);
      continue;
    }
    const createdNote = await storage.createNote(
      { ...noteData, propertyId, borrowerId, originatingDealId } as any,
      { recordedBy: SAMPLE_SEEDER_RECORDED_BY },
    );
    recorded.notes.push(createdNote.id);
    notesCreated++;
  }

  // ── Vertical-deep rows (MF-DEF-2 / FF-DEF-4 / DEV-DEF-2) ─────────────
  // Each family is guarded by what is already on its sample property, so
  // the resume path creates only what is missing and never duplicates —
  // the same discipline as leads/properties/deals/notes above.
  if (fixtures.rentalUnits && fixtures.rentalUnits.length > 0) {
    const byProperty = new Map<number, SampleRentalUnitFixture[]>();
    for (const unit of fixtures.rentalUnits) {
      const list = byProperty.get(unit.propertyIndex) ?? [];
      list.push(unit);
      byProperty.set(unit.propertyIndex, list);
    }
    for (const [propertyIndex, units] of byProperty) {
      const propertyId = createdProperties[propertyIndex]?.id;
      if (propertyId == null) continue;
      const existingUnits = await storage.getRentalUnits(id, propertyId);
      if (existingUnits.length > 0) continue; // roll already seeded for this property
      for (const unit of units) {
        const createdUnit = await storage.createRentalUnit({
          organizationId: id,
          propertyId,
          label: unit.label,
          kind: unit.kind ?? "unit",
          ...(unit.homeOwnership ? { homeOwnership: unit.homeOwnership } : {}),
          bedrooms: unit.bedrooms,
          bathrooms: unit.bathrooms,
          squareFeet: unit.squareFeet,
          marketRentCents: unit.marketRentCents,
          status: "active",
          notes: unit.kind === "pad"
            ? "Sample pad — seeded park rent roll (illustrative sample data)."
            : "Sample unit — seeded with the sample property.",
        });
        recorded.rentalUnits.push(String(createdUnit.id));
        if (unit.tenant && unit.leaseMonthlyRentCents != null) {
          const tenant = await storage.createTenant({
            organizationId: id,
            firstName: unit.tenant.firstName,
            lastName: unit.tenant.lastName,
            email: unit.tenant.email,
            phone: unit.tenant.phone,
            status: "active",
            sourceChannel: "sample_data",
            notes: "Sample tenant — seeded with the sample rent roll.",
          });
          const lease = await storage.createRentalLease({
            organizationId: id,
            propertyId,
            unitId: createdUnit.id,
            // A single-family lease leaves the display label null, exactly as
            // the lease route does ('Whole property' is the unit's identity,
            // not a name the landlord typed).
            unitLabel: unit.label === BH_UNIT_LABEL ? null : unit.label,
            status: "active",
            liabilityModel: unit.rentHistory ? "joint_and_several" : "per_unit",
            startDate: unit.rentHistory ? utcDateMonthsAgo(unit.rentHistory.firstMonthsAgo, 1) : isoDateMonthsAgo(11),
            endDate: unit.rentHistory ? utcDateMonthsAgo(-13, 1) : isoDateMonthsAgo(-13),
            monthlyRentCents: unit.leaseMonthlyRentCents,
            rentDueDayOfMonth: 1,
            securityDepositCents: unit.rentHistory?.securityDepositCents ?? unit.leaseMonthlyRentCents,
            state: fixtures.properties[propertyIndex]?.state ?? "MO",
          });
          await storage.createLeaseTenant({
            organizationId: id,
            leaseId: lease.id,
            tenantId: tenant.id,
            rentSharePct: "1",
            isPrimary: true,
          });
        }
      }
    }

    // The rent ledger of each sample lease that carries a rent history. A
    // separate pass guarded by "this lease has no ledger yet", so a resumed
    // seed (units and lease already there, ledger missing) completes the
    // ledger and a finished one is never duplicated.
    for (const [propertyIndex, units] of byProperty) {
      const propertyId = createdProperties[propertyIndex]?.id;
      if (propertyId == null) continue;
      const withHistory = units.filter((u) => u.rentHistory && u.tenant && u.leaseMonthlyRentCents != null);
      if (withHistory.length === 0) continue;
      const [unitRows, leaseRows, links] = await Promise.all([
        storage.getRentalUnits(id, propertyId),
        storage.getRentalLeases(id, propertyId),
        storage.getLeaseTenants(id),
      ]);
      for (const unit of withHistory) {
        const unitRow = unitRows.find((u) => u.label === unit.label);
        const lease = unitRow ? leaseRows.find((l) => l.unitId === unitRow.id) : undefined;
        const tenantId = lease ? links.find((lt) => String(lt.leaseId) === String(lease.id))?.tenantId : undefined;
        if (!lease || !tenantId) continue;
        const ledger = await storage.getRentLedgerForLeases(id, [String(lease.id)]);
        const history = unit.rentHistory!;
        const expectedCharges = history.firstMonthsAgo - history.lastMonthsAgo + 1;
        const expectedPayments = expectedCharges - history.openMonthsAgo.length;
        // Complete (or grown by the customer's own entries): leave it alone.
        if (
          ledger.charges.length >= expectedCharges &&
          ledger.payments.length >= expectedPayments &&
          ledger.deposits.length >= 1
        ) continue;
        // A ledger a crashed seed left half-written is all sample rows on a
        // sample lease: clear it and write it whole, rather than skipping it
        // (a partial ledger would read as a different rent history).
        await storage.deleteRentLedgerForLeases(id, [String(lease.id)]);
        await seedRentLedger(id, String(lease.id), String(tenantId), unit.leaseMonthlyRentCents!, unit.rentHistory!);
      }
    }
  }

  // Commercial leases (COM-DEF-1): suites + tenants + leases carrying the
  // commercial terms + recorded rent steps, then the CAM pool. Guarded by
  // what the property already holds, like the families around it.
  if (fixtures.commercialLeases && fixtures.commercialLeases.length > 0) {
    const byProperty = new Map<number, SampleCommercialLeaseFixture[]>();
    for (const lease of fixtures.commercialLeases) {
      const list = byProperty.get(lease.propertyIndex) ?? [];
      list.push(lease);
      byProperty.set(lease.propertyIndex, list);
    }
    for (const [propertyIndex, leaseFixtures] of byProperty) {
      const propertyId = createdProperties[propertyIndex]?.id;
      if (propertyId == null) continue;
      if ((await storage.getRentalLeases(id, propertyId)).length > 0) continue; // already seeded
      for (const fx of leaseFixtures) {
        const suite = await storage.createRentalUnit({
          organizationId: id,
          propertyId,
          label: fx.suite,
          kind: "suite",
          squareFeet: fx.rentableSqft,
          marketRentCents: null,
          status: "active",
          notes: "Sample suite — seeded commercial rent roll (COM-DEF-1).",
        });
        recorded.rentalUnits.push(String(suite.id));
        const tenant = await storage.createTenant({
          organizationId: id,
          firstName: fx.tenant.firstName,
          lastName: fx.tenant.lastName,
          email: fx.tenant.email,
          phone: fx.tenant.phone,
          status: "active",
          sourceChannel: "sample_data",
          notes: "Sample tenant — seeded with the sample commercial rent roll.",
        });
        const lease = await storage.createRentalLease({
          organizationId: id,
          propertyId,
          unitId: suite.id,
          unitLabel: fx.suite,
          status: "active",
          liabilityModel: "per_unit",
          startDate: isoDateMonthsAgo(14),
          endDate: isoDateMonthsAgo(-46),
          monthlyRentCents: fx.monthlyRentCents,
          rentDueDayOfMonth: 1,
          securityDepositCents: fx.monthlyRentCents * 2,
          state: fixtures.properties[propertyIndex]?.state ?? "TX",
          rentableSqft: fx.rentableSqft,
          leaseType: fx.leaseType,
          camEstimateMonthlyCents: fx.camEstimateMonthlyCents,
          ...(fx.pctRentBps != null
            ? { pctRentBps: fx.pctRentBps, pctRentBreakpointType: "natural" as const, pctRentFrequency: "annual" }
            : {}),
          ...(fx.lateFeeFlatCents != null
            ? { lateFeeType: "flat" as const, lateFeeFlatCents: fx.lateFeeFlatCents, lateFeeGraceDays: fx.lateFeeGraceDays }
            : { lateFeeType: "none" as const }),
        });
        await storage.createLeaseTenant({
          organizationId: id,
          leaseId: lease.id,
          tenantId: tenant.id,
          rentSharePct: "1",
          isPrimary: true,
        });
        for (const stepFx of fx.rentSteps) {
          await storage.createLeaseRentScheduleStep({
            organizationId: id,
            leaseId: lease.id,
            effectiveMonth: isoFirstOfMonth(stepFx.monthsFromNow),
            stepType: stepFx.stepType,
            ...(stepFx.stepType === "fixed_pct"
              ? { pctBps: stepFx.pctBps }
              : { amountCents: stepFx.amountCents }),
          });
        }
      }
    }
  }

  if (fixtures.camPools && fixtures.camPools.length > 0) {
    for (const pool of fixtures.camPools) {
      const propertyId = createdProperties[pool.propertyIndex]?.id;
      if (propertyId == null) continue;
      if ((await storage.getCamExpensePools(id, propertyId)).length > 0) continue; // already seeded
      const createdPool = await storage.createCamExpensePool({
        organizationId: id,
        propertyId,
        poolKind: pool.poolKind,
        // The trailing-12-month window the sample expenses cover (day 10 of
        // each of the last 12 months).
        periodStart: isoFirstOfMonth(-11),
        periodEnd: isoLastOfCurrentMonth(),
        recoverableCategories: pool.recoverableCategories,
        totalRentableSqft: pool.totalRentableSqft,
        adminFeeBps: pool.adminFeeBps,
        capNote: pool.capNote,
        status: "draft",
      });
      recorded.camPools.push(String(createdPool.id));
    }
  }

  if (fixtures.propertyExpenses && fixtures.propertyExpenses.length > 0) {
    const byProperty = new Map<number, SamplePropertyExpenseFixture[]>();
    for (const expense of fixtures.propertyExpenses) {
      const list = byProperty.get(expense.propertyIndex) ?? [];
      list.push(expense);
      byProperty.set(expense.propertyIndex, list);
    }
    for (const [propertyIndex, expenses] of byProperty) {
      const propertyId = createdProperties[propertyIndex]?.id;
      if (propertyId == null) continue;
      const existingExpenses = await storage.getPropertyExpenses(id, propertyId);
      if (existingExpenses.length > 0) continue; // ledger already seeded
      for (const expense of expenses) {
        const category = expense.category as PropertyExpenseCategory;
        const createdExpense = await storage.createPropertyExpense({
          organizationId: id,
          propertyId,
          category,
          amountCents: expense.amountCents,
          incurredOn: isoDateMonthsAgo(expense.monthsAgo),
          // Derived from the category at write time, exactly as the
          // product's expense route derives it — never taken from input.
          isOperating: isOperatingCategory(category),
          source: "manual",
          description: expense.description,
        });
        recorded.propertyExpenses.push(String(createdExpense.id));
      }
    }
  }

  if (fixtures.reservations && fixtures.reservations.length > 0) {
    const byProperty = new Map<number, SampleReservationFixture[]>();
    for (const stay of fixtures.reservations) {
      const list = byProperty.get(stay.propertyIndex) ?? [];
      list.push(stay);
      byProperty.set(stay.propertyIndex, list);
    }
    for (const [propertyIndex, stays] of byProperty) {
      const propertyId = createdProperties[propertyIndex]?.id;
      if (propertyId == null) continue;
      const existingStays = await storage.getReservations(id, propertyId);
      if (existingStays.length > 0) continue; // stays already seeded for this property
      const [unit] = await storage.getRentalUnits(id, propertyId);
      for (const stay of stays) {
        const money = sampleStayMoney(stay);
        const createdStay = await storage.createReservation({
          organizationId: id,
          propertyId,
          unitId: unit?.id ?? null,
          guestName: stay.guestName,
          channel: stay.channel,
          checkIn: isoDateInDays(stay.checkInOffsetDays),
          checkOut: isoDateInDays(stay.checkInOffsetDays + stay.nights),
          nights: stay.nights,
          ...money,
          status: stay.status,
          notes: "Sample stay — seeded with the sample cabin. Delete the sample data to remove it.",
        });
        recorded.reservations.push(String(createdStay.id));
      }
    }
  }

  if (fixtures.rehabs) {
    for (const rehabSpec of fixtures.rehabs) {
      const propertyId = createdProperties[rehabSpec.propertyIndex]?.id;
      if (propertyId == null) continue;
      const existingRehabs = await storage.getRehabs(id, propertyId);
      if (existingRehabs.length > 0) {
        // Rehab already seeded — or a customer's own project is on the
        // parcel; the guard cannot tell them apart, so it creates nothing
        // either way. Record the existing row only when it matches the
        // fixture's signature: an unmatched rehab is the customer's, stays
        // unrecorded, and the clear path keeps it (FF-01).
        const match = existingRehabs.find(
          (r) =>
            r.name === rehabSpec.name &&
            Number(r.purchasePriceCents) === rehabSpec.purchasePriceCents &&
            Number(r.budgetTotalCents) === rehabSpec.budgetTotalCents,
        );
        if (match) recorded.rehabs.push(String(match.id));
        continue;
      }
      const rehab = await storage.createRehab({
        organizationId: id,
        propertyId,
        name: rehabSpec.name,
        status: rehabSpec.status as RehabStatus,
        startedAt: isoDateInDays(-21),
        purchasePriceCents: rehabSpec.purchasePriceCents,
        budgetTotalCents: rehabSpec.budgetTotalCents,
        arvCents: rehabSpec.arvCents,
        holdingCostMonthlyCents: rehabSpec.holdingCostMonthlyCents,
        notes: rehabSpec.notes,
      });
      recorded.rehabs.push(String(rehab.id));
      let sequence = 0;
      for (const line of rehabSpec.lines) {
        await storage.createRehabLineItem({
          organizationId: id,
          rehabId: rehab.id,
          sequence: sequence++,
          category: line.category as RehabLineCategory,
          scope: line.scope,
          budgetCents: line.budgetCents,
          committedCents: line.committedCents,
          spentCents: line.spentCents,
          startedAt: line.inProgress ? isoDateInDays(-14) : null,
          notes: line.inProgress ? "Sample line — in progress." : "Sample line — not started.",
        });
      }
    }
  }

  if (fixtures.permits) {
    for (const permitSpec of fixtures.permits) {
      const property = createdProperties[permitSpec.propertyIndex];
      if (!property) continue;
      const existingChecklists = await storage.getPermitChecklists(id, property.id);
      if (existingChecklists.length > 0) continue; // checklist already seeded
      const checklist = await storage.createPermitChecklist({
        organizationId: id,
        parentParcelId: property.id,
        // The checklist's county is the tract's own, never a default.
        countyState: fixtures.properties[permitSpec.propertyIndex].state,
        countyName: fixtures.properties[permitSpec.propertyIndex].county,
        templateKey: permitSpec.templateKey,
        title: permitSpec.title,
        notes: "Sample permit checklist — seeded with the sample tract (DEV-DEF-2).",
      });
      recorded.permitChecklists.push(String(checklist.id));
      let sequence = 0;
      for (const gate of permitSpec.gates) {
        await storage.createPermitGate({
          organizationId: id,
          checklistId: checklist.id,
          sequence: ++sequence,
          gateKey: gate.gateKey,
          label: gate.label,
          status: gate.status as PermitGateStatus,
          submittedAt: gate.submittedDaysAgo != null ? isoDateInDays(-gate.submittedDaysAgo) : null,
          expectedReturnAt: gate.expectedReturnInDays != null ? isoDateInDays(gate.expectedReturnInDays) : null,
          completedAt: gate.completedDaysAgo != null ? isoDateInDays(-gate.completedDaysAgo) : null,
          feeCents: gate.feeCents ?? null,
          notes: "Sample gate — seeded with the sample tract.",
        });
      }
    }
  }

  if (fixtures.tax) {
    const tax = fixtures.tax;
    const haveCerts = new Set((await storage.getSampleTaxCertificates(id)).map((c) => c.apn));
    const certIds: string[] = [];
    for (const cert of tax.certificates) {
      const present = (await storage.getSampleTaxCertificates(id)).find((c) => c.apn === cert.apn);
      if (present) { certIds.push(present.id); continue; }
      const { propertyIndex, ...certData } = cert;
      const row = await storage.createTaxCertificate({
        ...certData,
        organizationId: id,
        propertyId: propertyIndex != null ? createdProperties[propertyIndex]?.id ?? null : null,
        deadlineSource: "computed_preliminary",
      });
      certIds.push(row.id);
      haveCerts.add(cert.apn);
    }
    const haveLots = new Set((await storage.getSampleTaxListings(id)).map((l) => l.apn));
    let auctionId: number | null = null;
    if (tax.auction && tax.lots.some((l) => !haveLots.has(l.apn))) {
      const existingLot = (await storage.getSampleTaxListings(id)).find((l) => l.auctionId != null);
      auctionId = existingLot?.auctionId ?? (await storage.createSampleTaxAuction({
        organizationId: id,
        county: tax.auction.county,
        state: tax.auction.state,
        auctionType: tax.auction.auctionType,
        auctionDate: tax.auction.auctionDate,
        redemptionPeriodMonths: tax.auction.redemptionPeriodMonths,
        scrapeStatus: "manual_entry",
        status: "scheduled",
        notes: tax.auction.notes,
      })).id;
    }
    for (const lot of tax.lots) {
      if (haveLots.has(lot.apn)) continue;
      await storage.createSampleTaxListing({
        organizationId: id,
        auctionId,
        acquisitionSource: "auction",
        apn: lot.apn,
        county: lot.county,
        state: lot.state,
        address: lot.address,
        city: lot.city,
        saleType: lot.saleType,
        totalTaxOwed: lot.totalTaxOwed,
        minimumBid: lot.minimumBid,
        acreage: lot.acreage,
        propertyType: lot.propertyType,
        ownerName: lot.ownerName,
        redemptionPeriodMonths: tax.auction?.redemptionPeriodMonths ?? null,
        status: lot.status,
        ...(lot.status === "watching" ? { watchlistAddedAt: clock.now() } : {}),
      });
    }
    if (tax.quietTitle && (await storage.getSampleQuietTitleCases(id)).length === 0) {
      const cert = tax.certificates[tax.quietTitle.certificateIndex];
      const certId = certIds[tax.quietTitle.certificateIndex];
      if (cert && certId) {
        await storage.createSampleQuietTitleCase(
          {
            organizationId: id,
            certificateId: certId,
            state: cert.state,
            county: cert.county,
            apn: cert.apn,
            status: "notice_phase",
            deedRecordationDate: tax.quietTitle.deedRecordationDate,
            summary: tax.quietTitle.summary,
          },
          QUIET_TITLE_STEP_KEYS.map((stepKey) => ({
            stepKey,
            completedAt: tax.quietTitle!.completedSteps.includes(stepKey) ? clock.now() : null,
          })),
        );
      }
    }
  }

  // Mark sample data loaded on the org (same flag the legacy flow set), and
  // record the ids this seed created/matched so the clear path can delete
  // exactly those rows and nothing else (TAX-03 / LF-1 / FF-01).
  const currentData = (org.onboardingData as Record<string, unknown>) || {};
  await storage.updateOrganization(id, {
    onboardingData: {
      ...currentData,
      sampleDataLoaded: true,
      sampleSeedIds: mergeSampleSeedIds(alreadyRecorded, recorded),
    } as any,
  });

  const extended = await countExtendedRows(id, createdProperties.map((p) => p.id));
  // `counts` is the sample set present after this call, on every path: the
  // skip path above reports the same thing. Each count reads the rows this seed
  // resolved, whether created now or matched to a row an earlier partial seed
  // left (DEFECT-0265 (5): deals and notes used to count only what this call
  // created, so a resume said "0 deals" beside a full set). `created` is what
  // this call wrote.
  const counts = {
    leads: createdLeads.length,
    properties: createdProperties.length,
    deals: recorded.deals.length,
    notes: recorded.notes.length,
    ...(hasExtendedRows(extended) ? extended : {}),
  };
  const created: SampleCreatedCounts = {
    leads: leadsCreated,
    properties: propertiesCreated,
    deals: dealsCreated,
    notes: notesCreated,
  };
  logger.info("[sampleSeeder] Seeded sample data", {
    metadata: { orgId: id, businessType, userId: opts?.userId, counts, repaired, created },
  });
  return { seeded: true, counts, created, ...(repaired ? { repaired } : {}) };
}

/**
 * Remove exactly what seeding created, nothing else: leads with
 * source="sample_data", properties with a "SAMPLE-" apn, and every row
 * attached to those sample properties.
 *
 * NOTHING here leans on a foreign-key cascade. `deleteProperty` and
 * `deleteLead` are SOFT deletes (status = 'deleted' / deletedAt): the parent
 * row stays in its table, so no ON DELETE CASCADE ever fires from clearing a
 * sample parcel. Every other table the seeder writes is deleted here by
 * name, children before parents. `tests/unit/sampleSeeder.test.ts` holds
 * that register against the seeder's own storage calls. Counts are measured
 * before deletion so the report is honest.
 *
 * Deals, notes and rehabs are the exception to "every row attached to those
 * sample properties" (TAX-03 / LF-1 / FF-01): they carry no sample marker
 * and a customer can build their own on a sample parcel, so they are
 * deleted ONLY when their id is in the recorded set the seeders wrote at
 * seed time (`onboardingData.sampleSeedIds`). Anything else on a sample
 * parcel — a customer's own record, or any such row of an org seeded
 * before the record existed — is kept, warn-logged, and left out of the
 * cleared counts. The recorded sample deals are soft-deleted explicitly
 * (bulkDeleteDeals) and the property deletes run with the deal cascade
 * off, so a kept deal is not taken by its parcel's deletion either.
 *
 * Leases are the one family where "attached to a sample property" is not
 * enough (BH-3): a customer can build a real lease on a sample parcel, and
 * deleting by property alone destroyed it — rent ledger included. A lease is
 * removed only when it is positively the seeder's own (its tenancy is
 * entirely sample-marked tenants); any other lease on a sample parcel is
 * kept with its ledger, warn-logged, and excluded from the cleared counts —
 * the same discipline the note clear below applies to built-on notes.
 */
export async function clearSampleDataForOrg(
  orgId: string,
): Promise<{ cleared: Record<string, number> }> {
  const id = toNumericOrgId(orgId);
  const org = await storage.getOrganization(id);
  if (!org) {
    throw new Error("Organization not found");
  }

  const existing = await findSampleRows(id);

  // The recorded-ids contract (TAX-03 / LF-1 / FF-01): deals, notes and
  // rehabs are deleted only when their id is in the record the seeders
  // wrote at seed time. Intersected with the rows currently on a sample
  // parcel below — a recorded row the customer has since re-pointed onto
  // a real parcel has been adopted into their book and is left alone.
  const recorded = readRecordedSampleSeedIds(org.onboardingData);
  const recordedDealIds = new Set(recorded.deals);
  const recordedNoteIds = new Set(recorded.notes);
  const recordedRehabIds = new Set(recorded.rehabs);

  // Tenants and lease-tenant links do NOT cascade from a property delete
  // (tenants carry no property FK), so the sample tenants on sample
  // leases are removed explicitly before the properties go. Sample
  // tenants are the ones the seeder marked sourceChannel="sample_data".
  //
  // A lease is NOT sample data merely because it sits on a sample parcel
  // (BH-3): the seeder's own leases are identified by the same marker
  // discipline as its tenants — a lease is sample only when its tenancy
  // is entirely the seeder's (at least one lease-tenant link, and every
  // linked tenant sample-marked). Every other lease on a sample parcel —
  // one the customer created there, or a sample lease they have since
  // built on by linking their own tenant — is customer data: it is kept
  // with its rent ledger, links and rent schedule, warn-logged, and left
  // out of the cleared counts below.
  let clearedExtended = existing.extended;
  if (existing.extended.tenants > 0 || existing.extended.rentalLeases > 0) {
    const leasesOnSampleParcels: Array<{ id: string; propertyId?: number | null }> = [];
    for (const propertyId of existing.samplePropertyIds) {
      leasesOnSampleParcels.push(...(await storage.getRentalLeases(id, propertyId)));
    }
    const allLinks = await storage.getLeaseTenants(id);
    const sampleTenantIds = new Set(
      (await storage.getTenants(id))
        .filter((t) => (t as { sourceChannel?: string | null }).sourceChannel === "sample_data")
        .map((t) => String(t.id)),
    );
    const sampleLeases: Array<{ id: string }> = [];
    const keptLeases: Array<{ id: string; propertyId?: number | null }> = [];
    for (const lease of leasesOnSampleParcels) {
      const leaseLinks = allLinks.filter((lt) => String(lt.leaseId) === String(lease.id));
      const sampleMarked =
        leaseLinks.length > 0 && leaseLinks.every((lt) => sampleTenantIds.has(String(lt.tenantId)));
      if (sampleMarked) {
        sampleLeases.push(lease);
      } else {
        keptLeases.push(lease);
      }
    }
    for (const lease of keptLeases) {
      logger.warn("[sampleSeeder] Lease on a sample property is not sample-marked — kept", {
        metadata: { orgId: id, leaseId: String(lease.id), propertyId: lease.propertyId ?? null },
      });
    }
    if (keptLeases.length > 0) {
      // Honest counts, measured before deletion the same way
      // countExtendedRows measured the totals: what is kept is not
      // reported as cleared.
      const keptIds = keptLeases.map((l) => String(l.id));
      const keptIdSet = new Set(keptIds);
      let keptSteps = 0;
      for (const leaseId of keptIds) {
        keptSteps += (await storage.getLeaseRentSchedule(id, leaseId)).length;
      }
      const keptLedger = await storage.getRentLedgerForLeases(id, keptIds);
      clearedExtended = {
        ...existing.extended,
        rentalLeases: existing.extended.rentalLeases - keptLeases.length,
        tenants:
          existing.extended.tenants -
          allLinks.filter((lt) => keptIdSet.has(String(lt.leaseId))).length,
        rentScheduleSteps: existing.extended.rentScheduleSteps - keptSteps,
        rentCharges: existing.extended.rentCharges - keptLedger.charges.length,
        rentPayments: existing.extended.rentPayments - keptLedger.payments.length,
        securityDeposits: existing.extended.securityDeposits - keptLedger.deposits.length,
      };
    }
    const sampleLeaseIds = new Set(sampleLeases.map((l) => String(l.id)));
    // The rent ledger keys on the lease id with no foreign key, so the
    // property delete below does not reach it: remove it here, children first.
    await storage.deleteRentLedgerForLeases(id, [...sampleLeaseIds]);
    for (const lease of sampleLeases) {
      await storage.deleteLeaseTenantsByLease(id, String(lease.id));
    }
    // A sample tenant is removed only when every lease it is linked to is
    // being removed with it: one the customer has since linked to a lease
    // that survives (on any parcel) stays with that lease.
    for (const tenantId of sampleTenantIds) {
      const tenantLinks = allLinks.filter((lt) => String(lt.tenantId) === tenantId);
      const touchesCleared = tenantLinks.some((lt) => sampleLeaseIds.has(String(lt.leaseId)));
      const touchesSurvivor = tenantLinks.some((lt) => !sampleLeaseIds.has(String(lt.leaseId)));
      if (touchesCleared && !touchesSurvivor) {
        await storage.deleteSampleTenant(tenantId, id);
      }
    }
    // `deleteProperty` below is a SOFT delete (status = 'deleted'): nothing
    // cascades from it, so the leases, units and expense ledger on the sample
    // parcels are removed here, after the rows that reference them.
    await storage.deleteRentalLeases(id, [...sampleLeaseIds]);
  }
  // The by-id families' rows on the sample parcels, gathered once: the
  // units leg needs the survivors of the other families (a unit a
  // surviving record references survives with it), and each family's own
  // leg partitions this same set into recorded (delete) and unrecorded
  // (keep + warn-log).
  const reservationsOnSampleParcels: Array<{ id: string; propertyId?: number | null; unitId?: string | null }> = [];
  const expensesOnSampleParcels: Array<{ id: string; propertyId?: number | null; unitId?: string | null }> = [];
  for (const propertyId of existing.samplePropertyIds) {
    reservationsOnSampleParcels.push(...(await storage.getReservations(id, propertyId)));
    expensesOnSampleParcels.push(...(await storage.getPropertyExpenses(id, propertyId)));
  }
  const recordedReservationIds = new Set(recorded.reservations);
  const recordedExpenseIds = new Set(recorded.propertyExpenses);
  const recordedUnitIds = new Set(recorded.rentalUnits);
  const recordedCamPoolIds = new Set(recorded.camPools);
  const recordedChecklistIds = new Set(recorded.permitChecklists);

  // Rental units (STR-1 / COM-1 / PR #1115 audit N1): only recorded units
  // are deleted — and a recorded unit is ALSO kept when a record that
  // survives this clear still references it: a lease the lease leg kept,
  // a surviving reservation or expense, or child records of its own
  // (meter reads cascade from the unit; utility bills are its billing
  // history). The lease's unitId SET-NULLs by schema design, but the
  // unit's children and a customer's edits to the unit carry no such
  // intent — reference by a survivor means survival.
  let clearedRentalUnits = 0;
  const unitsOnSampleParcels: Array<{ id: string; propertyId?: number | null }> = [];
  for (const propertyId of existing.samplePropertyIds) {
    unitsOnSampleParcels.push(...(await storage.getRentalUnits(id, propertyId)));
  }
  if (unitsOnSampleParcels.length > 0) {
    const survivingUnitRefs = new Set<string>();
    for (const propertyId of existing.samplePropertyIds) {
      for (const lease of await storage.getRentalLeases(id, propertyId)) {
        if (lease.unitId) survivingUnitRefs.add(String(lease.unitId));
      }
    }
    for (const stay of reservationsOnSampleParcels) {
      if (!recordedReservationIds.has(String(stay.id)) && stay.unitId) {
        survivingUnitRefs.add(String(stay.unitId));
      }
    }
    for (const expense of expensesOnSampleParcels) {
      if (!recordedExpenseIds.has(String(expense.id)) && expense.unitId) {
        survivingUnitRefs.add(String(expense.unitId));
      }
    }
    const recordedUnits = unitsOnSampleParcels.filter((u) => recordedUnitIds.has(String(u.id)));
    const childRecordUnitIds = new Set(
      await storage.getUnitIdsWithChildRecords(id, recordedUnits.map((u) => String(u.id))),
    );
    const deletableUnitIds: string[] = [];
    for (const unit of unitsOnSampleParcels) {
      const unitId = String(unit.id);
      if (!recordedUnitIds.has(unitId)) {
        logger.warn("[sampleSeeder] Unit on a sample property is not a recorded sample unit — kept", {
          metadata: { orgId: id, unitId, propertyId: unit.propertyId ?? null },
        });
      } else if (survivingUnitRefs.has(unitId) || childRecordUnitIds.has(unitId)) {
        logger.warn("[sampleSeeder] Sample unit is referenced by a surviving record — kept", {
          metadata: { orgId: id, unitId, propertyId: unit.propertyId ?? null },
        });
      } else {
        deletableUnitIds.push(unitId);
      }
    }
    if (deletableUnitIds.length > 0) {
      await storage.deleteRentalUnitsByIds(id, deletableUnitIds);
      clearedRentalUnits = deletableUnitIds.length;
    }
  }

  // Property expenses: only the recorded rows are deleted; a customer's
  // own expense entries on a sample parcel are kept + warn-logged.
  let clearedPropertyExpenses = 0;
  const sampleExpenses = expensesOnSampleParcels.filter((e) => recordedExpenseIds.has(String(e.id)));
  for (const expense of expensesOnSampleParcels) {
    if (!recordedExpenseIds.has(String(expense.id))) {
      logger.warn("[sampleSeeder] Property expense on a sample property is not a recorded sample expense — kept", {
        metadata: { orgId: id, expenseId: String(expense.id), propertyId: expense.propertyId ?? null },
      });
    }
  }
  if (sampleExpenses.length > 0) {
    await storage.deletePropertyExpensesByIds(id, sampleExpenses.map((e) => String(e.id)));
    clearedPropertyExpenses = sampleExpenses.length;
  }

  // Reservations (STR-1): the seeded stays are sample-marked in their
  // text, but the clear keys on the record, not the text — a customer's
  // own booking on a sample parcel is kept + warn-logged.
  let clearedReservations = 0;
  const sampleStays = reservationsOnSampleParcels.filter((s) => recordedReservationIds.has(String(s.id)));
  for (const stay of reservationsOnSampleParcels) {
    if (!recordedReservationIds.has(String(stay.id))) {
      logger.warn("[sampleSeeder] Reservation on a sample property is not a recorded sample reservation — kept", {
        metadata: { orgId: id, reservationId: String(stay.id), propertyId: stay.propertyId ?? null },
      });
    }
  }
  if (sampleStays.length > 0) {
    await storage.deleteReservationsByIds(id, sampleStays.map((s) => String(s.id)));
    clearedReservations = sampleStays.length;
  }

  // CAM pools (COM-1): only the recorded pools are deleted; a pool the
  // customer opened on a sample parcel is kept + warn-logged.
  let clearedCamPools = 0;
  const camPoolsOnSampleParcels: Array<{ id: string; propertyId?: number | null }> = [];
  for (const propertyId of existing.samplePropertyIds) {
    camPoolsOnSampleParcels.push(...(await storage.getCamExpensePools(id, propertyId)));
  }
  const sampleCamPools = camPoolsOnSampleParcels.filter((p) => recordedCamPoolIds.has(String(p.id)));
  for (const pool of camPoolsOnSampleParcels) {
    if (!recordedCamPoolIds.has(String(pool.id))) {
      logger.warn("[sampleSeeder] CAM pool on a sample property is not a recorded sample pool — kept", {
        metadata: { orgId: id, camPoolId: String(pool.id), propertyId: pool.propertyId ?? null },
      });
    }
  }
  if (sampleCamPools.length > 0) {
    await storage.deleteCamExpensePoolsByIds(id, sampleCamPools.map((p) => String(p.id)));
    clearedCamPools = sampleCamPools.length;
  }
  // Rehabs (FF-01): only the recorded sample rehabs are deleted. A rehab
  // the customer built on a sample parcel is kept with its line items (and
  // its bids, draws, holding entries and change orders), warn-logged, and
  // its line items are measured so the cleared counts below stay honest.
  let clearedRehabs = 0;
  let clearedRehabLineItems = 0;
  const rehabsOnSampleParcels: Array<{ id: string; propertyId?: number | null }> = [];
  for (const propertyId of existing.samplePropertyIds) {
    rehabsOnSampleParcels.push(...(await storage.getRehabs(id, propertyId)));
  }
  const sampleRehabs = rehabsOnSampleParcels.filter((r) => recordedRehabIds.has(String(r.id)));
  const keptRehabs = rehabsOnSampleParcels.filter((r) => !recordedRehabIds.has(String(r.id)));
  for (const rehab of keptRehabs) {
    logger.warn("[sampleSeeder] Rehab on a sample property is not a recorded sample rehab — kept", {
      metadata: { orgId: id, rehabId: String(rehab.id), propertyId: rehab.propertyId ?? null },
    });
  }
  if (sampleRehabs.length > 0) {
    let keptLineItems = 0;
    for (const rehab of keptRehabs) {
      keptLineItems += (await storage.getRehabLineItems(id, String(rehab.id))).length;
    }
    await storage.deleteRehabsByIds(id, sampleRehabs.map((r) => String(r.id)));
    clearedRehabs = sampleRehabs.length;
    clearedRehabLineItems = existing.extended.rehabLineItems - keptLineItems;
  }
  // Permit checklists: only the recorded checklists are deleted (their
  // gates go with them); a checklist the customer opened on a sample
  // parcel is kept + warn-logged, its gates measured for honest counts.
  let clearedPermitChecklists = 0;
  let clearedPermitGates = 0;
  const checklistsOnSampleParcels: Array<{ id: string; parentParcelId?: number | null }> = [];
  for (const propertyId of existing.samplePropertyIds) {
    checklistsOnSampleParcels.push(...(await storage.getPermitChecklists(id, propertyId)));
  }
  const sampleChecklists = checklistsOnSampleParcels.filter((c) => recordedChecklistIds.has(String(c.id)));
  const keptChecklists = checklistsOnSampleParcels.filter((c) => !recordedChecklistIds.has(String(c.id)));
  for (const checklist of keptChecklists) {
    logger.warn("[sampleSeeder] Permit checklist on a sample property is not a recorded sample checklist — kept", {
      metadata: { orgId: id, checklistId: String(checklist.id), parentParcelId: checklist.parentParcelId ?? null },
    });
  }
  if (sampleChecklists.length > 0) {
    let keptGates = 0;
    for (const checklist of keptChecklists) {
      keptGates += (await storage.getPermitGates(id, String(checklist.id))).length;
    }
    await storage.deletePermitChecklistsByIds(id, sampleChecklists.map((c) => String(c.id)));
    clearedPermitChecklists = sampleChecklists.length;
    clearedPermitGates = existing.extended.permitGates - keptGates;
  }

  // Subdivision children of the sample tracts (DEV-3): plans, lot basis
  // allocations and parent-scoped pricing rules declare parentParcelId
  // ON DELETE CASCADE — they are the tract's own working papers, and only
  // the SOFT property delete lets them linger and keep inflating the
  // org-wide economics roll-up after the tract is gone. They are swept
  // with the parent and counted. Child-lot properties are the opposite
  // schema design (parentParcelId ON DELETE SET NULL): a lot split off
  // the tract is a real parcel in its own right, so it survives as a
  // standalone property — warn-logged, never silently orphaned.
  let clearedSubdivisionPlans = 0;
  let clearedLotBasisAllocations = 0;
  let clearedLotPricingRules = 0;
  const subdivisionChildren = await storage.getSubdivisionChildrenForParents(id, existing.samplePropertyIds);
  if (
    subdivisionChildren.planIds.length > 0 ||
    subdivisionChildren.basisAllocationIds.length > 0 ||
    subdivisionChildren.pricingRuleIds.length > 0
  ) {
    await storage.deleteSubdivisionChildrenForParents(id, existing.samplePropertyIds);
    clearedSubdivisionPlans = subdivisionChildren.planIds.length;
    clearedLotBasisAllocations = subdivisionChildren.basisAllocationIds.length;
    clearedLotPricingRules = subdivisionChildren.pricingRuleIds.length;
  }
  for (const lot of subdivisionChildren.childLots) {
    logger.warn("[sampleSeeder] Child lot split from a sample parcel survives the clear as a standalone parcel — kept", {
      metadata: { orgId: id, propertyId: lot.id, apn: lot.apn ?? null },
    });
  }
  // Sample notes (seller-financed paper on a sample parcel). The soft property
  // delete hides the parcel and its deals but not its notes, and the Finance
  // note list reads every note in the org.
  // A note the customer has since built on (a borrower session, an autopay
  // enrollment, a trust-ledger entry, a posted payment — FKs without a
  // cascade; payments.note_id is RESTRICT since migration 0330) cannot be
  // deleted; it is kept, logged, and left out of the cleared count rather than
  // aborting the clear half-way.
  let notesKept = 0;
  for (const noteId of existing.sampleNoteIds) {
    if (!recordedNoteIds.has(noteId)) {
      // Not the seeder's note: the customer originated it on a sample
      // parcel (or the org predates the record). Kept (LF-1).
      notesKept++;
      logger.warn("[sampleSeeder] Note on a sample property is not a recorded sample note — kept", {
        metadata: { orgId: id, noteId },
      });
      continue;
    }
    try {
      await storage.purgeSampleNote(noteId, id);
    } catch (error) {
      notesKept++;
      logger.warn("[sampleSeeder] Sample note could not be deleted — kept", {
        metadata: { orgId: id, noteId, error: error instanceof Error ? error.message : String(error) },
      });
    }
  }

  // Tax rows are marker-keyed (APN "SAMPLE-"), not property-cascaded: the
  // certificate/lot/case FKs to a parcel are SET NULL, so they are removed
  // explicitly, steps first.
  await storage.deleteSampleTaxRows(id);
  // Deals (TAX-03): the recorded sample deals are soft-deleted explicitly —
  // bulkDeleteDeals carries the same closed-deal comp retraction the
  // property delete performs — and the property deletes below run with the
  // deal cascade OFF, so a deal the customer built on a sample parcel
  // survives its parcel's deletion untouched.
  const recordedSampleDealIds = existing.sampleDealIds.filter((dealId) => recordedDealIds.has(dealId));
  for (const dealId of existing.sampleDealIds) {
    if (!recordedDealIds.has(dealId)) {
      logger.warn("[sampleSeeder] Deal on a sample property is not a recorded sample deal — kept", {
        metadata: { orgId: id, dealId },
      });
    }
  }
  if (recordedSampleDealIds.length > 0) {
    await storage.bulkDeleteDeals(id, recordedSampleDealIds);
  }

  for (const leadId of existing.sampleLeadIds) {
    await storage.deleteLead(leadId, id);
  }
  for (const propertyId of existing.samplePropertyIds) {
    await storage.deleteProperty(propertyId, id, { cascadeDeals: false });
  }

  // Commissions (AG5-3): a commission record's only referent is its dealId,
  // it lives in a sealed blob no property delete can reach, and it is
  // recorded when a deal closes — after seed time — so it carries no sample
  // marker. The deals this clear deleted are exactly the sample-parcel deals
  // that no longer appear in the org's deal list (getDeals excludes
  // soft-deleted rows), derived from post-clear state rather than from the
  // deletion mechanism: a deal the clear KEPT — a customer's real deal on a
  // sample parcel, once the recorded-ids clear lands — keeps its commission,
  // and a surviving deal's record is never touched.
  let commissionsCleared = 0;
  if (existing.sampleDealIds.length > 0) {
    const survivingDealIds = await listedDealIds(id, existing.sampleDealIds);
    const deletedDealIds = existing.sampleDealIds.filter(
      (dealId) => !survivingDealIds.has(dealId),
    );
    if (deletedDealIds.length > 0) {
      commissionsCleared = await removeCommissionsForDeals(id, deletedDealIds);
    }
  }

  // The recorded set has served its purpose: a later clear must not treat
  // its ids as a live record (kept rows are kept either way — recorded or
  // not — and a re-seed writes a fresh record).
  const currentData = (org.onboardingData as Record<string, unknown>) || {};
  const restData: Record<string, unknown> = { ...currentData };
  delete restData.sampleSeedIds;
  await storage.updateOrganization(id, {
    onboardingData: { ...restData, sampleDataLoaded: false } as any,
  });

  const cleared = {
    leads: existing.leads,
    properties: existing.properties,
    deals: recordedSampleDealIds.length,
    notes: existing.notes - notesKept,
    ...(commissionsCleared > 0 ? { commissions: commissionsCleared } : {}),
    ...(hasExtendedRows(existing.extended)
      ? {
          ...clearedExtended,
          rehabs: clearedRehabs,
          rehabLineItems: clearedRehabLineItems,
          rentalUnits: clearedRentalUnits,
          propertyExpenses: clearedPropertyExpenses,
          reservations: clearedReservations,
          camPools: clearedCamPools,
          permitChecklists: clearedPermitChecklists,
          permitGates: clearedPermitGates,
        }
      : {}),
    ...(clearedSubdivisionPlans > 0 ||
    clearedLotBasisAllocations > 0 ||
    clearedLotPricingRules > 0
      ? {
          subdivisionPlans: clearedSubdivisionPlans,
          lotBasisAllocations: clearedLotBasisAllocations,
          lotPricingRules: clearedLotPricingRules,
        }
      : {}),
  };
  logger.info("[sampleSeeder] Cleared sample data", { metadata: { orgId: id, cleared } });
  return { cleared };
}
