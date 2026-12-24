/**
 * The RangeMeridian Constitution — a machine-readable registry of standing founder
 * decisions and HOW each one is enforced.
 *
 * WHY THIS EXISTS
 * ---------------
 * The ">$500 spends are founder-only" hard stop lived as prose in CLAUDE.md
 * while the code (SPENDING_TIERS) quietly let $500–$50K auto-execute — the two
 * drifted apart and nobody noticed until a deep audit found it. Doctrine kept
 * in prose rots silently. This registry is the single source of truth: every
 * standing decision is listed here with a pointer to the code/test/lint that
 * enforces it, or an honest "prose-only" flag when nothing automated backs it.
 *
 * The ratchet in tests/unit/constitution.test.ts then guarantees:
 *   1. every enforcement pointer resolves to a file that actually exists, and
 *   2. the number of *unenforced hard stops* may only SHRINK, never grow.
 *
 * A hard stop with no automated backstop is a governance debt. This file makes
 * that debt countable so it can be driven to zero — the same "ratchet toward
 * the north star" discipline used for the founder-route and deletion floors.
 *
 * This registry does NOT create or change any decision. Decisions are made by
 * the founder and recorded in CLAUDE.md, the roadmap, or a dated founder
 * decision; this file mirrors them into a checkable form. To CHANGE a decision,
 * change it at its source (only the founder may) — then reflect it here.
 */

/** What kind of standing decision this is. */
export type InvariantCategory =
  // An absolute standing decision — either founder-only forever (pricing,
  // legal signing, >$500 spends, customer-data deletion) or an outright ban
  // (customer money never moves on RangeMeridian's own account). Either way it MUST
  // end up machine-enforced; the ratchet in constitution.test.ts counts the
  // ones that aren't.
  | "hard-stop"
  | "nav-doctrine" // the fixed customer/founder doors
  | "no-fabrication" // never present invented data as real
  | "expansion-gate" // the approved growth ladder (marketplace/API triggers)
  | "data-plane" // gated data planes (residential comps)
  | "rails" // BYO send rails; platform sender for system mail only
  | "ai-surface" // Pax stays ambient, never a separate destination; what it may do on its own and how the customer controls it
  // The governing POSTURE that several hard stops above are instances of.
  // Not itself a ban: it is the rule that decides which role RangeMeridian takes when
  // a new capability is designed, and it carries explicit exceptions.
  | "responsibility-posture";

/** How strongly a decision is backed by automation. */
export type EnforcementKind =
  | "code-invariant" // enforced structurally in code + covered by a test
  | "ratchet-test" // a vitest ratchet fails the build on drift
  | "lint" // a scripts/*.mjs gate in `npm run check`
  | "prose-only"; // recorded, but NO automated backstop — relies on vigilance

export interface Enforcement {
  kind: EnforcementKind;
  /** Repo-relative paths that enforce (or embody) the decision. */
  refs: string[];
  note?: string;
}

export interface ConstitutionInvariant {
  /** Stable kebab-case id — never reused, never renamed. */
  id: string;
  /** Short human title. */
  title: string;
  /** The decision itself, one sentence, in plain language. */
  statement: string;
  category: InvariantCategory;
  /** Where the decision is recorded (its authoritative source). */
  source: string;
  enforcement: Enforcement;
  /**
   * Ids of invariants that are INSTANCES of this one.
   *
   * Only a `responsibility-posture` uses this. A posture is not enforceable by
   * itself — "prefer the customer as principal" has no single chokepoint — but
   * the specific rulings it generated ARE, and a posture whose instances have
   * been deleted or downgraded has quietly stopped meaning anything. Naming
   * them makes that checkable: constitution.test.ts requires every id here to
   * resolve AND to be machine-enforced.
   */
  instances?: readonly string[];
}

export const CONSTITUTION: readonly ConstitutionInvariant[] = [
  // ── Hard stops (founder-only forever) ──────────────────────────────────
  {
    id: "posture.minimum-necessary-responsibility",
    title: "Assume only the responsibility the product actually requires",
    statement:
      "RangeMeridian assumes only the responsibility necessary to provide exceptional property-investment intelligence, orchestration, continuity and governed automation. Where equivalent customer value can be achieved while the CUSTOMER or a SPECIALIST PROVIDER remains the principal, custodian, sender, counterparty or regulated actor, that architecture is preferred. RangeMeridian owns intelligence, canonical context, evidence and provenance, deterministic computation, Decision Memory, policy and orchestration, workflow state, governed automation, receipts and outcome learning. It does not take on custody of customer money, escrow, creditor-of-record status, sender identity where a customer-owned sender is appropriate, contractual counterparty status, licensed professional roles, consumer-reporting roles or regulated professional judgment merely because doing so would be convenient to implement.",
    category: "responsibility-posture",
    source: "Founder direction 2026-08-20 (Minimum Necessary Responsibility)",
    instances: [
      "hard-stop.no-platform-money-custody",
      "hard-stop.legal-signing",
      "hard-stop.spend-over-500",
      "hard-stop.customer-data-deletion",
      "hard-stop.ads-founder-only-rail",
      "rails.byo-not-refront",
      "rails.esign-ceremony-is-external",
      "rails.customer-acts-on-own-accounts",
    ],
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/constitution.test.ts",
        "server/services/atrSafeHarbor.ts",
      ],
      note:
        "A POSTURE, NOT A BAN, and the difference is the whole entry. It has " +
        "explicit exceptions: working architecture is NOT replaced merely to " +
        "satisfy it when the current factual role is already narrow and " +
        "defensible, and it is never an argument for weaker platform security, " +
        "weaker tenant isolation, less truthfulness, or more manual approval " +
        "clicks — standing authority, scoped grants, budgets, expiry and " +
        "revocation are how RangeMeridian stays highly autonomous WITHOUT becoming " +
        "the customer's business principal. RangeMeridian remains fully responsible " +
        "for the integrity, security, truthfulness and lawful operation of the " +
        "platform itself; this posture allocates ROLES, it does not contract " +
        "away law that applies to RangeMeridian. " +
        "ENFORCEMENT IS INDIRECT AND HONEST ABOUT BEING SO. There is no single " +
        "chokepoint for 'prefer the customer as principal'. What IS checkable " +
        "is that the rulings this posture generated remain in force: " +
        "constitution.test.ts requires every id in `instances` to resolve and " +
        "to be machine-enforced, so a posture whose instances were deleted or " +
        "downgraded to prose fails rather than standing as decoration. " +
        "THE WORKED EXAMPLE IS ALSO CHECKED, because doctrine with a real " +
        "example survives and doctrine without one rots: atrSafeHarbor.ts is " +
        "Ability-to-Repay under Reg-Z 1026.43 — a credit determination about a " +
        "HUMAN — and RangeMeridian does not make it. It supplies the eight-factor " +
        "checklist, the DTI arithmetic, a REFUSAL when third-party " +
        "verification is missing, and the retention record, while " +
        "ATR_ATTESTATION_TEXT reads 'I certify that I have made a reasonable " +
        "and good faith determination...' and is signed by a named user at the " +
        "customer. The customer stays the creditor. The test asserts that " +
        "shape still holds, so a change making RangeMeridian the determiner breaks " +
        "the doctrine's own example.",
    },
  },

  {
    id: "hard-stop.spend-over-500",
    title: "Spends over $500 are founder-only",
    statement:
      "The autopilot may spend up to $500 autonomously; every larger spend routes to the founder and never self-executes.",
    category: "hard-stop",
    source: "CLAUDE.md DO-NOT-DO list; founder decision (this session)",
    enforcement: {
      kind: "code-invariant",
      refs: [
        "server/services/financialAuthorityGate.ts",
        "server/services/autonomousDecisionExecutor.ts",
        "tests/unit/spendHardStop.test.ts",
        "tests/unit/spendGateStatusRouting.test.ts",
        "tests/unit/founderHardStopGuardrails.test.ts",
      ],
      note: "Two independent enforcements: spendIsAutonomous() is true only for Tier 1 ($0–$500) and the executor hard-stops every non-approved gate status; separately checkHardGuardrails() blocks any actionPayload.amount over HARD_GUARDRAIL_AMOUNT_LIMIT (50_000 cents = $500) before the AI is consulted. HARDENED unit 118: an enforcement audit bypassed the old checkHardGuardrails deny-list with trivially varied strings (execute_agreement, countersign, gdpr_erasure, discount_apply and eleven more — every one returned blocked:false). It now classifies INTENT TOKENS (single-token triggers plus noun+verb pairs in either order, camelCase/underscore-split), erring CLOSED — a false block defers to founder review, a false pass would execute a hard-stop autonomously. hardStopIntentClassifier.test.ts pins the full bypass corpus blocked AND the executor's legitimate universe unblocked, and pins the execution switch's default honest (it used to record success:true for item types with no executor). CORRECTED unit 123, and this note is itself part of the finding: the sentence above named `spendIsAutonomous()` as the first enforcement, and the reachability linter counted a symbol named in prose as a use — so THIS REGISTRY ENTRY is what kept `spendIsAutonomous` out of the unreached-exports register while it had no production caller at all. STILL TRUE as of 2026-08-20: ledger 45 stopped that linter reading COMMENTS, and this note is a `note:` string rather than a comment, so it goes on certifying the symbol. Prose in a string literal is still prose; the string-literal blind spot is on the frontier. It resolved tiers through `tierForAmount`, which the file's own comment called a 'public mirror of the service's private getTier — kept in sync', while the live path (requestSpend -> getTier -> tier.founderApprovalRequired, reached from autonomousDecisionExecutor.ts) used the private copy. spendHardStop.test.ts therefore pinned a function production could not reach. MUTATION-VERIFIED before the fix: one early return in getTier making $0-$2,500 resolve to the autonomous Tier 1 — the exact autonomous $500-$50K regression this hard stop exists to prevent — left that test passing 2/2. The private getTier is now DELETED and its single call site resolves through the one function the test reaches; the $500 boundary is a single exported constant (AUTONOMOUS_SPEND_CEILING_CENTS) serving as Tier 1's ceiling, Tier 2's floor AND the executor's HARD_GUARDRAIL_AMOUNT_LIMIT, which were three independent 50_000 literals. Two independent ENFORCEMENTS of one rule are a safety property; two spellings of one NUMBER are a drift waiting to happen. The test now sweeps ~1,600 amounts across every tier edge instead of nine hand-picked points.",
    },
  },
  {
    id: "hard-stop.pricing-changes",
    title: "Pricing changes are founder-only",
    statement:
      "No price, tier, or allowance change ships without an explicit founder decision.",
    category: "hard-stop",
    source: "CLAUDE.md DO-NOT-DO list",
    enforcement: {
      kind: "code-invariant",
      refs: [
        "server/services/autonomousDecisionExecutor.ts",
        "tests/unit/founderHardStopGuardrails.test.ts",
        "shared/billing/tier-pricing.ts",
        "server/services/railSunsetDecisionCards.ts",
      ],
      note: "checkHardGuardrails() blocks BILLING_SUBSCRIPTION_ACTIONS (incl. 'pricing_change') before the AI is consulted, matched against actionType/itemType/category. Prices themselves are static constants, and open pricing questions reach the founder as decision cards. HARDENED unit 118: an enforcement audit bypassed the old checkHardGuardrails deny-list with trivially varied strings (execute_agreement, countersign, gdpr_erasure, discount_apply and eleven more — every one returned blocked:false). It now classifies INTENT TOKENS (single-token triggers plus noun+verb pairs in either order, camelCase/underscore-split), erring CLOSED — a false block defers to founder review, a false pass would execute a hard-stop autonomously. hardStopIntentClassifier.test.ts pins the full bypass corpus blocked AND the executor's legitimate universe unblocked, and pins the execution switch's default honest (it used to record success:true for item types with no executor).",
    },
  },
  {
    id: "hard-stop.legal-signing",
    title: "Legal signing is founder-only",
    statement:
      "No contract or legally binding document is signed or executed autonomously.",
    category: "hard-stop",
    source: "CLAUDE.md DO-NOT-DO list",
    enforcement: {
      kind: "code-invariant",
      refs: [
        "server/services/autonomousDecisionExecutor.ts",
        "tests/unit/founderHardStopGuardrails.test.ts",
      ],
      note:
        "checkHardGuardrails() blocks LEGAL_SIGNING_ACTIONS (legal_signing, " +
        "contract_execute, contract_sign, document_sign, esign, envelope_send, " +
        "agreement_execute) matched against actionType/itemType/category, plus " +
        "sign/execute_contract payload flags, before the AI is consulted. The " +
        "native e-sign surfaces are human-initiated route handlers (signers " +
        "act via HMAC-tokened links); no autonomous envelope dispatch exists — " +
        "the DocuSign connector entry is catalog-only with no implementation. " +
        "HONEST SCOPE: this gate covers the autonomous executor's action " +
        "classes; it does NOT cover legal exposure from non-signing acts — an " +
        "accepted sub-$500 offer letter can still form a contract. That " +
        "residual exposure is real and named deliberately, per " +
        "refuse-not-fabricate. HARDENED unit 118: an enforcement audit " +
        "bypassed the deny-list with execute_agreement (word order), " +
        "countersign, accept_loi, bind_terms and purchase_agreement_send — " +
        "all blocked:false. checkHardGuardrails now classifies intent tokens " +
        "(singles + noun/verb pairs, order-free), erring closed; " +
        "hardStopIntentClassifier.test.ts pins the bypass corpus blocked and " +
        "the executor's legitimate universe unblocked.",
    },
  },
  {
    id: "hard-stop.customer-data-deletion",
    title: "Customer-data deletion is founder-only",
    statement:
      "Destructive deletion of customer data requires an explicit founder action.",
    category: "hard-stop",
    source: "CLAUDE.md DO-NOT-DO list",
    enforcement: {
      kind: "code-invariant",
      refs: [
        "server/services/autonomousDecisionExecutor.ts",
        "tests/unit/founderHardStopGuardrails.test.ts",
        "server/services/founder-chat/tool-registry.ts",
      ],
      note: "checkHardGuardrails() blocks DATA_DELETION_ACTIONS (data_deletion, bulk_delete, account_deletion, record_purge, permanent_delete) AND any payload carrying a delete/permanent/purge intent flag, before the AI is consulted. Founder-chat destructive tools additionally carry a kill switch + confirmation. HARDENED unit 118: an enforcement audit bypassed the old checkHardGuardrails deny-list with trivially varied strings (execute_agreement, countersign, gdpr_erasure, discount_apply and eleven more — every one returned blocked:false). It now classifies INTENT TOKENS (single-token triggers plus noun+verb pairs in either order, camelCase/underscore-split), erring CLOSED — a false block defers to founder review, a false pass would execute a hard-stop autonomously. hardStopIntentClassifier.test.ts pins the full bypass corpus blocked AND the executor's legitimate universe unblocked, and pins the execution switch's default honest (it used to record success:true for item types with no executor).",
    },
  },
  {
    id: "hard-stop.no-platform-money-custody",
    title: "Customer money never moves on RangeMeridian's own account",
    statement:
      "Customer money never moves on RangeMeridian's own account. Subscription payments TO RangeMeridian are the only payments RangeMeridian is a party to. Any customer-managed money movement (borrower note payments, rent, escrow, distributions) runs on the customer's OWN connected processor account or is routed out entirely — no platform-account fallback, no application fee, no funds transiting RangeMeridian's balance.",
    category: "hard-stop",
    source:
      'CLAUDE.md DO-NOT-DO list; founder ruling 2026-07-29 ("be the rail, not the provider")',
    enforcement: {
      kind: "code-invariant",
      refs: [
        "server/services/customerMoneyRouting.ts",
        "server/services/achMandateSetup.ts",
        "server/services/achAutopay.ts",
        "tests/unit/moneyCustodyHardStop.test.ts",
        "server/services/stripeConnect.ts",
        "tests/unit/sellerFinanceConnectAccountsAreStandard.test.ts",
      ],
      note:
        "STANDARD ACCOUNTS (founder decision 2026-10-20 #5): the connected " +
        "accounts customer money runs on are Stripe STANDARD accounts — the " +
        "customer's own Stripe account, holding its own dashboard, payout " +
        "schedule, disputes and negative-balance liability. Express (the old " +
        "shape) left that liability and the payout schedule with the " +
        "platform. sellerFinanceConnectAccountsAreStandard.test.ts drives " +
        "createConnectedAccount and scans every server file for an Express " +
        "or Custom accounts.create. " +
        "Three layers. (1) RUNTIME CHOKEPOINT: prepareCustomerMoneyCall() is " +
        "the only sanctioned way to build a customer-money Stripe call — it " +
        "sets the org's own `stripeAccount` scope and throws " +
        "PlatformTakeError if the params carry application_fee_amount / " +
        "application_fee_percent / transfer_data / on_behalf_of at ANY depth, " +
        "and UnscopedCustomerMoneyCallError when there is no org account to " +
        "scope to. resolveOrgCardProcessor() refuses with a typed reason " +
        "instead of falling back to the platform account; the ACH lane " +
        "(achMandateSetup / achAutopay) does the same for us_bank_account on " +
        "the lender's own connected account. (2) STRUCTURAL RATCHET: " +
        "moneyCustodyHardStop.test.ts asserts those platform-take parameter " +
        "names appear NOWHERE in server/, shared/ or client/src/ except " +
        "inside the guard that forbids them, that no HTTP route names raw " +
        "bank routing/account numbers, and that the deleted custody surfaces " +
        "(transactionFeeService, /api/transaction-fees, /fee-dashboard, the " +
        "platform-merchant /api/actum/* routes) stay deleted. (3) The " +
        "no-fabrication scan in the same test forbids simulated processor " +
        "identifiers in money fields — the retired escrow engine wrote " +
        "`tr_simulated_<ts>` into a transfer-id column.",
    },
  },

  {
    id: "hard-stop.ads-founder-only-rail",
    title: "Paid advertising is a founder instrument, never a customer feature",
    statement:
      "Meta ads run on RangeMeridian's OWN ad account, spending RangeMeridian's own money on RangeMeridian's own advertising, and only the founder may reach them. No customer-facing path to paid advertising exists; if an org is ever to advertise, it runs on the org's OWN connected ad account, exactly as customer money movement must.",
    category: "hard-stop",
    source:
      'Founder ruling 2026-08-13 (BLOCKERS B11): "this was meant for me as the founder to run ads for this AcreOS only. Never for a customer to be able to run their own ads." Resolves the question left open by the 2026-07-29 "be the rail, not the provider" ruling.',
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "server/routes-elite-features.ts",
        "server/middleware/metaWebhookSignature.ts",
        "tests/unit/metaAdsFounderOnly.test.ts",
        "tests/unit/adSpendAuthority.test.ts",
      ],
      note:
        "The platform ad account is the MIRROR IMAGE of the ACTUM case, not an " +
        "exception to it: one platform ACTUM_MERCHANT_ID for all orgs meant " +
        "CUSTOMER money moving on RangeMeridian's account, which is banned; one " +
        "platform META_AD_ACCOUNT_ID spending RANGEMERIDIAN'S money on RangeMeridian's own " +
        "advertising is RangeMeridian being its own customer, which is fine. The only " +
        "thing keeping them apart is that no customer path exists, so that is " +
        "what is asserted: every /api/founder/meta-ads/* route carries " +
        "requireFounder (creation, catalog sync AND stats reads — stats had no " +
        "gate until this ruling), no client bundle calls them, the $500/day " +
        "ceiling survives in code because the hard-stop is about the AMOUNT not " +
        "the caller, `ads` stays a simulated category so a dev or CI boot with " +
        "the env vars present cannot buy real advertising, and the public lead " +
        "webhook verifies its signature fail-closed.",
    },
  },

  // ── Navigation doctrine ────────────────────────────────────────────────
  {
    id: "nav.customer-five-doors",
    title: "Exactly five customer doors",
    statement:
      "The customer nav is exactly Today · Map · Deals · Finance · Pax (+ Inbox, Settings), identical for every persona; new surfaces live behind a door, never as a new top-level entry.",
    category: "nav-doctrine",
    source: "CLAUDE.md 'Customer navigation'",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/mobileNavFixedDoors.test.ts",
        "client/src/lib/nav-items.ts",
        "client/src/components/layout-sidebar.tsx",
      ],
    },
  },
  {
    id: "nav.customer-doors-never-hidden",
    title: "The five doors are never hidden per-persona",
    statement:
      "The five customer doors may never be hidden for any persona (PROTECTED_DOOR_ROUTES).",
    category: "nav-doctrine",
    source: "CLAUDE.md DO-NOT-DO list",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/sidebarHiddenRoutes.test.ts",
        "client/src/lib/sidebar-hidden-routes.ts",
      ],
    },
  },
  {
    id: "nav.founder-four-doors",
    title: "Exactly four founder doors",
    statement:
      "The founder surface is exactly The Letter · Decisions · Controls · Story (+ the /founder/admin/* namespace); the /founder/* route count may only shrink.",
    category: "nav-doctrine",
    source: "CLAUDE.md 'Founder navigation'",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/founderFourDoors.test.ts",
        "client/src/lib/founder-doors.ts",
      ],
    },
  },

  // ── Truth ──────────────────────────────────────────────────────────────
  {
    id: "truth.no-fabrication",
    title: "Fabrication is never acceptable",
    statement:
      "No invented numbers, fake activity, or placeholder data presented as real — refuse, don't fabricate.",
    category: "no-fabrication",
    source: "CLAUDE.md DO-NOT-DO list",
    enforcement: {
      kind: "lint",
      refs: [
        "scripts/check-no-fabrication.mjs",
        "scripts/no-fabrication.allowlist.json",
        "tests/unit/noFabricationScope.test.ts",
      ],
      note:
        "SCOPE, stated because this entry used to imply more than the gate " +
        "delivered. The lint enumerates `Math.random` across the server " +
        "fact-producing paths AND, since 2026-08-13, client/src/** — the " +
        "rendering layer, which its own rationale named (\"we are lying with " +
        "a confident UI\") while scanning only the server. Every hit is " +
        "annotated in the allowlist; a new one fails the build and a fixed " +
        "one goes stale and also fails, so the register only shrinks. " +
        "WHAT IT DOES NOT CATCH: a hardcoded plausible constant. `Math.random` " +
        "is one way to invent a number and the only one a token scan can see; " +
        "refuse-not-fabricate is still a judgement the reviewer makes.",
    },
  },

  // ── Expansion ladder ───────────────────────────────────────────────────
  {
    id: "expansion.marketplace-25-api-50",
    title: "Marketplace ~25 customers, API ~50",
    statement:
      "No marketplace before ~25 customers and no public API before ~50 (the approved expansion ladder).",
    category: "expansion-gate",
    source: "docs/company/roadmap-2026-07.md; CLAUDE.md DO-NOT-DO list",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/expansionLadder.test.ts",
        "server/middleware/featureGate.ts",
        "docs/company/roadmap-2026-07.md",
        "tests/unit/investorNetworkIsAMarketplace.test.ts",
        "shared/feature-freeze.ts",
      ],
      note:
        "INVESTOR NETWORK (founder decision 2026-10-20 #4): /investor-network " +
        "— a cross-org directory of verified investors with ratings, reviews " +
        "and deal sharing — IS a marketplace. Its API (/api/investor-network/*, " +
        "/api/investor-profiles/*) sits behind requireLadderFlag(" +
        "\"feature_marketplace\"), the route is frozen, and no in-app link " +
        "points at it; investorNetworkIsAMarketplace.test.ts drives the router " +
        "with the ladder off and enumerates every profile registration. " +
        "Was prose-only, and the note claimed both surfaces were simply " +
        "'feature-flagged off'. Half true: the public API is genuinely " +
        "unmounted (registerPublicApiV1 has no caller), but the marketplace sat " +
        "behind featureGate, whose enterprise-tier bypass let a SUBSCRIPTION " +
        "TIER override the ladder and whose flag-store catch failed OPEN. It " +
        "now uses requireLadderFlag: founder bypass kept, tier bypass dropped, " +
        "fails closed. No automated customer-count gate exists — the ratchet " +
        "instead fails the moment either surface is switched on, and says to " +
        "confirm the threshold and change the assertion deliberately. " +
        "STRENGTHENED 2026-08-15: the API assertions were NAME-based " +
        "(registerPublicApiV1, /api/v1) and a SECOND public-API surface existed " +
        "under a different name — routes-epic-services.ts's /developer/* block, " +
        "mounted at /api behind plain isAuthenticated, minting `acr_…` keys for " +
        "any customer and serving a spec titled 'RangeMeridian Public API', while " +
        "routes-api-keys.ts stayed dormant for this same ladder. The decision " +
        "was enforced in one place and defeated in another. The keys were also " +
        "INERT (nothing verified provider='api_key'), so the response's 'store " +
        "this key securely' was a promise the product could not keep. Founder " +
        "ruling (picker): the three endpoints are removed, developerApiService.ts " +
        "is KEPT as a staged seam. The assertions are now SHAPE-based — no " +
        "mounted route may mint an API key outside a founder gate, and none may " +
        "serve the spec — so a third surface under a third name trips them too.",
    },
  },

  {
    id: "expansion.no-new-persona-verticals",
    title: "No new persona verticals",
    statement:
      "The persona vertical set is closed: no new business type / persona vertical ships.",
    category: "expansion-gate",
    source: "CLAUDE.md DO-NOT-DO list",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/personaMapping.test.ts",
        "shared/business-types.ts",
        "shared/models/persona-mapping.ts",
      ],
      note:
        "ADDED 2026-08-17 by the §55 raw-corpus reconciliation — this decision " +
        "was MISSING FROM THIS REGISTRY ENTIRELY. CLAUDE.md's DO-NOT-DO list " +
        "states it as one sentence with two halves: 'No new persona verticals, " +
        "and no new top-level nav entries EVER'. The nav half is mirrored here " +
        "three times (nav.customer-five-doors, nav.customer-doors-never-hidden, " +
        "nav.founder-four-doors); the persona half was mirrored zero times. " +
        "CLAUDE.md says the registry is 'the checkable form of what's written " +
        "here', so a decision that never got in is invisible to anyone reading " +
        "the checkable form — and constitution.test.ts could not notice, " +
        "because it verifies the entries that EXIST (their pointers resolve, " +
        "their unenforced count stays at 0) and has no way to know one is " +
        "absent. That is the same shape as every other defect this campaign " +
        "found: a green gate over an incomplete population. " +
        "THE ENFORCEMENT IS REAL BUT INCIDENTAL, and is labelled ratchet-test " +
        "rather than code-invariant for that reason: personaMapping.test.ts " +
        "asserts `expect(BUSINESS_TYPES).toHaveLength(15)`, so a sixteenth " +
        "vertical fails the build — but it does so inside a test about MAPPING " +
        "COMPLETENESS ('every businessType maps to a persona and an " +
        "investorType'), where the count reads as a fixture detail rather than " +
        "a founder decision. Someone adding a vertical sees a number to update, " +
        "not a standing ruling to seek permission for. Naming it here is what " +
        "makes the number legible as the ruling it is; the honest next step is " +
        "a message on that assertion pointing at this entry.",
    },
  },

  // ── Rails ──────────────────────────────────────────────────────────────
  {
    id: "rails.no-double-print",
    title: "An ambiguous provider outcome never retries physical mail",
    statement:
      "A direct-mail send whose outcome cannot be proven un-contacted is recorded ambiguous and is never automatically retried; a duplicate letter is worse than a dropped one.",
    category: "rails",
    source: "Founder decision 2026-08-16 (picker: 'never double-print wins'); BLOCKERS B5",
    enforcement: {
      kind: "code-invariant",
      refs: [
        "server/services/communications.ts",
        "server/services/actions/outwardAction.ts",
        "tests/unit/directMailIdempotency.test.ts",
      ],
      note:
        "sendDirectMailWithRetry mints ONE chain key and threads it through its recursion, " +
        "claiming before the Lob call and settling after. lobService swallows the transport error " +
        "and returns a classified string, so nothing on this path can prove the provider was not " +
        "contacted — every non-success settles `ambiguous`, which classifyExisting maps to `refuse`. " +
        "The retry decision therefore consults the CLAIM, not isRetryableError: that function answers " +
        "'was this transient?', never 'did the letter already print?', and conflating the two WAS the " +
        "defect (a network failure after Lob accepted re-printed the letter). " +
        "THE TRADE WAS PUT TO THE FOUNDER EXPLICITLY AND CHOSEN: direct mail now makes at most one Lob " +
        "call per chain, so a transient 429 is not retried. The asymmetry that decided it — a duplicate " +
        "letter costs money, reaches a real person, and is invisible unless they complain; a dropped " +
        "transient failure surfaces in handleDirectMailFailure's alert and can be re-sent deliberately. " +
        "SCOPE, stated honestly: this is an IN-PROCESS chain guard, not a durable boundary. It dies with " +
        "the process and does not coordinate across workers. The durable withOutwardAction boundary was " +
        "deliberately NOT used, because its key semantics (lead:{id} vs lead:{id}+contentHash) and its " +
        "own fail-open/closed posture are open founder questions recorded in B5.",
    },
  },
  {
    id: "rails.byo-not-refront",
    title: "No re-fronting platform send rails",
    statement:
      "Counterparty email and SMS require the org's own connected identity (BYO); the platform sender is for system mail only. " +
      "Physical mail is the one carve-out: postcards and letters go out on the org's own Lob/PostGrid key for no credits, " +
      "or on RangeMeridian house mail (RangeMeridian's Lob account), pre-paid per piece from PURCHASED credits only (never the monthly " +
      "pool, a trial or any grant) at a charge that covers RangeMeridian's cost — always under the org's own verified sender identity.",
    category: "rails",
    source:
      "CLAUDE.md DO-NOT-DO list; founder decision 2026-07-17 (email/SMS); " +
      "founder decisions 2026-10-17 A + B (physical mail house lane; self-funding, purchased credits only — " +
      "docs/company/founder-decisions-2026-10-17.md)",
    enforcement: {
      kind: "code-invariant",
      refs: [
        "server/services/emailService.ts",
        "tests/unit/emailPurposeEnforcement.test.ts",
        "server/services/mail/mailLane.ts",
        "server/services/directMailService.ts",
        "shared/billing/house-mail-pricing.ts",
        "tests/unit/houseMailLane.test.ts",
        "tests/unit/physicalMailLanePopulation.test.ts",
        "tests/unit/houseMailSelfFunding.test.ts",
        "tests/unit/houseMailPurchasedOnly.realdb.test.ts",
        "tests/unit/counterpartySmsStaysByo.test.ts",
        "tests/unit/cardPaidCreditsAreAtPackPrice.test.ts",
      ],
      note:
        "PHYSICAL MAIL (2026-10-17): mail/mailLane.ts is the one lane authority " +
        "— own key (no credits, platform key never read, address verification " +
        "included) or house (the org's verified sender identity + a spec the " +
        "cost table prices + an atomic pre-paid debit of PURCHASED credits via " +
        "chargeHouseMail, never poolDebit; refunds only through " +
        "refundUnbilledHouseMail when Lob certainly did not bill) or an honest " +
        "refusal. house-mail-pricing.ts holds the cost table and the " +
        "self-funding inequality; houseMailSelfFunding.test.ts iterates every " +
        "row with failing canaries; houseMailPurchasedOnly.realdb.test.ts " +
        "proves on Postgres that grants and the pool never pay. " +
        "houseMailLane.test.ts pins the charge, the identity requirement, the " +
        "refund rule and the own-key isolation; " +
        "physicalMailLanePopulation.test.ts enumerates every Lob/PostGrid send primitive in server/ and " +
        "fails when one is reached without a lane or pays/refunds any other " +
        "way. counterpartySmsStaysByo.test.ts keeps SMS BYO. This superseded " +
        "the deferred 'platform Lob fallback' note. " +
        "2026-10-18: a house letter is charged for its CONFIRMED page count — " +
        "RangeMeridian renders or fetches the PDF, counts it, charges exactly that " +
        "(each page past the first at Lob's list extra-page price unless the " +
        "founder overrides it, capped at mail.house.max_letter_pages) and " +
        "sends Lob that PDF; a letter that cannot be counted is refused. The " +
        "house lane requires the live-send interlock armed AND a live " +
        "platform key, and a piece sent to Lob's test environment or " +
        "simulated is never charged (refunded if pre-paid); lead-address checks run " +
        "on the org's own key unless a per-check cost is set (the sender " +
        "return-address check stays free); card top-ups buy credits at the " +
        "pack price (cardPaidCreditsAreAtPackPrice.test.ts). " +
        "emailService purpose lanes separate system mail from counterparty " +
        "mail. CORRECTED 2026-08-16: this entry claimed `code-invariant` — " +
        "which this file defines as \"enforced structurally in code + covered " +
        "by a test\" — while naming ONLY the implementation, and its own note " +
        "said a ratchet test 'would strengthen this (GOVERNANCE DEBT)'. That " +
        "note was stale: emailPurposeEnforcement.test.ts (founder decision " +
        "2026-07-17) already pins the two-lane contract — purpose " +
        "'counterparty' with no org identity refuses honestly and the SES " +
        "client is NEVER constructed, no silent platform-sender fallback, while " +
        "BYO creds and a verified sending domain both pass. The enforcement " +
        "existed and the registry did not know it. Nothing was downgraded and " +
        "no debt counter moved; the pointer was corrected to name the test " +
        "that was already running.",
    },
  },
  {
    id: "rails.esign-ceremony-is-external",
    title: "The signing ceremony belongs to a customer-controlled specialist rail",
    statement:
      "RangeMeridian owns document intelligence, canonical deal/document state, preparation, workflow, authority checks, provider orchestration, receipts/reconciliation and sealed-artifact references. The signing ceremony itself — signer authentication, signature capture and provider-specific mechanics — belongs to a customer-controlled specialist e-sign rail. RangeMeridian does not attest that a counterparty signed when the only party present was an operator, and it does not take custody of a credential for a rail it has not implemented.",
    category: "rails",
    source: "Founder decision 2026-08-20 (orchestrate, not build); docs/esign/PROVIDER_BOUNDARY.md",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "docs/esign/PROVIDER_BOUNDARY.md",
        "tests/unit/multiSignerDocumentsComplete.test.ts",
        "tests/unit/connectorCatalogIsHonest.test.ts",
        "server/services/esign/signingProgress.ts",
      ],
      note:
        "PARTIAL BY CONSTRUCTION, and the entry says so rather than implying " +
        "a chokepoint that does not exist. There is no external rail yet: the " +
        "DocuSign connector was a catalog entry declaring two tools that occur " +
        "nowhere else in the repository, so the ruling's own precondition — " +
        "'use the existing connector IF repository evidence supports it' — is " +
        "not met, and no speculative adapter was written. What IS enforced " +
        "today is the half that is checkable now. " +
        "(1) connectorCatalogIsHonest.test.ts resolves every connector's " +
        "declared tools against the dispatch switch a model's call actually " +
        "lands in and requires `availability` to agree with the code IN BOTH " +
        "DIRECTIONS, so a rail cannot be advertised before it exists nor " +
        "hidden after it does; it also pins that the connect route refuses a " +
        "planned connector BEFORE encryptCredentials runs, since a refusal " +
        "after the encryption would still have handled the customer's secret. " +
        "(2) multiSignerDocumentsComplete.test.ts pins the internal ceremony " +
        "that must keep working until a rail exists to replace it, deriving " +
        "the immutability rule from the trigger in scripts/migrate.mjs rather " +
        "than restating it. " +
        "(3) The operator-minting refusal in POST /api/signatures is the " +
        "posture's sharpest instance: attesting that a counterparty acted, " +
        "when they did not, is a responsibility RangeMeridian cannot discharge at " +
        "any scale. " +
        "DELIBERATELY NOT PRESENT: a SigningRail interface. An interface with " +
        "one implementation is a description of that implementation, and the " +
        "first adapter written against it becomes the contract by accident. " +
        "It is written when the second rail arrives to constrain it, which is " +
        "also when it first has a caller.",
    },
  },

  // ── Data planes & AI surface ───────────────────────────────────────────
  {
    id: "data.no-residential-comps-pre-trigger",
    title: "No residential-comps data plane before its revenue trigger",
    statement:
      "The residential-comps data plane does not ship before its revenue trigger; residential verticals stay on the waitlist until then.",
    category: "data-plane",
    source: "CLAUDE.md DO-NOT-DO list; business-types maturity",
    enforcement: {
      kind: "code-invariant",
      refs: [
        "scripts/check-residential-comps-hold.mjs",
        "tests/unit/residentialCompsHold.test.ts",
        "shared/business-types.ts",
        "tests/unit/verticalSelectability.test.ts",
      ],
      note:
        "The hard-stop bars building a dedicated residential-comps data PLANE (bulk ingest, dedicated vendors, new tables) — it does not bar routing residential lookups through the EXISTING provider registry. Ruling #11 wave V3 (2026-07-29) promoted residential verticals by routing comps/valuation via the registry's ATTOM seam (pay-per-call/BYOK, honest unkeyed degradation, server/services/residentialComps.ts); no plane was built and none ships before the revenue trigger. " +
        "CORRECTED 2026-08-16: this entry claimed code-invariant while naming ONLY business-types.ts and verticalPackPurchasable.test.ts, which govern whether a residential vertical PACK is PURCHASABLE. Neither can see a data plane being built — the label said code-invariant and the code enforced an adjacent thing. check-residential-comps-hold.mjs (wired into `npm run check`) is the actual backstop: five rules over dedicated vendors, a comps corpus caught by SHAPE as well as name, bulk-ingest residential filters, and the integrity of the sanctioned seam itself. It must pass at zero, so residentialCompsHold.test.ts drives the real script against synthetic repos and proves each predicate still fires — a preventative gate whose only evidence is a green run is indistinguishable from one that matches nothing.",
    },
  },
  {
    id: "ai.pax-stays-ambient",
    title: "Pax stays ambient, never a separate app",
    statement:
      "No new AI destinations — Pax is ambient fabric behind the existing doors, never an app-within-the-app.",
    category: "ai-surface",
    source: "CLAUDE.md DO-NOT-DO list",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/paxStaysAmbient.test.ts",
        "client/src/lib/sidebar-hidden-routes.ts",
        "shared/feature-freeze.ts",
        "CLAUDE.md",
      ],
      note:
        "Was prose-only, backed only by the five-door ratchet INDIRECTLY. That " +
        "ratchet governs the NAV, so a second AI destination reached by a link " +
        "or a typed URL — never appearing in the sidebar — passed it untouched " +
        "while being exactly the app-within-the-app this forbids. Now asserted " +
        "directly: /ai is the one destination that renders, every other " +
        "AI-named customer route must redirect INTO it, and /ai must stay a " +
        "protected door. The check matches on the RENDERED COMPONENT as well " +
        "as the path, which is what found /negotiation — a 607-line standalone " +
        "copilot at a top-level route that no path-name scan sees, in no nav " +
        "module, linked from nowhere. It carries a deletion-ledger KILL " +
        "verdict and is hard-denied by shared/feature-freeze.ts, so the rule " +
        "holds today BY THE FREEZE rather than by absence; unfreezing it fails " +
        "the ratchet. The founder plane is deliberately out of scope — it has " +
        "its own four-doors rule and an explicit admin namespace.",
    },
  },
  // ── Pax controls (customer autonomy clarity program, 2026-09-02) ───────
  // Three decisions from docs/company/founder-decision-2026-09-02-pax-controls.md
  // and docs/autonomous/AUTONOMY_SPEC.md, each registered the day its gate
  // shipped so none of them lives as prose first. All three are the kind of
  // rule this registry exists for: a green gate over a live defect was the
  // program's founding observation (the "autonomy level" that no engine read).
  {
    id: "ai.customer-sends-are-witnessed",
    title: "Every message Pax writes waits for a human tap",
    statement:
      "Pax never sends a message to another person on its own — every customer-facing send (email, text, letter, payment link) is a pending ask until a signed-in human approves it, at every offered stance; the two offered stances are the only lever and widening them requires a dated founder ruling.",
    category: "ai-surface",
    source:
      "docs/company/founder-decision-2026-09-02-pax-controls.md #1 (standing posture: docs/internal/roadmap/founder-autopilot-2026-06-16.md §5, 'Customer-facing Pax keeps witnessed-send regardless')",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/paxWitnessedSend.test.ts",
        "tests/unit/paxControlsOffered.test.ts",
        "server/services/approvalKernel.ts",
        "shared/pax-controls.ts",
      ],
      note:
        "paxWitnessedSend.test.ts drives the REAL executeTool with the REAL " +
        "APPROVAL_REQUIRED_TOOLS and asserts a send never reaches its rail " +
        "without trustedApproval, at either stance; the set may only grow " +
        "(removing send_sms goes red). paxControlsOffered.test.ts pins " +
        "OFFERED_STANCES to asking stances only and requires a dated ruling " +
        "document per stance, so 'on its own' cannot be appended quietly. " +
        "What this cannot see: a NEW send rail added outside executeTool. " +
        "That is the pause-coverage entry's population question, below.",
    },
  },
  {
    id: "ai.pause-covers-every-unattended-path",
    title: "One pause stops every path that acts without a tap",
    statement:
      "Every place Pax or a customer rule acts without a tap is a member of UNATTENDED_PATHS (shared/pax-controls.ts), the customer's Pause is read at each member's gate before any side effect, and the page's 'what Pause stops' list is rendered from the same registry the ratchet reads — one enumeration, both sides.",
    category: "ai-surface",
    source:
      "docs/autonomous/AUTONOMY_SPEC.md §4.4, §4.6, §7 (paxPauseCoversEveryUnattendedPath); founder decision 2026-09-02 #6 (pause durations)",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/paxPauseCoverage.test.ts",
        "shared/pax-controls.ts",
        "server/services/paxPause.ts",
      ],
      note:
        "paxPauseCoverage.test.ts derives its enforcement points FROM " +
        "UNATTENDED_PATHS (not a second hand-typed list), resolves each " +
        "member's file:function, asserts the pause read sits in that function " +
        "and that the job roster carries no org-writing job outside the " +
        "registry. Removing one pause read, or adding a job that writes org " +
        "rows without registering, goes red. Behaviour under pause (defer, " +
        "park, skip — never drop, never mark completed) is pinned by the " +
        "per-engine suites it names.",
    },
  },
  {
    id: "ai.one-pax-control-surface",
    title: "One Pax control surface, in the customer's words",
    statement:
      "The customer controls Pax from exactly one place (Settings → Pax, nested — never a door), reads two stances, one Pause, one queue and one receipts feed, and never reads the machine's vocabulary: every stance and pause string comes from shared/pax-glossary.ts, and the banned words of AUTONOMY_SPEC.md §2 appear on no customer surface.",
    category: "ai-surface",
    source:
      "docs/company/founder-decision-2026-09-02-pax-controls.md #9 (where the page lives) and 'Binding vocabulary'; AUTONOMY_SPEC.md §2, §3a",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/paxControlsSurfaceIsHonest.test.ts",
        "tests/unit/paxGlossaryBannedWords.test.ts",
        "shared/pax-glossary.ts",
        "client/src/pages/settings/pax-controls.tsx",
      ],
      note:
        "paxControlsSurfaceIsHonest.test.ts parses every file under " +
        "client/src/pages/** and client/src/components/** (founder " +
        "directories allowlisted, per-directory vacuity) with the TypeScript " +
        "compiler and scans JSX text, string literals and template text — " +
        "not identifiers, comments or import paths — for the §2 banned list, " +
        "each banned entry proven live against its own planted sample. It " +
        "also asserts the page renders 'what Pause stops' from " +
        "UNATTENDED_PATHS, that no stance/pause sentence is typed inline " +
        "outside the glossary, and that PAX_CONTROLS_PATH resolves to a real " +
        "nested route in App.tsx. Typing a stance label inline or the word " +
        "'autopilot' into a customer component goes red.",
    },
  },
  // ── 2026-10-09 (wave W1a) ───────────────────────────────────────────────
  {
    id: "ai.routine-support-released-within-policy",
    title: "Routine support is answered on policy; everything else reaches the founder",
    statement:
      "RangeMeridian's own support agent (Solene, answering RangeMeridian's own customers — not Pax acting for a customer) may release a support reply without a per-ticket tap only when the ticket is routine: a how-to, an account question, or a refund of $50 or less; a legal matter, money above $50, an angry or unclear ticket is held, assigned to the founder and asked once, and the policy fails closed (anything it cannot classify is held).",
    category: "ai-surface",
    source:
      "docs/company/founder-decisions-2026-10-08.md, '2026-10-09 — routine support is answered without a per-ticket tap'",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/routineSupportAutonomy.test.ts",
        "server/services/support/routineSupportPolicy.ts",
        "server/services/support/routineSupportSweep.ts",
      ],
      note:
        "routineSupportAutonomy.test.ts drives triageTicket/judgeDraft and the " +
        "sweep: an unclear ticket defaulting to routine, ignoring anger, " +
        "ignoring a legal intake, or releasing a refund over $50 each go red " +
        "(mutation-checked 2026-10-09). A release goes through " +
        "approvePendingHand with a named delegation grant, so it is in the " +
        "experience log (Story) and the drift sentinel's binding; it never " +
        "bypasses the witnessed-send kernel. 2026-10-10: the support domain " +
        "is SEEDED at execute_gated (domainAutonomy DEFAULT_DOMAIN_LEVEL), so " +
        "the triage pass that drafts replies no longer waits on a founder tap; " +
        "each reply it drafts still passes this policy one at a time.",
    },
  },
  {
    id: "ai.digest-lane-runs-only-reversible-work",
    title: "Routine reversible work runs and is digested; anything else asks first",
    statement:
      "Routine, reversible autopilot moves in ops and deploy run inside the gate stack without a per-move ask and are listed in the founder's weekly digest (Decisions door) with an undo; a move that cannot be undone, reaches a customer without a per-effect witness, is new, or is any hard stop (pricing, legal signing, spend over $500, customer-data deletion) still asks the founder first.",
    category: "ai-surface",
    source:
      "docs/company/founder-decisions-2026-10-08.md, '2026-10-10 — routine reversible autopilot moves run and are digested'",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/digestLaneRunsOnlyReversibleWork.test.ts",
        "tests/unit/digestLaneRiskExemption.test.ts",
        "server/services/autopilot/act.ts",
        "server/services/autopilot/weeklyAutopilotDigest.ts",
      ],
      note:
        "digestLaneRunsOnlyReversibleWork.test.ts routes the forbidden shapes " +
        "INTO the digest path (a gate stubbed to pass): an irreversible move " +
        "tagged ops, an unknown kind, and each of the four hard-stop classes " +
        "worded as a routine ops move; each must ask and enqueue nothing. " +
        "Mutation-checked 2026-10-10: removing the reversibility check, the " +
        "hard-stop check, or the planAndAct call each turns it red; seeding " +
        "a literal level instead of DEFAULT_DOMAIN_LEVEL turns it red. " +
        "Founder ruling 2026-10-10 (picker): a digest-lane move is exempt " +
        "from the risk check's 'unproven calibration escalates medium' rule " +
        "(isDigestLaneMove → shouldEscalateForRisk opts.digestLane); the " +
        "over-confident hard gate and the high tier still escalate it, and " +
        "digestLaneRiskExemption.test.ts routes an irreversible move, a " +
        "customer-facing move, the hard stops, a net-new move and every " +
        "non-digest domain through the same path — each still escalates " +
        "(mutation-checked: always-true, no domain check, no refusal check, " +
        "the loop not passing it).",
    },
  },
  {
    id: "rails.imports-never-grant-consent",
    title: "An imported list never carries consent",
    statement:
      "A list a customer imports or bulk-creates can never grant TCPA (text and call) consent — consent comes only from the person themselves, recorded with its own source and evidence; a list-level source such as 'imported' is stripped on insert and refused on update.",
    category: "rails",
    source:
      "W1a item 0.2 (2026-10-09): TCPA 47 U.S.C. § 227(b) and 47 C.F.R. § 64.1200 — a purchased or uploaded list is not the called party's consent",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/importsNeverGrantConsent.test.ts",
        "server/services/consentStamp.ts",
      ],
      note:
        "importsNeverGrantConsent.test.ts covers the batch insert, the import " +
        "fallback and the consent update route; removing the insert strip or " +
        "letting the batch path stamp a grant goes red (mutation-checked).",
    },
  },
  {
    id: "rails.ai-voice-calls-need-written-consent",
    title: "An AI or prerecorded voice call needs prior express written consent",
    statement:
      "No call carrying an artificial or prerecorded voice is placed unless the called party gave prior express WRITTEN consent and has not revoked it; every call declares its voice, and the comms router refuses an AI voice without that consent.",
    category: "rails",
    source:
      "W1a item 8 (2026-10-09): 47 U.S.C. § 227(b); 47 C.F.R. § 64.1200(a)(2), (f)(9); FCC 24-17 (AI-generated voices are 'artificial')",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/aiVoiceCallNeedsWrittenConsent.test.ts",
        "server/services/comms/aiVoiceConsent.ts",
      ],
      note:
        "aiVoiceCallNeedsWrittenConsent.test.ts drives assertCallVoiceAllowed " +
        "and scans every carrier call endpoint outside the adapters; unwiring " +
        "the router chokepoint, accepting any consent source, or ignoring a " +
        "revocation each go red (mutation-checked).",
    },
  },
  {
    id: "rails.no-cold-text-without-written-consent",
    title: "No cold texting without written consent",
    statement:
      "A prospecting (cold) text is sent only to a person who gave prior express WRITTEN consent — a web form, a written form, a texted double opt-in or an IVR keypress — and has not revoked it. A verbal yes or an operator's unevidenced tick does not license a cold text.",
    category: "rails",
    source: "Founder decision 2026-10-20 #1 (standing); 47 C.F.R. § 64.1200(f)(9)",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/noColdTextWithoutWrittenConsent.test.ts",
        "server/services/tcpaCompliance.ts",
        "server/services/leadContactability.ts",
        "server/services/smsService.ts",
      ],
      note:
        "tcpaGateForSms — the gate sendOrgSMS's 'prospecting' purpose runs " +
        "for every lead at the number — requires hasWrittenSmsConsent: the " +
        "TCPA grant AND a source in WRITTEN_SMS_CONSENT_SOURCES. Servicing " +
        "texts (borrower of record) and replies (an inbound in the last 24h) " +
        "have their own lawful bases and are not cold texts. The test drives " +
        "the real gate for every non-written source and every written one. " +
        "ADOPTION: every reader that decides SMS reachability gives the " +
        "gate's verdict — checkTcpaConsentFromLead.canSms (so canSendViaChannel " +
        "and Pax's reachability), the channel picker, checkTcpaBeforeSend, the " +
        "autopilot send_sms hand, and Pax's text count (writtenSmsConsentSql, " +
        "built from the same constant). The test drives each over every source " +
        "and enrols every server function naming tcpaConsent, by parse.",
    },
  },
  {
    id: "rails.email-consent-separate-from-sms",
    title: "Email reachability never depends on SMS consent",
    statement:
      "TCPA consent governs texts and calls only. A lead's email reachability depends on whether they opted out (and the email suppression list), never on whether they consented to be texted.",
    category: "rails",
    source: "Founder decision 2026-10-20 #2; CAN-SPAM (15 U.S.C. § 7704) is an opt-out regime",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/tcpaCompliance.test.ts",
        "tests/unit/tcpaOrgScope.test.ts",
        "server/services/tcpaCompliance.ts",
        "server/services/autonomyGuardrails.ts",
      ],
      note:
        "checkTcpaConsentFromLead returns canEmail: true without a TCPA grant " +
        "(opt-outs still block every channel); checkTcpaBeforeSend takes a " +
        "REQUIRED channel and demands the grant only for sms/phone; the " +
        "channel gate and requiresTcpaConsent are asserted to agree for every " +
        "channel. Suppression and the unsubscribe footer stay enforced at " +
        "emailService's send chokepoint. OPEN QUESTION FOR THE FOUNDER: an " +
        "inbound SMS STOP still revokes every channel, email included " +
        "(applyOptKeywordToLead) — the conservative reading. If STOP should " +
        "revoke SMS only, that is a deliberate one-line change.",
    },
  },
  {
    id: "rails.customer-acts-on-own-accounts",
    title: "Customers bring their own data and listing accounts",
    statement:
      "Any integration acting on a customer's behalf — posting, deleting or messaging as that customer in another system — uses the customer's own credentials and account, never a RangeMeridian account.",
    category: "rails",
    source: "Founder decision 2026-10-20 #3 (joins \"be the rail, not the provider\", founder ruling 2026-07-29)",
    enforcement: {
      kind: "ratchet-test",
      refs: [
        "tests/unit/customerActsOnOwnAccounts.test.ts",
        "server/services/listingSyndication.ts",
        "server/services/syndicationChannels.ts",
      ],
      note:
        "Listing syndication read RangeMeridian's own environment credentials for every portal, " +
        "and the Facebook path used META_ACCESS_TOKEN — the founder-only ads " +
        "token — from a customer route. Credentials now come only from " +
        "channelCredentialStore.resolve (the org's own account), which " +
        "answers null until a per-org connect flow exists, so every API " +
        "channel refuses honestly. The test sets every platform key and " +
        "asserts no network call (mutation-checked: one env read goes red), " +
        "enumerates the customer-acting files for credential-shaped env " +
        "reads, and pins META_ACCESS_TOKEN to the founder-only ads service. " +
        "SCOPE AS IMPLEMENTED: data lookups through RangeMeridian's own provider " +
        "registry (ATTOM, Regrid, skip trace — credit-metered, BYOK where " +
        "offered) are RangeMeridian supplying data, not acting as the customer, and " +
        "are unchanged. If the decision is meant to cover those too, that is " +
        "a registry-wide change for the founder to confirm.",
    },
  },
] as const;

// ── Helpers ──────────────────────────────────────────────────────────────

export function invariantById(id: string): ConstitutionInvariant | undefined {
  return CONSTITUTION.find((i) => i.id === id);
}

export function hardStops(): ConstitutionInvariant[] {
  return CONSTITUTION.filter((i) => i.category === "hard-stop");
}

/** Invariants with no automated backstop (kind === "prose-only"). */
export function unenforced(): ConstitutionInvariant[] {
  return CONSTITUTION.filter((i) => i.enforcement.kind === "prose-only");
}

/** Hard stops that are not yet machine-enforced — the debt to drive to zero. */
export function unenforcedHardStops(): ConstitutionInvariant[] {
  return hardStops().filter((i) => i.enforcement.kind === "prose-only");
}
