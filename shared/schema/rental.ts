// ============================================================================
// SHARED/SCHEMA/RENTAL.TS (BUY-AND-HOLD)
// ----------------------------------------------------------------------------
// Buy-and-hold vertical — tenants, leases, rent charges/payments, late fees,
// maintenance tickets, security deposits, FCRA attestations, screenings.
// Extracted from shared/schema.ts.
// ============================================================================

import {
  uuid,
  pgTable,
  text,
  integer,
  bigint,
  boolean,
  timestamp,
  numeric,
  varchar,
  jsonb,
  index,
  uniqueIndex,
  date,
  real,
  check,
  primaryKey,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import { organizations, properties } from "../schema";
import type { PropertyExpenseCategory, PropertyExpenseSource } from "../rental/propertyExpense";

// ============================================================================
// BUY-AND-HOLD VERTICAL — BH-1 schema foundation (Imelda)
// ----------------------------------------------------------------------------
// Imelda's deal-killer (imelda-landlord.md §9): no tenant entity, no lease
// entity, no rent ledger, no maintenance ticketing. "About 80% of my
// operational day has nothing to map onto in this product."
//
// Imelda explicitly warns: "don't half-build this. The middle path —
// shipping a thin tenant table and a fake rent ledger to *say* you do
// landlord — gets people sued."
//
// What we ship in BH-1..BH-9 (and what we explicitly defer):
//
//   SHIP:
//     1. tenants               — minimum-viable entity (Imelda §8.3)
//     2. leases                — including renewal-as-addendum modeling
//     3. lease_addendums       — pet, lead-paint, mold, Section 8 etc.
//     4. rent_charges          — recurring rent obligation per lease
//     5. rent_payments         — partial-payment-aware ledger
//     6. late_fee_rules        — state-specific (TX/CA/NY/FL/GA seed)
//     7. maintenance_tickets   — tenant → landlord → vendor
//     8. move_inspections      — move-in/move-out w/ photos + signature
//     9. security_deposits     — held/applied ledger w/ statutory timing
//
//   DEFER (explicit; Imelda flags each as legally fraught):
//     - Tenant screening + FCRA adverse-action notices
//     - Eviction notice generator (state-specific legal forms)
//     - Section 8 / HAP contract handling
//     - Plaid bank-account aggregation
//
// The deferred surfaces will land when the platform has dedicated legal
// review. Shipping them carelessly (Imelda §2.16: "you've helped a
// landlord file a defective notice") is worse than shipping nothing.
// ============================================================================

// ----------------------------------------------------------------------------
// TENANTS — Imelda §2.6: "When I'm talking to a tenant applicant, anything
// I write down is FCRA-discoverable in an adverse-action dispute. […]
// Cramming both into one `leads` table is how you end up with a
// fair-housing complaint."
//
// Tenants live in their own table, separate from leads. FCRA-relevant
// fields (consumer-report flags, applicant outcome) are explicitly
// scoped — operators record only structured outcomes, not free-form
// "seems unstable" notes.
// ----------------------------------------------------------------------------

export const TENANT_STATUSES = [
  "applicant",          // pre-screening
  "approved",           // approved, pre-lease
  "active",             // currently leased
  "former",             // moved out
  "denied",             // application denied (FCRA adverse-action triggered)
  "eviction",           // eviction filed
] as const;
export type TenantStatus = typeof TENANT_STATUSES[number];

// RS-1 (post-may1-resweep): per-lookup permissible-purpose attestation
// table. Cordelia §3 + Caspian §1: every tenant-screening lookup must
// record purpose + requesting user + attestation version BEFORE the
// screening fields on `tenants` are updated. Without this row the route
// guards reject the screening update.
//
// FCRA permissible purposes (15 USC §1681b):
//   - tenant_screening   — application for residential lease
//   - account_review     — periodic review of existing tenant
//   - written_consent    — applicant gave explicit written consent
//   - legitimate_business_need — narrow; document the need
export const tenantScreenings = pgTable(
  "tenant_screenings",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    tenantId: varchar("tenant_id").notNull(),
    propertyId: integer("property_id").references(() => properties.id, { onDelete: "set null" }),

    // Cordelia §3 attestation
    purposeOfUse: text("purpose_of_use").notNull(),  // tenant_screening | account_review | written_consent | legitimate_business_need
    purposeJustification: text("purpose_justification"),  // free text when purpose=legitimate_business_need
    requestingUserId: text("requesting_user_id").notNull(),  // id of operator who attested
    attestationVersion: text("attestation_version").notNull(),  // bumped when terms-of-use change
    attestedAt: timestamp("attested_at", { withTimezone: true }).defaultNow().notNull(),

    // Outcome (set after the lookup completes)
    outcome: text("outcome"),  // approved | denied | pending
    creditScore: integer("credit_score"),
    hasPriorEviction: boolean("has_prior_eviction"),
    hasCriminalRecord: boolean("has_criminal_record"),
    incomeMonthlyCents: bigint("income_monthly_cents", { mode: "number" }),
    criteriaMet: boolean("criteria_met"),

    // CRA / vendor — when integrated. For self-input today, leave null.
    craUsed: text("cra_used"),  // e.g. 'transunion_smartmove'
    craReportId: text("cra_report_id"),

    // FCRA adverse-action notice tracking
    adverseActionNoticeSentAt: timestamp("adverse_action_notice_sent_at", { withTimezone: true }),
    adverseActionTemplateVersion: text("adverse_action_template_version"),
    adverseActionDeliveryStatus: text("adverse_action_delivery_status"),  // sent | delivered | bounced | undeliverable

    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("tenant_screenings_org_tenant_idx").on(table.organizationId, table.tenantId),
    index("tenant_screenings_org_attested_idx").on(table.organizationId, table.attestedAt),
    index("tenant_screenings_outcome_idx").on(table.organizationId, table.outcome),
  ],
);

export type TenantScreening = typeof tenantScreenings.$inferSelect;
export type InsertTenantScreening = typeof tenantScreenings.$inferInsert;

// RS-1: org-level FCRA attestation timestamp + version. Operators
// re-attest annually (>365d-stale rejects the screening route).
export const fcraAttestations = pgTable(
  "fcra_attestations",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    userId: text("user_id").notNull(),
    attestationVersion: text("attestation_version").notNull(),
    attestedAt: timestamp("attested_at", { withTimezone: true }).defaultNow().notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    // FW-WYNNE-2 (push-forward 2026-05-08): substantive attestation
    // form. Replaces the bare-checkbox shape with structured intent.
    // jsonb so we can evolve the form without schema churn. NULL ⇒
    // legacy checkbox-only attestation.
    substantiveForm: jsonb("substantive_form").$type<{
      permissiblePurpose: "tenant_screening" | "skip_trace" | "account_review" | "written_consent" | "legitimate_business_need" | "collection";
      specificUseCase: string; // free-text 50+ chars
      dataCategoriesUsed: string[]; // ["credit", "criminal", "eviction", "income", "address", "phone", "email"]
      operatorRole: string; // "owner" | "property_manager" | "leasing_agent" | "screening_specialist"
      acknowledgedAdverseActionDuty: boolean;
      acknowledgedDataRetentionPolicy: boolean;
    }>(),
  },
  (table) => [
    index("fcra_attestations_org_user_idx").on(table.organizationId, table.userId),
    index("fcra_attestations_attested_idx").on(table.organizationId, table.attestedAt),
  ],
);

export type FcraAttestation = typeof fcraAttestations.$inferSelect;
export type InsertFcraAttestation = typeof fcraAttestations.$inferInsert;

export const tenants = pgTable(
  "tenants",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),

    // Identity
    // Person names are nullable as of the commercial beta (Wave 2 pass B): a
    // commercial operator's tenant is frequently a COMPANY, not a person, so an
    // entity tenant (isEntity=true) carries `companyName` and leaves first/last
    // name null. They stay REQUIRED for a person tenant via a zod refinement in
    // server/routes-rentals.ts — the DB just no longer forces a name that would
    // otherwise have to be a fabricated placeholder for a company. Existing
    // person tenants are unaffected (they already carry both names).
    firstName: text("first_name"),
    lastName: text("last_name"),
    // Entity / company tenant support (commercial beta). `isEntity` discriminates
    // a company tenancy from a person; `companyName` is the display + workflow
    // name when it is set. Backward-compatible: isEntity defaults false, so every
    // existing tenant is a person exactly as before.
    isEntity: boolean("is_entity").notNull().default(false),
    companyName: text("company_name"),
    email: text("email"),
    phone: text("phone"),
    // SMS/TCPA consent — Imelda §3 inbox: "TCPA exposure on landlord SMS
    // is real, and several PMs have been sued."
    smsConsent: boolean("sms_consent").notNull().default(false),
    smsConsentAt: timestamp("sms_consent_at", { withTimezone: true }),

    // Encrypted Tax ID for 1099 if vendor (rare for tenants but supported)
    dateOfBirth: date("date_of_birth"),  // for screening + age verification
    governmentIdLast4: text("government_id_last4"),  // mask only

    // Pipeline
    status: text("status").$type<TenantStatus>().notNull().default("applicant"),
    sourceChannel: text("source_channel"),  // 'zillow' | 'apartments_com' | 'avail' | 'website' | 'referral' | 'walk_in'

    // Structured screening result — Imelda §2.6: "I cannot write 'seems
    // unstable' in a tenant-applicant note. I can write 'credit score 612,
    // prior eviction 2022, denied per company criteria.'"
    screeningCompletedAt: timestamp("screening_completed_at", { withTimezone: true }),
    screeningCreditScore: integer("screening_credit_score"),
    screeningHasPriorEviction: boolean("screening_has_prior_eviction"),
    screeningHasCriminalRecord: boolean("screening_has_criminal_record"),
    screeningIncomeMonthlyCents: bigint("screening_income_monthly_cents", { mode: "number" }),
    screeningCriteriaMet: boolean("screening_criteria_met"),
    // FCRA adverse-action: when status='denied', this is the timestamp of
    // the adverse-action notice send (Imelda §2.5: "$100-1,000 per violation
    // plus attorney fees").
    adverseActionNoticeSentAt: timestamp("adverse_action_notice_sent_at", { withTimezone: true }),

    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("tenants_org_status_idx").on(table.organizationId, table.status),
    index("tenants_org_email_idx").on(table.organizationId, table.email),
  ],
);

export type Tenant = typeof tenants.$inferSelect;
export type InsertTenant = typeof tenants.$inferInsert;

// ----------------------------------------------------------------------------
// RENTAL UNITS — the rentable slot itself, which this vertical did not have.
// ----------------------------------------------------------------------------
// Until this table, a "unit" was `rental_leases.unit_label` — a free-text
// string on a LEASE. That means a unit only exists once somebody has leased
// it, and three real defects follow directly from that:
//
//   1. VACANCY IS INVISIBLE. GET /api/rent-roll/occupancy divides distinct
//      (property_id, unit_label) pairs with an ACTIVE lease by distinct pairs
//      that have EVER had a lease. A unit nobody has ever rented contributes
//      0 to the numerator AND 0 to the denominator, so a half-empty building
//      reports 100% occupied. The number a landlord checks first was
//      structurally incapable of showing the problem it exists to show.
//   2. THE RENT-ROLL IMPORTER THREW VACANCIES AWAY. It received the
//      building's full unit list and did `if (u.isVacant) continue;` —
//      discarding exactly the rows a landlord most needs, because there was
//      nowhere to put a unit that has no lease.
//   3. A STATUTORY LATE-FEE CAP RODE ON A GUESS. Tex. Prop. Code §92.019 caps
//      late fees at a different percentage for properties with 4+ units, and
//      `knownUnitCountFloor` could only count DISTINCT units ever put on a
//      lease — a floor on the true count, never the count. proposeLateFee
//      therefore computed both branches and charged the lower, deliberately
//      under-charging rather than risk an unlawful fee.
//
// ── ONE table, deliberately. There is no `rental_buildings`. ────────────────
// `properties` already IS the building: one row per parcel, with
// `squareFeet` and a `structureType` whose own comment enumerates sfr /
// duplex / triplex / fourplex / condo / townhouse / commercial / mixed_use /
// vacant_land. A second "building" table would restate that and immediately
// start drifting from it, against this repo's stated north star of a SMALLER
// schema. Do not add one: a unit belongs to a property, and a property is the
// building.
//
// `kind` is the discriminator that keeps this to one table. A mobile-home
// park's rentable slot is a PAD (the tenant owns the home and rents the
// ground); a commercial centre's is a SUITE. Three tables for three words
// would drift; one column does not.
// ----------------------------------------------------------------------------

// The four vocabulary exports moved to shared/constants/rental.ts (runtime-free,
// so the client can import them without dragging the ORM). Re-exported here so
// the table definitions below and every server caller are unchanged.
export {
  RENTAL_UNIT_KINDS,
  RENTAL_UNIT_STATUSES,
  type RentalUnitKind,
  type RentalUnitStatus,
} from "../constants/rental";
import type { RentalUnitKind, RentalUnitStatus } from "../constants/rental";

export const rentalUnits = pgTable(
  "rental_units",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    /**
     * The building. `properties` is the parcel/structure row and there is no
     * second building table by design (see the block comment above) — delete
     * the property and its units go with it, because a unit has no meaning
     * apart from the thing it is a unit of.
     */
    propertyId: integer("property_id").references(() => properties.id, { onDelete: "cascade" }).notNull(),

    /**
     * What the landlord calls it — "3B", "Lot 14", "Suite 200". This is the
     * operator's own vocabulary and never normalised: it has to match the
     * lease, the mailbox and the work order, or a maintenance ticket gets
     * dispatched to the wrong door. Unique per (org, property) — two "3B"s in
     * one building is an import error, not a fact.
     */
    label: text("label").notNull(),

    /**
     * unit | pad | suite. Without it a mobile-home park's ground-lease pads
     * and a strip centre's suites would each want their own table, and the
     * three would drift apart on the columns they share (rent, status,
     * occupancy). See RENTAL_UNIT_KINDS.
     */
    kind: text("kind").$type<RentalUnitKind>().notNull().default("unit"),

    /**
     * Physical facts about the slot, NOT the building. `properties.squareFeet`
     * is the structure; a 4-plex's units are not each that size, and quoting
     * the building's number on a unit listing is a misrepresentation to an
     * applicant. Nullable — an operator who has not measured a unit gets a
     * blank, never an inferred number.
     */
    bedrooms: integer("bedrooms"),
    bathrooms: numeric("bathrooms", { precision: 3, scale: 1 }),  // 1.5, 2.5 — half-baths are real
    squareFeet: integer("square_feet"),

    /**
     * Asking rent for this slot, independent of whatever the sitting tenant
     * actually pays. This is what makes loss-to-lease (asking minus in-place)
     * and the dollar cost of a vacant day COMPUTABLE — the number a
     * multifamily operator actually manages to. With rent living only on
     * leases, an empty unit has no rent at all, so the cost of it sitting
     * empty is literally unrepresentable. Nullable: refuse-not-fabricate
     * applies here too — an unset asking rent renders as unset.
     */
    marketRentCents: bigint("market_rent_cents", { mode: "number" }),

    /**
     * active | offline | retired. `offline` is the load-bearing one: a unit
     * gutted by a fire still belongs in the denominator of "units I own" and
     * must NOT be in the denominator of "units I could have leased". Folding
     * those two denominators together is precisely how an occupancy number
     * starts lying — either the operator's vacancy looks like a leasing
     * failure when it is a construction schedule, or a genuinely empty unit
     * gets quietly excused as offline. Keep them separable.
     */
    status: text("status").$type<RentalUnitStatus>().notNull().default("active"),

    // ── Mobile-home core (Wave / mobile_home Stage 0) ─────────────────────────
    // A MOBILE_HOME park's pad has one fact no other rentable slot has: WHO owns
    // the home standing on it. When the tenant owns it (TOH — tenant-owned-home)
    // the operator rents only the ground; when the park owns it (POH —
    // park-owned-home) the operator also collects a home rent. Every column below
    // is ADDITIVE and NULLABLE and null for every existing unit (pad or not) — a
    // blank is an honest "not recorded", never an inferred POH/TOH. No backfill.
    /** 'park_owned' (POH) | 'tenant_owned' (TOH). The lot-rent-split discriminator. */
    homeOwnership: text("home_ownership").$type<"park_owned" | "tenant_owned">(),
    /**
     * Chattel-title RECORD (operator-asserted only). A mobile home is titled
     * either as vehicle/personal property at the DMV (a VIN'd chattel) or has
     * been converted to REAL property (retired title, affixed to the land). These
     * columns STORE WHAT THE OPERATOR ASSERTS and nothing more: recording a title
     * here implies no DMV/registry verification, no lienholder assertion and no
     * title signing — AcreOS is the record, not the registrar.
     */
    chattelTitleType: text("chattel_title_type").$type<"dmv_vin" | "real_property">(),
    chattelVin: text("chattel_vin"),
    chattelTitleStatus: text("chattel_title_status"),
    chattelTitleNotes: text("chattel_title_notes"),

    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // A label identifies a unit within its building. The unique index IS the
    // idempotency guard for the rent-roll importer and for the 0219 backfill:
    // a re-run loses the INSERT instead of creating a duplicate "3B" that
    // would then be double-counted in every occupancy denominator.
    uniqueIndex("rental_units_org_property_label_uk").on(table.organizationId, table.propertyId, table.label),
    // Org-LEADING composite (L3 shard-readiness,
    // scripts/check-org-leading-index.mjs) + the dominant read: "every unit at
    // this property", which is the rent roll, the occupancy math and the
    // §92.019 unit count.
    index("rental_units_org_property_idx").on(table.organizationId, table.propertyId),
  ],
);

export type RentalUnit = typeof rentalUnits.$inferSelect;
export type InsertRentalUnit = typeof rentalUnits.$inferInsert;

// ----------------------------------------------------------------------------
// LEASES — Imelda §2.7: "the renewal isn't a new lease in Texas, it's an
// addendum to the original. The signing system needs to model 'lease +
// amendments over time' and let me see version 1, 2, 3 of a tenancy
// without losing the original."
// ----------------------------------------------------------------------------

export const LEASE_STATUSES = [
  "draft",
  "pending_signature",
  "active",
  "ended",
  "terminated",        // ended early — eviction or break-lease
  "renewed",           // superseded by a renewal lease (parent)
] as const;
export type LeaseStatus = typeof LEASE_STATUSES[number];

export const LEASE_LIABILITY_MODELS = [
  "joint_and_several",  // 3 grad students share, all liable for full rent
  "per_unit",           // 4-plex: tenant per unit, separately liable
] as const;
export type LeaseLiabilityModel = typeof LEASE_LIABILITY_MODELS[number];

// Note: there's a pre-existing thin `leases` stub at line ~12886 that
// predates the buy-and-hold vertical. We name the new full-fidelity table
// `rental_leases` to avoid the collision; the legacy `leases` table stays
// for the routes-maintenance.ts reference and can be removed in a future
// cleanup PR.
export const rentalLeases = pgTable(
  "rental_leases",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    propertyId: integer("property_id").references(() => properties.id, { onDelete: "cascade" }).notNull(),

    /**
     * The rentable slot this lease is FOR. Nullable because a lease can
     * outlive its unit row (a unit combined into another, a building
     * re-platted) and losing the lease would be worse than losing the link —
     * hence ON DELETE SET NULL rather than CASCADE. Backfilled by migration
     * 0219 for every existing lease, including SFR leases, which are matched
     * to a single 'Whole property' unit so occupancy math never has to fork
     * on null.
     */
    unitId: varchar("unit_id").references(() => rentalUnits.id, { onDelete: "set null" }),

    /**
     * DENORMALISED DISPLAY COPY of rentalUnits.label — the pre-units shape,
     * deliberately retained. It is read in 20+ places including raw SQL in two
     * route files, so dropping it in the same change that adds `unitId` would
     * break pages nobody thought to test. Writers should set BOTH; `unitId` is
     * the join key, this is the string a human sees. Removing it is a later,
     * separate slice once every reader has moved to the join.
     * (Null/empty on legacy SFR leases — see the 0219 backfill.)
     */
    unitLabel: text("unit_label"),

    // Lease lineage — renewals reference the parent lease.
    parentLeaseId: varchar("parent_lease_id"),  // soft FK to self
    versionNumber: integer("version_number").notNull().default(1),

    status: text("status").$type<LeaseStatus>().notNull().default("draft"),
    liabilityModel: text("liability_model").$type<LeaseLiabilityModel>().notNull().default("joint_and_several"),

    startDate: date("start_date").notNull(),
    endDate: date("end_date"),  // null = month-to-month

    monthlyRentCents: bigint("monthly_rent_cents", { mode: "number" }).notNull(),
    rentDueDayOfMonth: integer("rent_due_day_of_month").notNull().default(1),
    securityDepositCents: bigint("security_deposit_cents", { mode: "number" }).notNull().default(0),
    petDepositCents: bigint("pet_deposit_cents", { mode: "number" }).notNull().default(0),

    // Section 8 — Imelda §2.10: "the housing authority pays me a HAP
    // portion (say $1,100) directly via ACH on the 1st. The tenant pays me
    // a tenant portion (say $300)." Two payors with different schedules.
    // We model the splits but do NOT ship the HUD-specific recert /
    // failed-inspection workflow in this PR (Imelda's deferred list).
    isSection8: boolean("is_section_8").notNull().default(false),
    hapPortionCents: bigint("hap_portion_cents", { mode: "number" }),
    tenantPortionCents: bigint("tenant_portion_cents", { mode: "number" }),

    state: text("state").notNull(),  // for late-fee rule lookup
    notes: text("notes"),

    // Glenn Okonkwo audit: hard-gated when properties.requiresLeadPaintDisclosure
    // is true. The lease cannot transition to 'pending_signature' / 'active'
    // without a confirmed lead_paint addendum (federal 24 CFR §35.92).
    leadPaintDisclosureAttachedAt: timestamp("lead_paint_disclosure_attached_at", { withTimezone: true }),

    // ── E-sign wiring (Wave D) ────────────────────────────────────────────
    // `pending_signature` existed as a lease status and the HMAC signing rail
    // (generated_documents + signers[] + signing_consent_audit) existed
    // separately; nothing joined them, so a lease could sit in
    // 'pending_signature' forever with no document, no signer and no consent
    // trail. These columns ARE the join.
    //
    // Legal signing is a founder/operator-only hard stop: nothing here is ever
    // written by an automation. `signaturePacketSentAt` + `signatureRequestedBy`
    // record WHO initiated and WHEN, and AcreOS never delivers the packet —
    // the operator distributes the signing links on their own identity (no
    // re-fronting platform send rails).
    signingDocumentId: integer("signing_document_id"),  // soft FK → generated_documents.id
    signaturePacketSentAt: timestamp("signature_packet_sent_at", { withTimezone: true }),
    signatureRequestedBy: text("signature_requested_by"),  // user id of the operator who initiated
    // Stamped only once every signer has signed AND an E-SIGN §101(c) consent
    // audit row exists for each of them. Never inferred.
    executedAt: timestamp("executed_at", { withTimezone: true }),

    // The card page open for this lease's rent, on the landlord's own Stripe
    // account (services/rental/rentCheckoutLink.ts). Null when none is.
    rentCheckoutSessionId: text("rent_checkout_session_id"),

    // ── Commercial lease terms (Wave 4: commercial → core) ─────────────────
    // Every column below is ADDITIVE and NULLABLE, and is null for every
    // existing lease and every residential lease — a residential SFR/duplex
    // lease carries no rentable area, no CAM pro-rata, no percentage rent and
    // no per-diem late fee, so a `commercial` flag would be a lie inferred from
    // absence. The presence of a value IS the commercial signal. Stage 1 wires
    // a PATCH /api/leases/:id/commercial-terms writer for these columns; the
    // derivation engines (CAM reconciliation, percentage rent, escalation-aware
    // rent) and the UI arrive in later stages.
    //
    /**
     * The tenant's rentable area, in square feet — the ONE shared commercial
     * leased-area column. It is the numerator of the CAM pro-rata share
     * (leased sqft ÷ the pool's total rentable sqft) AND the basis of any
     * per-sqft rent, so a single column serves both rather than a `leasedSqft`
     * that would immediately drift from a `proRataSqft`. Null on residential.
     */
    rentableSqft: integer("rentable_sqft"),
    /**
     * How operating costs are borne. 'gross' — landlord pays, rent is
     * all-in; 'nnn' (triple-net) — tenant reimburses taxes, insurance and CAM
     * on top of base rent; 'modified_gross' — a negotiated split (often a base
     * year stop). Drives whether CAM reconciliation even applies to the lease.
     */
    leaseType: text("lease_type").$type<"gross" | "nnn" | "modified_gross">(),
    /**
     * The lease's CAM share in basis points (e.g. 1250 = 12.5%), when it is
     * fixed by the lease rather than computed from rentableSqft ÷ pool sqft.
     * Frozen here so a mid-year re-measure of the building cannot silently
     * restate a share the lease document fixed in writing.
     */
    camProRataBps: integer("cam_pro_rata_bps"),
    /** The monthly CAM estimate the tenant pays in advance, trued up at reconciliation. */
    camEstimateMonthlyCents: bigint("cam_estimate_monthly_cents", { mode: "number" }),
    /**
     * The base-year expense stop (modified-gross): the landlord absorbs CAM up
     * to this annual figure and the tenant reimburses only the excess. Null for
     * a pure NNN lease (no stop) and for gross (no reimbursement at all).
     */
    camBaseYearStopCents: bigint("cam_base_year_stop_cents", { mode: "number" }),

    /**
     * Percentage rent: the tenant pays this share (basis points) of gross sales
     * ABOVE a breakpoint. Retail-lease staple; null everywhere else.
     */
    pctRentBps: integer("pct_rent_bps"),
    /**
     * 'natural' — the breakpoint is base rent ÷ pctRent (the classic natural
     * breakpoint); 'artificial' — a negotiated fixed sales figure carried in
     * pctRentArtificialBreakpointCents.
     */
    pctRentBreakpointType: text("pct_rent_breakpoint_type"),
    /** The negotiated sales breakpoint when pctRentBreakpointType = 'artificial'. */
    pctRentArtificialBreakpointCents: bigint("pct_rent_artificial_breakpoint_cents", { mode: "number" }),
    /** How often percentage rent is reconciled and billed: 'monthly' | 'quarterly' | 'annual'. */
    pctRentFrequency: text("pct_rent_frequency"),

    /**
     * Commercial late-fee shape, distinct from the residential statutory-cap
     * path (Tex. Prop. Code §92.019 et al.), which is a landlord-friendly
     * negotiated term. 'flat' — a fixed fee; 'pct_of_overdue' — a share of the
     * overdue balance; 'per_diem' — a daily accrual; 'none' — no late fee.
     */
    lateFeeType: text("late_fee_type").$type<"flat" | "pct_of_overdue" | "per_diem" | "none">(),
    lateFeeFlatCents: bigint("late_fee_flat_cents", { mode: "number" }),
    lateFeePctBps: integer("late_fee_pct_bps"),
    lateFeeGraceDays: integer("late_fee_grace_days"),
    /** A cap on the accrued late fee (typical on per-diem/percentage forms). */
    lateFeeMaxCents: bigint("late_fee_max_cents", { mode: "number" }),
    /** The per-day accrual amount when lateFeeType = 'per_diem'. */
    lateFeePerDayCents: bigint("late_fee_per_day_cents", { mode: "number" }),

    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("rental_leases_org_status_idx").on(table.organizationId, table.status),
    index("rental_leases_property_idx").on(table.propertyId, table.status),
    index("rental_leases_parent_idx").on(table.parentLeaseId),
    index("rental_leases_org_signing_doc_idx").on(table.organizationId, table.signingDocumentId),
  ],
);

export type RentalLease = typeof rentalLeases.$inferSelect;
export type InsertRentalLease = typeof rentalLeases.$inferInsert;

// Many-to-many between tenants and leases (joint-and-several has multiple
// tenants per lease). The percentage column lets per-unit liability
// allocate rent across separately-liable tenants.
export const leaseTenants = pgTable(
  "lease_tenants",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    leaseId: uuid("lease_id").notNull(),
    tenantId: uuid("tenant_id").notNull(),
    rentSharePct: numeric("rent_share_pct").notNull().default("1"),  // 1.0 for joint, 0.5/0.5 etc for per_unit
    isPrimary: boolean("is_primary").notNull().default(true),
    // Glenn Okonkwo audit: joint-and-several liability requires EXPLICIT
    // per-tenant consent in most jurisdictions. Defaulting every co-tenant
    // to "yes, I will pay the other tenants' rent if they default" is how
    // a judge sets aside cross-collection in landlord/tenant court.
    // Default false — operator must affirm per-tenant before relying on
    // the lease's liabilityModel='joint_and_several' for collection.
    holdsJointAndSeveral: boolean("holds_joint_and_several").notNull().default(false),
    jointAndSeveralAcknowledgedAt: timestamp("joint_and_several_acknowledged_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("lease_tenants_lease_tenant_uk").on(table.leaseId, table.tenantId),
    index("lease_tenants_org_idx").on(table.organizationId),
  ],
);

export type LeaseTenant = typeof leaseTenants.$inferSelect;
export type InsertLeaseTenant = typeof leaseTenants.$inferInsert;

export const LEASE_ADDENDUM_KINDS = [
  "lead_paint",         // FEDERAL — pre-1978 properties, EPA $16K/violation
  "pet",
  "smoking",
  "mold",
  "bedbug",
  "smoke_detector",
  "section_8_hap",
  "renewal",            // amendment extending the original lease
  "rent_increase",
  "early_termination",
  "other",
] as const;
export type LeaseAddendumKind = typeof LEASE_ADDENDUM_KINDS[number];

export const leaseAddendums = pgTable(
  "lease_addendums",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    leaseId: uuid("lease_id").notNull(),
    kind: text("kind").$type<LeaseAddendumKind>().notNull(),
    title: text("title").notNull(),
    bodyMarkdown: text("body_markdown"),
    documentPath: text("document_path"),
    signedAt: timestamp("signed_at", { withTimezone: true }),
    effectiveDate: date("effective_date"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("lease_addendums_lease_idx").on(table.leaseId, table.kind),
  ],
);

export type LeaseAddendum = typeof leaseAddendums.$inferSelect;
export type InsertLeaseAddendum = typeof leaseAddendums.$inferInsert;

// ----------------------------------------------------------------------------
// RENT LEDGER — Imelda §2.4: "Maria in Unit 3B owes $1,400 and pays $700
// on the 5th and $700 on the 18th, my system needs to know that the first
// $700 doesn't satisfy the rent and doesn't stop the late-fee clock unless
// I say so."
// ----------------------------------------------------------------------------

export const rentCharges = pgTable(
  "rent_charges",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    leaseId: uuid("lease_id").notNull(),

    // The month the rent is charged for (always day 1).
    chargedForMonth: date("charged_for_month").notNull(),
    dueDate: date("due_date").notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    // For Section 8: hap_portion + tenant_portion when applicable.
    hapPortionCents: bigint("hap_portion_cents", { mode: "number" }),
    tenantPortionCents: bigint("tenant_portion_cents", { mode: "number" }),

    /**
     * What KIND of charge this row is. Default 'base_rent' — the only kind that
     * existed before commercial → core, so every historical row is base rent.
     * Commercial leases add sibling charges in the same month — 'percentage_rent'
     * (retail overage), 'cam' (operating-cost reimbursement/true-up), 'late_fee'
     * — which is exactly why the month uniqueness below widened to include this
     * column: a CAM charge and a base-rent charge must be able to coexist for
     * one lease-month.
     */
    chargeType: text("charge_type").notNull().default("base_rent"),

    /**
     * Mobile-home core (Stage 0): the lot-vs-home discriminator, ADDITIONAL to
     * `chargeType` and orthogonal to it. A mobile-home lease can bill lot rent AND
     * a separate home rent (a park-owned home), so a single lease-month carries a
     * 'lot' charge and a 'home' charge that must be told apart. Null for every
     * existing row and for any lease that does not split lot from home — the
     * PRESENCE of 'lot'/'home' is the mobile-home split signal, never inferred.
     */
    rentComponent: text("rent_component").$type<"lot" | "home">(),

    // Updated as payments come in. balance_cents = amount_cents -
    // sum(payments).
    paidCents: bigint("paid_cents", { mode: "number" }).notNull().default(0),
    balanceCents: bigint("balance_cents", { mode: "number" }).notNull(),

    // Late-fee accrual.
    lateFeeCents: bigint("late_fee_cents", { mode: "number" }).notNull().default(0),
    lateFeeAppliedAt: timestamp("late_fee_applied_at", { withTimezone: true }),

    // Imelda §2.5: "accepting partial rent after filing a notice to vacate
    // can void the notice and force me to start over." Track legal posture.
    legalPosture: text("legal_posture").notNull().default("ok"),  // 'ok' | 'late' | 'notice_served' | 'eviction_filed'
    legalPostureAt: timestamp("legal_posture_at", { withTimezone: true }),

    // ── Corrections (0334) ────────────────────────────────────────────────
    // A charge posted in error is voided, never deleted: the row stays, so its
    // month isn't posted again by itself (rent_charges_lease_month_uk), its live
    // amounts go to zero, so every SUM and every "open balance" read leaves it
    // out without being taught about voids, and what it was is kept here.
    // Only `voided_at` says a charge IS void: a month the landlord charged
    // again has it cleared and keeps the rest as the record of the last void.
    // Written only by services/rental/chargeCorrections.ts.
    voidedAt: timestamp("voided_at", { withTimezone: true }),
    voidedBy: text("voided_by"),
    voidReason: text("void_reason"),
    voidedAmountCents: bigint("voided_amount_cents", { mode: "number" }),
    voidedLateFeeCents: bigint("voided_late_fee_cents", { mode: "number" }),
    // A waived late fee: late_fee_cents goes back to 0 and the total ever
    // waived on this charge is kept here, so it is not proposed again.
    lateFeeWaivedAt: timestamp("late_fee_waived_at", { withTimezone: true }),
    lateFeeWaivedBy: text("late_fee_waived_by"),
    lateFeeWaiveReason: text("late_fee_waive_reason"),
    lateFeeWaivedCents: bigint("late_fee_waived_cents", { mode: "number" }).notNull().default(0),

    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Widened from (leaseId, chargedForMonth) to include chargeType so a
    // commercial lease's percentage_rent / cam / late_fee charge can coexist
    // with the SAME month's base_rent instead of colliding on the old 2-column
    // key. Existing rows all carry the 'base_rent' default, so the widened key
    // is identical for them — no historical collision, no backfill.
    uniqueIndex("rent_charges_lease_month_uk").on(table.leaseId, table.chargedForMonth, table.chargeType),
    index("rent_charges_org_balance_idx").on(table.organizationId, table.balanceCents, table.dueDate),
  ],
);

export type RentCharge = typeof rentCharges.$inferSelect;
export type InsertRentCharge = typeof rentCharges.$inferInsert;

export const rentPayments = pgTable(
  "rent_payments",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    leaseId: uuid("lease_id").notNull(),
    rentChargeId: uuid("rent_charge_id"),  // nullable — payment may not apply to a specific month yet

    // Source: 'tenant' | 'hap' (housing authority for Section 8)
    payorType: text("payor_type").notNull().default("tenant"),
    payorTenantId: uuid("payor_tenant_id"),  // for joint leases — which tenant paid

    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    receivedAt: date("received_at").notNull(),
    method: text("method"),  // 'ach' | 'check' | 'cash' | 'card' | 'money_order' | 'other'
    referenceNumber: text("reference_number"),
    stripePaymentIntentId: text("stripe_payment_intent_id"),

    // Partial payment handling — operator confirms acceptance.
    isPartial: boolean("is_partial").notNull().default(false),
    acceptedDespitePartial: boolean("accepted_despite_partial"),

    // ── Multi-charge allocation (Wave D) ──────────────────────────────────
    // A payment used to credit exactly ONE charge (the oldest open one) and
    // silently swallow any excess via max(0, …). It now spreads across every
    // open charge; `rentChargeId` above keeps pointing at the FIRST (oldest)
    // charge touched for backwards compatibility, and the authoritative
    // breakdown lives in rent_payment_allocations.
    allocatedCents: bigint("allocated_cents", { mode: "number" }).notNull().default(0),
    // Money that outlived every open charge. Held as an explicit credit rather
    // than absorbed into a balance or dropped.
    unappliedCents: bigint("unapplied_cents", { mode: "number" }).notNull().default(0),
    allocationOrderRule: text("allocation_order_rule"),  // see shared/rental/paymentAllocation.ts

    notes: text("notes"),
    // The client's Idempotency-Key for "record this payment" (0258). A retry
    // after a lost response finds this row instead of posting the money
    // twice. NULL for rows recorded before it existed.
    operationKey: text("operation_key"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("rent_payments_org_operation_uidx").on(table.organizationId, table.operationKey),
    index("rent_payments_lease_idx").on(table.leaseId, table.receivedAt),
    index("rent_payments_charge_idx").on(table.rentChargeId),
    index("rent_payments_org_received_idx").on(table.organizationId, table.receivedAt),
  ],
);

export type RentPayment = typeof rentPayments.$inferSelect;
export type InsertRentPayment = typeof rentPayments.$inferInsert;

// ----------------------------------------------------------------------------
// RENT PAYMENT ALLOCATIONS — one row per (payment, charge) line.
// ----------------------------------------------------------------------------
// Why this needs a table and not a rollup column: a rent balance is an
// assertion a landlord makes to a tenant, and in a dispute the question is
// never "what is the balance" but "how did you get that balance". A tenant who
// paid $2,800 against three open months is entitled to know which month each
// dollar cured and how much of it went to a late fee rather than to rent. That
// is per-(payment, charge) data with a per-line rent/fee split; no aggregate on
// rent_charges or rent_payments can reconstruct it after the fact.
//
// Rows are append-only history: they are written inside the payment
// transaction and what a line says was applied never changes. One figure is
// added later: `released_cents` (0334), how much of the line came back off the
// charge when the charge was voided or its late fee waived. The ORDER (oldest charge first,
// rent before late fees) is stamped on every line so a ledger read can explain
// itself even if the allocation rule is ever revised.
export const rentPaymentAllocations = pgTable(
  "rent_payment_allocations",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    paymentId: varchar("payment_id").notNull(),   // soft FK → rent_payments.id
    rentChargeId: varchar("rent_charge_id").notNull(),  // soft FK → rent_charges.id
    leaseId: varchar("lease_id").notNull(),

    /** 1-based position in the application order — a readable ledger line. */
    sequence: integer("sequence").notNull(),
    appliedToRentCents: bigint("applied_to_rent_cents", { mode: "number" }).notNull(),
    appliedToLateFeeCents: bigint("applied_to_late_fee_cents", { mode: "number" }).notNull(),
    appliedCents: bigint("applied_cents", { mode: "number" }).notNull(),
    balanceBeforeCents: bigint("balance_before_cents", { mode: "number" }).notNull(),
    balanceAfterCents: bigint("balance_after_cents", { mode: "number" }).notNull(),
    /** Cents of this line given back to the payment by a charge void or a fee waiver. */
    releasedCents: bigint("released_cents", { mode: "number" }).notNull().default(0),

    /** Identifier of the ordering rule that produced this line. */
    orderRule: text("order_rule").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Org-LEADING composite (L3 shard-readiness lint) + the dominant read:
    // "every allocation line for this payment, in order".
    index("rent_payment_allocations_org_payment_idx").on(table.organizationId, table.paymentId, table.sequence),
    // "every payment that touched this charge" — the ledger's explain view.
    index("rent_payment_allocations_org_charge_idx").on(table.organizationId, table.rentChargeId),
    index("rent_payment_allocations_lease_idx").on(table.leaseId),
    // A payment may touch a charge at most once per allocation run. The
    // sequence is part of the key (0334): money freed from a voided charge can
    // go to a charge the same payment already part-paid, as a second line.
    uniqueIndex("rent_payment_allocations_payment_charge_uk").on(table.paymentId, table.rentChargeId, table.sequence),
  ],
);

export type RentPaymentAllocation = typeof rentPaymentAllocations.$inferSelect;
export type InsertRentPaymentAllocation = typeof rentPaymentAllocations.$inferInsert;

// State late-fee rules — Imelda §2.4: "in Texas, late fees are now capped
// at 12% of monthly rent for properties with 4+ units, 10% for fewer,
// after a 2-day grace. That's a state-specific rule."
export const lateFeeRules = pgTable(
  "late_fee_rules",
  {
    state: text("state").primaryKey(),  // 2-letter
    capPctSmallProperty: numeric("cap_pct_small_property"),    // < 4 units
    capPctLargeProperty: numeric("cap_pct_large_property"),    // 4+ units
    capFlatCents: bigint("cap_flat_cents", { mode: "number" }),  // some states cap absolute
    graceDays: integer("grace_days").notNull().default(0),
    initialFeeCents: bigint("initial_fee_cents", { mode: "number" }),  // optional flat initial
    perDayCents: bigint("per_day_cents", { mode: "number" }),          // optional per-day after grace
    citation: text("citation"),
    summary: text("summary"),
    attorneyReviewedAt: timestamp("attorney_reviewed_at", { withTimezone: true }),
    attorneyReviewedBy: text("attorney_reviewed_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
);

export type LateFeeRule = typeof lateFeeRules.$inferSelect;
export type InsertLateFeeRule = typeof lateFeeRules.$inferInsert;

// ----------------------------------------------------------------------------
// MAINTENANCE TICKETS — Imelda §2.8: "Buildium has a tenant portal where my
// tenant submits a leaky disposal with a photo, it routes to me, I dispatch
// to my plumber Roberto, Roberto closes the ticket with an invoice, the
// invoice posts to that property's expense ledger. That's a four-actor
// workflow (tenant, landlord, vendor, accountant). AcreOS has none of
// those actors except landlord."
//
// FF-3 already shipped contractors (vendor entity + W-9 + 1099-NEC), so we
// reuse that here as the vendor side.
// ----------------------------------------------------------------------------

export const TICKET_STATUSES = [
  "open",
  "triaging",
  "dispatched",
  "in_progress",
  "awaiting_parts",
  "completed",
  "cancelled",
] as const;
export type TicketStatus = typeof TICKET_STATUSES[number];

export const TICKET_SEVERITIES = [
  "emergency",       // no heat / no water / sewage backup / fire risk
  "urgent",          // appliance fail, locked out
  "standard",        // routine repair
  "cosmetic",        // paint, scuff
] as const;
export type TicketSeverity = typeof TICKET_SEVERITIES[number];

export const maintenanceTickets = pgTable(
  "maintenance_tickets",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    propertyId: integer("property_id").references(() => properties.id, { onDelete: "cascade" }).notNull(),
    leaseId: uuid("lease_id"),
    submittedByTenantId: uuid("submitted_by_tenant_id"),

    /**
     * The short-term-rental reservation whose checkout this ticket turns over
     * (STR Wave B). Set ONLY on auto-generated turnover-cleaning tickets
     * (category 'cleaning'); null for every ordinary maintenance ticket and every
     * pre-STR row. It is the idempotency key for turnover generation — the
     * partial unique index below means a reservation's checkout maps to at most
     * ONE turnover ticket, so re-running generation never double-creates. Soft FK
     * → reservations.id; a deleted reservation leaves the ticket, link cleared.
     */
    reservationId: varchar("reservation_id"),

    title: text("title").notNull(),
    description: text("description"),
    category: text("category"),  // 'plumbing' | 'hvac' | 'electrical' | 'appliance' | 'roof' | 'landscaping' | 'pest' | 'other'
    severity: text("severity").$type<TicketSeverity>().notNull().default("standard"),
    status: text("status").$type<TicketStatus>().notNull().default("open"),

    submittedAt: timestamp("submitted_at", { withTimezone: true }).defaultNow().notNull(),
    triagedAt: timestamp("triaged_at", { withTimezone: true }),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),

    assignedContractorId: uuid("assigned_contractor_id"),  // FK to contractors (FF-3)
    repairNotes: text("repair_notes"),
    invoiceCents: bigint("invoice_cents", { mode: "number" }),
    invoicePaidAt: timestamp("invoice_paid_at", { withTimezone: true }),

    photos: jsonb("photos").$type<Array<{ url: string; caption?: string; timestamp?: string }>>().default([]),

    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("maintenance_tickets_org_status_idx").on(table.organizationId, table.status, table.severity),
    index("maintenance_tickets_property_idx").on(table.propertyId, table.status),
    index("maintenance_tickets_contractor_idx").on(table.assignedContractorId),
    // STR Wave B turnover idempotency: at most ONE turnover-cleaning ticket per
    // reservation checkout. Org-LEADING (L3 shard-readiness) and PARTIAL so it
    // binds only turnover rows (reservation_id IS NOT NULL) — ordinary tickets
    // (null reservation_id) are unconstrained. A re-run of turnover generation
    // loses the INSERT via onConflictDoNothing instead of double-creating.
    uniqueIndex("maintenance_tickets_org_reservation_uk")
      .on(table.organizationId, table.reservationId)
      .where(sql`reservation_id IS NOT NULL`),
  ],
);

export type MaintenanceTicket = typeof maintenanceTickets.$inferSelect;
export type InsertMaintenanceTicket = typeof maintenanceTickets.$inferInsert;

// ----------------------------------------------------------------------------
// MOVE-IN / MOVE-OUT INSPECTIONS — Imelda §8.1: "Lowest effort, highest
// visible value. The infra exists. Add a 'tenant signature' step (use the
// existing HMAC signing) and an attachment to a property record."
// ----------------------------------------------------------------------------

export const INSPECTION_KINDS = ["move_in", "move_out", "annual", "drive_by"] as const;
export type InspectionKind = typeof INSPECTION_KINDS[number];

export const moveInspections = pgTable(
  "move_inspections",
  {
    id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    propertyId: integer("property_id").references(() => properties.id, { onDelete: "cascade" }).notNull(),
    leaseId: uuid("lease_id"),
    tenantId: uuid("tenant_id"),

    kind: text("kind").$type<InspectionKind>().notNull(),
    inspectionDate: date("inspection_date").notNull(),
    conductedBy: text("conducted_by"),

    // Checklist items per area: { area: string; condition: 'good'|'fair'|'damaged'; notes?: string; photoCount?: number }
    checklist: jsonb("checklist").$type<Array<{
      area: string;
      condition: "excellent" | "good" | "fair" | "damaged";
      notes?: string;
      photoCount?: number;
    }>>().notNull().default([]),
    photos: jsonb("photos").$type<Array<{ url: string; caption?: string; area?: string; timestamp?: string }>>().notNull().default([]),
    // Glenn Okonkwo audit: photo count is hard-gated at lease execution.
    // Without timestamped photos, security-deposit deduction defenses are
    // weak — the tenant's attorney argues "you can't prove what condition
    // the unit was in." A move-in inspection MUST have ≥ 1 photo to count.
    photoCount: integer("photo_count").notNull().default(0),

    tenantSignedAt: timestamp("tenant_signed_at", { withTimezone: true }),
    landlordSignedAt: timestamp("landlord_signed_at", { withTimezone: true }),
    signingPacketId: varchar("signing_packet_id"),  // HMAC signing flow id

    // Move-out: damages tally for security-deposit deduction.
    damagesTotalCents: bigint("damages_total_cents", { mode: "number" }),
    notes: text("notes"),

    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("move_inspections_property_idx").on(table.propertyId, table.kind),
    index("move_inspections_lease_idx").on(table.leaseId),
  ],
);

export type MoveInspection = typeof moveInspections.$inferSelect;
export type InsertMoveInspection = typeof moveInspections.$inferInsert;

// Security-deposit ledger — Texas has 30-day statutory return + itemized
// deduction list, etc.
export const securityDeposits = pgTable(
  "security_deposits",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    leaseId: uuid("lease_id").notNull(),
    tenantId: uuid("tenant_id").notNull(),

    heldCents: bigint("held_cents", { mode: "number" }).notNull(),
    receivedAt: date("received_at"),

    // Move-out reconciliation
    moveOutInspectionId: uuid("move_out_inspection_id"),
    deductions: jsonb("deductions").$type<Array<{
      description: string;
      amountCents: number;
      category?: string;
    }>>().default([]),
    deductionsTotalCents: bigint("deductions_total_cents", { mode: "number" }).default(0),
    refundCents: bigint("refund_cents", { mode: "number" }),
    refundedAt: date("refunded_at"),

    // ── The statutory clock (Wave D) ──────────────────────────────────────
    // This column shipped with a comment and no writer: no route ever set it,
    // so the deadline that carries the largest single landlord-tenant exposure
    // (forfeiture of the right to withhold anything, plus statutory damages)
    // rendered as blank in every UI. It is now populated at move-out from
    // shared/regulatory/depositReturnRules.ts.
    statutoryDeadline: date("statutory_deadline"),  // state-driven (Texas 30d)
    /** The trigger date the clock was computed from — move-out, not lease end. */
    moveOutDate: date("move_out_date"),
    /** Days the rule allowed, retained so a stored deadline stays explainable. */
    statutoryDeadlineDays: integer("statutory_deadline_days"),
    statutoryDeadlineCitation: text("statutory_deadline_citation"),
    /**
     * Populated INSTEAD of statutoryDeadline when the jurisdiction has no
     * encoded rule. Surfaced verbatim to the operator. AcreOS refuses to
     * substitute a default: an invented deposit deadline is the one fabrication
     * that would directly create the liability it claims to track.
     */
    statutoryDeadlineUnknownReason: text("statutory_deadline_unknown_reason"),
    statutoryDeadlineSetAt: timestamp("statutory_deadline_set_at", { withTimezone: true }),

    // ── Itemised disposition letter ───────────────────────────────────────
    // Generated from the reconciled deductions; AcreOS has no send rail for it
    // (BYO identity only), so delivery is manual and `deliveredAt` is stamped
    // only when the operator records their own delivery. Never claimed as sent.
    dispositionLetterMarkdown: text("disposition_letter_markdown"),
    dispositionLetterVersion: text("disposition_letter_version"),
    dispositionLetterGeneratedAt: timestamp("disposition_letter_generated_at", { withTimezone: true }),
    dispositionLetterDeliveredAt: timestamp("disposition_letter_delivered_at", { withTimezone: true }),
    dispositionLetterDeliveryMethod: text("disposition_letter_delivery_method"),  // operator-recorded: mail | hand | email

    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("security_deposits_lease_uk").on(table.leaseId),
    // Org-LEADING composite (L3 shard-readiness) + the deposit-clock read:
    // "every deposit in this org with a live deadline, soonest first".
    index("security_deposits_org_deadline_idx").on(table.organizationId, table.statutoryDeadline),
  ],
);

export type SecurityDeposit = typeof securityDeposits.$inferSelect;
export type InsertSecurityDeposit = typeof securityDeposits.$inferInsert;

// ----------------------------------------------------------------------------
// PROPERTY EXPENSES — the operating-cost ledger the vertical never had.
// ----------------------------------------------------------------------------
// Net operating income needs two axes: income (rent, which the ledger holds)
// and operating expense (which it did NOT). With no expense store, NOI was
// ASSUMED — the standing shortcut baked a flat ~40%-of-rent expense guess into
// every projection, so a building with a new roof and one with a failing roof
// computed the same NOI and the operator could not see the difference the
// product claims to manage. A guessed expense ratio is a fabricated number in a
// plausible costume; this table replaces it with what the operator actually
// spent.
//
// SCHEDULE-E SHAPE. `category` is one of shared/rental/propertyExpense.ts's
// PROPERTY_EXPENSE_CATEGORIES — IRS Schedule E (Form 1040) rental line items,
// the vocabulary the operator already keeps their books in. Two of those lines
// (mortgage_interest, depreciation) are STORED for Schedule-E completeness but
// are NON-operating and must never enter NOI; `isOperating` is that flag,
// derived SERVER-SIDE from isOperatingCategory(category) and never client-set,
// so a client cannot slip a financing cost into the operating number.
//
// THE DEDUP GUARD. A completed maintenance ticket carries an invoice
// (maintenance_tickets.invoiceCents). Rolling those into the expense ledger is
// how a repair invoice reaches NOI — but the roll-in must be re-runnable without
// double-charging, so `source`/`sourceRef` records WHICH ticket a rolled row
// came from and the partial UNIQUE (organization_id, source, source_ref) WHERE
// source_ref IS NOT NULL makes a second roll-in of the same ticket lose the
// INSERT instead of posting the expense twice. Manual rows carry a null
// source_ref and the partial index leaves them alone — an operator may legitimately
// enter two $80 supply runs in a month, and only the maintenance-derived rows
// need the guard.
//
// MONEY POSTURE (founder ruling "be the rail, not the provider"): this is a
// LEDGER of money the operator ALREADY spent, on their own account, elsewhere.
// Nothing here moves, holds, collects or charges a cent. `amountCents` is a
// recorded fact, not a balance and not an instruction to pay.
// ----------------------------------------------------------------------------
export const propertyExpenses = pgTable(
  "property_expenses",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    propertyId: integer("property_id").references(() => properties.id, { onDelete: "cascade" }).notNull(),
    /**
     * The rentable slot this expense is attributable to, when it is unit-level
     * (a repair in 3B) rather than building-level (the master insurance policy).
     * Nullable — most operating costs are the building's, not a unit's — and ON
     * DELETE SET NULL so retiring a unit never deletes the money already spent
     * on it: the expense outlives the slot, the same posture as a lease.
     */
    unitId: varchar("unit_id").references(() => rentalUnits.id, { onDelete: "set null" }),

    /** One of PROPERTY_EXPENSE_CATEGORIES (Schedule-E line items). */
    category: text("category").$type<PropertyExpenseCategory>().notNull(),
    amountCents: bigint("amount_cents", { mode: "number" }).notNull(),
    /**
     * The month bucket key. NOI is a monthly figure, so an expense is filed to
     * the month it was incurred; a date (not a timestamp) because the operator
     * knows the day it was spent, not a clock time, and inventing a time would
     * be a fabricated precision.
     */
    incurredOn: date("incurred_on").notNull(),

    /**
     * Whether this row counts toward NOI. Derived SERVER-SIDE from
     * isOperatingCategory(category) at write time and never accepted from the
     * client — false for mortgage_interest and depreciation, true otherwise.
     * Stored (rather than recomputed on every read) so a later reclassification
     * of a category cannot silently rewrite the operating status of history.
     */
    isOperating: boolean("is_operating").notNull().default(true),

    /**
     * 'manual' — operator-entered; 'maintenance_invoice' — a completed
     * maintenance ticket's invoice rolled in. See PROPERTY_EXPENSE_SOURCES.
     */
    source: text("source").$type<PropertyExpenseSource>().notNull().default("manual"),
    /**
     * The maintenance_tickets.id a rolled-in row came from; null for manual
     * rows. Half of the (org, source, source_ref) dedup key — the roll-in's
     * double-post guard.
     */
    sourceRef: varchar("source_ref"),

    description: text("description"),
    vendor: text("vendor"),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Org-LEADING composite (L3 shard-readiness, scripts/check-org-leading-index.mjs)
    // + the dominant read: "every expense on this property, by month" — the NOI
    // build and the property P&L.
    index("property_expenses_org_property_month_idx").on(table.organizationId, table.propertyId, table.incurredOn),
    // The org-wide monthly read: "everything I spent across the portfolio this
    // month".
    index("property_expenses_org_month_idx").on(table.organizationId, table.incurredOn),
    // The maintenance roll-in dedup guard. Partial so it binds ONLY rolled-in
    // rows (source_ref IS NOT NULL): a re-run of import-maintenance loses the
    // INSERT via onConflictDoNothing instead of posting a repair twice, while
    // manual rows (null source_ref) are unconstrained — two like-amounts in a
    // month are a real thing an operator enters.
    uniqueIndex("property_expenses_org_source_ref_uk")
      .on(table.organizationId, table.source, table.sourceRef)
      .where(sql`source_ref IS NOT NULL`),
  ],
);

export type PropertyExpense = typeof propertyExpenses.$inferSelect;
export type InsertPropertyExpense = typeof propertyExpenses.$inferInsert;

// ============================================================================
// COMMERCIAL → CORE (Wave 4) — the four records the commercial vertical needs.
// ----------------------------------------------------------------------------
// The buy-and-hold schema modelled a RESIDENTIAL lease: one tenant, one flat
// monthly rent, a statutory-cap late fee. A commercial lease is a different
// animal and four of its facts have no home on rental_leases as rollup columns,
// because each is a HISTORY or a SNAPSHOT, not a current value:
//
//   • cam_expense_pools         — the operator's DEFINITION of a recoverable
//                                 expense pool for a property + period (which
//                                 Schedule-E categories are recoverable, the
//                                 gross-up, the admin fee, caps). A definition
//                                 that outlives any single reconciliation, so it
//                                 is a record, not a column on a lease.
//   • cam_reconciliations       — the FROZEN year-end CAM true-up statement per
//                                 lease: the pro-rata, the pool actuals, the
//                                 recoverable share and the delta, snapshotted
//                                 at generation. A tenant billed $4,200 is owed
//                                 the exact inputs behind it; recomputing on
//                                 read would let a later pool edit silently
//                                 rewrite a statement already sent. Immutable.
//   • commercial_sales_reports  — the tenant's reported gross sales per period,
//                                 the input to percentage rent. Auditable
//                                 per-period history (a tenant amends Q3 after
//                                 the fact); a single "last sales" column cannot
//                                 answer "what did they report, and when".
//   • lease_rent_schedule       — the rent-escalation steps (fixed bumps, fixed
//                                 %, CPI). A per-month schedule the rent for any
//                                 month is COMPUTED from — not a single current
//                                 rent, which cannot express "3% every year, CPI
//                                 with a 2%/6% collar thereafter".
//
// MONEY POSTURE (founder ruling "be the rail, not the provider"): none of these
// four holds, moves, collects or charges a cent. cam_expense_pools is a
// DEFINITION; cam_reconciliations is a computed STATEMENT; commercial_sales_
// reports is a RECORD of what a tenant reported; lease_rent_schedule is a
// COMPUTABLE schedule. Every *_cents column is a recorded or derived fact, never
// a balance and never an instruction to pay. The actual rent/CAM charges land on
// the existing rent_charges ledger (now chargeType-tagged), on the operator's
// own account, elsewhere.
//
// STAGE 1 = SCHEMA + OPERATOR-ENTRY FOUNDATION. These four ship WITH their
// operator data-entry CRUD (server/routes-rent-ledger.ts) — each has a real
// reader and writer, so reachability stays flat. What is NOT here yet are the
// DERIVATION ENGINES (CAM reconciliation, percentage rent, escalation-aware
// rent) and the UI — later stages of this wave; every engine-computed column
// ships null until its engine lands. The tables ship empty and additive; no backfill.
// ============================================================================

// ----------------------------------------------------------------------------
// CAM EXPENSE POOLS — the operator's definition of a recoverable expense pool.
// ----------------------------------------------------------------------------
export const camExpensePools = pgTable(
  "cam_expense_pools",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    propertyId: integer("property_id").references(() => properties.id, { onDelete: "cascade" }).notNull(),
    /**
     * Which recovery this pool represents: 'cam' (common-area maintenance),
     * 'property_tax', 'insurance', or 'all_in' (a single blended net pool).
     * Part of the per-period uniqueness — one pool of each kind per property
     * per period.
     */
    poolKind: text("pool_kind").$type<"cam" | "property_tax" | "insurance" | "all_in">().notNull(),
    periodStart: date("period_start").notNull(),
    periodEnd: date("period_end").notNull(),
    /**
     * The subset of PROPERTY_EXPENSE_CATEGORIES (shared/rental/propertyExpense.ts)
     * the operator ASSERTS is recoverable into this pool. Reconciliation sums
     * property_expenses in these categories for the period — so recoverability
     * is the operator's explicit assertion, never inferred from the category.
     */
    recoverableCategories: jsonb("recoverable_categories").$type<PropertyExpenseCategory[]>().notNull(),
    /** The building's total rentable area — the DENOMINATOR of every lease's pro-rata share. */
    totalRentableSqft: integer("total_rentable_sqft"),
    /** An administrative fee on the recovered total, in basis points (e.g. 1500 = 15%). */
    adminFeeBps: integer("admin_fee_bps"),
    /** Gross-up percentage for a partially-occupied building (variable costs grossed to full occupancy). */
    grossUpPct: numeric("gross_up_pct"),
    /** Free-text note on any expense cap the leases impose on this pool. */
    capNote: text("cap_note"),
    /** Free-text note on categories/line-items excluded from recovery. */
    exclusionNote: text("exclusion_note"),
    /**
     * 'draft' — the operator is still defining the pool; 'reconciling' — actuals
     * are being gathered; 'reconciled' — the year-end true-up has been generated.
     */
    status: text("status").$type<"draft" | "reconciling" | "reconciled">().notNull().default("draft"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Org-LEADING (L3 shard-readiness) + the dominant read: "every pool on this
    // property, by period".
    index("cam_expense_pools_org_property_period_idx").on(table.organizationId, table.propertyId, table.periodStart),
    // One pool of a given kind per property per period — the operator cannot
    // accidentally define two CAM pools for the same building and year.
    uniqueIndex("cam_expense_pools_org_property_kind_period_uk").on(
      table.organizationId,
      table.propertyId,
      table.poolKind,
      table.periodStart,
      table.periodEnd,
    ),
  ],
);

export type CamExpensePool = typeof camExpensePools.$inferSelect;
export type InsertCamExpensePool = typeof camExpensePools.$inferInsert;

// ----------------------------------------------------------------------------
// CAM RECONCILIATIONS — the frozen year-end CAM true-up statement, per lease.
// ----------------------------------------------------------------------------
// Every snapshot column is written ONCE at generation and never recomputed on
// read: a tenant billed a delta is owed the exact inputs that produced it, and a
// later edit to the pool (a re-measure, a re-categorisation) must not silently
// rewrite a statement already sent. The statement is the exhibit.
// ----------------------------------------------------------------------------
export const camReconciliations = pgTable(
  "cam_reconciliations",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    poolId: varchar("pool_id").references(() => camExpensePools.id, { onDelete: "cascade" }).notNull(),
    leaseId: uuid("lease_id").references(() => rentalLeases.id, { onDelete: "cascade" }).notNull(),
    periodStart: date("period_start"),
    periodEnd: date("period_end"),

    // ── Frozen snapshot (all written once at generation) ───────────────────
    /** The pro-rata share applied, in basis points — snapshotted so a re-measure can't restate it. */
    proRataBpsUsed: integer("pro_rata_bps_used"),
    /** How the pro-rata was derived: 'lease_fixed' (camProRataBps) or 'sqft' (rentableSqft ÷ total). */
    proRataBasis: text("pro_rata_basis"),
    leasedSqftUsed: integer("leased_sqft_used"),
    totalRentableSqftUsed: integer("total_rentable_sqft_used"),
    /** The pool's actual recoverable spend for the period, at generation time. */
    poolActualCents: bigint("pool_actual_cents", { mode: "number" }),
    /** The per-category breakdown behind poolActualCents (category → cents). */
    byCategoryCents: jsonb("by_category_cents").$type<Record<string, number>>(),
    /** This lease's recoverable share = poolActual × proRata (+ admin fee, − caps). */
    recoverableShareCents: bigint("recoverable_share_cents", { mode: "number" }),
    /** What the tenant was actually billed in estimates over the period. */
    estimatedBilledCents: bigint("estimated_billed_cents", { mode: "number" }),
    /**
     * How estimatedBilled was determined: 'from_charges' (summed rent_charges) or
     * 'operator_stated' (the landlord's own total, entered at generation). Rows
     * frozen before 2026-11-06 may carry the retired 'lease_estimate' / 'none' /
     * 'operator_entered' — kept as recorded, never produced again.
     */
    estimatedBilledBasis: text("estimated_billed_basis"),
    /** recoverableShare − estimatedBilled: positive = tenant owes, negative = credit due. */
    deltaCents: bigint("delta_cents", { mode: "number" }),
    /** How many of the period's months had expense coverage — the honesty marker. */
    coverageMonths: integer("coverage_months"),
    /** True only when every month of the period had recorded expenses. */
    coverageComplete: boolean("coverage_complete"),
    /** The rendered statement text handed to the tenant, frozen with its inputs. */
    statementMarkdown: text("statement_markdown"),
    /** The statement generator version, so an old statement's provenance is legible. */
    statementVersion: text("statement_version"),
    generatedAt: timestamp("generated_at", { withTimezone: true }),
    generatedBy: text("generated_by"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Org-LEADING + the dominant read: "every lease's reconciliation for this pool".
    index("cam_reconciliations_org_pool_idx").on(table.organizationId, table.poolId),
    // One reconciliation per (pool, lease): re-generating a statement UPSERTs
    // rather than stacking duplicate true-ups for the same lease-period.
    uniqueIndex("cam_reconciliations_pool_lease_uk").on(table.poolId, table.leaseId),
  ],
);

export type CamReconciliation = typeof camReconciliations.$inferSelect;
export type InsertCamReconciliation = typeof camReconciliations.$inferInsert;

// ----------------------------------------------------------------------------
// COMMERCIAL SALES REPORTS — the tenant's reported gross sales, per period.
// ----------------------------------------------------------------------------
// The input to percentage rent. Kept as auditable per-period HISTORY (a tenant
// amends a prior quarter; the operator enters a figure the tenant statement
// omitted) — a single "last reported sales" column on the lease could not answer
// "what did they report, from what source, and when".
// ----------------------------------------------------------------------------
export const commercialSalesReports = pgTable(
  "commercial_sales_reports",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    leaseId: uuid("lease_id").references(() => rentalLeases.id, { onDelete: "cascade" }).notNull(),
    periodStart: date("period_start").notNull(),
    periodEnd: date("period_end").notNull(),
    grossSalesCents: bigint("gross_sales_cents", { mode: "number" }).notNull(),
    reportedBy: text("reported_by"),
    /**
     * Provenance of the figure: 'tenant_statement' (the tenant reported it),
     * 'operator_entered' (the operator keyed it), or 'amended' (a correction to
     * a prior report). Never inferred — the operator asserts the source.
     */
    reportSource: text("report_source").$type<"tenant_statement" | "operator_entered" | "amended">(),
    receivedAt: timestamp("received_at", { withTimezone: true }),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Org-LEADING + the dominant read: "this lease's sales history, by period".
    index("commercial_sales_reports_org_lease_period_idx").on(table.organizationId, table.leaseId, table.periodStart),
    // One report per (lease, period): a re-report for the same window UPSERTs
    // (an amendment) rather than double-counting sales into percentage rent.
    uniqueIndex("commercial_sales_reports_lease_period_uk").on(table.leaseId, table.periodStart, table.periodEnd),
  ],
);

export type CommercialSalesReport = typeof commercialSalesReports.$inferSelect;
export type InsertCommercialSalesReport = typeof commercialSalesReports.$inferInsert;

// ----------------------------------------------------------------------------
// LEASE RENT SCHEDULE — the rent-escalation steps a commercial lease is billed on.
// ----------------------------------------------------------------------------
// The rent for any given month is COMPUTED from the applicable step, not stored
// as a single current figure: a lease that is "3% every year, then CPI with a
// 2%/6% collar" cannot be expressed as one monthlyRentCents. Each row is the
// step that takes effect from `effectiveMonth` forward until the next.
// ----------------------------------------------------------------------------
export const leaseRentSchedule = pgTable(
  "lease_rent_schedule",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    leaseId: uuid("lease_id").references(() => rentalLeases.id, { onDelete: "cascade" }).notNull(),
    /** The month this step takes effect (always day 1) — the schedule key. */
    effectiveMonth: date("effective_month").notNull(),
    /**
     * 'fixed_amount' — bill amountCents; 'fixed_pct' — raise the prior rent by
     * pctBps; 'cpi' — index the prior rent to CPI (cpiIndex* columns), bounded
     * by the floor/ceiling collar.
     */
    stepType: text("step_type").$type<"fixed_amount" | "fixed_pct" | "cpi">().notNull(),
    /** The flat monthly rent when stepType = 'fixed_amount'. */
    amountCents: bigint("amount_cents", { mode: "number" }),
    /** The escalation, in basis points, when stepType = 'fixed_pct' (e.g. 300 = 3%). */
    pctBps: integer("pct_bps"),
    /** The CPI reference value at the lease/prior anchor (stepType = 'cpi'). */
    cpiIndexBase: numeric("cpi_index_base"),
    /** The CPI value at this step's publication (stepType = 'cpi'). */
    cpiIndexCurrent: numeric("cpi_index_current"),
    /** Which index (e.g. 'CPI-U US City Average') — the escalation must name its source, not assume one. */
    cpiIndexName: text("cpi_index_name"),
    /** The date the referenced CPI value was published — a date, not a fabricated timestamp. */
    cpiIndexPublishedOn: date("cpi_index_published_on"),
    /** The collar floor in basis points — the minimum CPI escalation applied. */
    floorPctBps: integer("floor_pct_bps"),
    /** The collar ceiling in basis points — the maximum CPI escalation applied. */
    ceilingPctBps: integer("ceiling_pct_bps"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Org-LEADING + the dominant read: "this lease's steps in effective order".
    index("lease_rent_schedule_org_lease_month_idx").on(table.organizationId, table.leaseId, table.effectiveMonth),
    // One step per (lease, effectiveMonth): a step cannot be defined twice for
    // the same month — the schedule is unambiguous at every point in time.
    uniqueIndex("lease_rent_schedule_lease_month_uk").on(table.leaseId, table.effectiveMonth),
  ],
);

export type LeaseRentScheduleStep = typeof leaseRentSchedule.$inferSelect;
export type InsertLeaseRentScheduleStep = typeof leaseRentSchedule.$inferInsert;

// ============================================================================
// MOBILE-HOME CORE (Stage 0) — utility pass-through billback + submeter reads.
// ----------------------------------------------------------------------------
// MOBILE_HOME is a lot-lease beta today (pads are rental_units kind='pad'). Its
// two home-side capability gaps are the lot-vs-home rent SPLIT (columns above on
// rental_units + rent_charges) and utility PASS-THROUGH billback — the two
// tables here. A park buys a master utility and passes the cost to the pads
// either by SUBMETER (each pad metered) or by RUBS (allocate the master bill by
// a recorded basis). Both are computed by shared/rental/utilityBillback.ts.
//
// MONEY POSTURE (founder ruling "be the rail, not the provider"): neither table
// moves, holds, collects or charges a cent. meter_reads RECORDS a reading;
// utility_bills FREEZES a computed billback statement (the exhibit behind a
// pad's proposed charge). Every *_cents column is a recorded or derived fact,
// never a balance and never an instruction to pay — the actual charge lands on
// the operator's OWN rails, elsewhere. NO backfill; both ship empty.
// ============================================================================

// ----------------------------------------------------------------------------
// METER READS — a submeter reading for one pad + utility on one date.
// ----------------------------------------------------------------------------
// The raw input to a submeter billback: a pad's consumption for a period is
// (currentRead − priorRead), so the reads are RECORDED per date and the engine
// pairs them. A reading is an operator-asserted fact; nothing here is inferred.
// ----------------------------------------------------------------------------
export const meterReads = pgTable(
  "meter_reads",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    /** The pad this reading is for. Cascades with the unit — a read has no meaning without its meter. */
    unitId: varchar("unit_id").references(() => rentalUnits.id, { onDelete: "cascade" }).notNull(),
    /** 'water' | 'sewer' | 'trash' | 'electric' | 'gas'. */
    utilityKind: text("utility_kind").$type<"water" | "sewer" | "trash" | "electric" | "gas">().notNull(),
    /** The date the meter was read — a date, not a fabricated clock time. */
    readOn: date("read_on").notNull(),
    /** The meter face value. numeric — utility meters read in fractional units. */
    reading: numeric("reading").notNull(),
    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Org-LEADING composite (L3 shard-readiness) + the dominant read: "this pad's
    // reads, newest first" — the pairing a submeter billback consumes.
    index("meter_reads_org_unit_read_idx").on(table.organizationId, table.unitId, table.readOn),
    // One reading per (pad, utility, date): re-recording the same read UPSERTs
    // (a correction) rather than double-listing the same meter face.
    uniqueIndex("meter_reads_unit_utility_read_uk").on(table.unitId, table.utilityKind, table.readOn),
  ],
);

export type MeterRead = typeof meterReads.$inferSelect;
export type InsertMeterRead = typeof meterReads.$inferInsert;

// ----------------------------------------------------------------------------
// UTILITY BILLS — the FROZEN billback statement per pad + period + utility.
// ----------------------------------------------------------------------------
// One row per pad the billback proposed a charge for: the method, the master
// bill (RUBS) or the metered usage (submeter), the pad's allocated share, the
// basis, whether coverage was complete, and the rendered statement — snapshotted
// at generation so a later edit to a read or a master bill cannot silently
// rewrite a statement already handed to a tenant. The exhibit behind the charge.
// ----------------------------------------------------------------------------
export const utilityBills = pgTable(
  "utility_bills",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    propertyId: integer("property_id").references(() => properties.id, { onDelete: "cascade" }).notNull(),
    /** The pad this billback line is for. SET NULL — the frozen statement outlives a retired pad. */
    unitId: varchar("unit_id").references(() => rentalUnits.id, { onDelete: "set null" }),
    /** 'water' | 'sewer' | 'trash' | 'electric' | 'gas'. */
    utilityKind: text("utility_kind").$type<"water" | "sewer" | "trash" | "electric" | "gas">().notNull(),
    periodStart: date("period_start"),
    periodEnd: date("period_end"),
    /** 'submeter' | 'rubs' | 'fixed_share'. A plain text column: no CHECK, so a new method needs no migration. */
    method: text("method").$type<"submeter" | "rubs" | "fixed_share">().notNull(),
    /** The master utility bill allocated (RUBS); null for submeter. */
    masterBillCents: bigint("master_bill_cents", { mode: "number" }),
    /** This pad's allocated/metered share, in cents — a derived fact, not a balance. */
    allocatedCents: bigint("allocated_cents", { mode: "number" }),
    /** How the master bill was split (RUBS: 'equal'|'occupants'|'sqft'); null for submeter. */
    basis: text("basis"),
    /** False when some pads lacked a read/basis input — the partial-coverage marker. */
    coverageComplete: boolean("coverage_complete"),
    /** The rendered statement text, frozen with its inputs. */
    statementMarkdown: text("statement_markdown"),
    generatedAt: timestamp("generated_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Org-LEADING composite (L3 shard-readiness) + the dominant read: "this
    // property's billbacks, by period".
    index("utility_bills_org_property_period_idx").on(table.organizationId, table.propertyId, table.periodStart),
    // One frozen bill per (pad, utility, period): re-generating UPSERTs the
    // snapshot rather than double-billing a pad for the same utility-period.
    uniqueIndex("utility_bills_unit_utility_period_uk").on(
      table.unitId,
      table.utilityKind,
      table.periodStart,
      table.periodEnd,
    ),
  ],
);

export type UtilityBill = typeof utilityBills.$inferSelect;
export type InsertUtilityBill = typeof utilityBills.$inferInsert;

// ============================================================================
// SHORT-TERM RENTAL (STR) — the nightly-stay primitive the vertical never had.
// ----------------------------------------------------------------------------
// SHORT_TERM_RENTAL shipped riding the MONTHLY-lease stack: a "rental" was a
// `rental_leases` row with a `monthly_rent_cents` and a `charged_for_month`
// grain. A nightly stay has neither — its unit of account is a GUEST STAY with a
// check-in and a check-out, its revenue is a per-booking figure net of channel
// and cleaning fees, and the metric an operator manages to is occupancy / ADR /
// RevPAR, none of which the monthly ledger can express. Modelling a two-night
// Airbnb booking as a one-twelfth-of-a-month lease charge is the same category
// error the units table fixed for vacancy: the fact has nowhere honest to live.
//
// `reservations` is that missing primitive: one row per booked stay, keyed on
// (check_in, check_out), attributable to a PROPERTY and optionally a unit/pad
// (an operator with multiple listings at one property). It is the input to the
// pure STR metrics engine (shared/rental/strMetrics.ts), which turns a window of
// reservations into booked-nights / occupancy / room-revenue / ADR / RevPAR —
// and REFUSES (null) rather than divide by zero or invent a rate.
//
// ── MONEY POSTURE (founder ruling "be the rail, not the provider") ──────────
// RECORD-ONLY. Nothing here holds, moves, collects or charges a cent. Every
// *_cents column is a figure the operator RECORDS off their OWN channel payout
// (or their own CSV export) — gross booking, the channel's fee, the cleaning
// fee, taxes, the net payout — never a balance and never an instruction to pay.
// AcreOS is not a party to the guest's money; it moved on Airbnb/VRBO/the
// operator's own processor, elsewhere.
//
// ── NO OTA VENDOR API, NO CHANNEL SYNC, NO SUGGESTED NIGHTLY RATE ────────────
// `channel` is a recorded LABEL ('airbnb'|'vrbo'|'booking'|'direct'|'other'),
// NOT a live integration — there is no OTA API here and integrations stays [].
// And there is NO market/dynamic "suggested nightly rate": that would touch the
// residential-comps data plane (a standing hard-stop) AND require a vendor.
// ADR/RevPAR are computed ONLY from the operator's OWN recorded amounts.
//
// ── NO BACKFILL ─────────────────────────────────────────────────────────────
// The table ships EMPTY and fills only from real operator entry (the record
// endpoint) or the operator's OWN channel CSV export (the importer). Inventing a
// seed stay — or computing occupancy from the seeded "82% / $189 ADR" prose — is
// exactly the fabrication this table exists to prevent.
// ============================================================================

// The channel/status vocabulary lives in shared/constants/rental.ts (runtime-free,
// so the Bookings tab can import it without dragging the ORM). Re-exported here
// so the table definition below and every server caller are unchanged.
export {
  RESERVATION_CHANNELS,
  RESERVATION_STATUSES,
  type ReservationChannel,
  type ReservationStatus,
} from "../constants/rental";
import type { ReservationChannel, ReservationStatus } from "../constants/rental";

export const reservations = pgTable(
  "reservations",
  {
    id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
    organizationId: integer("organization_id").references(() => organizations.id, { onDelete: "cascade" }).notNull(),
    propertyId: integer("property_id").references(() => properties.id, { onDelete: "cascade" }).notNull(),
    /**
     * The rentable slot the stay is FOR, when the operator runs more than one
     * listing at a property (a duplex with both sides on Airbnb, a park pad).
     * Nullable and ON DELETE SET NULL — most single-listing operators leave it
     * blank, and a stay outlives a retired unit the same way a lease does. It
     * reuses rental_units (kind unit|pad|suite); STR needs no new slot table.
     */
    unitId: varchar("unit_id").references(() => rentalUnits.id, { onDelete: "set null" }),

    /** The guest's name as the operator recorded it. Nullable — a channel CSV may omit it. */
    guestName: text("guest_name"),

    /**
     * Which channel the booking came through — a recorded LABEL, not a live
     * sync. One of RESERVATION_CHANNELS. 'direct' is an operator's own booking;
     * 'other' is an honest catch-all. There is no OTA API behind this column.
     */
    channel: text("channel").$type<ReservationChannel>(),

    /** The night the stay begins (inclusive). The stay is [check_in, check_out). */
    checkIn: date("check_in").notNull(),
    /** The night the stay ends (exclusive) — the guest is gone by this date. */
    checkOut: date("check_out").notNull(),
    /**
     * Nights recorded for the stay. Nullable — an operator/CSV may leave it
     * blank, and the metrics engine derives nights from (check_out − check_in)
     * regardless, so a blank here is an honest "not recorded", never inferred
     * into the dates. When both are present they should agree.
     */
    nights: integer("nights"),

    /**
     * The gross booking value the guest paid, in cents — RECORDED off the
     * channel payout, never collected here. Nullable: an unrecorded amount
     * renders as unset, never a fabricated 0.
     */
    grossBookingCents: bigint("gross_booking_cents", { mode: "number" }),
    /** The channel's host fee, in cents (deducted from the payout). Recorded, nullable. */
    channelFeeCents: bigint("channel_fee_cents", { mode: "number" }),
    /** The cleaning fee, in cents — a pass-through, excluded from room revenue. Recorded, nullable. */
    cleaningFeeCents: bigint("cleaning_fee_cents", { mode: "number" }),
    /** Occupancy/lodging taxes, in cents — a pass-through, excluded from room revenue. Recorded, nullable. */
    taxesCents: bigint("taxes_cents", { mode: "number" }),
    /** The net payout the operator actually received, in cents. Recorded, nullable. */
    payoutCents: bigint("payout_cents", { mode: "number" }),

    /**
     * ORPHANED since 2026-11-06 (W2-STR): no writer and no reader. It held an
     * operator-set nightly rate for the stay (STR Wave B) whose only reader was
     * the per-stay pricing route; that route was deleted because its variance
     * compared rate × nights against the GROSS booking, which carries the
     * pass-through cleaning fee and taxes. The column stays because this wave
     * runs no migrations; dropping it is a later, separate decision. It was never
     * a market/dynamic "suggested" rate (residential-comps hard-stop, no vendor).
     */
    nightlyRateCents: bigint("nightly_rate_cents", { mode: "number" }),

    /** booked | checked_in | checked_out | cancelled. A cancelled stay is excluded from every metric. */
    status: text("status").$type<ReservationStatus>().notNull().default("booked"),

    notes: text("notes"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    // Org-LEADING composite (L3 shard-readiness, scripts/check-org-leading-index.mjs)
    // + the dominant read: "every stay at this property, by check-in" — the
    // calendar, the occupancy window and the ADR/RevPAR math.
    index("reservations_org_property_check_in_idx").on(table.organizationId, table.propertyId, table.checkIn),
    // The idempotency guard for the channel-CSV importer: a re-upload of the same
    // export loses the INSERT instead of double-listing a stay that would then be
    // double-counted in every occupancy/revenue figure. (Null unit_id rows are
    // additionally deduped in-app by the importer, since a NULL is distinct here.)
    uniqueIndex("reservations_org_unit_check_in_channel_uk").on(
      table.organizationId,
      table.unitId,
      table.checkIn,
      table.channel,
    ),
  ],
);

export type Reservation = typeof reservations.$inferSelect;
export type InsertReservation = typeof reservations.$inferInsert;

