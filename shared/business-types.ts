/**
 * Pillar H / H1 — Vertical maturity scorecard.
 *
 * Single source of truth for which of the 15 declared business types
 * are production-ready vs. beta vs. roadmap-only. Drives:
 *
 *   - Landing-page filtering (which verticals to show as "shipping today")
 *   - Onboarding wizard default-shown options
 *   - Sidebar module gating
 *   - Marketing copy generation
 *   - Vertical-aware Pax personalization
 *
 * Maturity tiers:
 *   core          — production-ready, full workflow templates, dedicated
 *                   integrations, primary marketing surface.
 *   beta          — schema + onboarding path defined, partial workflow, no
 *                   dedicated marketing surface. Customers can opt in but
 *                   see "Beta" badges throughout.
 *   registry_only — BUILT and REGISTERED, but outside the public promise
 *                   (founder decision FD1, 2026-11-12). Not offered to new
 *                   signups and not sold to strangers; every existing book
 *                   of this type keeps working — surfaces, templates,
 *                   spotlight modules and data all stay exactly as they
 *                   were. Nothing is deleted. Publicly it projects to the
 *                   landing's one "not sold" tier (registryPublicTier).
 *   roadmap       — declared in the registry for waitlist + research, but
 *                   UI affordances are intentionally suppressed.
 *
 * 2026-11-12 — FD1 (launch scope & registry; recorded in
 * docs/company/founder-decisions-2026-11-12-launch-scope.md). The public
 * promise was 2 core + 3 beta; the other TEN are registry_only, Fix-and-Flip
 * and Subdivider explicitly among them.
 * 2026-11-18 — Wholesale LIFTED beta → core: its scoped revenue-loop journey
 * walk passed green end-to-end on staging (see the residential_wholesaler
 * entry below), so the promise is now 3 core + 2 beta.
 * 2026-11-19 — Tax lien / deed LIFTED beta → core: its journey walk passed
 * on staging and the founder counted it proven the same day (see the
 * tax_lien_deed entry below), so the promise is now 4 core + 1 beta.
 * 2026-11-21 — Land flipper LIFTED beta → core: its journey walk passed on
 * staging and the founder decided the lift the same day (see the
 * land_flipper entry below), so the promise is now 5 core + 0 beta — all
 * five public verticals hold core.
 * This is a PRESENTATION re-cut of the
 * 15 values below, not a deletion: `isProductionReady` (core|beta) is what
 * gates new-signup selectability, so registry_only types stop being offered
 * while `getBusinessType()` still resolves them for every existing org. The
 * exact 15-row presentation is pinned in tests/unit/fd1LaunchScope.test.ts.
 *
 * 2026-07-29 — founder ruling #11 activation program in progress
 * (docs/company/founder-decisions-2026-07-28.md: build ALL registered
 * verticals fully and activate all). Maturity flips happen wave by wave
 * and ONLY when the build genuinely passes the honesty bar — a vertical
 * that cannot honestly reach the bar stays gated with its gap stated
 * rather than activated on hope. This file also received a truth pass
 * the same date: every workflowTemplateId now names a template that
 * actually exists in server/services/workflow-engine.ts (the earlier
 * "land_..." and "note_..." ids never existed there), and
 * spotlightModules name real routed surfaces / sidebar-module children.
 */

export const BUSINESS_TYPE_IDS = [
  "land_flipper",
  "note_investor",
  "hybrid",
  "residential_wholesaler",
  "fix_and_flip",
  "buy_and_hold",
  "short_term_rental",
  "commercial",
  "creative_finance",
  "developer",
  "subdivider",
  "tax_lien_deed",
  "multifamily",
  "mobile_home",
  "agent_investor",
] as const;

export type BusinessTypeId = (typeof BUSINESS_TYPE_IDS)[number];
export type VerticalMaturity = "core" | "beta" | "registry_only" | "roadmap";

/**
 * The tiers a PUBLIC surface can show. `registry_only` is not one of them:
 * a stranger is told "not sold", which is the landing's roadmap tier. This
 * is the one registry→public mapping; publicClaims.ts and the evidence
 * ladder both read it rather than restating it.
 */
export type PublicMaturity = Exclude<VerticalMaturity, "registry_only">;

export function registryPublicTier(maturity: VerticalMaturity): PublicMaturity {
  return maturity === "registry_only" ? "roadmap" : maturity;
}

export interface BusinessTypeMeta {
  id: BusinessTypeId;
  label: string;
  maturity: VerticalMaturity;
  // Workflow template ids that ship with this vertical (only meaningful
  // for core + beta).
  workflowTemplateIds: string[];
  // Sidebar modules to highlight for this vertical. Empty array = all.
  spotlightModules: string[];
  // REMOVED 2026-08-18 (deletion ledger): `shortDescription` and
  // `integrations`. Both had ZERO readers repo-wide, and `integrations`
  // carried a comment naming two consumers that never existed — it claimed
  // "/api/trust/sub-processors filtering + onboarding nudges" while
  // sub-processors never filtered by it and onboarding has no such nudge. It
  // was also a partially-populated duplicate of the provider registry
  // (short_term_rental was `[]`), so anything that HAD read it would have got
  // a wrong answer, not merely a stale one.
  //
  // `shortDescription`'s copy survives in a better-owned place: every one of
  // the fifteen verticals carries a richer `description` in onboarding-v2's
  // CORE_CHOICES / SECONDARY_CHOICES, and unlike this field, that one renders.
  //
  // MIGRATED FROM `integrations`, because it is the one thing in it that
  // mattered: NO WHOLESALER SURFACE MAY USE STRIPE. Earnest money and
  // assignment funds must never transit AcreOS's own account (money-custody
  // hard stop, founder ruling 2026-07-29). That is enforced where money
  // actually moves — moneyCustodyHardStop.test.ts scans the corpus for a
  // platform-take Stripe parameter outside the guard that forbids it — not by
  // an array in this file that nothing read.
}

export const BUSINESS_TYPES: Record<BusinessTypeId, BusinessTypeMeta> = {
  land_flipper: {
    id: "land_flipper",
    label: "Land flipper",
    // FD1 (2026-11-12): beta — the one remaining beta type in the public
    // promise (residential_wholesaler lifted to core 2026-11-18 and
    // tax_lien_deed on 2026-11-19), per the
    // 2026-11-12 decision records. Core is earned per vertical by full
    // journey proof; Land's journey was not yet proven, so it did not hold
    // core in the launch-day snapshot. (S1 originally recorded core here
    // from an unratified Land↔Buy-and-Hold swap; corrected 2026-11-16 by
    // founder ruling.)
    //
    // LIFTED TO CORE 2026-11-21 — core earned under the founder rule of
    // 2026-11-16 (core is earned per vertical by full journey proof). The
    // Land journey walk passed on staging (walk record:
    // journey-walk-land-2026-11): legs 1–9 walked green end to end, the
    // Leg 9 seller-financed payment cycle proven in-machine (note 61:
    // $687.10/mo, split exact, all checks pass), and the L-P2
    // mailed-letter success leg passed TWICE in Lob test mode — org 125
    // (ltr_3d046e1ee01aafa2, 2026-11-20) and org 129
    // (ltr_1205578b59dc9a6a, 2026-11-21) — provider receipts recorded,
    // zero real mail. The founder decided the lift on 2026-11-21. Land is
    // the fifth of the five public verticals to earn core (Notes,
    // Buy-and-Hold, Wholesale and Tax before it); no beta remains.
    // HONEST SCOPE: unlike Notes and Tax at their lifts, Land's CODE
    // evidence already reaches `decided` (the blind-offer commit records
    // gradeable land decisions), so this claim needs no
    // FD1_CORE_ON_SURFACED_EVIDENCE entry and the readiness ratchet is
    // unchanged. Standing residual, not a blocker: R-11 — Lob's US Mail
    // Strictness was set to Relaxed to arm test-mode sending and must be
    // restored to Normal before the first live production mailing.
    maturity: "core",
    // 2026-07-29 truth pass: the previously declared land_* ids never
    // existed in workflow-engine.ts. These are the real shipped templates
    // for the land flow (lead intake, seller-financed dunning, deal close).
    // tpl_parcel_owner_changed_followup rides the ONLY live-emitted trigger
    // (parcelDeltaDetector) — added wave V3 with the other real-event templates.
    workflowTemplateIds: [
      "tpl_new_lead_received",
      "tpl_payment_missed_dunning",
      "tpl_deal_closed",
      "tpl_parcel_owner_changed_followup",
    ],
    // "field-scout" removed 2026-07-29: FieldScoutPage is imported but no
    // route registers it — the registry must not name unreachable surfaces.
    spotlightModules: ["parcels", "leads", "deals", "letters"],
  },
  note_investor: {
    id: "note_investor",
    label: "Note investor",
    maturity: "core",
    // 2026-07-29 truth pass: the previously declared note_* ids never
    // existed in workflow-engine.ts. Real shipped note templates: missed
    // payment dunning, payment-received receipt, and post-close note setup.
    //
    // 2026-12 audit NI-2: tpl_delinquency_escalation was REMOVED from this
    // advertised list. Its trigger (note.delinquent_60d) has NO emitter
    // anywhere in the codebase — the delinquency detectors emit
    // payment.missed / note.delinquency_changed, never a 60-day event — so
    // the advertised automation could never fire. The template object stays
    // in workflow-engine.ts (pinned by PRE_EXISTING_IDS, still installable)
    // but it is no longer advertised as part of the core note pack. If a
    // note.delinquent_60d emitter is ever built, it returns to this list in
    // the same change.
    workflowTemplateIds: [
      "tpl_payment_missed_dunning",
      "tpl_note_payment_received_receipt",
      "tpl_note_setup",
    ],
    spotlightModules: ["notes", "borrowers", "money", "letters"],
  },
  hybrid: {
    id: "hybrid",
    label: "Land + notes (hybrid)",
    // FD1 (2026-11-12): registry_only. Both halves stay in the public promise
    // as their own types; the combined workspace is kept for existing books.
    maturity: "registry_only",
    // 2026-07-29 truth pass: real template ids (see land_flipper /
    // note_investor entries) — one from each book, plus the live-emitted
    // parcel owner-change follow-up (wave V3).
    workflowTemplateIds: [
      "tpl_new_lead_received",
      "tpl_payment_missed_dunning",
      "tpl_parcel_owner_changed_followup",
    ],
    spotlightModules: ["parcels", "notes", "deals", "money"],
  },
  fix_and_flip: {
    id: "fix_and_flip",
    label: "Fix-and-flip",
    // Founder decision 2026-07-11 (roadmap Founder decision #4): demoted
    // beta → roadmap (waitlist) until a RESIDENTIAL comps/data source
    // exists — the investorType fork maps fix_and_flip to the LAND data
    // plane, so flip customers were getting land comps/AVM/due-diligence
    // under house labels. The 70%-rule underwriting math stays available;
    // existing fix_and_flip orgs keep their surfaces.
    //
    // 2026-07-29 (founder ruling #11, wave V3): roadmap → beta. The
    // demotion's root cause is FIXED — not by a residential data PLANE
    // (that hard-stop stands: no bulk ingest, no dedicated vendors), but by
    // routing residential verticals' comps/valuation through the EXISTING
    // provider registry's ATTOM provider (pay-per-call: comps 20¢ /
    // valuation 10¢, BYOK channel "attom") via the residentialComps seam:
    //   - RESIDENTIAL_BUSINESS_TYPES (shared/models/persona-mapping.ts) is
    //     the explicit data-plane fork — no longer inferred from the
    //     investorType="land" collapse;
    //   - server/services/residentialComps.ts restricts registry candidates
    //     to residential-capable providers (allowProviders ["attom"]) so a
    //     house subject can never silently get Regrid LAND comps;
    //   - both chokepoints fork: comps.ts getComparableProperties (behind
    //     every comps consumer) and acreOSValuation.generateValuation
    //     (behind /api/avm/*), with land $/acre math disabled on house
    //     comps and attom_avm labeled honestly in history/pin-tap;
    //   - honest degradation: no ATTOM key (platform or BYOK) → an explicit
    //     unavailable state naming the fix path, never land-as-house data
    //     (pinned by residentialComps / residentialNoLandFallback /
    //     residentialConsumerFork tests).
    //
    // 2026-08 (audit Wave 1, beta→core): the renovate half of the loop is now
    // LIVE, not just declared — rehab.milestone + rehab.punch_list_complete are
    // emitted from the rehab status machine (server/services/rehabEvents.ts,
    // registered in shared/workflow-live-triggers.ts, pinned by
    // tests/unit/rehabEvents.test.ts + workflowActionHonesty). The two flip
    // milestone templates were corrected to bind only real rehab fields and
    // prompt the operator to pull comps rather than interpolate an invented
    // comp number. With the ATTOM data seam already wired, the loop now fires
    // end-to-end — so this passes the honesty bar for core.
    //
    // FD1 (2026-11-12): registry_only, NAMED EXPLICITLY. The build above is
    // untouched and still measures `decided`; what changes is the launch
    // promise — flip is not offered to new signups or sold to strangers.
    // Existing fix_and_flip orgs keep every surface.
    maturity: "registry_only",
    // 2026-07-29 truth pass: all three flip templates ship in
    // workflow-engine.ts; the Flip sidebar module (businessTypeOnly
    // fix_and_flip) surfaces /rehabs + /contractors, which existing
    // fix_and_flip orgs keep per the 2026-07-11 decision above.
    workflowTemplateIds: [
      "tpl_fix_flip_rehab_kickoff",
      "tpl_flip_milestone_demo_complete",
      "tpl_flip_listing_ready",
    ],
    spotlightModules: ["rehabs", "contractors", "properties", "deals"],
    // ATTOM is the vertical-defining data integration (residential comps +
    // valuation, pay-per-call via the residentialComps seam / provider
    // registry) — named here honestly, not just Stripe (audit Wave 1).
  },
  residential_wholesaler: {
    id: "residential_wholesaler",
    label: "Residential wholesaler",
    // 2026-08 audit Wave 1: beta → core. Three of the four wholesaler templates
    // are now LIVE — deal.contract_signed + deal.assignment_pending fire from the
    // deal/assignment write-paths (wholesaleEvents.ts) and buyer.match_created
    // fires from the AI matcher's fresh-insert branch (buyerEvents.ts); all three
    // are registered in shared/workflow-live-triggers.ts and pinned by
    // workflowActionHonesty. The vertical passes the honesty bar for core.
    //
    // FD1 (2026-11-12): beta — one of the three beta types in the public
    // promise (with land_flipper and tax_lien_deed). Its journey-proof hold
    // (founder-decisions-2026-11-05-wholesale.md) waited for the journey walk.
    //
    // LIFTED TO CORE 2026-11-18 — core earned under the founder rule of
    // 2026-11-16 (core is earned per vertical by full journey proof). The
    // scoped Wholesale revenue-loop walk passed GREEN end-to-end on staging
    // across the first walk, the post-fix re-walk, and the send-half run
    // (walk record: journey-walk-wholesale-2026-11): buyer profile created
    // through a customer-facing path with its buy box stored, buyer match
    // fired, blast sent on the org's own verified sending identity,
    // contract assigned with assignmentFeeCents recorded, and the fee
    // surfaced in Finance and on the wholesaler dashboard. Wholesale is the
    // second of the five public verticals to earn core (Notes was first).
    // HONEST SCOPE: the walk proved the scoped revenue loop only — legs
    // outside it (the buy-box surface, the underwriting decision,
    // contract-chain compliance in both directions, the org's own e-sign
    // rail, outcome grading, bundle evidence) were not walked and are not
    // claimed by this lift.
    maturity: "core",
    // 2026-07-29 truth pass: the wholesaler build was real but undeclared
    // here. Wholesale sidebar module (businessTypeOnly
    // residential_wholesaler): buyer blasts, /buyer-analytics,
    // /earnest-money, /double-close, /wholesaler-state-rules.
    //
    // 2026-08 audit Wave 1: tpl_wholesaler_occupied_cash_for_keys was REMOVED
    // from this advertised list. Its event (deal.occupied) has ZERO schema
    // backing — no occupancy/occupant/cash-for-keys column or table exists on the
    // deal/property path, so it cannot be made honest. The template object stays
    // in workflow-engine.ts (pinned by PRE_EXISTING_IDS, still installable) but
    // honestly badged "not live" — it is no longer advertised as part of the core
    // wholesaler pack. The remaining three are the live ones.
    workflowTemplateIds: [
      "tpl_wholesaler_contract_signed_buyer_broadcast",
      "tpl_wholesaler_assignment_pending",
      "tpl_buyer_match_found",
    ],
    spotlightModules: [
      "leads",
      "deals",
      "campaigns",
      "buyer-analytics",
      "earnest-money",
      "double-close",
      "wholesaler-state-rules",
    ],
    // 2026-08 audit Wave 1: corrected ["stripe"] → []. No wholesaler surface uses
    // Stripe — earnest-money and double-close are pure record tables, and the
    // money-custody hard-stop (founder ruling 2026-07-29) FORBIDS customer EMD /
    // assignment funds transiting AcreOS's own account, so there is no platform
    // payment rail here to name. Subscription payments TO AcreOS are billing, not
    // a vertical integration.
  },
  buy_and_hold: {
    id: "buy_and_hold",
    label: "Buy-and-hold rentals",
    // 2026-07-29 (founder ruling #11, wave V1): roadmap → beta. The build
    // justifies it — verified against the tree, not hope:
    //   - 12 tables in shared/schema/rental.ts (tenants, tenant_screenings
    //     + fcra_attestations (FCRA), rental_leases + lease_tenants +
    //     lease_addendums, rent_charges, rent_payments, late_fee_rules,
    //     maintenance_tickets, move_inspections, security_deposits);
    //   - 4 registered route modules (routes-rentals, routes-rent-ledger,
    //     routes-rent-roll-import, routes-maintenance-tickets — routes.ts);
    //   - routed pages /rent-roll /tenants /leases /maintenance
    //     (App.tsx) behind the dedicated "Rentals"
    //     sidebar module (layout-sidebar id "landlord", businessTypeOnly
    //     buy_and_hold).
    // Rent operations do NOT touch the residential-comps data plane, so
    // the "no residential comps before its revenue trigger" hard-stop is
    // unaffected (fix_and_flip stays roadmap for exactly that reason).
    // 2026-08 audit Wave 1: beta → core. All four landlord templates are now
    // LIVE — rent.received fires on the rent-ledger payment POST seam,
    // maintenance.request_received on the maintenance-ticket POST seam, and the
    // two lease events (renewal countdown + expiring) from the new daily
    // leaseExpiryDetector job (server/services/rentalEvents.ts → emitRentalEvent).
    // The templates were de-fabricated in the same change — the market/suggested
    // rent placeholders were dropped rather than touch the residential-comps data
    // plane (that hard-stop is upheld: the templates now PROMPT the operator to
    // pull market rent on their own surface). The vertical passes the honesty bar
    // for core.
    //
    // FD1 (2026-11-12): core — one of the two full-strength types in the
    // public promise (with note_investor), per the 2026-11-12 decision
    // records. This is the journey-proven vertical: its beta demotion was
    // lifted 2026-11-05/07 after the staging journey proof, and its decision
    // desk measures `decided` — core here is earned by that proof, not
    // asserted. (S1 originally recorded beta from an unratified
    // Land↔Buy-and-Hold swap; corrected 2026-11-16 by founder ruling.)
    maturity: "core",
    // All four exist in workflow-engine.ts (landlord moments + lease expiry) and
    // are now wired live (see rentalEvents.ts + leaseExpiryDetector.ts).
    workflowTemplateIds: [
      "tpl_landlord_lease_renewal_countdown",
      "tpl_landlord_maintenance_request_triage",
      "tpl_landlord_rent_received_receipt",
      "tpl_lease_expiring",
    ],
    spotlightModules: ["rent-roll", "tenants", "leases", "maintenance"],
    // Honest, and UNCHANGED by the beta→core flip: no dedicated integration is
    // wired yet — the rent ledger is manual-entry (Stripe ACH explicitly out of
    // scope per routes-rent-ledger.ts) and no screening-bureau provider exists in
    // the provider registry. The rent-receipt / renewal / acknowledgment emails
    // ride the org's OWN connected identity (the BYO counterparty email lane),
    // not a provider-registry integration, so there is nothing to declare here.
  },
  short_term_rental: {
    id: "short_term_rental",
    label: "Short-term rentals",
    // 2026-08 (Wave 5 / Wave B, beta → CORE): the three capabilities the beta
    // registry reserved for core now ship, each a pure tested engine that refuses
    // rather than fabricate:
    //   - per-stay P&L (shared/rental/stayPnl.ts): gross − channel/cleaning/tax
    //     fees − the stay's allocated OPERATING property_expenses (noi.ts's
    //     isOperating rule); a line whose input is unknown is omitted, never a
    //     guessed fee, and the opex line is null when the property has no measured
    //     operating expenses.
    //   - turnover/cleaning scheduling (reuses maintenance_tickets, category
    //     'cleaning'): a turnover task per recorded checkout, idempotent — a
    //     deterministic function of checkout dates, no external data.
    //   - operator-set nightly pricing — DELETED 2026-11-06 (W2-STR). Its
    //     variance compared rate × nights with the GROSS booking, which carries
    //     the pass-through cleaning fee and taxes, so a stay booked at the
    //     operator's own rate read as booked above it; ADR is the achieved rate.
    // Plus Wave A's reservations ledger, occupancy/ADR/RevPAR, and the live
    // reservation.checkout emitter/template. Behind the existing Rentals doors,
    // record-only money, integrations []. Core does NOT claim OTA channel-manager
    // sync (external vendor) or market/dynamic nightly pricing (residential-comps
    // hard-stop + no nightly-rate vendor). 2026-08 founder promote decision (Wave 5).
    //
    // REACHABLE TODAY (W2-STR, 2026-11-06): the Bookings tab on /leases records
    // a stay by hand, lists stays, computes occupancy/ADR/RevPAR, changes a
    // stay's status (checked out fires reservation.checkout) and shows the
    // per-stay P&L. The channel-CSV importer and turnover generation have routes
    // but no screen yet (held for a product decision). Measured readiness is
    // `surfaced` (no scenario/decision loop) and the PUBLIC claim is demoted to
    // beta (publicClaims.ts, OD-5); whether to relabel `maturity` here is the
    // founder's call, not a code change.
    //
    // FD1 (2026-11-12): the founder's call — registry_only. Outside the public
    // promise; existing STR books keep the Bookings tab and everything above.
    maturity: "registry_only",
    // The landlord templates that apply to nightly stays (maintenance triage,
    // rent-received receipt) plus the genuinely-STR turnover-cleaning template,
    // which fires live on the reservation.checkout emitter (workflowActionHonesty
    // derives the live set from real emitter call sites). Lease-renewal /
    // lease-expiring stay EXCLUDED — nightly bookings have no 60-day renewal.
    workflowTemplateIds: [
      "tpl_landlord_maintenance_request_triage",
      "tpl_landlord_rent_received_receipt",
      "tpl_str_turnover_cleaning",
    ],
    // The real Rentals surfaces this businessType reaches (V1 gate; same
    // children as buy_and_hold in layout-sidebar.tsx).
    spotlightModules: ["rent-roll", "tenants", "leases", "maintenance"],
  },
  commercial: {
    id: "commercial",
    label: "Commercial real estate",
    // 2026-08 (Wave 4, beta → CORE): the base-rent term-lease beta (real term
    // leases, base-rent charges/payments, maintenance dispatch, deposits, entity/
    // company tenants, and the residential-statute late-fee fabrication gated out)
    // was extended with the commercial-specific capability that was its
    // roadmap-for-core — each built as a pure, behaviourally-tested engine that
    // computes from the operator's OWN recorded data and REFUSES rather than
    // fabricate:
    //   - CAM / NNN reconciliation — cam_expense_pools + cam_reconciliations, the
    //     true-up computed from recoverable OPERATING property_expenses × the
    //     lease pro-rata (shared/rental/camReconciliation.ts + the generate
    //     endpoint), refusing when the pro-rata share cannot be derived and
    //     disclosing thin coverage rather than presenting a partial year as settled.
    //   - percentage rent — the retail overage from REPORTED gross sales vs the
    //     breakpoint (shared/rental/percentageRent.ts), refusing without a sales
    //     report rather than assuming sales.
    //   - escalation schedules — lease_rent_schedule steps (fixed / fixed %, CPI
    //     with a collar) billed by the rent-charge generator
    //     (shared/rental/rentEscalation.ts), backward-compatible: a lease with no
    //     steps bills flat rent unchanged, so the residential rent roll is untouched.
    //   - per-square-foot metrics — base rent and occupancy cost $/sqft/yr
    //     (shared/rental/perSqft.ts), null when the rentable area is unknown.
    //   - commercial late fees — CONTRACTUAL, computed from the lease's own terms
    //     (shared/rental/commercialLateFee.ts), symmetric to the residential
    //     statutory gate (each refuses the other's domain).
    //   - commercial-correct NOI — an unmeasured commercial property yields NO
    //     assumed op-ex (the residential 40% ratio is meaningless under NNN/gross),
    //     so NOI/cap rate fall away rather than being fabricated
    //     (shared/rental/noi.ts decideOperatingExpense).
    // Residential-statute late fees remain N/A for commercial by design (a
    // commercial late fee is contractual). All of it lives behind the existing
    // Rentals doors — no new nav, no money movement (compute/record/propose only,
    // never a posted charge on AcreOS's account). 2026-08 founder promote decision (Wave 4).
    // REACHABILITY (W2-COMMERCIAL, 2026-11-06): none of the above had a screen
    // until the Leases → Commercial tab (commercial-panel.tsx), which now reaches
    // commercial terms, $/sqft, escalation steps and CAM pools + reconciliation.
    // Percentage rent (sales reports) and the contractual late-fee proposal STILL
    // have no screen — held for a product decision, see the W2 report.
    //
    // FD1 (2026-11-12): registry_only. Outside the public promise; existing
    // commercial books keep the Leases → Commercial tab and every engine above.
    maturity: "registry_only",
    // Landlord templates whose mechanics genuinely apply to commercial
    // base-rent operations: maintenance triage, rent-received receipt, and
    // the plain lease-expiring renewal task. tpl_landlord_lease_renewal_
    // countdown is deliberately EXCLUDED — its rent-review math cites
    // AVM/comps market rent, and no commercial rent-comps source exists.
    workflowTemplateIds: [
      "tpl_landlord_maintenance_request_triage",
      "tpl_landlord_rent_received_receipt",
      "tpl_lease_expiring",
    ],
    // The real surfaces a commercial org reaches today: the Rentals module
    // children (V3 gate) plus the deal pipeline and property inventory.
    spotlightModules: [
      "rent-roll",
      "tenants",
      "leases",
      "maintenance",
      "commercial/underwrite",
      "deals",
      "properties",
    ],
    // Honest: like buy_and_hold, the rent ledger is manual-entry — no
    // dedicated commercial integration is wired.
  },
  creative_finance: {
    id: "creative_finance",
    label: "Creative finance",
    // 2026-07-29 (founder ruling #11, wave V2): roadmap → beta. V1 demoted
    // this honestly (zero dedicated surface); V2 assembled the surface from
    // the seller-finance rails that already shipped — verified against the
    // tree, not hope:
    //   - dedicated "Creative finance" sidebar module (layout-sidebar id
    //     "creative-finance", businessTypeOnly creative_finance): /deals
    //     pipeline, /finance carried-note book, /dodd-frank checker,
    //     /regulatory-intel state rules — all routed in App.tsx and none
    //     nav-hidden for this profile;
    //   - the Close & Carry deal→note bridge: CarryNoteDialog on /deals/:id
    //     → POST /api/notes/from-deal/:dealId (mapDealToNoteFields in
    //     server/routes-notes.ts, pinned by tests/unit/carryNoteFromDeal
    //     .test.ts) — a closed seller-finance deal becomes a serviced note
    //     with no re-keying, landing "pending" behind the Reg-Z chokepoint;
    //   - origination compliance: the Dodd-Frank checker page (/dodd-frank →
    //     /api/dodd-frank/check), the ATR/Reg-Z §1026.43 activation gate
    //     (AtrGate in the /finance note drawer), the RMLO advisor
    //     (shared/regulatory/rmloAdvisor.ts), and amortization schedules on
    //     every serviced note;
    //   - /today "Creative-finance surfaces" cluster (today-vertical-
    //     surfaces.ts) for the morning loop;
    //   - onboarding CREATIVE_FINANCE_TEMPLATES (subject-to + lease-option
    //     campaigns, tags, owner-carry note settings) + a seeded subject-to
    //     lead/deal + note-shaped sample fixtures (server/services/
    //     onboarding.ts).
    // Known gap, stated: the Mortgage Notes module itself stays nav-hidden
    // for this vertical (creative_finance derives orgInvestorType "land";
    // byOrgInvestorType.land hides /notes) — the carried book is reached via
    // the Finance door instead. The seller-finance workflow runs on deal/
    // note rails and does NOT touch the residential-comps data plane, so the
    // "no residential comps before its revenue trigger" hard-stop is
    // unaffected (fix_and_flip stays roadmap for exactly that reason).
    // 2026-08 audit Wave 1: beta → core. The balloon lane is now LIVE —
    // note.balloon_approaching is emitted from the daily notePaymentDueDetector
    // scan (server/services/noteEvents.ts → emitNoteEvent; the balloon scan
    // folded into runNotePaymentDueScan, no new job), deduped per (note,
    // maturityDate) on the mesh ledger, and its two templates were de-fabricated
    // in the same change (the invented {{balloonAmount}} → the honest,
    // approximate {{outstandingBalance}} = notes.currentBalance; the exact
    // balloon lives in the amortization schedule, never claimed). This was
    // creative_finance's ONLY genuinely-dead template lane — the deal→note bridge
    // (tpl_deal_closed / tpl_note_setup) and payment.missed dunning already fire —
    // (Correction 2026-12-22: tpl_note_setup did NOT fire. It waited for a
    // `closed_won` stage and an `owner_finance` type that do not exist. It now
    // fires on a closed sale whose analysis carries a rate; the condition is
    // checked by tests/unit/workflowTemplateConditionsCanOccur.test.ts.)
    // so the vertical now passes the honesty bar for core. rentalEvents.ts +
    // noteEvents.ts + workflowActionHonesty pin the live-trigger relationship.
    //
    // FD1 (2026-11-12): registry_only. Outside the public promise; the
    // seller-finance rails stay live for existing books.
    maturity: "registry_only",
    // All four exist in workflow-engine.ts: deal close (with the
    // seller-financed note-setup task), owner-finance note setup, missed-
    // payment dunning, and the balloon 90-day countdown (balloons being a
    // hallmark of wrap/owner-carry paper).
    workflowTemplateIds: [
      "tpl_deal_closed",
      "tpl_note_setup",
      "tpl_payment_missed_dunning",
      "tpl_balloon_approaching",
    ],
    spotlightModules: ["deals", "finance", "dodd-frank", "regulatory-intel", "creative-finance/terms"],
    // Serviced notes ride the same Stripe rails as the note vertical
    // (payment links / Stripe Connect in the /finance note drawer).
  },
  developer: {
    id: "developer",
    label: "Developer / entitlements",
    // 2026-08 (Wave 5, beta → CORE): developer IS the subdivider entitlement
    // workspace (persona-mapping collapses developer → subdivider; the
    // Subdivision module gates businessTypeOnly ["subdivider","developer"]), and
    // subdivider is already core. Developer earns the same bar the Wave 3/4 way —
    // the three economics that make the vertical real are now PURE, behaviourally-
    // tested engines that refuse rather than fabricate, plus a unifying project
    // pro-forma (the subdivider's T-12 analogue):
    //   - lot pricing (shared/subdivision/lotPricing.ts) — a premium grid over a
    //     base derived from the parent's OWN AVM/acre or an operator fixed rate,
    //     never residential comps; refuses when the base can't be derived.
    //   - basis allocation (shared/subdivision/basisAllocation.ts) — the parent's
    //     purchase-price basis allocated across lots (acreage/frontage/appraisal/
    //     override), cent-conserving, refusing on no basis / zero denominator /
    //     override shares ≠ 1.0.
    //   - carry cost (shared/subdivision/carryCost.ts) — p50/p90 holding/debt/
    //     opportunity carry over the county lead-time, null when no timeline.
    //   - project pro-forma (shared/subdivision/proForma.ts, GET
    //     /api/parcels/:id/pro-forma behind the Subdivision tab) — projected
    //     proceeds/COGS/carry/net margin, REFUSING PER LINE on missing inputs.
    // The three subdivision templates already fire live (zero emitter work). Core
    // does NOT claim draw DISBURSEMENT (money-custody — any draw ledger is
    // record-only) or ground-up construction management (correctly de-scoped in
    // Wave 2, never re-asserted). No comps, no vendor, no new nav, no money
    // movement. 2026-08 founder promote decision (Wave 5).
    //
    // FD1 (2026-11-12): registry_only, with subdivider (it collapses to the
    // same surface). Outside the public promise; existing books unchanged.
    maturity: "registry_only",
    // The three subdivision templates, adopted verbatim from subdivider — the
    // same LIVE emitters serve both (developer collapses to the subdivider
    // persona/surface, so no re-wiring is required).
    workflowTemplateIds: [
      "tpl_subdivision_plat_submitted",
      "tpl_subdivision_vendor_milestone",
      "tpl_subdivision_phase_recorded",
    ],
    // 2026-07-29 truth pass: developer signups DO get a real surface —
    // the Subdivision sidebar module gates businessTypeOnly
    // ["subdivider", "developer"] (persona-mapping collapses developer →
    // subdivider), so the lots/permits/plats model applies to them too.
    spotlightModules: ["permits", "county-timelines", "lot-pricing", "ccr-templates"],
  },
  subdivider: {
    id: "subdivider",
    label: "Subdivider",
    // FD1 (2026-11-12): registry_only, NAMED EXPLICITLY. It still measures
    // `decided` (lot-pricing lock + the Leg 4 decision desk); the launch
    // promise simply does not include it. Existing subdivider orgs keep the
    // Subdivision module and every route below.
    maturity: "registry_only",
    // 2026-07-29 truth pass: all three subdivision templates exist in
    // workflow-engine.ts. "subdivision-editor" was a dangling name — there
    // is no such route; subdivision editing lives on the parcel-detail
    // Subdivision tab, and the Subdivision sidebar module surfaces
    // /permits, /county-timelines, /lot-pricing, /ccr-templates.
    // 2026-08 audit Wave 1: beta → core. All THREE subdivision templates now
    // have LIVE emitters on genuine operator transitions — subdivisionEvents.ts
    // → emitSubdivisionEvent fires subdivision.vendor_milestone when a permit
    // gate reaches "approved" (routes-permit-tracker PATCH), plat.submitted when
    // a plan reaches "county_submitted", and subdivision.phase_recorded when a
    // plan reaches "recorded" (routes-subdivision-plans PATCH). The two
    // fabricated placeholders were corrected in the same change
    // ({{nextCountyCheckinDays}} dropped, {{phaseNumber}} → {{planName}}).
    // Registered in shared/workflow-live-triggers.ts; workflowActionHonesty pins
    // the call-site ↔ list relationship. Passes the honesty bar for core.
    workflowTemplateIds: [
      "tpl_subdivision_plat_submitted",
      "tpl_subdivision_vendor_milestone",
      "tpl_subdivision_phase_recorded",
    ],
    spotlightModules: ["parcels", "permits", "county-timelines", "lot-pricing", "ccr-templates"],
  },
  tax_lien_deed: {
    id: "tax_lien_deed",
    label: "Tax lien / deed",
    // FD1 (2026-11-12): beta — one of the beta types in the public
    // promise (two since residential_wholesaler's 2026-11-18 lift to core).
    // Its evidence reaches `surfaced` (four live cert emitters, no
    // decision desk yet), which is exactly what beta requires.
    //
    // LIFTED TO CORE 2026-11-19 — core earned under the founder rule of
    // 2026-11-16 (core is earned per vertical by full journey proof). The
    // Tax journey walk passed on staging (walk record:
    // journey-walk-tax-2026-11): the T-P2 three-case walk passed, and the
    // N3 redemption-notice send leg — blocked in the first walk by
    // T-DEF-1, an environment defect (staging's shared Lob TEST key
    // returns undeliverable verdicts for every address) — passed its
    // 2026-11-19 re-walk composed with the walk org's own live Lob key:
    // the verified-sender-identity precondition was satisfied FOR REAL
    // (a real deliverability verdict under the live key), the send
    // executed end-to-end, and the receipt records `sentViaRail:true`
    // with the matching provider id. The founder counted Tax proven the
    // same day, with the footnote below on the record. Tax is the fourth
    // of the five public verticals to earn core (Notes, Buy-and-Hold and
    // Wholesale before it); Land was the one beta remaining, until its
    // own lift to core on 2026-11-21.
    // HONEST SCOPE + FOOTNOTE: the N3 send leg ran in simulation mode
    // (the founder's zero-real-mail rule for tests), so the walk proves
    // AcreOS's send machinery end-to-end but does NOT prove Lob accepting
    // a real letters.create — that inch is unprovable without mailing
    // something real. And the CODE evidence still reaches only
    // `surfaced` (no decision desk yet): like note_investor, this core
    // claim stands on the founder's decision, named in the
    // FD1_CORE_ON_SURFACED_EVIDENCE register in
    // tests/unit/verticalReadiness.test.ts, and the gap closes when the
    // tax vertical records a decision.
    maturity: "core",
    // 2026-07-29 truth pass: the tax-delinquent build was real but
    // undeclared here. Tax-delinquent sidebar module (businessTypeOnly
    // tax_lien_deed): /redemption-clock, /auction-worksheet, /state-rules,
    // /quiet-title. All three certificate templates exist in
    // workflow-engine.ts.
    // Wave V3 added the redeemed-payoff packet and the live-emitted
    // parcel tax-status watchlist trigger (parcelDeltaDetector).
    // 2026-08 audit Wave 1: beta → core. All FOUR cert templates now have
    // LIVE emitters wired on genuine state transitions —
    // certificateEvents.ts → emitCertEvent fires cert.acquired on certificate
    // create (routes-tax-certificates POST + the won-bid handoff in
    // routes-tax-researcher), cert.redeemed on a genuine active→redeemed PATCH,
    // and cert.redemption_period_60d / cert.foreclosure_eligible from the
    // nightly redemption-clock job's 60-day and lapsed-deadline branches.
    // Registered in shared/workflow-live-triggers.ts; workflowActionHonesty
    // pins the call-site ↔ list relationship. Passes the honesty bar for core.
    workflowTemplateIds: [
      "tpl_tax_cert_acquired_kickoff",
      "tpl_tax_cert_redemption_approaching",
      "tpl_tax_cert_foreclosure_eligible",
      "tpl_tax_cert_redeemed_payoff",
      "tpl_parcel_tax_delinquent_watchlist",
    ],
    spotlightModules: ["redemption-clock", "auction-worksheet", "state-rules", "quiet-title"],
  },
  multifamily: {
    id: "multifamily",
    label: "Multifamily",
    // 2026-08 (Wave 3, beta → CORE): the two gaps that held multifamily at beta
    // are CLOSED — and closed HONESTLY, measured from records rather than
    // fabricated. Leaving them asserted here would now make this registry the
    // exact kind of lie the honesty gate exists to prevent.
    //
    // What EXISTS today: the full Rentals stack — per-unit liability, 4+ unit
    // late-fee caps, the landlord Today lede + cluster and the real landlord
    // dashboard — plus a first-class unit inventory (`rental_units`,
    // shared/schema/rental.ts): one row per rentable slot with its own kind
    // (unit/pad/suite), bedrooms, bathrooms, square feet, asking rent and status
    // (active/offline/retired), so a unit exists whether or not anyone has ever
    // leased it. There is deliberately no separate buildings table — `properties`
    // IS the building. On top of that stack, Wave 3 closed the three documented
    // core gaps:
    //
    //   * MEASURED operating expenses. `property_expenses` (shared/schema/
    //     rental.ts) is a real Schedule-E-shaped ledger of what the operator
    //     actually spent, and per-building NOI / cap rate are now built from it
    //     (summarizeMeasuredOpEx, server/routes-investor-analytics.ts) — a
    //     MEASURED op-ex, no longer a 40%-of-collected guess. The honesty is in
    //     the labelling: a thin ledger reads as thin (the client marks partial
    //     coverage "(N/12 mo)"), and the flat 40% ratio survives ONLY as the
    //     fallback for a property with no recorded expenses, still disclosed
    //     "(est.)" — an assumption is never shown as a measurement.
    //   * PER-BUILDING occupancy. computeOccupancySnapshot runs per building —
    //     snapshotForProperty returns an `occupancy` block and GET
    //     /api/rent-roll/occupancy a `byProperty` array — so a single half-empty
    //     or all-offline building reports on its own instead of being averaged
    //     into one org-wide ratio (an unmeasurable building says so rather than
    //     reporting a fabricated 100%). The rent-roll importer writes vacant rows
    //     instead of dropping them, and the §92.019 unit count is EXACT where
    //     units are modelled.
    //   * The T-12 UNDERWRITING WORKSPACE. shared/rental/t12.ts + GET
    //     /api/properties/:id/t12 + the T-12 tab on /leases render a twelve-month,
    //     zero-filled income / operating-expense / NOI grid (cash basis) — the
    //     check on a seller's pro-forma. A month with no activity shows $0
    //     visibly, never omitted or inferred; NOI is operating-only, so
    //     mortgage_interest and depreciation stay out of it.
    //
    // What CORE does NOT claim (residual, still-true caveats — do not overstate):
    //   - DSCR still needs the operator's actual debt service, which AcreOS does
    //     not track; it renders "—", never an invented number.
    //   - Market-rent / residential comps for renewal decisions ride the
    //     provider-registry ATTOM seam (pay-per-call / BYOK, honest unkeyed
    //     degradation) — NOT a residential-comps data plane, which stays behind
    //     its revenue trigger (a standing hard-stop, untouched by this wave).
    //
    // All five templates FIRE (the four landlord templates + tpl_multifamily_
    // unit_turn — rent.received, lease renewal/expiry and maintenance all live
    // per shared/workflow-live-triggers.ts, pinned by workflowActionHonesty).
    // Core is the shipped rental stack PLUS the measured expense axis,
    // per-building occupancy, and the T-12 workspace above — the operations a
    // small/mid multifamily operator actually runs, all honest end to end.
    //
    // FD1 (2026-11-12): registry_only. Outside the public promise; the rental
    // stack, measured op-ex axis and T-12 workspace stay for existing books.
    maturity: "registry_only",
    // All four landlord templates genuinely apply — multifamily IS
    // long-term rental operations at unit scale (term leases that renew,
    // a rent ledger, maintenance dispatch). Wave V3 added the dedicated
    // unit-turn checklist on the 60-day renewal countdown.
    workflowTemplateIds: [
      "tpl_landlord_lease_renewal_countdown",
      "tpl_landlord_maintenance_request_triage",
      "tpl_landlord_rent_received_receipt",
      "tpl_lease_expiring",
      "tpl_multifamily_unit_turn",
    ],
    spotlightModules: ["rent-roll", "tenants", "leases", "maintenance", "multifamily/underwrite"],
  },
  mobile_home: {
    id: "mobile_home",
    label: "Mobile home / park",
    // 2026-07-31 (pad inventory): stays roadmap — but for TWO reasons now,
    // not three. What EXISTS today (V1 widened the landlord family): the
    // Rentals stack works for lot leases (a lot lease is a term lease with
    // monthly rent, renewals, deposits, and maintenance — the mechanics the
    // stack models), plus the landlord Today lede + cluster and the real
    // landlord dashboard.
    //
    // PAD INVENTORY — CLOSED. This entry used to record that `rental_units.kind`
    // enumerated 'pad' and the route accepted it, while no write path in the
    // product ever set it — a column that could hold a value was not an
    // inventory anybody had. Three write paths now set it, and each is
    // driven by a real operator action:
    //   - the units surface (Units tab of /leases → UnitsPanel): create, edit,
    //     retire a pad, with the vocabulary — pads/lots, not "units";
    //   - bulk create (POST /api/rentals/properties/:id/units/bulk): "Lot 1"–
    //     "Lot 60" in one action, idempotent against the (org, property, label)
    //     unique index and reporting created-vs-already-there separately;
    //   - the lease form's slot-kind picker and the rent-roll importer's
    //     `unitKind`, which now has a driver instead of being an unwired field.
    // A park's pads are therefore an inventory an operator has, and occupancy
    // over them is computable.
    //
    // 2026-08 (Wave 5, beta → CORE): the LOT-LEASE beta is extended with the
    // two home-side capabilities that were its named core gap — each a pure,
    // behaviourally-tested engine that computes from the operator's OWN recorded
    // data and REFUSES rather than fabricate:
    //   - home-vs-lot rent SPLIT + POH/TOH mix (shared/rental/lotRentSplit.ts):
    //     per-lease lot-vs-home split, park POH/TOH mix, and the conversion-trade
    //     delta from the operator's own recorded rents — refusing per-lease when
    //     the split (or ownership) isn't recorded, never inferring one, and never
    //     reaching for a submarket lot-rent comp.
    //   - utility pass-through billback (shared/rental/utilityBillback.ts):
    //     submeter ((current−prior)×rate, refusing on missing/non-monotonic
    //     reads) and RUBS (a master bill allocated by a recorded basis with a
    //     deterministic rounding remainder, refusing without a bill or basis and
    //     disclosing partial coverage). It writes a FROZEN utility_bills statement
    //     and PROPOSES per-pad lines — it posts no charge and moves no money.
    //   - chattel-title RECORD fields (home_ownership + chattel_* on
    //     rental_units) — record-only; core does NOT claim DMV/VIN VERIFICATION,
    //     a lienholder assertion, or any title signing.
    // All behind the existing Rentals doors — no new nav, no money movement.
    // Core does NOT claim submarket lot-rent comps (residential-comps hard-stop →
    // operator-supplied/dash) or autonomous POH-to-resident financed-sale
    // execution (legal-signing/Reg-Z, routed through the existing chokepoint +
    // counsel). 2026-08 founder promote decision (Wave 5).
    //
    // 2026-11-06 (W2-MHP — REACHABILITY, not maturity): of the three, only the
    // RECORD half has a screen — a pad's "Home & meters" dialog on the Units
    // tab writes home_ownership + chattel_* and records/lists meter reads. The
    // split and billback engines + routes have NO client caller and are stopped
    // for a founder call (the split's rent_component input has no writer; the
    // billback needs read-period and provenance rules before any screen), so
    // the Pax voice no longer offers them. `maturity` is untouched (OD-5).
    //
    // 2026-12-20 (founder ruling, #1043 7888612269 item 1): the billback screen
    // (shipped 2026-12-05) STAYS, and the read-period rule now exists. A submeter
    // billback bills between two reads both dated inside the period
    // (pairPeriodReads in shared/rental/utilityBillback.ts). Provenance beyond
    // the read dates is still open.
    //
    // FD1 (2026-11-12): registry_only. Outside the public promise; existing
    // park books keep the Units tab, pad inventory and the record half above.
    maturity: "registry_only",
    // All four landlord templates genuinely apply to lot-lease operations
    // (lot leases renew, lot rent hits the ledger, park infrastructure
    // needs maintenance dispatch). Wave V3 added the lot-rent receipt on
    // the real rent.received trigger.
    workflowTemplateIds: [
      "tpl_landlord_lease_renewal_countdown",
      "tpl_landlord_maintenance_request_triage",
      "tpl_landlord_rent_received_receipt",
      "tpl_lease_expiring",
      "tpl_mobile_home_lot_rent_receipt",
    ],
    spotlightModules: ["rent-roll", "tenants", "leases", "maintenance"],
  },
  agent_investor: {
    id: "agent_investor",
    label: "Agent-investor",
    // 2026-08 (Wave 2 pass C, founder promote decision): roadmap → BETA on the
    // honest-partial bar. The land base is unchanged and DELIBERATE: the full
    // land_investor surface (persona-mapping.ts maps agent_investor →
    // land_investor on purpose — an agent who invests in land runs the same
    // map → owner → offer sourcing loop), nothing hidden on the businessType
    // axis (sidebar-hidden-routes.ts), and a /today cluster confirming the land
    // default is a choice, not a fallback.
    //
    // What newly EXISTS for beta — the commission-tracking wedge: a real
    // customer-facing commission surface behind the Finance door
    // (/finance/commissions, agent_investor-gated) reading the org's own
    // records + YTD summaries from commissionService, PLUS auto-recording the
    // closing agent's commission on deal close (routes-deals.ts close seam,
    // gated on an explicit saved tier config — honest empty/zero states, never
    // a fabricated commission when nothing is configured).
    //
    // 2026-08 (Wave 5, beta → CORE — founder promote decision): the three
    // roadmap-for-core gaps are now closed.
    //   (1) Measured commission ECONOMICS — the split/cap/fees engine
    //       (shared/commission/split.ts), client-vs-own-book (deals.deal_book,
    //       migration 0226), and the pipeline GCI forecast
    //       (shared/commission/forecast.ts) — all from the operator's OWN saved
    //       config + closed deals, refusing when unconfigured.
    //   (2) MLS / CMA — the founder explicitly LIFTED the "agent_investor is a
    //       land, not-residential persona" ruling, so agent_investor is now
    //       residential-routed (RESIDENTIAL_BUSINESS_TYPES) and its comps +
    //       valuation run through the EXISTING provider-registry ATTOM seam
    //       (server/services/residentialComps.ts), pay-per-call / BYO the org's
    //       ATTOM key. NO residential-comps DATA PLANE is built — the hard-stop
    //       bars only that — and the CMA (GET /api/deals/:id/cma + the deal-detail
    //       CMA panel) surfaces an honest "unavailable" when ATTOM isn't
    //       connected, never a fabricated comp.
    //   (3) Dual-agency — a record-only tracker (no generation, sending, or
    //       e-signature; legal-signing stays founder-only).
    // Behind the existing Finance/Deals doors, no new nav, no money movement.
    //
    // FD1 (2026-11-12): registry_only. Outside the public promise; the
    // commission surface and CMA stay for existing agent-investor books.
    maturity: "registry_only",
    // The generic land-loop templates genuinely apply (lead intake, deal
    // close). Dunning is excluded — it assumes a serviced-note book this
    // operator doesn't necessarily carry.
    workflowTemplateIds: ["tpl_new_lead_received", "tpl_deal_closed"],
    // The real land surfaces this operator uses (all routed; none hidden
    // for its org fingerprint): parcel map, parcel detail, seller-lead CRM,
    // deal pipeline, owner skip tracing.
    spotlightModules: ["maps", "parcels", "leads", "deals", "skip-tracing"],
    // The land data plane this surface runs on (parcel data on /maps and
    // parcel detail) — same providers the land_flipper surface uses.
  },
};

export function getBusinessType(id: string | null | undefined): BusinessTypeMeta | null {
  if (!id) return null;
  return (BUSINESS_TYPES as Record<string, BusinessTypeMeta>)[id] ?? null;
}

/**
 * Selectable for a NEW signup / vertical profile: core|beta only. A
 * `registry_only` type (FD1) is deliberately false here — it is registered
 * and its existing books keep working, but it is not offered — exactly like
 * `roadmap`. Readers that need "does this org's existing type resolve" use
 * `getBusinessType()`, which answers for all fifteen.
 */
export function isProductionReady(id: string | null | undefined): boolean {
  const m = getBusinessType(id)?.maturity;
  return m === "core" || m === "beta";
}

// ── Strategy Packs ──────────────────────────────────────────────────────────

/**
 * A STRATEGY PACK IS A BUSINESS TYPE. There is no second taxonomy.
 *
 * `decision_snapshots.strategy_pack_id` and `scenarios.strategy_pack_id` record
 * "which rules shaped this" (BI91). The obvious mistake would be to invent a
 * pack registry beside this file — the ids would drift, and the product already
 * has exactly one canonical list of investor archetypes, which is the one above.
 * So the pack id is a `BusinessTypeId`, and this alias exists to say that
 * out loud at every call site rather than leaving it to be inferred from a
 * `string`.
 *
 * ── WHY THE FIELD MATTERED AND WAS EMPTY ──────────────────────────────────
 * `PRODUCT.md` recorded that the column existed and "every production caller
 * writes null", and called closing that the highest-leverage architectural work
 * available. The type's own docblock says null means "no pack applied … so 'no
 * pack' is explicit". But all four canonical `recordDecision` call sites are
 * vertical surfaces — the fix-and-flip analyzer, lot pricing, the blind-offer
 * wizard and the offer-letter batch — so null there was not "no pack applied",
 * it was a fact nobody recorded. Losing provenance you hold is the same defect
 * as inventing provenance you do not, pointed the other way.
 *
 * ── VERSION STAYS NULL, DELIBERATELY ──────────────────────────────────────
 * `strategy_pack_version` is still null everywhere and should stay that way
 * until a versioned pack ARTIFACT exists. Writing "1.0" beside a real id would
 * manufacture a version nobody cut, and the snapshot renderer already prints
 * `under <id>@unversioned` for exactly this state — an honest rendering of a
 * pack that is named but not yet versioned.
 */
export type StrategyPackId = BusinessTypeId;

/** True when `id` names a real strategy pack — i.e. a real business type. */
export function isStrategyPackId(id: string | null | undefined): id is StrategyPackId {
  return getBusinessType(id) !== null;
}
