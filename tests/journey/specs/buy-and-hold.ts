/**
 * Buy-and-hold journey walk — the declarative spec (journey-proof harness).
 *
 * Encodes the org-146 one-org harness re-walk
 * (docs/evidence/2026-12-03/buy-and-hold-journey-walk.md, "HARNESS
 * RE-WALK"), plus the two legs the scorecard asks for that the walk never
 * had: the seller's rent-roll import (server/routes-rent-roll-import.ts,
 * never walked before this spec) and the payment legs as named operator
 * acts.
 *
 * The loop: onboard → property → rental underwrite (a decision with a
 * review date) → units, tenants, leases → a fixture workflow on
 * `rent.received` → scheduled charges → the daily cycle's late-rent trigger
 * → a payment the landlord received on their own rails, observed through
 * `rent.received` → Pax reads + one record-change → the two typed Stripe
 * refusals → the hosted payment legs → the rent-roll import → Finance and
 * rent-roll reads → the importer's malformed rows.
 *
 * WHAT RUNS WHERE — nothing is rounded up:
 * - The realdb rehearsal runs every leg whose act exists without a model,
 *   a browser or Stripe. Three legs are realdb-manual (recorded NOT RUN
 *   there): Pax (no model in a rehearsal), the `processor_charges_disabled`
 *   refusal (needs Stripe's live answer on a real connected account), and
 *   the post-payment verification (no hosted payment happened).
 * - The payment legs are `manual` everywhere: a hosted Stripe Checkout and
 *   hosted Connect onboarding are browser acts. The operator collects each
 *   checkout session id; the walk never simulates a payment as a pass.
 * - The late-rent trigger has no product route: it lives in `runRentCycle`,
 *   the daily job's own entry point. The rehearsal reaches that function
 *   through the realdb driver's job hook (drivers/realdb-jobs.ts); on
 *   staging the operator runs the deployed function in-machine, as the
 *   2026-11-26 walk did.
 *
 * FENCES CARRIED INTO THE SPEC
 * - Nothing is sent. The fixture workflow carries ONE in-app notification
 *   action and no email or text action; every person is an `@example.test`
 *   fixture.
 * - No real money moves. The recorded payment is a record of money the
 *   landlord says they received on their own rails; the hosted legs are
 *   Stripe TEST mode on the org's own connected account.
 *
 * DATES: every lease date derives from the run's own clock in UTC, so which
 * charges are late is a property of the walk, not of the day the spec was
 * written. The generator bills through the account's own today, so the walk's
 * account is put on UTC first: on Eastern time the walk failed every evening
 * of a month's last day, when it was already the 1st in UTC (2027-01-01).
 */
import { defineWalkSpec } from "../walk-spec";
import type { StepObservation, WalkContext, WalkSpec } from "../walk-spec";

const DAY_MS = 86_400_000;

function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** First day of this UTC month, offset by `monthsBack`. */
function firstOfMonthUtc(monthsBack: number): string {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - monthsBack, 1)).toISOString().slice(0, 10);
}

/** Whole days from `dueIso` to today (UTC), the cycle's own arithmetic. */
function daysPastDue(dueIso: string): number {
  const today = new Date(`${todayUtc()}T00:00:00.000Z`).getTime();
  const due = new Date(`${dueIso.slice(0, 10)}T00:00:00.000Z`).getTime();
  return Math.floor((today - due) / DAY_MS);
}

function body(res: { body: any }): any {
  return res.body ?? {};
}

function fail(res: { status: number; body: any }): string {
  return `${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`;
}

/** The three hand-entered leases (the walk's A/B/C). */
export const BH_LEASES = [
  { key: "A", tenant: { firstName: "BHWalk", lastName: "TenantAlpha" }, rentCents: 150_000, dueDay: 28, monthsBack: 0 },
  { key: "B", tenant: { firstName: "BHWalk", lastName: "TenantBeta" }, rentCents: 120_000, dueDay: 28, monthsBack: 0 },
  // C started a month earlier and is due on the 1st: last month's charge is
  // always well past any grace, so the late trigger always has a finding.
  { key: "C", tenant: { firstName: "BHWalk", lastName: "TenantGamma" }, rentCents: 90_000, dueDay: 1, monthsBack: 1 },
] as const;

/**
 * The seller's rent roll, as the operator pastes it into the units panel:
 * `label, tenant first, tenant last, monthly rent`, one row per unit (the
 * short form of the fixed columns `parseRentRollPaste` reads, in
 * shared/rental/unitInventory.ts). A row with both name columns empty is a
 * vacant unit, and its rent is the asking rent.
 */
export const RENT_ROLL_CSV = ["101, Rhea, Synthetic, 1250", "102, , , 1100", "103, Omar, Synthetic, 975"].join("\n") + "\n";

/**
 * The payload the units panel posts for that CSV. Spelled out rather than
 * parsed — a spec imports nothing — and the rehearsal test pins it equal to
 * `parseRentRollPaste(RENT_ROLL_CSV).rows`, so the leg posts exactly what
 * the product's own parser would.
 */
export const RENT_ROLL_ROWS = [
  { unit: "101", tenantFirst: "Rhea", tenantLast: "Synthetic", rentCents: 125_000, isVacant: false },
  { unit: "102", tenantFirst: undefined, tenantLast: undefined, rentCents: 110_000, isVacant: true },
  { unit: "103", tenantFirst: "Omar", tenantLast: "Synthetic", rentCents: 97_500, isVacant: false },
];

/** The account keeps the calendar this spec counts its dates on. The rehearsal's driver makes its account on UTC. */
async function keepUtc(ctx: WalkContext): Promise<void> {
  const res = await ctx.api("PATCH", "/api/organization", { timezone: "Etc/UTC" });
  ctx.check(res.status === 200, `the account must take the walk's time zone, got ${fail(res)}`);
}

async function createProperty(ctx: WalkContext, key: string, extra: Record<string, unknown>): Promise<number> {
  const res = await ctx.api("POST", "/api/properties", {
    apn: `${ctx.tag}-${key}`,
    county: "Harris",
    state: "TX",
    // A string: the walk's first attempt in 2026-11 was refused for a numeric sizeAcres.
    sizeAcres: "0.25",
    city: "Houston",
    zip: "77002",
    status: "owned",
    ...extra,
  });
  ctx.check(res.status === 201, `POST /api/properties (${key}) must return 201, got ${fail(res)}`);
  const id = body(res).id;
  ctx.check(typeof id === "number", `POST /api/properties (${key}) must return the property id`);
  return id;
}

async function ledger(ctx: WalkContext, leaseId: string): Promise<any> {
  const res = await ctx.api("GET", `/api/leases/${leaseId}/ledger`);
  ctx.check(res.status === 200, `GET /api/leases/${leaseId}/ledger must return 200, got ${fail(res)}`);
  return body(res);
}

async function unitsOn(ctx: WalkContext, propertyId: number): Promise<any[]> {
  const res = await ctx.api("GET", `/api/rentals/properties/${propertyId}/units`);
  ctx.check(res.status === 200, `GET units for property ${propertyId} must return 200, got ${fail(res)}`);
  return body(res).units ?? [];
}

async function leasesOn(ctx: WalkContext, propertyId: number): Promise<any[]> {
  const res = await ctx.api("GET", `/api/leases?propertyId=${propertyId}`);
  ctx.check(res.status === 200, `GET /api/leases?propertyId=${propertyId} must return 200, got ${fail(res)}`);
  return body(res).leases ?? [];
}

async function waitForWorkflowRuns(ctx: WalkContext, workflowId: number, atLeast: number): Promise<any[]> {
  // rent.received is emitted post-commit, fire-and-forget: poll, bounded.
  let runs: any[] = [];
  for (let i = 0; i < 40; i++) {
    const res = await ctx.api("GET", `/api/workflows/${workflowId}/runs`);
    ctx.check(res.status === 200, `GET /api/workflows/${workflowId}/runs must return 200, got ${fail(res)}`);
    runs = Array.isArray(res.body) ? res.body : [];
    if (runs.length >= atLeast && runs.every((r) => r.status !== "running" && r.status !== "pending")) return runs;
    await new Promise((r) => setTimeout(r, 250));
  }
  return runs;
}

/** The landlord receipt BH-2 provisions on rent.received (shared/business-types.ts, buy_and_hold). */
export const RENT_RECEIPT_TEMPLATE_ID = "tpl_landlord_rent_received_receipt";

/**
 * The provisioned rent receipt fires on the same rent.received as the
 * fixture. Its email goes to the tenant, a counterparty, and counterparty mail
 * goes out only under the org's OWN connected identity (BYO, founder decision
 * 2026-07-17). The walk org connects none, so the run must record the email
 * step as "unavailable" (emailSent false, the connect-your-email reason), still
 * post its in-app notice, and end "completed_with_gaps" — never "completed",
 * which would claim a receipt went out.
 *
 * On staging the org was provisioned through the wizard, so the receipt MUST
 * be in the manifest: an empty manifest there is a failure, not a pass over
 * nothing. The rehearsal provisions no templates, so there it is recorded as
 * not provisioned. A manifest that names other templates but not the receipt
 * fails on either driver.
 */
async function observeProvisionedReceipt(ctx: WalkContext, paymentId: number): Promise<Record<string, unknown>> {
  const org = await ctx.api("GET", "/api/organization");
  ctx.check(org.status === 200, `GET /api/organization must return 200, got ${fail(org)}`);
  const manifest: any[] = body(org).onboardingData?.provisionedWorkflowTemplates ?? [];
  const entry = manifest.find((e) => e?.templateId === RENT_RECEIPT_TEMPLATE_ID);
  if (!entry) {
    ctx.check(
      ctx.driver !== "staging" && manifest.length === 0,
      `the provisioned set must include ${RENT_RECEIPT_TEMPLATE_ID} (driver ${ctx.driver}), got ${JSON.stringify(manifest.map((e) => e?.templateId))}`,
    );
    return { provisioned: false };
  }
  const runs = await waitForWorkflowRuns(ctx, entry.workflowId, 1);
  const mine = runs.filter((r) => r.triggerData?.data?.paymentId === paymentId);
  ctx.check(mine.length === 1, `the provisioned receipt must run exactly once for payment ${paymentId}, got ${mine.length} of ${runs.length}`);
  const run = mine[0];
  ctx.check(run.triggerData?.event === "rent.received", `the receipt run must be rent.received, got ${JSON.stringify(run.triggerData?.event)}`);
  const log: any[] = Array.isArray(run.executionLog) ? run.executionLog : [];
  const email = log.filter((e) => e?.actionType === "send_email");
  const notice = log.filter((e) => e?.actionType === "send_notification");
  ctx.check(email.length === 1 && notice.length === 1, `the receipt must log one email and one notice step, got ${JSON.stringify(log.map((e) => e?.actionType))}`);
  ctx.check(
    email[0].status === "unavailable" && email[0].result?.emailSent === false,
    `with no connected identity the receipt email must be unavailable and unsent, got ${JSON.stringify({ status: email[0].status, emailSent: email[0].result?.emailSent })}`,
  );
  ctx.check(
    /connect your email/i.test(String(email[0].result?.reason ?? "")),
    `the refusal must tell the operator to connect their email, got ${JSON.stringify(email[0].result?.reason)}`,
  );
  ctx.check(notice[0].status === "completed", `the in-app notice must still post, got ${JSON.stringify(notice[0].status)}`);
  ctx.check(run.status === "completed_with_gaps", `the run must end completed_with_gaps, never completed, got ${JSON.stringify(run.status)}`);
  return { provisioned: true, workflowId: entry.workflowId, runId: run.id, runStatus: run.status, email: email[0].status, notice: notice[0].status };
}

const PAX_DISCLOSURE = "/api/pax/acknowledge-disclosure";

async function paxTurn(ctx: WalkContext, message: string, tools: string[]): Promise<{ called: string[]; calls: any[] }> {
  const chat = await ctx.api("POST", "/api/ai/chat", { message });
  ctx.check(chat.status === 200, `POST /api/ai/chat must return 200, got ${fail(chat)}`);
  const calls: any[] = body(chat).toolCalls ?? [];
  const called = calls.map((c) => c.name);
  for (const t of tools) {
    const call = calls.find((c) => c.name === t);
    ctx.check(!!call, `the turn must call ${t}; tools called: ${JSON.stringify(called)}`);
    ctx.check(call.result?.success === true, `${t} must succeed, got ${JSON.stringify(call.result).slice(0, 300)}`);
  }
  return { called, calls };
}

export const buyAndHoldWalk: WalkSpec = defineWalkSpec({
  id: "buy-and-hold",
  vertical: "buy_and_hold",
  title: "Buy-and-hold journey — underwrite to the rent loop, the rent-roll import and the landlord's own rails",
  version: 1,
  fences: { noSend: true, noRealMoney: true, stagingOnly: true },
  org: { businessType: "buy_and_hold", nameSuffix: "Rentals Co", timezone: "UTC", skipSampleData: true },
  realdbRoutes: [
    { kind: "register", module: "../../../server/routes-properties", exportName: "registerPropertyRoutes" },
    { kind: "router", module: "../../../server/routes-buy-and-hold-underwriting", mount: "/api/buy-and-hold" },
    { kind: "router", module: "../../../server/routes-decisions", mount: "/api/decisions" },
    { kind: "register", module: "../../../server/routes-rentals", exportName: "registerRentalRoutes" },
    { kind: "register", module: "../../../server/routes-rent-ledger", exportName: "registerRentLedgerRoutes" },
    { kind: "register", module: "../../../server/routes-rent-roll-import", exportName: "registerRentRollImportRoutes" },
    { kind: "register", module: "../../../server/routes-communications", exportName: "registerCommunicationRoutes" },
    // GET /api/organization — the rent-received-workflow leg reads the
    // onboarding manifest (provisionedWorkflowTemplates) through it.
    { kind: "register", module: "../../../server/routes-organization", exportName: "registerOrganizationRoutes" },
    // The job hook: runRentCycle, the daily job's own entry point. Rehearsal-only.
    { kind: "router", module: "./realdb-jobs", mount: "/__walk/jobs" },
  ],
  cleanupTables: [
    "activity_log",
    "notifications",
    "event_mesh_events",
    "workflows",
    "rent_payment_allocations",
    "rent_payments",
    "rent_charges",
    "lease_tenants",
    "rental_leases",
    "tenants",
    "rental_units",
    "decision_snapshots",
    "scenarios",
    "properties",
  ],
  steps: [
    {
      id: "onboard",
      title: "Onboard — a fresh buy_and_hold org, no sample data",
      kind: "api",
      how: "Rehearsal: the driver provisions the org as buy_and_hold with onboarding complete; the step reads it back and confirms the rental book is empty. Staging: the wizard's own sequence — needs-onboarding, PATCH organization, POST /api/onboarding/provision {buy_and_hold}, PUT /api/me/persona landlord, POST /api/onboarding/complete {seedSampleData:false} — then the provisioning census.",
      mustObserve:
        "The org is buy_and_hold with onboarding complete, and it holds no leases and no rent charges (no sample data). Staging also: needs-onboarding flips true → false, provisioning answers organizationUpdated true, and the workflow census is recorded as observed (the 2026-11-26 walk found 0 landlord workflow templates installed — a (d) finding, recorded, not asserted away).",
      async run(ctx) {
        const [org] = await ctx.sql(`SELECT onboarding_completed, onboarding_data->>'businessType' AS business_type FROM organizations WHERE id = $1`, [ctx.orgId]);
        ctx.check(org?.business_type === "buy_and_hold", `the org must be buy_and_hold, got ${JSON.stringify(org)}`);
        ctx.check(org?.onboarding_completed === true, "onboarding must be complete");
        const leases = await ctx.api("GET", "/api/leases");
        ctx.check(leases.status === 200 && (body(leases).leases ?? []).length === 0, `a fresh org holds no leases, got ${fail(leases)}`);
        const [charges] = await ctx.sql(`SELECT count(*)::int AS n FROM rent_charges WHERE organization_id = $1`, [ctx.orgId]);
        ctx.check(charges.n === 0, `a fresh org holds no rent charges, got ${charges.n}`);
        return { observed: { orgId: ctx.orgId, businessType: org.business_type, onboardingCompleted: true, leases: 0, rentCharges: 0 } };
      },
      async stagingRun(ctx) {
        const before = await ctx.api("GET", "/api/me/needs-onboarding");
        ctx.check(before.status === 200 && body(before).needsOnboarding === true, `a fresh persona must need onboarding, got ${fail(before)}`);
        const patch = await ctx.api("PATCH", "/api/organization", { name: `${ctx.tag} Rentals Co` });
        ctx.check(patch.status === 200, `PATCH /api/organization must return 200, got ${fail(patch)}`);
        const provision = await ctx.api("POST", "/api/onboarding/provision", { businessType: "buy_and_hold" });
        ctx.check(provision.status === 200 && body(provision).organizationUpdated === true, `provisioning must update the org, got ${fail(provision)}`);
        await keepUtc(ctx);
        const persona = await ctx.api("PUT", "/api/me/persona", { persona: "landlord" });
        ctx.check(persona.status === 200, `PUT /api/me/persona must return 200, got ${fail(persona)}`);
        const complete = await ctx.api("POST", "/api/onboarding/complete", { businessType: "buy_and_hold", seedSampleData: false });
        ctx.check(complete.status === 200, `POST /api/onboarding/complete must return 200, got ${fail(complete)}`);
        const after = await ctx.api("GET", "/api/me/needs-onboarding");
        ctx.check(body(after).needsOnboarding === false, `after completing, needsOnboarding must be false, got ${JSON.stringify(body(after))}`);
        const org = await ctx.api("GET", "/api/organization");
        const businessType = body(org).onboardingData?.businessType;
        ctx.check(businessType === "buy_and_hold", `org onboardingData.businessType must be buy_and_hold, got ${JSON.stringify(businessType)}`);
        const leases = await ctx.api("GET", "/api/leases");
        ctx.check((body(leases).leases ?? []).length === 0, `a fresh org holds no leases, got ${fail(leases)}`);
        const workflows = await ctx.api("GET", "/api/workflows");
        const installed = Array.isArray(workflows.body) ? workflows.body.length : null;
        return {
          observed: { orgId: ctx.orgId, provisioned: body(provision).provisioned, businessType, leases: 0, workflowsInstalledByProvisioning: installed },
          notes: ["The workflow census is recorded, not asserted here: the 2026-11-26 walk found 0 landlord workflow templates installed; BH-2 (05e64e85e) since installs the declared set, and the fixture step reconciles the org's workflow list against the provisioning manifest."],
        };
      },
    },
    {
      id: "property",
      title: "Property — the walk's rental, through the product",
      kind: "api",
      how: "POST /api/properties (Houston TX, sizeAcres as a string, yearBuilt 2001 — post-1978, so no lead-paint gate).",
      mustObserve: "201 with the property id.",
      async run(ctx) {
        const id = await createProperty(ctx, "001", { address: "226 BH Walk Way", yearBuilt: 2001 });
        ctx.store("property", id);
        return { observed: { propertyId: id } };
      },
    },
    {
      id: "underwrite",
      title: "Rental underwrite — a decision with a review date",
      kind: "api",
      how: "POST /api/buy-and-hold/underwrite on the property: $185,000 all-cash, $1,500/mo rent, 5% vacancy, $450/mo fixed costs, 8% management, 10% reserves; choice acquire; review date 21 days out. Then GET /api/decisions/:id.",
      mustObserve:
        "200 with a scenario and a decision; the frozen rental_acquisition metrics are the engine's arithmetic on the stated inputs (annual NOI 862,200¢, cap rate 0.0466); the decision reads back under the buy_and_hold pack with choice acquire and the review date as given.",
      async run(ctx) {
        const reviewDueAt = new Date(Date.now() + 21 * DAY_MS).toISOString();
        const res = await ctx.api("POST", "/api/buy-and-hold/underwrite", {
          propertyId: ctx.get<number>("property"),
          inputs: { purchasePriceCents: 18_500_000, monthlyRentCents: 150_000, vacancyPct: 5, monthlyFixedExpensesCents: 45_000, managementPct: 8, reservesPct: 10 },
          kind: "acquire",
          choice: "acquire",
          rationale: "Walk fixture: cash flow clears the floor at this price.",
          reviewDueAt,
        });
        ctx.check(res.status === 200, `POST /api/buy-and-hold/underwrite must return 200, got ${fail(res)}`);
        const r = body(res);
        ctx.check(typeof r.decisionId === "number" && typeof r.scenarioId === "number", `underwrite must return a decision and a scenario, got ${JSON.stringify(r).slice(0, 300)}`);
        const metric = (id: string) => (r.metrics ?? []).find((m: any) => m.id === id)?.value;
        // NOI = EGI (1,500 × 12 × 0.95 = 17,100) − opex (450 × 12 + 8% + 10% of EGI = 8,478) = 8,622.
        ctx.check(metric("annual_noi") === 862_200, `annual NOI must be 862200 cents, got ${JSON.stringify(metric("annual_noi"))}`);
        ctx.check(Math.abs(Number(metric("cap_rate")) - 862_200 / 18_500_000) < 1e-9, `cap rate must be NOI ÷ price, got ${JSON.stringify(metric("cap_rate"))}`);
        ctx.store("decision", r.decisionId);
        const dec = await ctx.api("GET", `/api/decisions/${r.decisionId}`);
        ctx.check(dec.status === 200, `GET /api/decisions/:id must return 200, got ${fail(dec)}`);
        const snapshot = JSON.stringify(body(dec).snapshot ?? {});
        ctx.check(snapshot.includes("buy_and_hold"), `the decision must sit under the buy_and_hold pack, got ${snapshot.slice(0, 300)}`);
        ctx.check(snapshot.includes(reviewDueAt.slice(0, 16)), `the decision must carry the review date ${reviewDueAt}, got ${snapshot.slice(0, 400)}`);
        return {
          observed: { decisionId: r.decisionId, scenarioId: r.scenarioId, annualNoiCents: metric("annual_noi"), capRate: metric("cap_rate"), monthlyCashFlowCents: metric("monthly_cash_flow"), reviewDueAt },
        };
      },
    },
    {
      id: "units-tenants-leases",
      title: "Units, tenants and leases — three active tenancies, entered by hand",
      kind: "api",
      how: "POST /api/rentals/properties/:id/units for A, B and C; POST /api/tenants for Alpha, Beta and Gamma (@example.test); POST /api/leases, active, TX: A $1,500 and B $1,200 from the 1st of this month due the 28th, C $900 from the 1st of last month due the 1st.",
      mustObserve:
        "Each create succeeds; the three leases read back active on the property with their exact rents and due days, linked to their units; occupancy for the property is 3 of 3; no rent charge exists yet — nothing is generated by hand.",
      async run(ctx) {
        const propertyId = ctx.get<number>("property");
        for (const l of BH_LEASES) {
          const unit = await ctx.api("POST", `/api/rentals/properties/${propertyId}/units`, { label: l.key });
          ctx.check(unit.status === 200 || unit.status === 201, `POST unit ${l.key} must succeed, got ${fail(unit)}`);
          const tenant = await ctx.api("POST", "/api/tenants", { ...l.tenant, email: `${ctx.tag}-${l.key.toLowerCase()}@example.test` });
          ctx.check(tenant.status === 201, `POST tenant ${l.key} must return 201, got ${fail(tenant)}`);
          const lease = await ctx.api("POST", "/api/leases", {
            propertyId,
            unitLabel: l.key,
            status: "active",
            startDate: firstOfMonthUtc(l.monthsBack),
            monthlyRentCents: l.rentCents,
            rentDueDayOfMonth: l.dueDay,
            state: "TX",
            tenantIds: [body(tenant).tenant.id],
          });
          ctx.check(lease.status === 201, `POST lease ${l.key} must return 201, got ${fail(lease)}`);
          ctx.check(body(lease).lease?.unitId === body(unit).unit?.id, `lease ${l.key} must link to unit ${l.key}`);
          ctx.store(`lease${l.key}`, body(lease).lease.id);
        }
        const leases = await leasesOn(ctx, propertyId);
        ctx.check(leases.length === 3 && leases.every((l) => l.status === "active"), `three active leases must read back, got ${JSON.stringify(leases.map((l) => [l.unitLabel, l.status]))}`);
        const rents = Object.fromEntries(leases.map((l) => [l.unitLabel, [Number(l.monthlyRentCents), l.rentDueDayOfMonth]]));
        ctx.check(BH_LEASES.every((l) => JSON.stringify(rents[l.key]) === JSON.stringify([l.rentCents, l.dueDay])), `rents and due days must read back exactly, got ${JSON.stringify(rents)}`);
        const occ = await ctx.api("GET", "/api/rent-roll/occupancy");
        const mine = (body(occ).byProperty ?? []).find((p: any) => p.propertyId === propertyId);
        ctx.check(mine?.rentableUnits === 3 && mine?.occupiedUnits === 3, `occupancy must be 3 of 3, got ${JSON.stringify(mine)}`);
        for (const l of BH_LEASES) {
          const led = await ledger(ctx, ctx.get<string>(`lease${l.key}`));
          ctx.check((led.charges ?? []).length === 0, `lease ${l.key} must have no charge before generation, got ${(led.charges ?? []).length}`);
        }
        return { observed: { leases: rents, occupancy: `${mine.occupiedUnits}/${mine.rentableUnits}`, chargesBeforeGeneration: 0 } };
      },
    },
    {
      id: "rent-received-workflow",
      title: "Fixture workflow — an in-app observer on rent.received",
      kind: "api",
      how: "POST /api/workflows: trigger rent.received, ONE send_notification action (in-app only — no email or text action, so the observation can send nothing). Read it back through GET /api/workflows and reconcile the list against the provisioning manifest on GET /api/organization.",
      mustObserve:
        "201, active, exactly one action of type send_notification. The org then lists exactly this workflow plus the provisioned template set — the workflow ids the org's own provenance manifest (onboardingData.provisionedWorkflowTemplates, BH-2) names, each under its manifest name — and nothing else.",
      async run(ctx) {
        const res = await ctx.api("POST", "/api/workflows", {
          name: `${ctx.tag} rent.received observer`,
          trigger: { event: "rent.received" },
          actions: [{ type: "send_notification", config: { message: "BHWALK rent received observed: {{propertyAddress}} ${{rentAmount}}" } }],
          isActive: true,
        });
        ctx.check(res.status === 201, `POST /api/workflows must return 201, got ${fail(res)}`);
        const wf = body(res);
        ctx.check(wf.isActive === true && (wf.actions ?? []).length === 1 && wf.actions[0].type === "send_notification", `the fixture must be one in-app action, got ${JSON.stringify(wf.actions)}`);
        ctx.store("workflow", wf.id);
        const list = await ctx.api("GET", "/api/workflows");
        ctx.check(list.status === 200, `GET /api/workflows must return 200, got ${fail(list)}`);
        const listed: any[] = Array.isArray(list.body) ? list.body : [];
        // Provisioning installs the vertical's declared workflow templates
        // (BH-2, 05e64e85e) and records each one in the org's provenance
        // manifest. The list is the fixture plus EXACTLY that set: a workflow
        // the manifest does not name, a manifest entry the list lacks, or a
        // second fixture all fail — the count is never the thing asserted.
        const org = await ctx.api("GET", "/api/organization");
        ctx.check(org.status === 200, `GET /api/organization must return 200, got ${fail(org)}`);
        const manifest: any[] = body(org).onboardingData?.provisionedWorkflowTemplates ?? [];
        ctx.check(Array.isArray(manifest), `the provisioning manifest must be a list, got ${JSON.stringify(manifest).slice(0, 300)}`);
        const provisionedIds = manifest.map((e) => e?.workflowId);
        ctx.check(
          provisionedIds.every((id) => Number.isInteger(id)) && new Set(provisionedIds).size === provisionedIds.length,
          `every manifest entry must name one distinct workflow id, got ${JSON.stringify(provisionedIds)}`,
        );
        const byId = (a: number, b: number) => a - b;
        const expected = [wf.id, ...provisionedIds].sort(byId);
        const actual = listed.map((w) => w.id).sort(byId);
        ctx.check(
          JSON.stringify(actual) === JSON.stringify(expected),
          `the org must list exactly the fixture plus the provisioned template set, expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
        );
        for (const e of manifest) {
          const row = listed.find((w) => w.id === e.workflowId);
          ctx.check(row?.name === e.name, `provisioned workflow ${e.workflowId} must carry its manifest name ${JSON.stringify(e.name)}, got ${JSON.stringify(row?.name)}`);
        }
        return {
          observed: {
            workflowId: wf.id,
            trigger: wf.trigger,
            actions: wf.actions.map((a: any) => a.type),
            provisionedTemplates: manifest.map((e) => ({ templateId: e.templateId, workflowId: e.workflowId })),
          },
        };
      },
    },
    {
      id: "scheduled-charges",
      title: "Scheduled charges — the rent cycle's generator, exact and idempotent",
      kind: "api",
      how: "POST /api/rent-charges/generate-scheduled (no body: through today) — the same generateScheduledCharges the daily cycle calls per org — then again; then each lease's ledger.",
      mustObserve:
        "First run inserts 4 charges totalling 450,000¢ (A and B this month; C last month and this month), no partial periods skipped. The second run inserts 0. Each ledger carries exactly its lease's months at its rent, each due on the lease's due day.",
      async run(ctx) {
        const first = await ctx.api("POST", "/api/rent-charges/generate-scheduled", {});
        ctx.check(first.status === 200, `generate-scheduled must return 200, got ${fail(first)}`);
        ctx.check(body(first).inserted === 4 && body(first).insertedTotalCents === 450_000, `the first run must insert 4 charges / 450000 cents, got ${JSON.stringify(body(first))}`);
        ctx.check((body(first).skippedPartialPeriods ?? []).length === 0, `no partial period may be skipped, got ${JSON.stringify(body(first).skippedPartialPeriods)}`);
        const second = await ctx.api("POST", "/api/rent-charges/generate-scheduled", {});
        ctx.check(second.status === 200 && body(second).inserted === 0, `a re-run must insert nothing, got ${fail(second)}`);
        const charges: Record<string, string[]> = {};
        for (const l of BH_LEASES) {
          const led = await ledger(ctx, ctx.get<string>(`lease${l.key}`));
          const rows: any[] = led.charges ?? [];
          const months = l.monthsBack === 1 ? [firstOfMonthUtc(1), firstOfMonthUtc(0)] : [firstOfMonthUtc(0)];
          ctx.check(rows.length === months.length, `lease ${l.key} must carry ${months.length} charge(s), got ${rows.length}`);
          rows.forEach((c, i) => {
            const month = String(c.chargedForMonth).slice(0, 10);
            const due = String(c.dueDate).slice(0, 10);
            ctx.check(month === months[i], `lease ${l.key} charge ${i} must be for ${months[i]}, got ${month}`);
            ctx.check(due === `${months[i].slice(0, 8)}${String(l.dueDay).padStart(2, "0")}`, `lease ${l.key} charge for ${month} must be due on day ${l.dueDay}, got ${due}`);
            ctx.check(Number(c.amountCents) === l.rentCents, `lease ${l.key} charge must be ${l.rentCents}, got ${c.amountCents}`);
          });
          charges[l.key] = rows.map((c) => `${String(c.dueDate).slice(0, 10)}:${c.amountCents}`);
        }
        return { observed: { firstRun: { inserted: 4, insertedTotalCents: 450_000 }, secondRun: { inserted: 0 }, charges } };
      },
    },
    {
      id: "late-rent-trigger",
      title: "Late-rent trigger — the daily cycle fires once per late charge, and never twice",
      kind: "api",
      how: "Rehearsal: POST /__walk/jobs/rent-cycle twice — the driver's job hook calling runRentCycle, the daily job's own entry point. Then read the org's charges' postures (GET /api/rent/aging) and, on realdb, the org's rent:late mesh rows.",
      mustObserve:
        "Exactly the charges past due beyond the TX grace (read from GET /api/late-fee-rules — 2 days) flip ok → late: always C's last-month charge, plus any this-month charge past its own grace on the run's date. One rent:late mesh event per late charge, deduped by charge + due date, priority 3, publisher rent-cycle; the second cycle publishes nothing new. No fee is charged — the trigger is a signal.",
      staging: {
        mode: "manual",
        note: "No product route runs the late half of the cycle: run the deployed runRentCycle in-machine (the daily job's entry point, as the 2026-11-26 walk did) twice, then confirm GET /api/rent/aging shows exactly C's last-month charge (plus any this-month charge past the 2-day TX grace) in legal_posture late, and that the second run published nothing.",
      },
      async run(ctx) {
        const rules = await ctx.api("GET", "/api/late-fee-rules");
        ctx.check(rules.status === 200, `GET /api/late-fee-rules must return 200, got ${fail(rules)}`);
        const tx = (body(rules).rules ?? []).find((r: any) => r.state === "TX");
        ctx.check(typeof tx?.graceDays === "number", `the TX rule must state a grace, got ${JSON.stringify(tx)}`);
        const grace: number = tx.graceDays;
        const first = await ctx.api("POST", "/__walk/jobs/rent-cycle", {});
        ctx.check(first.status === 200, `the rent cycle must run, got ${fail(first)}`);
        const second = await ctx.api("POST", "/__walk/jobs/rent-cycle", {});
        ctx.check(second.status === 200, `the second rent cycle must run, got ${fail(second)}`);
        const aging = await ctx.api("GET", "/api/rent/aging");
        ctx.check(aging.status === 200, `GET /api/rent/aging must return 200, got ${fail(aging)}`);
        const rows: any[] = body(aging).charges ?? [];
        const expectedLate = rows.filter((c) => daysPastDue(String(c.due_date)) > grace).map((c) => c.id).sort();
        const actualLate = rows.filter((c) => c.legal_posture === "late").map((c) => c.id).sort();
        const cLed = await ledger(ctx, ctx.get<string>("leaseC"));
        const cLastMonth = (cLed.charges ?? []).find((c: any) => String(c.chargedForMonth).slice(0, 10) === firstOfMonthUtc(1));
        ctx.check(!!cLastMonth, "lease C's last-month charge must exist");
        ctx.check(expectedLate.includes(cLastMonth.id), "C's last-month charge must be past grace (fixture invariant)");
        ctx.check(JSON.stringify(actualLate) === JSON.stringify(expectedLate), `exactly the charges past the ${grace}-day grace must be late; expected ${JSON.stringify(expectedLate)}, got ${JSON.stringify(actualLate)}`);
        ctx.check(rows.every((c) => Number(c.late_fee_cents) === 0), "the trigger charges no late fee");
        const mesh = await ctx.sql(
          `SELECT payload->>'chargeId' AS charge_id, payload->>'dedupeKey' AS dedupe_key, priority, publisher FROM event_mesh_events WHERE org_id = $1 AND channel = 'rent:late'`,
          [ctx.orgId],
        );
        const published = mesh.map((m) => String(m.charge_id)).sort();
        ctx.check(JSON.stringify(published) === JSON.stringify(expectedLate), `one rent:late event per late charge across BOTH runs; expected ${JSON.stringify(expectedLate)}, got ${JSON.stringify(published)}`);
        ctx.check(mesh.every((m) => Number(m.priority) === 3 && m.publisher === "rent-cycle"), `rent:late events must be priority 3 from rent-cycle, got ${JSON.stringify(mesh)}`);
        return {
          observed: {
            txGraceDays: grace,
            lateCharges: actualLate.length,
            cLastMonthLate: true,
            meshEventsForOrg: mesh.length,
            dedupeKeys: mesh.map((m) => m.dedupe_key),
            platformTotalsRun1: body(first).platformTotals,
          },
          notes: ["runRentCycle is a platform sweep: its totals cover every org in the database, so the leg reads its effects org-scoped."],
        };
      },
    },
    {
      id: "record-payment",
      title: "A payment received on the landlord's own rails — recorded, allocated, and observed through rent.received",
      kind: "api",
      how: "POST /api/leases/:B/payments: $500 by ACH, reference BHWALK-500, accepted as partial. Then lease B's ledger, GET /api/rent-ledger/summary, the fixture workflow's runs, and the provisioned rent receipt's run (GET /api/organization manifest → GET /api/workflows/:id/runs).",
      mustObserve:
        "201; the payment is partial, allocated $500 with $0 unapplied, and carries no Stripe payment intent (RangeMeridian moved nothing). Lease B's charge balance goes 120,000 → 70,000. The fixture workflow runs exactly once, completed, on rent.received for this payment, with the real payload (rentAmount 500, the property's address). The provisioned rent receipt (BH-2) runs once for the same payment and sends nothing: its email step is unavailable (no connected identity — counterparty mail is BYO only), its in-app notice completes, and the run ends completed_with_gaps. On staging the receipt must be provisioned; the rehearsal provisions none and records that.",
      async run(ctx) {
        const b = ctx.get<string>("leaseB");
        const res = await ctx.api("POST", `/api/leases/${b}/payments`, {
          amountCents: 50_000,
          receivedAt: todayUtc(),
          method: "ach",
          referenceNumber: "BHWALK-500",
          acceptedDespitePartial: true,
          notes: "walk fixture — received on the landlord's own rails",
        });
        ctx.check(res.status === 201, `POST /api/leases/:id/payments must return 201, got ${fail(res)}`);
        const p = body(res).payment ?? {};
        ctx.check(p.isPartial === true && p.allocatedCents === 50_000 && p.unappliedCents === 0, `the payment must be a $500 partial, fully allocated, got ${JSON.stringify(p).slice(0, 300)}`);
        ctx.check(p.stripePaymentIntentId === null, `a payment recorded from the landlord's own rails carries no Stripe intent, got ${JSON.stringify(p.stripePaymentIntentId)}`);
        ctx.store("payment500", p.id);
        const led = await ledger(ctx, b);
        const charge = (led.charges ?? [])[0] ?? {};
        ctx.check(Number(charge.balanceCents) === 70_000 && Number(charge.paidCents) === 50_000, `lease B's charge must show 50000 paid / 70000 owed, got ${JSON.stringify({ paid: charge.paidCents, balance: charge.balanceCents })}`);
        const summary = await ctx.api("GET", "/api/rent-ledger/summary");
        ctx.check(summary.status === 200 && body(summary).paymentsCount === 1 && body(summary).totalCents === 50_000, `the ledger summary must show 1 payment / 50000, got ${fail(summary)}`);
        const runs = await waitForWorkflowRuns(ctx, ctx.get<number>("workflow"), 1);
        ctx.check(runs.length === 1, `the fixture workflow must run exactly once, got ${runs.length}`);
        const run = runs[0];
        ctx.check(run.status === "completed", `the run must complete, got ${JSON.stringify(run.status)}`);
        const td = run.triggerData ?? {};
        ctx.check(td.event === "rent.received" && td.data?.paymentId === p.id, `the run must be rent.received for payment ${p.id}, got ${JSON.stringify(td).slice(0, 300)}`);
        ctx.check(td.data?.rentAmount === 500 && td.data?.propertyAddress === "226 BH Walk Way", `the payload must carry the real fields, got ${JSON.stringify(td.data).slice(0, 300)}`);
        ctx.check(ctx.sentCount() === null || ctx.sentCount() === 0, `the observer sends nothing (sent=${String(ctx.sentCount())})`);
        const receipt = await observeProvisionedReceipt(ctx, p.id);
        ctx.check(ctx.sentCount() === null || ctx.sentCount() === 0, `the provisioned receipt sends nothing (sent=${String(ctx.sentCount())})`);
        return {
          observed: {
            receipt,
            paymentId: p.id,
            isPartial: true,
            allocatedCents: 50_000,
            leaseBBalanceCents: 70_000,
            workflowRun: { id: run.id, status: run.status, event: td.event, rentAmount: td.data?.rentAmount, rentPeriodLabel: td.data?.rentPeriodLabel },
          },
        };
      },
    },
    {
      id: "pax-buy-and-hold",
      title: "Pax — reads plus one record-change, with receipts",
      kind: "pax",
      how: "Acknowledge the Pax disclosure, then five turns inside the fresh org's Free budget: T1 rent roll + leases (get_rent_roll, get_rental_leases); T2 lease B's ledger + the underwriting decision (get_lease_ledger, get_rental_underwriting_decision); T3 the record-change — record_rent_payment, $200 ACH on lease B received on the landlord's own rails; T4 tenants (get_tenants); T5 lease B's ledger again. Each turn's own toolCalls are the receipts.",
      mustObserve:
        "Every named tool is called and succeeds; the record-change moves lease B's open balance down by exactly 20,000¢, which T5 and the API ledger both read. Pax charges nothing and holds nothing.",
      paxState: "exercised",
      realdb: {
        mode: "manual",
        note: "Not rehearsable: a Pax turn needs a model, and the rehearsal has none. The tools' effects are rehearsed by the legs around this one (the API record of a payment, the ledger reads); this leg runs on staging.",
      },
      async run(ctx) {
        const ack = await ctx.api("POST", PAX_DISCLOSURE, {});
        ctx.check(ack.status === 200, `POST ${PAX_DISCLOSURE} must return 200, got ${fail(ack)}`);
        const b = ctx.get<string>("leaseB");
        const balance = async (): Promise<number> =>
          ((await ledger(ctx, b)).charges ?? []).reduce((s: number, c: any) => s + Number(c.balanceCents), 0);
        const before = await balance();
        const t1 = await paxTurn(ctx, "Show me my rent roll and my active leases.", ["get_rent_roll", "get_rental_leases"]);
        const t2 = await paxTurn(ctx, `Read the ledger for lease ${b}, and the underwriting decision on property ${ctx.get<number>("property")}.`, ["get_lease_ledger", "get_rental_underwriting_decision"]);
        const t3 = await paxTurn(
          ctx,
          `Record a rent payment of $200.00 on lease ${b}: received today by ACH on my own account, reference BHWALK-PAX-200. I accept it as a partial payment.`,
          ["record_rent_payment"],
        );
        const t4 = await paxTurn(ctx, "List my tenants.", ["get_tenants"]);
        const t5 = await paxTurn(ctx, `Read the ledger for lease ${b} again.`, ["get_lease_ledger"]);
        const after = await balance();
        ctx.check(before - after === 20_000, `the record-change must lower lease B's balance by exactly 20000, got ${before} → ${after}`);
        return {
          observed: {
            turns: [t1.called, t2.called, t3.called, t4.called, t5.called],
            leaseBBalanceBeforeCents: before,
            leaseBBalanceAfterCents: after,
          },
        };
      },
    },
    {
      id: "stripe-not-connected",
      title: "Stripe refusal — processor_not_connected, and nothing falls back",
      kind: "api",
      how: "With no processor connected, POST /api/leases/:A/rent-checkout {}.",
      mustObserve:
        "400 with reason processor_not_connected and the operator message naming Settings → Billing and that RangeMeridian never collects customers' payments into its own account. No payment is recorded by the refusal.",
      async run(ctx) {
        const countPayments = async (): Promise<number> => (await ctx.api("GET", "/api/rent-ledger/summary")).body?.paymentsCount;
        const before = await countPayments();
        const res = await ctx.api("POST", `/api/leases/${ctx.get<string>("leaseA")}/rent-checkout`, {});
        ctx.check(res.status === 400, `rent checkout with no processor must be refused 400, got ${fail(res)}`);
        ctx.check(body(res).details?.reason === "processor_not_connected", `the refusal must be processor_not_connected, got ${JSON.stringify(body(res).details)}`);
        const msg = String(body(res).message ?? "");
        ctx.check(/never collects/i.test(msg) && /Settings → Billing/.test(msg), `the operator message must name the rule and the fix, got ${JSON.stringify(msg)}`);
        ctx.check((await countPayments()) === before, "the refusal records nothing");
        return { observed: { status: 400, reason: "processor_not_connected", message: msg, paymentsBeforeAfter: `${before}/${before}` } };
      },
    },
    {
      id: "stripe-charges-disabled",
      title: "Stripe connect — the org's own Standard account, and the processor_charges_disabled refusal",
      kind: "api",
      how: "POST /api/stripe/connect/link (the product creates the org's own Standard TEST account), GET /api/stripe/connect/status, then POST /api/leases/:A/rent-checkout {} before hosted onboarding is done.",
      mustObserve:
        "The link answers 200; status reads isConnected true, chargesEnabled false. The checkout is refused 400 with reason processor_charges_disabled, pointing to Settings → Billing. Nothing is recorded.",
      realdb: {
        mode: "manual",
        note: "Not rehearsable: the refusal turns on Stripe's live answer about a real connected account (chargesEnabled), and the rehearsal reaches no Stripe. This leg runs on staging.",
      },
      async run(ctx) {
        const link = await ctx.api("POST", "/api/stripe/connect/link", {});
        ctx.check(link.status === 200, `POST /api/stripe/connect/link must return 200, got ${fail(link)}`);
        const status = await ctx.api("GET", "/api/stripe/connect/status");
        ctx.check(status.status === 200 && body(status).isConnected === true && body(status).chargesEnabled === false, `status must read connected, charges not enabled, got ${fail(status)}`);
        const res = await ctx.api("POST", `/api/leases/${ctx.get<string>("leaseA")}/rent-checkout`, {});
        ctx.check(res.status === 400 && body(res).details?.reason === "processor_charges_disabled", `checkout must be refused processor_charges_disabled, got ${fail(res)}`);
        return { observed: { isConnected: true, chargesEnabled: false, refusal: "processor_charges_disabled", message: String(body(res).message ?? "") } };
      },
    },
    {
      id: "payment-legs",
      title: "Payment legs — hosted onboarding and three hosted checkouts on the landlord's own TEST account",
      kind: "manual",
      how: "Browser acts in Stripe TEST mode (card 4242 4242 4242 4242): finish the org's hosted Connect onboarding; then pay three hosted checkouts minted by POST /api/leases/:id/rent-checkout — A in full, B's remaining balance WITHOUT calling verify (the Connect webhook alone must post it), and C, whose last-month charge is late (pay-after-late).",
      mustObserve: "Each session is paid on the org's own connected account; the operator records each checkout session id. The next leg verifies the posting.",
      staging: {
        mode: "manual",
        note: "1) Settings → Billing: finish Stripe TEST hosted onboarding until GET /api/stripe/connect/status reads chargesEnabled true. 2) Mint POST /api/leases/<A>/rent-checkout {} and pay it. 3) Mint POST /api/leases/<B>/rent-checkout {} for B's remaining balance and pay it; do NOT call /rent-checkout/verify — the webhook alone must post it. 4) Mint POST /api/leases/<C>/rent-checkout {} (a late charge) and pay it. Supply each checkout session id when prompted. A hosted checkout cannot run in a rehearsal, and no payment is ever simulated as a pass.",
      },
      collects: [
        { key: "checkoutSessionA", prompt: "Stripe checkout session id (cs_test_…) paid for lease A" },
        { key: "checkoutSessionB", prompt: "Stripe checkout session id (cs_test_…) paid for lease B's remainder, posted by the webhook only" },
        { key: "checkoutSessionC", prompt: "Stripe checkout session id (cs_test_…) paid for lease C (pay-after-late)" },
      ],
      async run(): Promise<StepObservation> {
        throw new Error("payment-legs is manual: the runner never executes it");
      },
    },
    {
      id: "payment-verify",
      title: "Payment verification — every charge settled on the landlord's own account, posted once",
      kind: "api",
      how: "Read the three leases' ledgers and the fixture workflow's runs after the hosted payments.",
      mustObserve:
        "Every charge on A, B and C has a zero balance; A, B and C each carry a payment with a Stripe payment intent; no charge was paid twice (the sum paid equals the sum charged); and rent.received fired for the Stripe-posted payments too — the observation the 2026-11-26 walk left open.",
      realdb: {
        mode: "manual",
        note: "Not rehearsable: it verifies the hosted payments of the previous leg, and the rehearsal made none. Runs on staging after the operator's payment acts.",
      },
      async run(ctx) {
        let charged = 0;
        let paid = 0;
        const out: Record<string, unknown> = {};
        for (const l of BH_LEASES) {
          const led = await ledger(ctx, ctx.get<string>(`lease${l.key}`));
          const charges: any[] = led.charges ?? [];
          ctx.check(charges.every((c) => Number(c.balanceCents) === 0), `every charge on lease ${l.key} must be settled, got ${JSON.stringify(charges.map((c) => c.balanceCents))}`);
          const payments: any[] = led.payments ?? [];
          ctx.check(payments.some((p) => typeof p.stripePaymentIntentId === "string" && p.stripePaymentIntentId.length > 0), `lease ${l.key} must carry a Stripe-posted payment`);
          charged += charges.reduce((s, c) => s + Number(c.amountCents) + Number(c.lateFeeCents ?? 0), 0);
          paid += charges.reduce((s, c) => s + Number(c.paidCents), 0);
          out[l.key] = { charges: charges.length, payments: payments.length };
        }
        ctx.check(paid === charged, `the sum paid must equal the sum charged (no double posting), got paid ${paid} vs charged ${charged}`);
        const runs = await waitForWorkflowRuns(ctx, ctx.get<number>("workflow"), 4);
        ctx.check(runs.length >= 4, `rent.received must fire for the Stripe-posted payments too (≥4 runs: the $500, Pax's $200 and the hosted ones), got ${runs.length}`);
        return { observed: { ...out, paidCents: paid, chargedCents: charged, workflowRuns: runs.length, sessions: [ctx.get("checkoutSessionA"), ctx.get("checkoutSessionB"), ctx.get("checkoutSessionC")] } };
      },
    },
    {
      id: "rent-roll-import",
      title: "Rent-roll import — the seller's roll becomes units, tenants and leases (first walk of this route)",
      kind: "api",
      how: "On a second property: the operator's pasted roll (RENT_ROLL_CSV — three units, one vacant) posted the way the units panel posts it. POST /api/parcels/:id/rent-roll/preview, then …/import, then read units, leases, tenants and occupancy back; then import the same roll again.",
      mustObserve:
        "Preview 200 writes nothing, with NOI on the stated basis: gross 332,500¢, collected 222,500¢, vacancy 110,000¢, opex 89,000¢ disclosed as rule_of_thumb (40% of collected), NOI 133,500¢/mo. Import 201: 3 units, 2 tenants, 2 leases, 2 charges, 1 vacant row, 0 skipped, rowsSubmitted 3. Read-back: units 101/102/103 with 102 vacant at an asking rent of 110,000¢ and the occupied units' asking rent left null; two active TX leases at 125,000¢ and 97,500¢; two tenants sourced rent_roll_import; occupancy 2 of 3. A re-import creates nothing (3 existing units, 2 existing leases). Each imported lease's seeded charge is recorded as observed (its due date against the lease start).",
      async run(ctx) {
        const propertyId = await createProperty(ctx, "002", { address: "3 Synthetic Triplex Rd" });
        ctx.store("importProperty", propertyId);
        const payload = { state: "TX", units: RENT_ROLL_ROWS };
        const preview = await ctx.api("POST", `/api/parcels/${propertyId}/rent-roll/preview`, payload);
        ctx.check(preview.status === 200, `rent-roll preview must return 200, got ${fail(preview)}`);
        const noi = body(preview).noi ?? {};
        const expectNoi = {
          unitCount: 3,
          occupiedCount: 2,
          vacantCount: 1,
          grossPotentialRentMonthlyCents: 332_500,
          collectedRentMonthlyCents: 222_500,
          vacancyAdjMonthlyCents: 110_000,
          opExpenseMonthlyCents: 89_000,
          opExpenseBasis: "rule_of_thumb",
          noiMonthlyCents: 133_500,
        };
        for (const [k, v] of Object.entries(expectNoi)) ctx.check(noi[k] === v, `preview noi.${k} must be ${JSON.stringify(v)}, got ${JSON.stringify(noi[k])}`);
        ctx.check((await unitsOn(ctx, propertyId)).length === 0, "a preview writes nothing");
        const imp = await ctx.api("POST", `/api/parcels/${propertyId}/rent-roll/import`, payload);
        ctx.check(imp.status === 201, `rent-roll import must return 201, got ${fail(imp)}`);
        const s = body(imp);
        const expectSummary = { createdUnits: 3, existingUnits: 0, createdTenants: 2, createdLeases: 2, existingLeases: 0, createdCharges: 2, vacantRows: 1, skippedRowCount: 0, rowsSubmitted: 3 };
        for (const [k, v] of Object.entries(expectSummary)) ctx.check(s[k] === v, `import ${k} must be ${v}, got ${JSON.stringify(s[k])}`);
        const units = await unitsOn(ctx, propertyId);
        const byLabel = Object.fromEntries(units.map((u) => [u.label, u]));
        ctx.check(units.length === 3 && ["101", "102", "103"].every((l) => byLabel[l]), `units 101/102/103 must read back, got ${JSON.stringify(units.map((u) => u.label))}`);
        ctx.check(byLabel["102"].activeLeaseCount === 0 && Number(byLabel["102"].marketRentCents) === 110_000, `102 must be vacant at asking rent 110000, got ${JSON.stringify(byLabel["102"]).slice(0, 300)}`);
        ctx.check(byLabel["101"].marketRentCents === null && byLabel["103"].marketRentCents === null, "an occupied unit's in-place rent is never copied to asking rent");
        const leases = await leasesOn(ctx, propertyId);
        const leaseRents = leases.map((l) => [l.unitLabel, Number(l.monthlyRentCents), l.status, l.state]).sort();
        ctx.check(JSON.stringify(leaseRents) === JSON.stringify([["101", 125_000, "active", "TX"], ["103", 97_500, "active", "TX"]]), `two active TX leases must read back, got ${JSON.stringify(leaseRents)}`);
        const tenants = await ctx.api("GET", "/api/tenants");
        const imported = (body(tenants).tenants ?? []).filter((t: any) => t.sourceChannel === "rent_roll_import");
        ctx.check(imported.length === 2 && imported.every((t: any) => t.lastName === "Synthetic"), `two tenants sourced rent_roll_import, got ${JSON.stringify(imported.map((t: any) => [t.firstName, t.lastName]))}`);
        const occ = await ctx.api("GET", "/api/rent-roll/occupancy");
        const mine = (body(occ).byProperty ?? []).find((p: any) => p.propertyId === propertyId);
        ctx.check(mine?.rentableUnits === 3 && mine?.occupiedUnits === 2 && mine?.vacantUnits === 1, `occupancy must be 2 of 3, got ${JSON.stringify(mine)}`);
        const again = await ctx.api("POST", `/api/parcels/${propertyId}/rent-roll/import`, payload);
        ctx.check(again.status === 201, `a re-import must return 201, got ${fail(again)}`);
        ctx.check(body(again).createdUnits === 0 && body(again).existingUnits === 3 && body(again).createdLeases === 0 && body(again).existingLeases === 2 && body(again).createdTenants === 0, `a re-import creates nothing, got ${JSON.stringify(body(again)).slice(0, 300)}`);
        // The seeded charge, recorded as observed (see the PR's findings).
        const seeded: Record<string, unknown> = {};
        for (const l of leases) {
          const led = await ledger(ctx, l.id);
          const c = (led.charges ?? [])[0] ?? {};
          seeded[l.unitLabel] = { leaseStart: String(l.startDate).slice(0, 10), chargeMonth: String(c.chargedForMonth).slice(0, 10), chargeDue: String(c.dueDate).slice(0, 10), amountCents: Number(c.amountCents), balanceCents: Number(c.balanceCents) };
        }
        return {
          observed: { importPropertyId: propertyId, noi: expectNoi, summary: expectSummary, occupancy: "2/3", reimport: "0 created, 3 units + 2 leases existing", seededCharges: seeded },
        };
      },
    },
    {
      id: "finance-reads",
      title: "Finance and rent-roll reads — the book as the landlord sees it",
      kind: "api",
      how: "GET /api/rent-roll/occupancy, GET /api/rent/aging, GET /api/rent-ledger/summary.",
      mustObserve:
        "Occupancy across both properties: 6 rentable, 5 occupied, 1 vacant. Aging's buckets sum to exactly the open balances of the org's charges as their own ledgers state them. The ledger summary counts every recorded payment. Rehearsal (no hosted payments, no Pax turn), exactly: 6 charges and 622,500¢ open (A/B/C 450,000 less the $500 payment, plus the imported 125,000 and 97,500), 1 payment / 50,000¢.",
      async run(ctx) {
        const occ = await ctx.api("GET", "/api/rent-roll/occupancy");
        ctx.check(occ.status === 200, `GET occupancy must return 200, got ${fail(occ)}`);
        const o = body(occ);
        ctx.check(o.rentableUnits === 6 && o.occupiedUnits === 5 && o.vacantUnits === 1, `occupancy must be 5 of 6 with 1 vacant, got ${JSON.stringify({ r: o.rentableUnits, oc: o.occupiedUnits, v: o.vacantUnits })}`);
        const aging = await ctx.api("GET", "/api/rent/aging");
        ctx.check(aging.status === 200, `GET aging must return 200, got ${fail(aging)}`);
        const buckets = body(aging).totalsByBucket ?? {};
        const bucketTotal = Object.values(buckets).reduce((s: number, b: any) => s + Number(b.totalCents), 0);
        const leaseIds = [...BH_LEASES.map((l) => ctx.get<string>(`lease${l.key}`)), ...(await leasesOn(ctx, ctx.get<number>("importProperty"))).map((l) => l.id)];
        let open = 0;
        let charges = 0;
        for (const id of leaseIds) {
          const rows: any[] = (await ledger(ctx, id)).charges ?? [];
          charges += rows.length;
          open += rows.reduce((s, c) => s + Number(c.balanceCents), 0);
        }
        ctx.check(bucketTotal === open, `aging buckets must sum to the ledgers' open balance ${open}, got ${bucketTotal}`);
        const summary = await ctx.api("GET", "/api/rent-ledger/summary");
        ctx.check(summary.status === 200, `GET ledger summary must return 200, got ${fail(summary)}`);
        if (ctx.driver === "realdb") {
          // A/B/C: 450,000 − the $500 → 400,000 open; imported 101 + 103: 222,500.
          ctx.check(charges === 6 && open === 622_500, `rehearsal book must be 6 charges / 622500 open, got ${charges} / ${open}`);
          ctx.check(body(summary).paymentsCount === 1 && body(summary).totalCents === 50_000, `rehearsal summary must be 1 payment / 50000, got ${JSON.stringify(body(summary))}`);
        }
        return {
          observed: {
            occupancy: `${o.occupiedUnits}/${o.rentableUnits} (vacant ${o.vacantUnits})`,
            agingByBucket: Object.fromEntries(Object.entries(buckets).map(([k, b]: [string, any]) => [k, `${b.count}/${b.totalCents}`])),
            openBalanceCents: open,
            charges,
            payments: `${body(summary).paymentsCount}/${body(summary).totalCents}`,
          },
        };
      },
    },
    {
      id: "rent-roll-malformed",
      title: "Rent-roll import — malformed rows: refused or flagged, never silently stored",
      kind: "api",
      how: "On a third property, four single-row imports straight to the API (the units panel's parser never sends dates, so (b) and (c) are API-only): (a) a non-numeric rent; (b) an impossible lease-end date, 2027-02-30; (c) a lease that starts after it ends; (d) an occupied row with no tenant name. The units and leases on the property are read after each.",
      mustObserve:
        "(a) 422 VALIDATION_FAILED naming units.0.rentCents, nothing written. (b) 422 VALIDATION_FAILED naming units.0.leaseEnd — an impossible date is refused as the caller's error, not a 500 (cured 2026-12-08; this leg originally pinned the 500 as a known defect). (c) 422 VALIDATION_FAILED naming units.0.leaseEnd — a lease that ends before it starts is refused and nothing is stored (cured 2026-12-08; this leg originally pinned the silent acceptance as a known defect). (d) 201 with the row flagged in skippedRows (no_tenant_identity): the unit is saved, no tenant or lease is created. This leg runs LAST so a regression in (b) or (c) turns it red without hiding the legs before it.",
      async run(ctx) {
        const propertyId = await createProperty(ctx, "003", { address: "9 Malformed Roll Ct" });
        const imp = (units: unknown[]) => ctx.api("POST", `/api/parcels/${propertyId}/rent-roll/import`, { state: "TX", units });
        const counts = async () => ({ units: (await unitsOn(ctx, propertyId)).length, leases: (await leasesOn(ctx, propertyId)).length });

        const a = await imp([{ unit: "M1", tenantFirst: "Rae", tenantLast: "Synthetic", rentCents: "twelve hundred" }]);
        ctx.check(a.status === 422, `(a) a non-numeric rent must be refused 422, got ${fail(a)}`);
        ctx.check(JSON.stringify(body(a).details ?? []).includes("rentCents"), `(a) the refusal must name rentCents, got ${JSON.stringify(body(a).details).slice(0, 300)}`);
        const afterA = await counts();
        ctx.check(afterA.units === 0 && afterA.leases === 0, `(a) nothing may be written, got ${JSON.stringify(afterA)}`);

        const b = await imp([{ unit: "M2", tenantFirst: "Rae", tenantLast: "Synthetic", rentCents: 100_000, leaseEnd: "2027-02-30" }]);
        ctx.check(b.status === 422, `(b) an impossible date must be refused 422, got ${fail(b)}`);
        ctx.check(JSON.stringify(body(b).details ?? []).includes("leaseEnd"), `(b) the refusal must name leaseEnd, got ${JSON.stringify(body(b).details).slice(0, 300)}`);
        const afterB = await counts();
        ctx.check(afterB.units === 0 && afterB.leases === 0, `(b) nothing may be written, got ${JSON.stringify(afterB)}`);

        const c = await imp([{ unit: "M3", tenantFirst: "Rae", tenantLast: "Synthetic", rentCents: 100_000, leaseStart: "2027-06-01", leaseEnd: "2026-01-01" }]);
        ctx.check(c.status === 422, `(c) start-after-end must be refused 422, got ${fail(c)}`);
        ctx.check(JSON.stringify(body(c).details ?? []).includes("leaseEnd"), `(c) the refusal must name leaseEnd, got ${JSON.stringify(body(c).details).slice(0, 300)}`);
        const afterC = await counts();
        ctx.check(afterC.units === 0 && afterC.leases === 0, `(c) nothing may be written, got ${JSON.stringify(afterC)}`);

        const d = await imp([{ unit: "M4", rentCents: 90_000, isVacant: false }]);
        ctx.check(d.status === 201, `(d) must return 201, got ${fail(d)}`);
        const skipped = body(d).skippedRows ?? [];
        ctx.check(body(d).skippedRowCount === 1 && skipped[0]?.unit === "M4" && skipped[0]?.reason === "no_tenant_identity", `(d) the row must be flagged no_tenant_identity, got ${JSON.stringify(body(d)).slice(0, 300)}`);
        ctx.check(body(d).createdUnits === 1 && body(d).createdLeases === 0 && body(d).createdTenants === 0, `(d) the unit is saved and no tenancy written, got ${JSON.stringify(body(d)).slice(0, 300)}`);

        return {
          observed: {
            a: "422 VALIDATION_FAILED (rentCents), nothing written",
            b: "422 VALIDATION_FAILED (leaseEnd), nothing written",
            c: "422 VALIDATION_FAILED (leaseEnd), nothing written",
            d: "201, flagged no_tenant_identity; unit saved, no tenancy",
          },
          notes: [
            "(b) and (c) are reachable through the API only: the units panel's paste parser sends label, names and rent, never dates.",
          ],
        };
      },
    },
  ],
});
