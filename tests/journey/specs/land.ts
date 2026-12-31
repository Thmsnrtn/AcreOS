/**
 * Land journey walk — the declarative spec (journey-proof harness).
 *
 * Encodes the land_flipper walk recorded in
 * docs/evidence/2026-11-26/land-journey-walk.md (org 144, Legs 1–9 plus the
 * Pax exercise leg) as a spec the realdb rehearsal and the staging runner
 * both execute:
 *
 *   activate → target a county → parcel diligence (no coordinates, then
 *   coordinates) → offer pricing + the blind-offer decision through the
 *   fee-simple guard → the offer-letter mail leg (refusal rehearsed; the
 *   Lob TEST success is an operator act) → acquisition deal to close (the
 *   parcel reads `owned`) → list the parcel → the listing lifecycle (manual
 *   publish, mark-listed THROUGH PAX, syndicate, channel counts, unpublish)
 *   → sell on terms (Close & Carry, note math, originate, idempotent
 *   re-carry, payoff, borrower portal, payment-link refusal, the hosted
 *   checkout as an operator act) → Pax reads.
 *
 * FENCES CARRIED INTO THE SPEC
 * - Nothing is sent. Lob is never called by a rehearsable leg: the mail leg
 *   rehearses the REFUSAL (no sender identity, so the letter returns to
 *   draft with the reason). The success leg needs the org's own Lob TEST key
 *   and a verified sender identity, so it is a manual staging step.
 * - No real money moves. Minting a payment link needs the org's own
 *   connected Stripe account; the rehearsable leg is the refusal without
 *   one (no platform fallback), and the hosted-checkout payment is a manual
 *   operator act that collects the payment reference.
 * - Provider values are NOT asserted. Parcel diligence on a parcel with
 *   coordinates reaches external providers (FEMA, USDA, BLM, …) that a
 *   rehearsal cannot rely on. The leg asserts the provider-independent
 *   contract only: every one of the 17 fields is either populated WITH a
 *   source or listed as a gap WITH a reason, and the two sets partition the
 *   17. What the providers actually returned is recorded as observed.
 * - LWALK-OBS-1 (schedule due dates vs the note's first payment date) has a
 *   fix in flight. The carry leg records both dates as observed and asserts
 *   neither.
 *
 * HOW PAX IS EXERCISED. On staging the Pax legs go through POST
 * /api/ai/chat after the disclosure acknowledgement, and the receipt is the
 * turn's own `toolCalls`. A rehearsal has no live model, so on realdb the
 * same tools are dispatched through `executeTool` by the rehearsal hook
 * (tests/journey/drivers/realdbRehearsalHooks.ts) and every Pax observation
 * carries `via` naming which path ran. The record-change (mark-listed) is
 * verified independently either way: the listing reads `listed` with an
 * on-market date and its syndication targets are byte-identical.
 */
import { defineWalkSpec } from "../walk-spec";
import type { StepObservation, WalkContext, WalkSpec } from "../walk-spec";

const DAY_MS = 86_400_000;

/** The walk's figures (the 2026-11-26 record's own numbers). */
const W = {
  county: { name: "Bastrop", state: "TX" },
  unknownAcres: "4.75",
  coordsAcres: "9.2",
  lat: "30.1106",
  lng: "-97.3150",
  assessed: "68000",
  offerPercent: 35,
  offerAmount: 23_800,
  salePrice: 59_000,
  downPayment: 5_900,
  principal: 53_100,
  rate: 9.5,
  termMonths: 120,
  monthly: 687.1,
  row1: { principal: 266.72, interest: 420.38, balance: 52_833.28 },
  principalCents: 5_310_000,
  perDiemCents: 1_382,
};

const PASSPORT_FIELDS_TOTAL = 17;
const GAP_REASONS = ["not_looked_up", "no_data", "lookup_failed"];

function body(res: { body: any }): any {
  return res.body ?? {};
}

function fail(res: { status: number; body: any }): string {
  return `${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`;
}

function isoDate(daysFromNow: number): string {
  return new Date(Date.now() + daysFromNow * DAY_MS).toISOString().slice(0, 10);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** The provider-independent passport contract: populated-with-source ∪ gap-with-reason = all 17. */
function checkPassportContract(ctx: WalkContext, profile: any, label: string): { populated: string[]; gaps: Array<{ field: string; reason: string }> } {
  ctx.check(profile.fieldsTotal === PASSPORT_FIELDS_TOTAL, `${label}: fieldsTotal must be ${PASSPORT_FIELDS_TOTAL}, got ${JSON.stringify(profile.fieldsTotal)}`);
  const gaps: Array<{ field: string; label?: string; reason: string }> = Array.isArray(profile.gaps) ? profile.gaps : [];
  for (const g of gaps) {
    ctx.check(typeof g.field === "string" && !!g.label, `${label}: every gap names its field and label, got ${JSON.stringify(g)}`);
    ctx.check(GAP_REASONS.includes(g.reason), `${label}: gap ${g.field} must carry a reason in ${JSON.stringify(GAP_REASONS)}, got ${JSON.stringify(g.reason)}`);
    ctx.check(profile[g.field] === undefined, `${label}: gap field ${g.field} must not also carry a value, got ${JSON.stringify(profile[g.field])}`);
  }
  const gapFields = new Set(gaps.map((g) => g.field));
  const populated: string[] = [];
  for (const [key, v] of Object.entries(profile)) {
    const field = v as any;
    if (!field || typeof field !== "object" || Array.isArray(field) || !("value" in field) || !("source" in field)) continue;
    ctx.check(!gapFields.has(key), `${label}: field ${key} is both populated and a gap`);
    ctx.check(typeof field.source === "string" && field.source.length > 0, `${label}: populated field ${key} must name its source, got ${JSON.stringify(field.source)}`);
    ctx.check(typeof field.confidence === "number", `${label}: populated field ${key} must carry a confidence, got ${JSON.stringify(field.confidence)}`);
    ctx.check(field.value !== null && field.value !== undefined && field.value !== "", `${label}: populated field ${key} must carry a value`);
    populated.push(key);
  }
  ctx.check(profile.fieldsPopulated === populated.length, `${label}: fieldsPopulated (${JSON.stringify(profile.fieldsPopulated)}) must equal the populated fields counted (${populated.length})`);
  ctx.check(
    populated.length + gaps.length === PASSPORT_FIELDS_TOTAL,
    `${label}: populated (${populated.length}) + gaps (${gaps.length}) must partition all ${PASSPORT_FIELDS_TOTAL} fields — nothing blank without a reason`,
  );
  return { populated, gaps: gaps.map((g) => ({ field: g.field, reason: g.reason })) };
}

/** Move a deal along the stage path with PATCH /api/deals/:id/stage, never `force`. */
async function walkStages(ctx: WalkContext, dealId: number, stages: string[]): Promise<number[]> {
  const statuses: number[] = [];
  for (const stage of stages) {
    const res = await ctx.api("PATCH", `/api/deals/${dealId}/stage`, { stage });
    ctx.check(res.status === 200, `PATCH /api/deals/${dealId}/stage → ${stage} must return 200 without force, got ${fail(res)}`);
    ctx.check(body(res).status === stage, `deal ${dealId} must read back ${stage}, got ${JSON.stringify(body(res).status)}`);
    statuses.push(res.status);
  }
  return statuses;
}

/** One Pax tool turn. Staging: the chat route (the model chooses). Realdb: the rehearsal hook (the same dispatch, no model). */
async function paxTool(
  ctx: WalkContext,
  name: string,
  args: Record<string, unknown>,
  chatMessage: string,
): Promise<{ call: any; calls: any[]; via: string }> {
  if (ctx.driver === "realdb") {
    const res = await ctx.api("POST", "/__rehearsal/pax-tool", { name, args });
    ctx.check(res.status === 200, `the rehearsal Pax dispatch of ${name} must return 200, got ${fail(res)}`);
    const calls: any[] = body(res).toolCalls ?? [];
    return { call: calls.find((c) => c.name === name), calls, via: String(body(res).via) };
  }
  const chat = await ctx.api("POST", "/api/ai/chat", { message: chatMessage });
  ctx.check(chat.status === 200, `POST /api/ai/chat must return 200, got ${fail(chat)}`);
  const calls: any[] = body(chat).toolCalls ?? [];
  return { call: calls.find((c) => c.name === name), calls, via: "POST /api/ai/chat (model-chosen tool, toolCalls receipt)" };
}

async function seedFixtures(ctx: WalkContext): Promise<StepObservation> {
  // The walk user is the org's owner, as the staging persona is (it creates
  // the org). The realdb driver authenticates every call as `${tag}-user`;
  // without a membership row the Pax permission ladder refuses its record
  // changes, which is the ladder working, not the walk.
  const [member] = await ctx.sql(
    `INSERT INTO team_members (organization_id, user_id, role, is_active) VALUES ($1, $2, 'owner', true) RETURNING id`,
    [ctx.orgId, `${ctx.tag}-user`],
  );
  ctx.check(!!member, "the walk user must be seated as the org's owner");
  const [seller] = await ctx.sql(
    `INSERT INTO leads (organization_id, first_name, last_name, type, email, address, city, state, zip)
     VALUES ($1, 'LWALK Seller', 'One', 'seller', $2, '100 Walk Rd', 'Bastrop', 'TX', '78602') RETURNING id`,
    [ctx.orgId, `${ctx.tag}-seller-a@example.test`],
  );
  const [unknown] = await ctx.sql(
    `INSERT INTO properties (organization_id, apn, county, state, size_acres, status)
     VALUES ($1, $2, 'Bastrop', 'TX', $3, 'prospect') RETURNING id`,
    [ctx.orgId, `${ctx.tag}-unknown-001`, W.unknownAcres],
  );
  const [coords] = await ctx.sql(
    `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, latitude, longitude, assessed_value, seller_id)
     VALUES ($1, $2, 'Bastrop', 'TX', $3, 'prospect', $4, $5, $6, $7) RETURNING id`,
    [ctx.orgId, `${ctx.tag}-coords-002`, W.coordsAcres, W.lat, W.lng, W.assessed, seller.id],
  );
  const [armB] = await ctx.sql(
    `INSERT INTO properties (organization_id, apn, county, state, size_acres, status, land_status)
     VALUES ($1, $2, 'Bastrop', 'TX', '2.5', 'owned', 'fee') RETURNING id`,
    [ctx.orgId, `${ctx.tag}-armb-003`],
  );
  const [buyer] = await ctx.sql(
    `INSERT INTO leads (organization_id, first_name, last_name, type, email, address, city, state, zip)
     VALUES ($1, 'LWALK Buyer', 'One', 'buyer', $2, '200 Walk Rd', 'Bastrop', 'TX', '78602') RETURNING id`,
    [ctx.orgId, `${ctx.tag}-buyer-a@example.test`],
  );
  ctx.store("seller", seller.id);
  ctx.store("buyer", buyer.id);
  ctx.store("buyerEmail", `${ctx.tag}-buyer-a@example.test`);
  ctx.store("unknownProperty", unknown.id);
  ctx.store("coordsProperty", coords.id);
  ctx.store("armBProperty", armB.id);
  return { observed: { seller: seller.id, buyer: buyer.id, unknownProperty: unknown.id, coordsProperty: coords.id, armBProperty: armB.id } };
}

async function seedFixturesStaging(ctx: WalkContext): Promise<StepObservation> {
  const lead = async (first: string, type: string, email: string, street: string): Promise<number> => {
    const res = await ctx.api("POST", "/api/leads", { firstName: first, lastName: "One", type, email, address: street, city: "Bastrop", state: "TX", zip: "78602" });
    ctx.check(res.status === 201 || res.status === 200, `POST /api/leads (${first}) must return 200/201, got ${fail(res)}`);
    const id = body(res).id ?? body(res).lead?.id;
    ctx.check(typeof id === "number", `POST /api/leads (${first}) must return the lead id`);
    return id;
  };
  const property = async (payload: Record<string, unknown>, label: string): Promise<number> => {
    const res = await ctx.api("POST", "/api/properties", payload);
    ctx.check(res.status === 201, `POST /api/properties (${label}) must return 201, got ${fail(res)}`);
    const id = body(res).id;
    ctx.check(typeof id === "number", `POST /api/properties (${label}) must return the property id`);
    return id;
  };
  const seller = await lead("LWALK Seller", "seller", `${ctx.tag}-seller-a@example.test`, "100 Walk Rd");
  const buyer = await lead("LWALK Buyer", "buyer", `${ctx.tag}-buyer-a@example.test`, "200 Walk Rd");
  const unknown = await property({ apn: `${ctx.tag}-unknown-001`, county: "Bastrop", state: "TX", sizeAcres: W.unknownAcres, status: "prospect" }, "unknown");
  const coords = await property(
    { apn: `${ctx.tag}-coords-002`, county: "Bastrop", state: "TX", sizeAcres: W.coordsAcres, status: "prospect", latitude: W.lat, longitude: W.lng, assessedValue: W.assessed, sellerId: seller },
    "coords",
  );
  const armB = await property({ apn: `${ctx.tag}-armb-003`, county: "Bastrop", state: "TX", sizeAcres: "2.5", status: "owned" }, "arm B");
  const verified = await ctx.api("PATCH", `/api/properties/${armB}/land-status`, { landStatus: "fee", verificationNotes: "walk fixture: arm B counting probe" });
  ctx.check(verified.status === 200, `PATCH land-status (arm B) must return 200, got ${fail(verified)}`);
  ctx.store("seller", seller);
  ctx.store("buyer", buyer);
  ctx.store("buyerEmail", `${ctx.tag}-buyer-a@example.test`);
  ctx.store("unknownProperty", unknown);
  ctx.store("coordsProperty", coords);
  ctx.store("armBProperty", armB);
  return { observed: { seller, buyer, unknownProperty: unknown, coordsProperty: coords, armBProperty: armB } };
}

export const landWalk: WalkSpec = defineWalkSpec({
  id: "land",
  vertical: "land_flipper",
  title: "Land journey — county to parcel diligence, offer, close, list, and sell on terms",
  version: 1,
  fences: { noSend: true, noRealMoney: true, stagingOnly: true },
  org: { businessType: "land_flipper", nameSuffix: "Land Co", skipSampleData: true },
  realdbRoutes: [
    { kind: "register", module: "../../../server/routes-campaigns", exportName: "registerCampaignRoutes" },
    { kind: "register", module: "../../../server/routes-properties", exportName: "registerPropertyRoutes" },
    { kind: "register", module: "../../../server/routes-team-messaging", exportName: "registerTeamMessagingRoutes" },
    { kind: "router", module: "../../../server/routes-data-intelligence", mount: "/api/data-intel" },
    { kind: "router", module: "../../../server/routes-decisions", mount: "/api/decisions" },
    { kind: "register", module: "../../../server/routes-deals", exportName: "registerDealRoutes" },
    { kind: "register", module: "../../../server/routes-elite-features", exportName: "registerEliteFeatureRoutes" },
    { kind: "register", module: "../../../server/routes-syndication", exportName: "registerSyndicationRoutes" },
    { kind: "register", module: "../../../server/routes-notes", exportName: "registerNoteRoutes" },
    { kind: "register", module: "../../../server/routes-finance", exportName: "registerFinanceRoutes" },
    { kind: "register", module: "../../../server/routes-borrower", exportName: "registerBorrowerRoutes" },
    { kind: "register", module: "../../../server/routes-billing", exportName: "registerBillingRoutes" },
    { kind: "router", module: "./realdbRehearsalHooks", mount: "/__rehearsal" },
  ],
  cleanupTables: [
    // Closing the sale writes the parcel's change to audit_log, which is
    // append-only (hash-chained): the driver keeps the walk org with it.
    "audit_log",
    "team_members",
    "borrower_sessions",
    "notes",
    "property_listings",
    "outcomes",
    "decision_snapshots",
    "scenarios",
    "offer_letters",
    // A won close records a pattern fingerprint and a deal_won telemetry row
    // on every path (DEFECT-0244 residue); both reference the deal.
    "deal_pattern_matches",
    "deal_patterns",
    "outcome_telemetry",
    "deals",
    "target_counties",
    "activity_log",
    "properties",
    // ...and the lead-scoring conversion for the seller (same residue).
    "lead_conversions",
    "leads",
  ],
  steps: [
    {
      id: "activate",
      title: "Activate — a fresh land_flipper org, no sample data",
      kind: "sql",
      how: "The driver provisions a fresh org with businessType land_flipper; the step reads it back.",
      mustObserve: "The org exists with businessType land_flipper and onboarding completed; it holds no properties (no sample data).",
      async run(ctx) {
        const rows = await ctx.sql(`SELECT onboarding_data, onboarding_completed FROM organizations WHERE id = $1`, [ctx.orgId]);
        ctx.check(rows.length === 1, `walk org ${String(ctx.orgId)} must exist`);
        const data = (rows[0].onboarding_data ?? {}) as { businessType?: string };
        ctx.check(data.businessType === "land_flipper", `walk org businessType must be land_flipper, got ${JSON.stringify(data.businessType)}`);
        ctx.check(rows[0].onboarding_completed === true, `walk org onboarding must be completed`);
        const [{ n }] = await ctx.sql(`SELECT count(*)::int AS n FROM properties WHERE organization_id = $1`, [ctx.orgId]);
        ctx.check(Number(n) === 0, `a fresh walk org holds no properties, got ${String(n)}`);
        return { observed: { orgId: ctx.orgId, businessType: data.businessType, properties: 0 } };
      },
      async stagingRun(ctx) {
        const org = await ctx.api("GET", "/api/organization");
        ctx.check(org.status === 200, `GET /api/organization must return 200, got ${org.status}`);
        ctx.check(body(org).id === ctx.orgId, `GET /api/organization must return the walk org ${String(ctx.orgId)}`);
        const businessType = body(org).onboardingData?.businessType;
        ctx.check(businessType === "land_flipper", `org onboardingData.businessType must be land_flipper, got ${JSON.stringify(businessType)}`);
        return { observed: { orgId: ctx.orgId, businessType } };
      },
    },
    {
      id: "target-county",
      title: "Target a county — Bastrop, TX",
      kind: "api",
      how: "POST /api/target-counties {name: Bastrop, state: TX}.",
      mustObserve: "201; the county is recorded under the walk org with status researching.",
      async run(ctx) {
        const res = await ctx.api("POST", "/api/target-counties", W.county);
        ctx.check(res.status === 201, `POST /api/target-counties must return 201, got ${fail(res)}`);
        ctx.check(body(res).status === "researching", `a new target county must read researching, got ${JSON.stringify(body(res).status)}`);
        ctx.check(body(res).organizationId === ctx.orgId, `the county must belong to the walk org`);
        return { observed: { targetCounty: body(res).id, name: body(res).name, state: body(res).state, status: body(res).status } };
      },
    },
    {
      id: "fixtures",
      title: "Fixtures — seller and buyer leads, three parcels (no coordinates, coordinates, arm B)",
      kind: "sql",
      how: "The walk user is seated as the org's owner (realdb; on staging the persona already is). Bring-your-own: a seller lead and a buyer (borrower) lead with @example.test emails; parcel UNKNOWN (4.75 ac, no coordinates), parcel COORDS (9.2 ac, 30.1106/−97.3150, assessed $68,000, seller attached) and parcel ARM B (owned, fee simple — the channel-counting probe). Staging creates the same through the API.",
      mustObserve: "Every fixture exists under the walk org.",
      run: seedFixtures,
      stagingRun: seedFixturesStaging,
    },
    {
      id: "parcel-unknown",
      title: "Parcel diligence — the parcel with no coordinates",
      kind: "api",
      how: "GET /api/properties/:id/land-profile on parcel UNKNOWN.",
      mustObserve:
        "200. 1 of 17 fields populated — acreage 4.75 from the owner-entered record — and the other 16 are explicit gaps, every one with reason not_looked_up. Nothing fabricated, nothing blank without a reason.",
      async run(ctx) {
        const id = ctx.get<number>("unknownProperty");
        const res = await ctx.api("GET", `/api/properties/${id}/land-profile`);
        ctx.check(res.status === 200, `GET land-profile (UNKNOWN) must return 200, got ${fail(res)}`);
        const profile = body(res);
        const { populated, gaps } = checkPassportContract(ctx, profile, "UNKNOWN parcel");
        ctx.check(JSON.stringify(populated) === JSON.stringify(["acreage"]), `only acreage may be populated without coordinates, got ${JSON.stringify(populated)}`);
        ctx.check(Number(profile.acreage.value) === Number(W.unknownAcres), `acreage must be the recorded ${W.unknownAcres}, got ${JSON.stringify(profile.acreage.value)}`);
        ctx.check(gaps.length === 16 && gaps.every((g) => g.reason === "not_looked_up"), `all 16 gaps must read not_looked_up, got ${JSON.stringify(gaps)}`);
        return {
          observed: {
            fieldsPopulated: profile.fieldsPopulated,
            fieldsTotal: profile.fieldsTotal,
            acreage: { value: profile.acreage.value, source: profile.acreage.source, classification: profile.acreage.classification, confidence: profile.acreage.confidence },
            gapReasons: [...new Set(gaps.map((g) => g.reason))],
            gaps: gaps.length,
          },
        };
      },
    },
    {
      id: "parcel-coords",
      title: "Parcel diligence — the parcel with coordinates (provider-independent contract)",
      kind: "api",
      how: "GET /api/properties/:id/land-profile on parcel COORDS. A cold parcel runs the coordinate pre-warm against the free public providers, then assembles.",
      mustObserve:
        "200. Every one of the 17 fields is either populated WITH a source and a confidence, or a gap WITH a reason (not_looked_up / no_data / lookup_failed); the two sets partition the 17. Acreage is populated from the owner-entered record. Which providers answered is recorded, not asserted — a rehearsal cannot rely on external providers.",
      async run(ctx) {
        const id = ctx.get<number>("coordsProperty");
        const res = await ctx.api("GET", `/api/properties/${id}/land-profile`);
        ctx.check(res.status === 200, `GET land-profile (COORDS) must return 200, got ${fail(res)}`);
        const profile = body(res);
        const { populated, gaps } = checkPassportContract(ctx, profile, "COORDS parcel");
        ctx.check(populated.includes("acreage"), `acreage must be populated from the recorded size, got ${JSON.stringify(populated)}`);
        const reasonCounts: Record<string, number> = {};
        for (const g of gaps) reasonCounts[g.reason] = (reasonCounts[g.reason] ?? 0) + 1;
        ctx.store("coordsPopulated", populated.length);
        return {
          observed: {
            fieldsPopulated: profile.fieldsPopulated,
            fieldsTotal: profile.fieldsTotal,
            populated: populated.map((k) => `${k} (${String(profile[k].source)})`),
            gapReasonCounts: reasonCounts,
          },
          notes: ["Provider values are environment-dependent and deliberately not asserted; the partition and the source/reason on every field are."],
        };
      },
    },
    {
      id: "offer-batch",
      title: "Offer pricing — a batch offer at 35% of assessed",
      kind: "api",
      how: "POST /api/offer-letters/batch {leadIds:[seller], offerPercent:35, deliveryMethod: direct_mail}.",
      mustObserve: "One draft letter priced $23,800 (= 35% × $68,000 assessed) on the seller's parcel, carrying the batch id.",
      async run(ctx) {
        const res = await ctx.api("POST", "/api/offer-letters/batch", { leadIds: [ctx.get<number>("seller")], offerPercent: W.offerPercent, deliveryMethod: "direct_mail" });
        ctx.check(res.status === 200 || res.status === 201, `POST /api/offer-letters/batch must return 200/201, got ${fail(res)}`);
        const letters: any[] = body(res).letters ?? body(res).created ?? [];
        ctx.check(letters.length === 1, `the batch must create exactly one letter, got ${JSON.stringify(body(res)).slice(0, 300)}`);
        const letter = letters[0];
        ctx.check(Number(letter.offerAmount) === W.offerAmount, `the letter must be priced ${W.offerAmount}, got ${JSON.stringify(letter.offerAmount)}`);
        ctx.check(letter.status === "draft", `a batch letter is born a draft, got ${JSON.stringify(letter.status)}`);
        ctx.check(typeof letter.batchId === "string" && letter.batchId.length > 0, `the letter must carry its batch id`);
        return { observed: { letter: letter.id, offerAmount: Number(letter.offerAmount), status: letter.status, batchId: letter.batchId, letterContentNull: letter.letterContent == null } };
      },
    },
    {
      id: "blind-offer-guard",
      title: "Blind-offer decision — held by the fee-simple guard until land status is verified",
      kind: "api",
      how: "POST /api/data-intel/blind-offer/commit on parcel COORDS ($23,800 offer, $59,000 exit, standard tier, a full ISO review date 90 days out) while the parcel's land status is still unverified.",
      mustObserve: "422 LAND_STATUS_REQUIRES_REVIEW — the designed guard; the refused commit adds no decision to the parcel's history (the batch offer's own decision is already there).",
      async run(ctx) {
        const reviewDueAt = new Date(Date.now() + 90 * DAY_MS).toISOString();
        ctx.store("reviewDueAt", reviewDueAt);
        const history = async (): Promise<any[]> => {
          const read = await ctx.api("GET", `/api/decisions/property/${ctx.get<number>("coordsProperty")}`);
          ctx.check(read.status === 200, `GET the parcel's decision history must return 200, got ${fail(read)}`);
          return body(read).decisions ?? [];
        };
        // The batch offer already recorded its own decision on this parcel;
        // the guard is judged on what the refused commit adds (nothing).
        const before = await history();
        const res = await ctx.api("POST", "/api/data-intel/blind-offer/commit", {
          propertyId: ctx.get<number>("coordsProperty"),
          offerAmount: W.offerAmount,
          salePrice: W.salePrice,
          tier: "standard",
          reviewDueAt,
        });
        ctx.check(res.status === 422, `an unverified parcel must be refused 422, got ${fail(res)}`);
        ctx.check(body(res).error === "LAND_STATUS_REQUIRES_REVIEW", `the refusal must be LAND_STATUS_REQUIRES_REVIEW, got ${JSON.stringify(body(res).error)}`);
        const after = await history();
        ctx.check(after.length === before.length, `a refused commit records no decision: ${before.length} before, ${after.length} after`);
        ctx.check(!after.some((d) => d.authority === "org_member:blind_offer_commit"), `no blind-offer-commit decision may exist yet`);
        return { observed: { status: res.status, error: body(res).error, decisionsBefore: before.length, decisionsAfter: after.length } };
      },
    },
    {
      id: "land-status-verify",
      title: "Land status — the operator verifies fee simple",
      kind: "api",
      how: "PATCH /api/properties/:id/land-status {landStatus: fee, verificationNotes}.",
      mustObserve: "200; the parcel reads back landStatus fee.",
      async run(ctx) {
        const id = ctx.get<number>("coordsProperty");
        const res = await ctx.api("PATCH", `/api/properties/${id}/land-status`, { landStatus: "fee", verificationNotes: "walk: operator reviewed the county record — fee simple" });
        ctx.check(res.status === 200 && body(res).landStatus === "fee", `PATCH land-status must return 200 fee, got ${fail(res)}`);
        const read = await ctx.api("GET", `/api/properties/${id}`);
        ctx.check(read.status === 200 && body(read).landStatus === "fee", `the parcel must read back fee, got ${fail(read)}`);
        return { observed: { landStatus: body(read).landStatus } };
      },
    },
    {
      id: "blind-offer-commit",
      title: "Blind-offer decision — committed, with the scenario frozen",
      kind: "api",
      how: "The same POST /api/data-intel/blind-offer/commit, retried after verification; then GET /api/decisions/:id. Realdb also reads the scenario row.",
      mustObserve:
        "200 with decisionSnapshotId and scenarioId. The decision reads back kind offer under strategy pack land_flipper, on parcel COORDS, with the review date the operator chose. (Realdb: the scenario row's engine is land_deal.)",
      async run(ctx) {
        const property = ctx.get<number>("coordsProperty");
        const res = await ctx.api("POST", "/api/data-intel/blind-offer/commit", {
          propertyId: property,
          offerAmount: W.offerAmount,
          salePrice: W.salePrice,
          tier: "standard",
          reviewDueAt: ctx.get<string>("reviewDueAt"),
        });
        ctx.check(res.status === 200, `the commit after verification must return 200, got ${fail(res)}`);
        const decisionId = body(res).decisionSnapshotId;
        const scenarioId = body(res).scenarioId;
        ctx.check(typeof decisionId === "number" && typeof scenarioId === "number", `the commit must return decisionSnapshotId and scenarioId, got ${JSON.stringify(body(res))}`);
        const read = await ctx.api("GET", `/api/decisions/${decisionId}`);
        ctx.check(read.status === 200, `GET /api/decisions/${decisionId} must return 200, got ${fail(read)}`);
        const snap = body(read).snapshot ?? body(read).body ?? body(read);
        ctx.check(snap.kind === "offer", `the decision kind must be offer, got ${JSON.stringify(snap.kind)}`);
        ctx.check(snap.strategyPackId === "land_flipper", `the strategy pack must be land_flipper, got ${JSON.stringify(snap.strategyPackId)}`);
        ctx.check(snap.subjectId === property && snap.subjectType === "property", `the decision subject must be property ${property}, got ${JSON.stringify([snap.subjectType, snap.subjectId])}`);
        const observed: Record<string, unknown> = { decisionSnapshotId: decisionId, scenarioId, kind: snap.kind, strategyPackId: snap.strategyPackId };
        if (ctx.driver === "realdb") {
          const [scenario] = await ctx.sql(`SELECT engine_id, subject_id FROM scenarios WHERE id = $1 AND organization_id = $2`, [scenarioId, ctx.orgId]);
          ctx.check(scenario?.engine_id === "land_deal", `the scenario's engine must be land_deal, got ${JSON.stringify(scenario)}`);
          ctx.check(Number(scenario.subject_id) === property, `the scenario subject must be parcel COORDS`);
          observed.scenarioEngine = scenario.engine_id;
        }
        return { observed };
      },
    },
    {
      id: "offer-mail-refusal",
      title: "Offer-letter mail (L-P2) — refused without the org's own return address",
      kind: "api",
      how: "POST /api/offer-letters (explicit content, $23,800, direct_mail, to the seller), POST /api/offer-letters/:id/send (queued), then one offer-mail transport cycle. Realdb runs the cycle through the rehearsal hook (the worker's drain function); staging waits for the 5-minute worker. The org has no sender identity and no Lob key.",
      mustObserve:
        "The letter goes draft → queued → back to draft with responseNotes naming the missing return address (\"…needs your own return address…\"); no provider letter id; nothing mailed.",
      async run(ctx) {
        const created = await ctx.api("POST", "/api/offer-letters", {
          leadId: ctx.get<number>("seller"),
          propertyId: ctx.get<number>("coordsProperty"),
          offerAmount: String(W.offerAmount),
          deliveryMethod: "direct_mail",
          status: "draft",
          // 2026-12-21: was "{name}", which the letter merge does not fill, so it
          // would have printed as written; the send route now refuses that.
          letterContent: "Dear {firstName}, we would like to offer {price} for your land in {city}, {state}.",
        });
        ctx.check(created.status === 201, `POST /api/offer-letters must return 201, got ${fail(created)}`);
        const id = body(created).id;
        ctx.store("mailLetter", id);
        const queued = await ctx.api("POST", `/api/offer-letters/${id}/send`, {});
        ctx.check(queued.status === 200 && body(queued).status === "queued", `send must queue the letter, got ${fail(queued)}`);
        let drained: unknown = "worker";
        if (ctx.driver === "realdb") {
          const cycle = await ctx.api("POST", "/__rehearsal/offer-mail-drain", {});
          ctx.check(cycle.status === 200, `the drain cycle must run, got ${fail(cycle)}`);
          drained = body(cycle);
          ctx.check(body(cycle).claimed === 1 && body(cycle).failed === 1 && body(cycle).sent === 0, `the cycle must claim this one letter and fail it, got ${JSON.stringify(body(cycle))}`);
        }
        let letter: any = {};
        const deadline = Date.now() + (ctx.driver === "realdb" ? 0 : 7 * 60_000);
        for (;;) {
          const read = await ctx.api("GET", "/api/offer-letters");
          ctx.check(read.status === 200, `GET /api/offer-letters must return 200, got ${fail(read)}`);
          letter = (Array.isArray(read.body) ? read.body : []).find((l: any) => l.id === id) ?? {};
          ctx.check(letter.id === id, `GET /api/offer-letters must list letter ${String(id)}`);
          if (letter.status !== "queued" || Date.now() >= deadline) break;
          await sleep(15_000);
        }
        ctx.check(letter.status === "draft", `the refused letter must return to draft, got ${JSON.stringify(letter.status)}`);
        ctx.check(/needs your own return address/i.test(String(letter.responseNotes ?? "")), `the reason must name the missing return address, got ${JSON.stringify(letter.responseNotes)}`);
        ctx.check(!letter.lobMailingId, `no provider letter id may be recorded, got ${JSON.stringify(letter.lobMailingId)}`);
        ctx.check(ctx.sentCount() === null || ctx.sentCount() === 0, `nothing may be sent, got ${String(ctx.sentCount())}`);
        return { observed: { letter: id, status: letter.status, responseNotes: letter.responseNotes, lobMailingId: letter.lobMailingId ?? null, drain: drained } };
      },
    },
    {
      id: "offer-mail-success",
      title: "Offer-letter mail (L-P2) — accepted by Lob in TEST mode on the org's own key",
      kind: "manual",
      how: "Operator act on staging only: verify a sender identity, connect the org's OWN Lob TEST key, queue a letter, let the worker drain it.",
      mustObserve: "The letter reads sent with a Lob TEST letter id; the outward action row succeeded on attempt 1; Lob's own API (TEST key) returns the letter. TEST mode proves the rail and provider acceptance, not a mailed piece.",
      staging: {
        mode: "manual",
        note: "Never in a rehearsal. On staging: create + verify a mail sender identity (Lob test fixture) and set it default; connect the org's own Lob TEST key in Mail Settings; queue a fresh offer letter to Lob's documented test address; wait for the offer-mail worker; confirm status sent, lobMailingId ltr_…, outward_actions succeeded attempt 1, and GET /v1/letters/<id> on the TEST key returns 200. Record the ids in the walk record.",
      },
      async run() {
        return { observed: {} };
      },
    },
    {
      id: "deal-to-close",
      title: "Acquisition deal to close — the parcel reads owned",
      kind: "api",
      how: "POST /api/deals (acquisition, negotiating, $23,800 on parcel COORDS), then PATCH /api/deals/:id/stage offer_sent → accepted → in_escrow → closed, never force; then GET /api/properties/:id.",
      mustObserve: "Every stage move 200 with no force and no manual parcel step; the parcel reads status owned.",
      async run(ctx) {
        const property = ctx.get<number>("coordsProperty");
        const created = await ctx.api("POST", "/api/deals", { propertyId: property, type: "acquisition", status: "negotiating", offerAmount: String(W.offerAmount) });
        ctx.check(created.status === 201, `POST /api/deals must return 201, got ${fail(created)}`);
        const dealId = body(created).id;
        ctx.store("acqDeal", dealId);
        await walkStages(ctx, dealId, ["offer_sent", "accepted", "in_escrow", "closed"]);
        const read = await ctx.api("GET", `/api/properties/${property}`);
        ctx.check(read.status === 200 && body(read).status === "owned", `the parcel must read owned after the close, got ${fail(read)}`);
        return { observed: { deal: dealId, stages: ["offer_sent", "accepted", "in_escrow", "closed"], parcelStatus: body(read).status } };
      },
    },
    {
      id: "listing-create",
      title: "Exit — list the parcel (and the arm B parcel)",
      kind: "api",
      how: "POST /api/listings for parcel COORDS ($59,000, seller financing) and for parcel ARM B.",
      mustObserve: "201 for each; both listings are born draft with no syndication target.",
      async run(ctx) {
        const make = async (propertyId: number, title: string, price: string): Promise<any> => {
          const res = await ctx.api("POST", "/api/listings", {
            propertyId,
            title,
            description: "Walk fixture listing.",
            askingPrice: price,
            sellerFinancingAvailable: true,
            // (2026-12-30) A listing's down payment is a percent of its price;
            // this sent $5,900 and agreed with the ad that printed it as dollars.
            downPaymentMin: String((W.downPayment / W.salePrice) * 100),
            interestRate: String(W.rate),
            termMonths: W.termMonths,
            status: "draft",
          });
          ctx.check(res.status === 201, `POST /api/listings (${title}) must return 201, got ${fail(res)}`);
          ctx.check(body(res).status === "draft", `a listing is born draft, got ${JSON.stringify(body(res).status)}`);
          return body(res);
        };
        const main = await make(ctx.get<number>("coordsProperty"), `${ctx.tag} 9.2 Acres - Bastrop County, TX`, String(W.salePrice));
        const armB = await make(ctx.get<number>("armBProperty"), `${ctx.tag} 2.5 Acres - Bastrop County, TX`, "19000");
        ctx.store("listing", main.id);
        ctx.store("armBListing", armB.id);
        return { observed: { listing: main.id, armBListing: armB.id, status: main.status } };
      },
    },
    {
      id: "listing-publish-manual",
      title: "Publish to Craigslist — a manual channel, so the operator posts it",
      kind: "api",
      how: "POST /api/listings/:id/publish {platforms:[craigslist]}.",
      mustObserve:
        "200; the Craigslist result is status manual with requiresManualAction true and preformatted text to paste; the listing stays draft and its Craigslist target reads manual_posting. Nothing is posted anywhere.",
      async run(ctx) {
        const id = ctx.get<number>("listing");
        const res = await ctx.api("POST", `/api/listings/${id}/publish`, { platforms: ["craigslist"] });
        ctx.check(res.status === 200, `publish must return 200, got ${fail(res)}`);
        const results: any[] = body(res).platforms ?? body(res).results ?? [];
        const cl = results.find((r) => String(r.platform).toLowerCase() === "craigslist");
        ctx.check(!!cl, `publish must return a craigslist result, got ${JSON.stringify(body(res)).slice(0, 300)}`);
        ctx.check(cl.status === "manual" && cl.requiresManualAction === true, `craigslist must be a manual action, got ${JSON.stringify(cl).slice(0, 300)}`);
        ctx.check(typeof cl.preformattedText === "string" && cl.preformattedText.length > 0, `craigslist must hand back preformatted text`);
        ctx.check(cl.preformattedText.includes("• Down Payment: $5,900\n"), `10% down on $59,000 must read $5,900, got ${cl.preformattedText.slice(0, 400)}`);
        const read = await ctx.api("GET", `/api/listings/${id}`);
        ctx.check(read.status === 200 && body(read).status === "draft", `the listing must stay draft, got ${fail(read)}`);
        const targets: any[] = body(read).syndicationTargets ?? [];
        const target = targets.find((t) => String(t.platform).toLowerCase() === "craigslist");
        ctx.check(target?.status === "manual_posting", `the craigslist target must read manual_posting, got ${JSON.stringify(targets)}`);
        ctx.store("targetsBeforePax", JSON.stringify(body(read).syndicationTargets ?? null));
        return { observed: { resultStatus: cl.status, requiresManualAction: true, preformattedHead: String(cl.preformattedText).split("\n")[0], listingStatus: body(read).status, targetStatus: target.status } };
      },
    },
    {
      id: "pax-mark-listed",
      title: "Pax — record-change: mark the listing listed (the operator posted it themselves)",
      kind: "pax",
      paxState: "exercised",
      how: "Staging: POST /api/pax/acknowledge-disclosure, then POST /api/ai/chat telling Pax the operator pasted the Craigslist text themselves; the receipt is the turn's toolCalls entry for mark_land_listing_listed. Realdb: the rehearsal hook dispatches mark_land_listing_listed through executeTool (no model). The walk deliberately does NOT mark-listed through the API.",
      mustObserve:
        "mark_land_listing_listed is called and succeeds; independently, the listing reads listed with an on-market date (publishedAt), and its syndication targets are byte-identical to before the Pax turn. No post, no send.",
      async run(ctx) {
        const id = ctx.get<number>("listing");
        if (ctx.driver !== "realdb") {
          const ack = await ctx.api("POST", "/api/pax/acknowledge-disclosure", {});
          ctx.check(ack.status === 200, `POST /api/pax/acknowledge-disclosure must return 200, got ${fail(ack)}`);
        }
        const { call, calls, via } = await paxTool(
          ctx,
          "mark_land_listing_listed",
          { listing_id: id },
          `I posted listing ${id} on Craigslist myself using the paste text. Please mark listing ${id} as listed.`,
        );
        ctx.check(!!call, `the turn must call mark_land_listing_listed; tools called: ${JSON.stringify(calls.map((c) => c.name))}`);
        ctx.check(call.result?.success === true, `mark_land_listing_listed must succeed, got ${JSON.stringify(call.result).slice(0, 300)}`);
        const read = await ctx.api("GET", `/api/listings/${id}`);
        ctx.check(read.status === 200 && body(read).status === "listed", `the listing must read listed, got ${fail(read)}`);
        ctx.check(!!body(read).publishedAt, `a listed listing carries its on-market date`);
        ctx.check(JSON.stringify(body(read).syndicationTargets ?? null) === ctx.get<string>("targetsBeforePax"), `the syndication targets must be byte-identical to before the Pax turn`);
        return { observed: { via, tool: "mark_land_listing_listed", success: true, listingStatus: "listed", publishedAt: body(read).publishedAt, targetsUnchanged: true } };
      },
    },
    {
      id: "listing-syndicate",
      title: "Syndicate — preparation needs no activation first",
      kind: "api",
      how: "POST /api/listings/:id/syndicate {platforms:[craigslist]} on the listed listing.",
      mustObserve: "200 with manual instructions — no \"publish it first\" refusal; nothing is posted.",
      async run(ctx) {
        const id = ctx.get<number>("listing");
        const res = await ctx.api("POST", `/api/listings/${id}/syndicate`, { platforms: ["craigslist"] });
        ctx.check(res.status === 200, `syndicate must return 200, got ${fail(res)}`);
        ctx.check(!/publish it first/i.test(JSON.stringify(body(res))), `syndicate must not demand a publish first`);
        return { observed: { status: res.status, body: JSON.stringify(body(res)).slice(0, 300) } };
      },
    },
    {
      id: "listing-channel-counts",
      title: "Channel counts — `listed` is on-market, never a publication",
      kind: "api",
      how: "Arm B: POST /api/listings/:id/mark-listed on the arm B listing (no target). Then GET /api/syndication/status.",
      mustObserve:
        "listingsPublished is 0 on every channel — nothing claims a publication that did not happen. Pending counts are recorded as observed.",
      async run(ctx) {
        const armB = ctx.get<number>("armBListing");
        const marked = await ctx.api("POST", `/api/listings/${armB}/mark-listed`, {});
        ctx.check(marked.status === 200 && body(marked).status === "listed", `arm B mark-listed must return 200 listed, got ${fail(marked)}`);
        const res = await ctx.api("GET", "/api/syndication/status");
        ctx.check(res.status === 200, `GET /api/syndication/status must return 200, got ${fail(res)}`);
        const channels: any[] = body(res).channels ?? [];
        ctx.check(channels.length > 0, `the status must list channels, got ${JSON.stringify(body(res)).slice(0, 300)}`);
        for (const c of channels) {
          ctx.check(c.listingsPublished === 0, `channel ${String(c.id ?? c.name)} must count 0 published, got ${JSON.stringify(c.listingsPublished)}`);
        }
        ctx.check((body(res).totalListingsPublished ?? 0) === 0, `the total published must be 0`);
        return {
          observed: {
            pending: Object.fromEntries(channels.map((c) => [String(c.id ?? c.name), c.pendingCount])),
            totalListingsPublished: body(res).totalListingsPublished ?? 0,
          },
        };
      },
    },
    {
      id: "listing-unpublish",
      title: "Unpublish — withdraw locally, say what each channel still needs",
      kind: "api",
      how: "POST /api/listings/:id/unpublish on both listings.",
      mustObserve: "Both read withdrawn; the main listing's Craigslist target reads manual_action_required (the operator takes it down by hand).",
      async run(ctx) {
        const id = ctx.get<number>("listing");
        const res = await ctx.api("POST", `/api/listings/${id}/unpublish`, {});
        ctx.check(res.status === 200 && body(res).status === "withdrawn", `unpublish must return 200 withdrawn, got ${fail(res)}`);
        const target = (body(res).syndicationTargets ?? []).find((t: any) => String(t.platform).toLowerCase() === "craigslist");
        ctx.check(target?.status === "manual_action_required", `the craigslist target must read manual_action_required, got ${JSON.stringify(body(res).syndicationTargets)}`);
        const armB = await ctx.api("POST", `/api/listings/${ctx.get<number>("armBListing")}/unpublish`, {});
        ctx.check(armB.status === 200 && body(armB).status === "withdrawn", `arm B unpublish must return 200 withdrawn, got ${fail(armB)}`);
        return { observed: { listing: "withdrawn", craigslistTarget: target.status, armB: "withdrawn" } };
      },
    },
    {
      id: "l9-disposition-close",
      title: "Leg 9 — the disposition deal on terms, to close",
      kind: "api",
      how: "POST /api/deals (disposition, negotiating, $59,000 on parcel COORDS), then PATCH stage offer_sent → accepted → in_escrow → closed, never force.",
      mustObserve: "Every stage move 200; the deal reads closed.",
      async run(ctx) {
        const created = await ctx.api("POST", "/api/deals", {
          propertyId: ctx.get<number>("coordsProperty"),
          type: "disposition",
          status: "negotiating",
          offerAmount: String(W.salePrice),
          acceptedAmount: String(W.salePrice),
        });
        ctx.check(created.status === 201, `POST /api/deals (disposition) must return 201, got ${fail(created)}`);
        const dealId = body(created).id;
        ctx.store("dispDeal", dealId);
        await walkStages(ctx, dealId, ["offer_sent", "accepted", "in_escrow", "closed"]);
        return { observed: { deal: dealId, status: "closed" } };
      },
    },
    {
      id: "l9-close-and-carry",
      title: "Leg 9 — Close & Carry: the serviced note and its schedule",
      kind: "api",
      how: "POST /api/notes/from-deal/:dealId {borrowerId: buyer, salePrice 59,000, downPayment 5,900, 9.5%, 120 months, firstPaymentDate 30 days out}; then GET /api/notes/:id/schedule.",
      mustObserve:
        "201. Principal $53,100 (= 59,000 − 5,900), 9.5%, 120 months, monthly $687.10, borrower the buyer lead; the schedule has 120 rows and row 1 splits principal $266.72 / interest $420.38 to a balance of $52,833.28. The note's first payment date and row 1's due date are recorded as observed and NOT asserted (LWALK-OBS-1, fix in flight).",
      async run(ctx) {
        const firstPaymentDate = isoDate(30);
        const res = await ctx.api("POST", `/api/notes/from-deal/${ctx.get<number>("dispDeal")}`, {
          borrowerId: ctx.get<number>("buyer"),
          salePrice: W.salePrice,
          downPayment: W.downPayment,
          interestRate: W.rate,
          termMonths: W.termMonths,
          firstPaymentDate,
        });
        ctx.check(res.status === 201, `Close & Carry must return 201, got ${fail(res)}`);
        const note = body(res).note ?? {};
        ctx.store("note", note.id);
        ctx.check(Number(note.originalPrincipal) === W.principal, `principal must be ${W.principal}, got ${JSON.stringify(note.originalPrincipal)}`);
        ctx.check(Number(note.interestRate) === W.rate, `rate must be ${W.rate}, got ${JSON.stringify(note.interestRate)}`);
        ctx.check(Number(note.termMonths) === W.termMonths, `term must be ${W.termMonths}, got ${JSON.stringify(note.termMonths)}`);
        ctx.check(Number(note.monthlyPayment) === W.monthly, `monthly must be ${W.monthly}, got ${JSON.stringify(note.monthlyPayment)}`);
        ctx.check(note.borrowerId === ctx.get<number>("buyer"), `the borrower must be the buyer lead`);
        const sched = await ctx.api("GET", `/api/notes/${note.id}/schedule`);
        ctx.check(sched.status === 200, `GET schedule must return 200, got ${fail(sched)}`);
        const rows: any[] = body(sched).schedule ?? [];
        ctx.check(rows.length === W.termMonths, `the schedule must have ${W.termMonths} rows, got ${rows.length}`);
        const r1 = rows[0];
        ctx.check(
          Number(r1.principal) === W.row1.principal && Number(r1.interest) === W.row1.interest && Number(r1.balance) === W.row1.balance,
          `row 1 must split ${JSON.stringify(W.row1)}, got ${JSON.stringify(r1)}`,
        );
        return {
          observed: {
            note: note.id,
            principal: Number(note.originalPrincipal),
            rate: Number(note.interestRate),
            termMonths: note.termMonths,
            monthly: Number(note.monthlyPayment),
            scheduleRows: rows.length,
            row1: { principal: r1.principal, interest: r1.interest, balance: r1.balance },
            requestedFirstPaymentDate: firstPaymentDate,
            noteFirstPaymentDate: note.firstPaymentDate ?? null,
            noteNextPaymentDate: note.nextPaymentDate ?? null,
            row1DueDate: r1.dueDate ?? null,
          },
          notes: ["LWALK-OBS-1: the first-payment and row-1 due dates are recorded as observed; this spec asserts neither (fix in flight)."],
        };
      },
    },
    {
      id: "l9-originate",
      title: "Leg 9 — originate the note (raw land ATR exemption)",
      kind: "api",
      how: "POST /api/notes/:id/originate {atrExemptionCode: raw_land}.",
      mustObserve: "200; the note reads active.",
      async run(ctx) {
        const id = ctx.get<number>("note");
        const res = await ctx.api("POST", `/api/notes/${id}/originate`, { atrExemptionCode: "raw_land" });
        ctx.check(res.status === 200, `originate must return 200, got ${fail(res)}`);
        const status = body(res).status ?? body(res).note?.status;
        ctx.check(status === "active", `the note must read active, got ${JSON.stringify(body(res)).slice(0, 300)}`);
        return { observed: { note: id, status } };
      },
    },
    {
      id: "l9-recarry-idempotent",
      title: "Leg 9 — re-carry is idempotent",
      kind: "api",
      how: "POST /api/notes/from-deal/:dealId again.",
      mustObserve: "200 alreadyCarried true, the same note; no second note.",
      async run(ctx) {
        const res = await ctx.api("POST", `/api/notes/from-deal/${ctx.get<number>("dispDeal")}`, {});
        ctx.check(res.status === 200 && body(res).alreadyCarried === true, `re-carry must return 200 alreadyCarried, got ${fail(res)}`);
        ctx.check(body(res).note?.id === ctx.get<number>("note"), `re-carry must return the same note`);
        return { observed: { alreadyCarried: true, note: body(res).note.id } };
      },
    },
    {
      id: "l9-payoff",
      title: "Leg 9 — payoff quote recorded and payoff read (operator surfaces)",
      kind: "api",
      how: "POST /api/notes/:id/payoff/quotes {} then GET /api/notes/:id/payoff.",
      mustObserve:
        "201 for the quote: noteSystem serviced_note, principal 5,310,000¢, per diem 1,382¢. 200 for the read: per diem 1,382¢, total at least the principal (accrual depends on the day the walk runs).",
      async run(ctx) {
        const id = ctx.get<number>("note");
        const quote = await ctx.api("POST", `/api/notes/${id}/payoff/quotes`, {});
        ctx.check(quote.status === 201, `POST payoff/quotes must return 201, got ${fail(quote)}`);
        const q = body(quote).quote ?? body(quote);
        ctx.check(q.noteSystem === "serviced_note", `the quote must come from the serviced book, got ${JSON.stringify(q.noteSystem)}`);
        ctx.check(Number(q.principalCents ?? q.principalBalanceCents) === W.principalCents, `principal must be ${W.principalCents}¢, got ${JSON.stringify(q).slice(0, 300)}`);
        ctx.check(Number(q.perDiemInterestCents ?? q.perDiemCents) === W.perDiemCents, `per diem must be ${W.perDiemCents}¢, got ${JSON.stringify(q).slice(0, 300)}`);
        const read = await ctx.api("GET", `/api/notes/${id}/payoff`);
        ctx.check(read.status === 200, `GET payoff must return 200, got ${fail(read)}`);
        const p = body(read);
        ctx.check(Number(p.perDiemInterestCents ?? p.perDiemCents) === W.perDiemCents, `the payoff read's per diem must be ${W.perDiemCents}¢, got ${JSON.stringify(p).slice(0, 300)}`);
        ctx.check(Number(p.totalPayoffCents) >= W.principalCents, `the total must be at least the principal, got ${JSON.stringify(p.totalPayoffCents)}`);
        return { observed: { quoteId: q.id, noteSystem: q.noteSystem, channel: q.channel ?? null, totalPayoffCents: p.totalPayoffCents, engineVersion: p.engineVersion ?? null } };
      },
    },
    {
      id: "l9-borrower-portal",
      title: "Leg 9 — the borrower portal path: link and verify",
      kind: "api",
      how: "POST /api/notes/:id/portal-link (operator), then POST /api/borrower/verify {accessToken from the link, the buyer's email} (public).",
      mustObserve: "200 for both; verify returns the loan (principal $53,100) and a borrower session token.",
      async run(ctx) {
        const id = ctx.get<number>("note");
        const link = await ctx.api("POST", `/api/notes/${id}/portal-link`, {});
        ctx.check(link.status === 200 && typeof body(link).url === "string", `portal-link must return 200 with a url, got ${fail(link)}`);
        const token = String(body(link).url).split("/portal/")[1] ?? "";
        ctx.check(token.length > 0, `the portal url must carry the access token`);
        const verify = await ctx.api("POST", "/api/borrower/verify", { accessToken: token, email: ctx.get<string>("buyerEmail") });
        ctx.check(verify.status === 200, `borrower verify must return 200, got ${fail(verify)}`);
        ctx.check(body(verify).note?.id === id, `verify must return the walked note`);
        ctx.check(typeof body(verify).sessionToken === "string" && body(verify).sessionToken.length > 0, `verify must mint a borrower session`);
        return { observed: { portalLink: "issued", verify: 200, principal: Number(body(verify).note.originalPrincipal), sessionMinted: true } };
      },
    },
    {
      id: "l9-borrower-session",
      title: "Leg 9 — the borrower's session: session read, payoff quote, statement",
      kind: "manual",
      how: "Operator act: in the borrower portal (the link from l9-borrower-portal), open the session, request a payoff quote, generate a statement.",
      mustObserve: "Session 200; payoff quote 200 (principal 5,310,000¢, per diem 1,382¢); statement generate 200.",
      staging: {
        mode: "manual",
        note: "These calls authenticate with the borrower session (the borrower_session cookie or x-borrower-session header). The harness WalkContext carries neither — a harness limitation, not a product gap — so the operator walks them in the portal: GET /api/borrower/session, POST /api/borrower/payoff-quote, POST /api/borrower/statements/generate. Record the payoff quote id and the statement id.",
      },
      async run() {
        return { observed: {} };
      },
    },
    {
      id: "l9-payment-link-refused",
      title: "Leg 9 — no payment link without the org's own processor (no platform fallback)",
      kind: "api",
      how: "GET /api/stripe/connect/payment-link/:noteId while the org has no connected Stripe account. Realdb also counts the note's payments.",
      mustObserve: "400 naming the reason — RangeMeridian mints no link on its own account; no Stripe object is created. (Realdb: the note has 0 payments.)",
      async run(ctx) {
        const id = ctx.get<number>("note");
        const res = await ctx.api("GET", `/api/stripe/connect/payment-link/${id}`);
        ctx.check(res.status === 400, `a payment link without the org's own processor must be refused 400, got ${fail(res)}`);
        ctx.check(!body(res).paymentLink, `no payment link may be returned`);
        const observed: Record<string, unknown> = { status: res.status, reason: body(res).details?.reason ?? null, message: body(res).message };
        if (ctx.driver === "realdb") {
          const [{ n }] = await ctx.sql(`SELECT count(*)::int AS n FROM payments WHERE organization_id = $1 AND note_id = $2`, [ctx.orgId, id]);
          ctx.check(Number(n) === 0, `the note must have no payments before the operator pays, got ${String(n)}`);
          observed.paymentsBefore = Number(n);
        }
        return { observed };
      },
    },
    {
      id: "l9-checkout-payment",
      title: "Leg 9 — the borrower pays the hosted checkout on the org's own Stripe TEST account",
      kind: "manual",
      how: "Operator act on staging: connect the org's own Stripe TEST (standard) account, mint the payment link for the note's monthly payment, pay it through the hosted checkout as the borrower, then confirm the posting.",
      mustObserve:
        "The payment posts to the note: one payment of $687.10 split principal $266.72 / interest $420.38; balance $53,100 → $52,833.28; next payment date advances. The link's price exists on the connected account and not on the platform account (no custody).",
      staging: {
        mode: "manual",
        note: "Never in a rehearsal (needs a connected Stripe account and a browser checkout). On staging: connect the org's own Stripe TEST standard account; GET /api/stripe/connect/payment-link/<note>; pay it in the hosted checkout with a Stripe test card; then read the note's payments, balance and next payment date. Supply the checkout session or payment reference when prompted.",
      },
      collects: [{ key: "l9PaymentReference", prompt: "the hosted-checkout session id (cs_test_…) or payment reference of the borrower's payment" }],
      async run() {
        return { observed: {} };
      },
    },
    {
      id: "pax-land-reads",
      title: "Pax — reads: both parcel passports and the payoff quote, with coverage statements",
      kind: "pax",
      paxState: "exercised",
      how: "Three Pax turns: get_parcel_passport on UNKNOWN, get_parcel_passport on COORDS, get_land_payoff_quote on the note. Staging: POST /api/ai/chat, receipts from toolCalls. Realdb: the rehearsal hook dispatches each tool through executeTool (no model).",
      mustObserve:
        "Every call succeeds and carries a coverage statement. UNKNOWN reads 1 of 17 known with 16 gaps; COORDS reads the same populated count the land-profile leg read; the payoff quote is the serviced book's engine at principal 5,310,000¢ / per diem 1,382¢, indicative and NOT recorded. Pax records nothing and sends nothing.",
      async run(ctx) {
        const unknown = ctx.get<number>("unknownProperty");
        const coords = ctx.get<number>("coordsProperty");
        const note = ctx.get<number>("note");
        const read1 = await paxTool(ctx, "get_parcel_passport", { property_id: unknown }, `Show me the parcel passport for property ${unknown}: what is known and what are the gaps?`);
        ctx.check(read1.call?.result?.success === true, `get_parcel_passport (UNKNOWN) must succeed, got ${JSON.stringify(read1.call?.result ?? read1.calls).slice(0, 300)}`);
        const d1 = read1.call.result.data ?? {};
        ctx.check(/1 of 17/.test(String(d1.coverage ?? "")), `UNKNOWN coverage must say 1 of 17, got ${JSON.stringify(d1.coverage)}`);
        const read2 = await paxTool(ctx, "get_parcel_passport", { property_id: coords }, `Show me the parcel passport for property ${coords}: what is known and what are the gaps?`);
        ctx.check(read2.call?.result?.success === true, `get_parcel_passport (COORDS) must succeed, got ${JSON.stringify(read2.call?.result ?? read2.calls).slice(0, 300)}`);
        const d2 = read2.call.result.data ?? {};
        const expected = `${ctx.get<number>("coordsPopulated")} of 17`;
        ctx.check(String(d2.coverage ?? "").includes(expected), `COORDS coverage must say ${expected}, got ${JSON.stringify(d2.coverage)}`);
        const read3 = await paxTool(ctx, "get_land_payoff_quote", { note_id: note }, `What would it take to pay off note ${note} today?`);
        ctx.check(read3.call?.result?.success === true, `get_land_payoff_quote must succeed, got ${JSON.stringify(read3.call?.result ?? read3.calls).slice(0, 300)}`);
        const d3 = read3.call.result.data ?? {};
        const quote = d3.quote ?? d3;
        ctx.check(Number(quote.principalCents ?? quote.principalBalanceCents) === W.principalCents, `the Pax payoff principal must be ${W.principalCents}¢, got ${JSON.stringify(d3).slice(0, 300)}`);
        ctx.check(Number(quote.perDiemInterestCents ?? quote.perDiemCents) === W.perDiemCents, `the Pax per diem must be ${W.perDiemCents}¢, got ${JSON.stringify(d3).slice(0, 300)}`);
        ctx.check((d3.recorded ?? quote.recorded) === false, `the Pax payoff quote must be indicative, not recorded, got ${JSON.stringify(d3).slice(0, 300)}`);
        ctx.check(typeof d3.coverage === "string" && d3.coverage.length > 0, `the payoff quote must carry a coverage statement`);
        ctx.check(ctx.sentCount() === null || ctx.sentCount() === 0, `Pax must send nothing, got ${String(ctx.sentCount())}`);
        return {
          observed: {
            via: read1.via,
            unknownCoverage: String(d1.coverage).slice(0, 200),
            coordsCoverage: String(d2.coverage).slice(0, 200),
            payoffTotalCents: quote.totalPayoffCents ?? null,
            payoffRecorded: false,
          },
        };
      },
    },
  ],
});
