/**
 * Onboarding + first-run walks — bar item (d), for all fifteen verticals.
 *
 * The bar's (d) text: "a stranger choosing this vertical reaches a first
 * moment of value shaped for it: per-vertical onboarding copy + finish
 * destination, getting-started checklist in the vertical's vocabulary, sample
 * fixtures seeded for the type, and provisioned templates that actually
 * install (the vertical's provisioning block must exist and be exercised)."
 *
 * One spec per vertical (validateWalkSpec ties a spec to one business type),
 * all built by `onboardingWalk(bt)` from the ONBOARDING_EXPECTED table below.
 * Each walk, on a fresh persona org on staging:
 *
 *   activate       persona + POST /api/onboarding/complete WITH sample data;
 *                  needs-onboarding flips; the seed counts match the type's
 *                  fixture set.
 *   finish         the served /onboarding-verticals.json names the type's
 *                  finish destination, CTA and copy.
 *   checklist      the served /onboarding-checklist.json gives the type's
 *                  items in its own vocabulary; checklist-status reads all
 *                  false — a fresh org has done nothing, and neither sample
 *                  rows nor draft template campaigns count as done.
 *   templates      the type's provisioning block ran: its campaigns are on
 *                  the org as drafts, its workflows are installed, and the
 *                  org records each workflow's provisioning origin.
 *   pax            Pax reads the seeded first-run state: get_deals returns
 *                  the sample deals the seed created.
 *
 * THE EXPECTED TABLE IS NOT HAND-TRUSTED. This file imports nothing (the
 * staging CLI loads specs without server code), so the expectations are
 * literals — and tests/unit/onboardingWalkSpecs.test.ts pins every one of them
 * to its canonical source: the persona map, the client's vertical and
 * checklist data (which staticDataServedAsData.test.ts pins to the served
 * assets), the REAL provisionTemplates code path, and buildSampleFixtures. A
 * table that drifts from the product fails there, not on staging.
 *
 * THE TEN REGISTRY-ONLY VERTICALS. FD1 refuses to provision a registry_only
 * type into an org that is not already on it. Founder decision 2026-12-07 #2
 * gives one exception: a fresh staging walk org (PR #1200 — staging app,
 * the E2E token, an e2e persona that owns the org, onboarding not yet
 * complete). Until that exception is deployed on staging, the driver's
 * setupOrg provision for these ten returns 422 and the walk fails at setup —
 * loudly, never as a pass. The five launch verticals need no exception.
 *
 * STAGING ONLY. The finish and checklist data are client assets served by the
 * built client, and the realdb driver's walk user does not own its org, so
 * provisioning no-ops there (drivers/realdb.ts). `realdbRoutes` is empty, as
 * for the notes and tax walks.
 *
 * FENCES. Nothing is sent: completing onboarding sends nothing, template
 * campaigns are drafts, and the Pax leg is a read. No money moves. Sample
 * fixtures are the product's own labelled samples.
 */
import { defineWalkSpec } from "../walk-spec";
import type { WalkSpec } from "../walk-spec";

export type LaunchVertical =
  | "land_flipper"
  | "note_investor"
  | "residential_wholesaler"
  | "buy_and_hold"
  | "tax_lien_deed";

/** The ten registry_only types (FD1): built and kept, not sold. */
export type RegistryOnlyVertical =
  | "fix_and_flip"
  | "subdivider"
  | "developer"
  | "multifamily"
  | "commercial"
  | "short_term_rental"
  | "mobile_home"
  | "creative_finance"
  | "agent_investor"
  | "hybrid";

export type WalkVertical = LaunchVertical | RegistryOnlyVertical;

export interface OnboardingExpectation {
  /** Spec id suffix: the walk is `onboarding-<slug>`. */
  slug: string;
  /** PUT /api/me/persona value for this business type. */
  persona: string;
  /** VERTICAL_ONBOARDING[bt].finish.path */
  finishPath: string;
  /** ONBOARDING_CHECKLIST_DATA.checklists[bt] titles, in order. */
  checklistTitles: string[];
  /** Campaign names the type's provisioning block creates. */
  campaigns: string[];
  /** Workflow names the type's provisioning block installs. */
  workflows: string[];
  /** The type's sample fixture set: core counts the seed reports. */
  samples: { leads: number; properties: number; deals: number; notes: number };
}

export const ONBOARDING_EXPECTED: Record<WalkVertical, OnboardingExpectation> = {
  // ── The five launch verticals ──────────────────────────────────────────
  land_flipper: {
    slug: "land",
    persona: "land_investor",
    finishPath: "/maps",
    checklistTitles: [
      "Look up your first parcel",
      "Import your county list",
      "Send your first mailer",
      "Track your first deal",
    ],
    campaigns: ["Acquisition Mailer Campaign", "Follow-Up Sequence"],
    workflows: [
      "New Lead Received",
      "Note Payment Missed — Dunning Sequence",
      "Deal Closed",
      "Tracked Parcel — Owner Changed",
    ],
    samples: { leads: 5, properties: 3, deals: 2, notes: 1 },
  },
  note_investor: {
    slug: "notes",
    persona: "note_investor",
    finishPath: "/money",
    checklistTitles: ["Import your note portfolio", "Record your first payment", "Track a note buy or sell"],
    campaigns: ["Payment Reminder Sequence"],
    workflows: [
      "Note Payment Missed — Dunning Sequence",
      "Seller Finance Note Setup",
      "Note Payment Received — Receipt & Streak",
    ],
    samples: { leads: 4, properties: 3, deals: 1, notes: 3 },
  },
  residential_wholesaler: {
    slug: "wholesale",
    persona: "wholesaler",
    finishPath: "/deals",
    checklistTitles: [
      "Add your first seller lead",
      "Launch your first outreach campaign",
      "Get your first contract into the pipeline",
    ],
    campaigns: ["Motivated Seller Outreach", "Cash Buyer Campaign"],
    workflows: [
      "Wholesaler — Contract Signed → Buyer Broadcast",
      "Wholesaler — Assignment Pending (7-day countdown)",
      "Buyer Match Found",
    ],
    samples: { leads: 4, properties: 2, deals: 2, notes: 0 },
  },
  buy_and_hold: {
    slug: "buy-hold",
    persona: "landlord",
    finishPath: "/rent-roll",
    checklistTitles: ["Add your first rental property", "Add your first seller lead", "Track your first acquisition"],
    campaigns: ["Off-Market Rental Acquisition", "Seller Finance Offer"],
    workflows: [
      "Landlord — Lease Renewal (60-day countdown)",
      "Landlord — Maintenance Request Triage",
      "Landlord — Rent Received → Receipt + Late-Fee Check",
      "Lease Agreement Expiring",
    ],
    samples: { leads: 2, properties: 2, deals: 2, notes: 0 },
  },
  tax_lien_deed: {
    slug: "tax",
    persona: "tax_delinquent",
    finishPath: "/redemption-clock",
    checklistTitles: [
      "Import your first delinquent roll",
      "Look up a delinquent parcel",
      "Track a certificate to deed",
    ],
    campaigns: ["Post-Auction Owner Outreach", "Pre-Delinquency Outreach"],
    workflows: [
      "Tax Certificate Acquired — Cure Outreach Kickoff",
      "Redemption Period Closing (60 days)",
      "Foreclosure-Eligible — File or Forfeit",
      "Certificate Redeemed — Payoff Processing",
      "Tracked Parcel — Tax Status Changed",
    ],
    samples: { leads: 2, properties: 2, deals: 2, notes: 0 },
  },
  // ── The ten registry_only verticals (need the FD1 staging walk-org exception) ──
  fix_and_flip: {
    slug: "fix-flip",
    persona: "fix_flipper",
    finishPath: "/rehabs",
    checklistTitles: [
      "Add your first property lead",
      "Send your first off-market mailer",
      "Track your first flip",
    ],
    campaigns: [
      "Distressed Property Outreach",
      "Contractor Follow-Up",
    ],
    workflows: [
      "Fix-and-Flip — Rehab Kickoff",
      "Fix-and-Flip — Demo Complete → Framing Kickoff",
      "Fix-and-Flip — Punch List Complete → Listing Prep",
    ],
    samples: { leads: 3, properties: 2, deals: 2, notes: 0 },
  },
  subdivider: {
    slug: "subdivider",
    persona: "subdivider",
    finishPath: "/maps",
    checklistTitles: [
      "Look up your first parent parcel",
      "Add your first landowner lead",
      "Track your first acquisition",
    ],
    campaigns: [
      "Land Acquisition for Development",
      "Lot Buyer Outreach",
    ],
    workflows: [
      "Subdivision — Plat Submitted to County",
      "Subdivision — Vendor Milestone Reached",
      "Subdivision Phase Recorded — Generate Lots",
    ],
    samples: { leads: 2, properties: 2, deals: 2, notes: 0 },
  },
  developer: {
    slug: "developer",
    persona: "subdivider",
    finishPath: "/permits",
    checklistTitles: [
      "Look up your first parent parcel",
      "Add your first landowner lead",
      "Track your first acquisition",
    ],
    campaigns: [
      "Land Acquisition for Development",
      "Lot Buyer Outreach",
    ],
    workflows: [
      "Subdivision — Plat Submitted to County",
      "Subdivision — Vendor Milestone Reached",
      "Subdivision Phase Recorded — Generate Lots",
    ],
    samples: { leads: 2, properties: 1, deals: 1, notes: 0 },
  },
  multifamily: {
    slug: "multifamily",
    persona: "landlord",
    finishPath: "/rent-roll",
    checklistTitles: [
      "Add your first building",
      "Add your first seller lead",
      "Track your first acquisition",
    ],
    campaigns: [
      "Off-Market Multifamily Acquisition",
      "Value-Add Opportunity Outreach",
    ],
    workflows: [
      "Landlord — Lease Renewal (60-day countdown)",
      "Landlord — Maintenance Request Triage",
      "Landlord — Rent Received → Receipt + Late-Fee Check",
      "Lease Agreement Expiring",
      "Multifamily — Unit Turn Planner (60-day countdown)",
    ],
    samples: { leads: 2, properties: 1, deals: 1, notes: 0 },
  },
  commercial: {
    slug: "commercial",
    persona: "land_investor",
    finishPath: "/leases",
    checklistTitles: [
      "Add or look up your first property",
      "Record your first commercial lease",
      "Underwrite an acquisition",
      "Track your first acquisition",
    ],
    campaigns: [
      "Off-Market Commercial Outreach",
    ],
    workflows: [
      "Landlord — Maintenance Request Triage",
      "Landlord — Rent Received → Receipt + Late-Fee Check",
      "Lease Agreement Expiring",
    ],
    samples: { leads: 2, properties: 1, deals: 1, notes: 0 },
  },
  short_term_rental: {
    slug: "str",
    persona: "landlord",
    finishPath: "/leases?tab=bookings",
    checklistTitles: [
      "Add your first rental",
      "Add your first seller lead",
      "Track your first acquisition",
    ],
    campaigns: [
      "Off-Market STR Acquisition",
      "Tired Host Outreach",
    ],
    workflows: [
      "Landlord — Maintenance Request Triage",
      "Landlord — Rent Received → Receipt + Late-Fee Check",
      "Short-Term Rental — Checkout → Turnover Cleaning",
    ],
    samples: { leads: 2, properties: 2, deals: 2, notes: 0 },
  },
  mobile_home: {
    slug: "mobile-home",
    persona: "landlord",
    finishPath: "/rent-roll",
    checklistTitles: [
      "Add your first park or home",
      "Add your first seller lead",
      "Track your first acquisition",
    ],
    campaigns: [
      "Mobile Home Park Acquisition",
      "Mobile Home Owner Outreach",
    ],
    workflows: [
      "Landlord — Lease Renewal (60-day countdown)",
      "Landlord — Maintenance Request Triage",
      "Landlord — Rent Received → Receipt + Late-Fee Check",
      "Lease Agreement Expiring",
      "Mobile Home Park — Lot Rent Received → Receipt",
    ],
    samples: { leads: 2, properties: 3, deals: 1, notes: 1 },
  },
  creative_finance: {
    slug: "creative-finance",
    persona: "land_investor",
    finishPath: "/money",
    checklistTitles: [
      "Add your first seller lead",
      "Move your first creative deal",
      "Record a payment on your carried note",
    ],
    campaigns: [
      "Subject-To Seller Outreach",
      "Lease Option Outreach",
    ],
    workflows: [
      "Deal Closed",
      "Seller Finance Note Setup",
      "Note Payment Missed — Dunning Sequence",
      "Balloon Payment Approaching",
    ],
    samples: { leads: 2, properties: 2, deals: 2, notes: 1 },
  },
  agent_investor: {
    slug: "agent-investor",
    persona: "land_investor",
    finishPath: "/maps",
    checklistTitles: [
      "Look up your first parcel",
      "Add your first seller lead",
      "Track your first deal",
    ],
    campaigns: [
      "Buyer Lead Nurture",
      "Expired Listing Outreach",
      "Investment Property Acquisition",
    ],
    workflows: [
      "New Lead Received",
      "Deal Closed",
    ],
    samples: { leads: 2, properties: 1, deals: 1, notes: 0 },
  },
  hybrid: {
    slug: "hybrid",
    persona: "land_investor",
    finishPath: "/today",
    checklistTitles: [
      "Look up your first property",
      "Add your first lead or note",
      "Send your first outreach",
      "Record your first note payment",
    ],
    campaigns: [
      "Acquisition Mailer Campaign",
      "Follow-Up Sequence",
      "Payment Reminder Sequence",
    ],
    workflows: [
      "New Lead Received",
      "Note Payment Missed — Dunning Sequence",
      "Tracked Parcel — Owner Changed",
    ],
    samples: { leads: 3, properties: 2, deals: 1, notes: 1 },
  },
};

export const LAUNCH_VERTICALS: LaunchVertical[] = [
  "land_flipper",
  "note_investor",
  "residential_wholesaler",
  "buy_and_hold",
  "tax_lien_deed",
];

export const REGISTRY_ONLY_VERTICALS: RegistryOnlyVertical[] = [
  "fix_and_flip",
  "subdivider",
  "developer",
  "multifamily",
  "commercial",
  "short_term_rental",
  "mobile_home",
  "creative_finance",
  "agent_investor",
  "hybrid",
];

export const WALK_VERTICALS: WalkVertical[] = [...LAUNCH_VERTICALS, ...REGISTRY_ONLY_VERTICALS];

function body(res: { body: any }): any {
  return res.body ?? {};
}

function fail(res: { status: number; body: any }): string {
  return `${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`;
}

function missingFrom(expected: string[], actual: string[]): string[] {
  const have = new Set(actual);
  return expected.filter((e) => !have.has(e));
}

/** The (d) walk for one vertical. */
export function onboardingWalk(bt: WalkVertical): WalkSpec {
  const x = ONBOARDING_EXPECTED[bt];
  return defineWalkSpec({
    id: `onboarding-${x.slug}`,
    vertical: bt,
    title: `Onboarding + first-run (bar d) — ${bt}: finish destination, checklist vocabulary, sample fixtures, provisioned templates, Pax on the seeded state`,
    version: 1,
    fences: { noSend: true, noRealMoney: true, stagingOnly: true },
    // The walk seeds the product's own samples itself, in the activate step,
    // the way a stranger who keeps the wizard's default does.
    org: { businessType: bt, nameSuffix: "Onboarding", skipSampleData: true },
    realdbRoutes: [],
    cleanupTables: ["campaigns", "workflows", "notes", "deals", "properties", "leads"],
    steps: [
      {
        id: "activate",
        title: "Activate — a fresh persona org completes onboarding with the type's sample data",
        kind: "api",
        how: `GET /api/me/needs-onboarding; PATCH /api/organization (name); PUT /api/me/persona {persona:"${x.persona}", businessType:"${bt}"}; POST /api/onboarding/complete {formData:{businessType:"${bt}"}, seedSampleData:true, path:"fast"}; re-read needs-onboarding and the organization.`,
        mustObserve: `needs-onboarding true before and false after; the org reads businessType ${bt} and onboardingCompleted true; the completion seeded samples with counts leads ${x.samples.leads} · properties ${x.samples.properties} · deals ${x.samples.deals} · notes ${x.samples.notes}.`,
        async run(ctx) {
          const before = await ctx.api("GET", "/api/me/needs-onboarding");
          ctx.check(before.status === 200, `GET needs-onboarding must return 200, got ${fail(before)}`);
          ctx.check(body(before).needsOnboarding === true, `a fresh persona must need onboarding, got ${JSON.stringify(body(before))}`);
          const named = await ctx.api("PATCH", "/api/organization", { name: `${ctx.tag} Onboarding` });
          ctx.check(named.status === 200, `PATCH /api/organization must return 200, got ${fail(named)}`);
          const persona = await ctx.api("PUT", "/api/me/persona", { persona: x.persona, businessType: bt });
          ctx.check(persona.status === 200, `PUT /api/me/persona must return 200, got ${fail(persona)}`);
          const complete = await ctx.api("POST", "/api/onboarding/complete", {
            formData: { businessType: bt, orgName: `${ctx.tag} Onboarding` },
            seedSampleData: true,
            path: "fast",
          });
          ctx.check(complete.status === 200, `POST /api/onboarding/complete must return 200, got ${fail(complete)}`);
          const sample = body(complete).sampleData ?? {};
          const counts = sample.counts ?? {};
          ctx.check(sample.seeded === true, `completion must seed the type's samples, got ${JSON.stringify(sample).slice(0, 300)}`);
          for (const k of ["leads", "properties", "deals", "notes"] as const) {
            ctx.check(
              counts[k] === x.samples[k],
              `sample ${k} must be ${x.samples[k]} for ${bt}, got ${JSON.stringify(counts[k])} (counts ${JSON.stringify(counts)})`,
            );
          }
          ctx.store("sampleDeals", counts.deals);
          const after = await ctx.api("GET", "/api/me/needs-onboarding");
          ctx.check(body(after).needsOnboarding === false, `after completing, needsOnboarding must be false, got ${JSON.stringify(body(after))}`);
          const org = await ctx.api("GET", "/api/organization");
          ctx.check(org.status === 200, `GET /api/organization must return 200, got ${org.status}`);
          ctx.check(body(org).onboardingData?.businessType === bt, `org businessType must be ${bt}, got ${JSON.stringify(body(org).onboardingData?.businessType)}`);
          ctx.check(body(org).onboardingCompleted === true, `org onboardingCompleted must be true, got ${JSON.stringify(body(org).onboardingCompleted)}`);
          return {
            observed: {
              orgId: ctx.orgId,
              needsOnboardingBefore: true,
              needsOnboardingAfter: false,
              businessType: bt,
              sampleCounts: counts,
            },
          };
        },
      },
      {
        id: "finish",
        title: "Finish destination — the served onboarding data names the type's own finish",
        kind: "api",
        how: "GET /onboarding-verticals.json (the asset the onboarding wizard loads) and read verticals[businessType].finish.",
        mustObserve: `finish.path is ${x.finishPath}, with a non-empty CTA and finishing copy, and the type's data-step copy is present.`,
        async run(ctx) {
          const res = await ctx.api("GET", "/onboarding-verticals.json");
          ctx.check(res.status === 200, `GET /onboarding-verticals.json must return 200, got ${fail(res)}`);
          const v = body(res).verticals?.[bt];
          ctx.check(!!v, `the served onboarding data must carry an entry for ${bt}`);
          ctx.check(v.finish?.path === x.finishPath, `finish.path must be ${x.finishPath}, got ${JSON.stringify(v.finish?.path)}`);
          ctx.check(typeof v.finish?.cta === "string" && v.finish.cta.length > 0, "finish.cta must be non-empty");
          ctx.check(typeof v.finish?.blurb === "string" && v.finish.blurb.length > 0, "finish.blurb must be non-empty");
          ctx.check(typeof v.dataSub === "string" && v.dataSub.length > 0, "the data-step copy must be non-empty");
          return { observed: { finishPath: v.finish.path, cta: v.finish.cta, noun: v.noun } };
        },
      },
      {
        id: "checklist",
        title: "Getting-started checklist — the type's own items, and an honest fresh state",
        kind: "api",
        how: "GET /onboarding-checklist.json (the asset the Today checklist loads) and read checklists[businessType]; then GET /api/onboarding/checklist-status.",
        mustObserve: `the items are, in order: ${x.checklistTitles.map((t) => `"${t}"`).join(", ")}. Every checklist-status signal is false: the org has done nothing yet, and neither the seeded samples nor the draft template campaigns count as done.`,
        async run(ctx) {
          const res = await ctx.api("GET", "/onboarding-checklist.json");
          ctx.check(res.status === 200, `GET /onboarding-checklist.json must return 200, got ${fail(res)}`);
          const items: any[] = body(res).checklists?.[bt] ?? [];
          const titles = items.map((i) => i.title);
          ctx.check(
            JSON.stringify(titles) === JSON.stringify(x.checklistTitles),
            `checklist for ${bt} must be ${JSON.stringify(x.checklistTitles)}, got ${JSON.stringify(titles)}`,
          );
          const status = await ctx.api("GET", "/api/onboarding/checklist-status");
          ctx.check(status.status === 200, `GET /api/onboarding/checklist-status must return 200, got ${fail(status)}`);
          const signals = body(status);
          const done = Object.entries(signals).filter(([, v]) => v === true).map(([k]) => k);
          ctx.check(done.length === 0, `a fresh org must have no checklist item done (samples and drafts excluded), got ${JSON.stringify(done)}`);
          return { observed: { titles, signalsTrue: done, signals } };
        },
      },
      {
        id: "templates",
        title: "Provisioned templates — the type's provisioning block installed its campaigns and workflows",
        kind: "api",
        how: "GET /api/campaigns, GET /api/workflows, GET /api/organization (onboardingData.provisionedWorkflowTemplates). Read lists, not a second provision call: provisioning skips by name, so a re-call reports zero.",
        mustObserve: `campaigns include ${x.campaigns.map((c) => `"${c}"`).join(", ")}, each a draft; workflows include ${x.workflows.map((w) => `"${w}"`).join(", ")}; each of those workflows is recorded in provisionedWorkflowTemplates.`,
        async run(ctx) {
          const camps = await ctx.api("GET", "/api/campaigns");
          ctx.check(camps.status === 200, `GET /api/campaigns must return 200, got ${fail(camps)}`);
          const campaignRows: any[] = Array.isArray(body(camps)) ? body(camps) : body(camps).campaigns ?? [];
          const campaignNames = campaignRows.map((c) => c.name);
          const missingCampaigns = missingFrom(x.campaigns, campaignNames);
          ctx.check(missingCampaigns.length === 0, `campaigns missing for ${bt}: ${JSON.stringify(missingCampaigns)} (have ${JSON.stringify(campaignNames)})`);
          const notDraft = campaignRows.filter((c) => x.campaigns.includes(c.name) && c.status !== "draft").map((c) => `${c.name}:${c.status}`);
          ctx.check(notDraft.length === 0, `template campaigns must be drafts (nothing sent), got ${JSON.stringify(notDraft)}`);

          const wfs = await ctx.api("GET", "/api/workflows");
          ctx.check(wfs.status === 200, `GET /api/workflows must return 200, got ${fail(wfs)}`);
          const workflowRows: any[] = Array.isArray(body(wfs)) ? body(wfs) : body(wfs).workflows ?? [];
          const workflowNames = workflowRows.map((w) => w.name);
          const missingWorkflows = missingFrom(x.workflows, workflowNames);
          ctx.check(missingWorkflows.length === 0, `workflows missing for ${bt}: ${JSON.stringify(missingWorkflows)} (have ${JSON.stringify(workflowNames)})`);

          const org = await ctx.api("GET", "/api/organization");
          const provisioned: any[] = body(org).onboardingData?.provisionedWorkflowTemplates ?? [];
          const unrecorded = missingFrom(x.workflows, provisioned.map((p) => p.name));
          ctx.check(unrecorded.length === 0, `provisioning origin not recorded for: ${JSON.stringify(unrecorded)}`);
          return {
            observed: {
              campaigns: x.campaigns,
              workflows: x.workflows,
              provisionedWorkflowTemplates: provisioned.map((p) => ({ templateId: p.templateId, workflowId: p.workflowId })),
            },
          };
        },
      },
      {
        id: "pax",
        title: "Pax on the first-run state — reads the seeded deals",
        kind: "pax",
        how: "POST /api/pax/acknowledge-disclosure, then POST /api/ai/chat asking how many deals are in the pipeline. The receipt is the turn's own toolCalls entry for get_deals.",
        mustObserve: `200. The turn called get_deals, the call succeeded, and it returned the ${x.samples.deals} deal(s) the sample seed created. A read: Pax records nothing and sends nothing.`,
        paxState: "exercised",
        async run(ctx) {
          const ack = await ctx.api("POST", "/api/pax/acknowledge-disclosure", {});
          ctx.check(ack.status === 200, `POST /api/pax/acknowledge-disclosure must return 200, got ${fail(ack)}`);
          const chat = await ctx.api("POST", "/api/ai/chat", {
            message: "How many deals are in my pipeline right now? List them.",
          });
          ctx.check(chat.status === 200, `POST /api/ai/chat must return 200, got ${fail(chat)}`);
          const calls: any[] = body(chat).toolCalls ?? [];
          const call = calls.find((c) => c.name === "get_deals");
          ctx.check(!!call, `the turn must call get_deals; tools called: ${JSON.stringify(calls.map((c) => c.name))}`);
          ctx.check(call.result?.success === true, `get_deals must succeed, got ${JSON.stringify(call.result).slice(0, 300)}`);
          const deals: any[] = Array.isArray(call.result?.data) ? call.result.data : [];
          const expected = ctx.get<number>("sampleDeals");
          // get_deals takes optional type/status/limit filters. The question
          // asks for the whole pipeline, so an unfiltered call must return
          // exactly the seeded deals; a filtered call is recorded as such and
          // may return fewer, never more.
          const args = call.arguments ?? {};
          const filtered = ["type", "status", "limit"].some((k) => args[k] !== undefined && args[k] !== null);
          if (filtered) {
            ctx.note(`get_deals was called with filters ${JSON.stringify(args)}; the count is checked as an upper bound`);
            ctx.check(deals.length <= expected, `a filtered get_deals cannot return more than the ${expected} seeded deal(s), got ${deals.length}`);
          } else {
            ctx.check(deals.length === expected, `Pax must read the ${expected} seeded deal(s), got ${deals.length}`);
          }
          return {
            observed: { toolsCalled: calls.map((c) => c.name), getDealsArgs: args, dealsRead: deals.length, model: body(chat).model },
          };
        },
      },
    ],
  });
}

export const onboardingWalks: Record<string, WalkSpec> = Object.fromEntries(
  WALK_VERTICALS.map((bt) => {
    const spec = onboardingWalk(bt);
    return [spec.id, spec];
  }),
);

// The five launch walks, also exported one by one under the names #1203
// introduced, so landing this file on top of #1203 removes nothing it exported.
export const onboardingLandWalk = onboardingWalks["onboarding-land"];
export const onboardingNotesWalk = onboardingWalks["onboarding-notes"];
export const onboardingWholesaleWalk = onboardingWalks["onboarding-wholesale"];
export const onboardingBuyAndHoldWalk = onboardingWalks["onboarding-buy-hold"];
export const onboardingTaxWalk = onboardingWalks["onboarding-tax"];
