/**
 * The bar-(d) onboarding walks expect what the product actually does.
 *
 * tests/journey/specs/onboarding.ts imports nothing (the staging CLI loads
 * specs without server code), so its ONBOARDING_EXPECTED table is literals.
 * A literal table is a second copy of the rule, and a second copy drifts:
 * a staging walk against a stale table either fails for the wrong reason or,
 * worse, passes over a product that changed. So every literal is pinned here
 * to the canonical source the product itself reads:
 *
 *   persona         BUSINESS_TYPE_TO_PERSONA (shared/models/persona-mapping)
 *   finishPath      VERTICAL_ONBOARDING[bt].finish.path — the client data the
 *                   served /onboarding-verticals.json is built from
 *                   (staticDataServedAsData.test.ts pins asset == data)
 *   checklistTitles ONBOARDING_CHECKLIST_DATA.checklists[bt] — likewise for
 *                   /onboarding-checklist.json
 *   campaigns +     the REAL onboardingService.provisionTemplates, driven with
 *   workflows       a recording storage: the names it creates, not a read of
 *                   its source — so a renamed template, a moved branch or a
 *                   type that stops provisioning fails here
 *   samples         buildSampleFixtures(org, bt) — the fixture set the seeder
 *                   writes, counted the way seedSampleDataForOrg reports it
 *
 * Population: every REGISTERED business type has a spec (the set is read from
 * the registry, so a sixteenth type without a walk fails here), the launch /
 * registry_only split is the registry's own maturity, every spec is
 * registered under its own id, and every spec passes validateWalkSpec.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const state: { org: any; campaigns: any[]; workflows: any[] } = { org: null, campaigns: [], workflows: [] };
  let nextId = 500;
  const storage = {
    getOrganization: vi.fn(async (_id: number) => state.org),
    updateOrganization: vi.fn(async (_id: number, updates: any) => {
      state.org = { ...state.org, ...updates };
      return state.org;
    }),
    getCampaigns: vi.fn(async (orgId: number) => state.campaigns.filter((c) => c.organizationId === orgId)),
    createCampaign: vi.fn(async (d: any) => {
      const c = { id: nextId++, ...d };
      state.campaigns.push(c);
      return c;
    }),
    getWorkflows: vi.fn(async (orgId: number) => state.workflows.filter((w) => w.organizationId === orgId)),
    createWorkflow: vi.fn(async (d: any) => {
      const w = { id: nextId++, ...d };
      state.workflows.push(w);
      return w;
    }),
    createAuditLogEntry: vi.fn(async (d: any) => ({ id: 1, ...d })),
  };
  return { state, storage };
});

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/storage", () => ({ storage: h.storage, db: {} }));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));

import { onboardingService } from "../../server/services/onboarding";
import { buildSampleFixtures } from "../../server/services/onboarding/sampleSeeder";
import { BUSINESS_TYPE_TO_PERSONA } from "@shared/models/persona-mapping";
import { VERTICAL_ONBOARDING } from "../../client/src/data/onboarding-verticals-data";
import { ONBOARDING_CHECKLIST_DATA } from "../../client/src/data/onboarding-checklist-data";
import { validateWalkSpec } from "../journey/walk-spec";
import { walkSpecs } from "../journey/specs";
import { BUSINESS_TYPES as BUSINESS_TYPE_REGISTRY } from "@shared/business-types";
import {
  LAUNCH_VERTICALS,
  ONBOARDING_EXPECTED,
  REGISTRY_ONLY_VERTICALS,
  WALK_VERTICALS,
  onboardingWalk,
  onboardingWalks,
  type WalkVertical,
} from "../journey/specs/onboarding";

const ORG_ID = 4242;

async function provisionNames(bt: WalkVertical): Promise<{ campaigns: any[]; workflows: string[]; manifest: any[] }> {
  h.state.org = { id: ORG_ID, settings: {}, onboardingData: {} };
  h.state.campaigns = [];
  h.state.workflows = [];
  const result = await onboardingService.provisionTemplates(ORG_ID, bt, "walk-user");
  expect(result.success).toBe(true);
  return {
    campaigns: h.state.campaigns,
    workflows: h.state.workflows.map((w) => w.name),
    manifest: h.state.org.onboardingData?.provisionedWorkflowTemplates ?? [],
  };
}

describe("onboarding walk specs — population", () => {
  it("covers every registered business type, once", () => {
    expect([...WALK_VERTICALS].sort()).toEqual(Object.keys(BUSINESS_TYPE_REGISTRY).sort());
    expect(new Set(WALK_VERTICALS).size).toBe(WALK_VERTICALS.length);
    expect(Object.keys(ONBOARDING_EXPECTED).sort()).toEqual([...WALK_VERTICALS].sort());
  });

  it("the launch / registry_only split is the registry's own", () => {
    // The header promises the launch five need no FD1 exception and the ten
    // do; that is only true while the split matches the registry.
    const core = Object.entries(BUSINESS_TYPE_REGISTRY).filter(([, m]) => m.maturity !== "registry_only").map(([k]) => k);
    const registryOnly = Object.entries(BUSINESS_TYPE_REGISTRY).filter(([, m]) => m.maturity === "registry_only").map(([k]) => k);
    expect([...LAUNCH_VERTICALS].sort()).toEqual(core.sort());
    expect([...REGISTRY_ONLY_VERTICALS].sort()).toEqual(registryOnly.sort());
  });

  it("every walk is valid and registered under its own id", () => {
    for (const bt of WALK_VERTICALS) {
      const spec = onboardingWalk(bt);
      expect(validateWalkSpec(spec), bt).toEqual([]);
      expect(spec.vertical).toBe(bt);
      expect(spec.id).toBe(`onboarding-${ONBOARDING_EXPECTED[bt].slug}`);
      expect(onboardingWalks[spec.id], spec.id).toBeDefined();
      expect(walkSpecs[spec.id], `${spec.id} must be in the spec registry`).toBe(onboardingWalks[spec.id]);
      expect(spec.steps.map((s) => s.id)).toEqual(["activate", "finish", "checklist", "templates", "pax"]);
      expect(spec.steps.find((s) => s.kind === "pax")?.paxState).toBe("exercised");
      // Staging only: the finish and checklist data are client assets and
      // the realdb walk user does not own its org (provisioning no-ops).
      expect(spec.realdbRoutes).toEqual([]);
    }
    expect(Object.keys(onboardingWalks)).toHaveLength(WALK_VERTICALS.length);
  });
});

describe("onboarding walk specs — every expectation is the product's own", () => {
  // Enumerated from the registry, not from the spec's own list, so a type the
  // spec forgets is a failing describe block rather than an absent one.
  for (const bt of Object.keys(BUSINESS_TYPE_REGISTRY) as WalkVertical[]) {
    describe(bt, () => {
      const x = ONBOARDING_EXPECTED[bt];

      it("has an expectation row", () => {
        expect(x, `${bt} has no ONBOARDING_EXPECTED row`).toBeDefined();
      });

      it("persona is the canonical persona for the type", () => {
        expect(x.persona).toBe(BUSINESS_TYPE_TO_PERSONA[bt]);
      });

      it("finish destination is the type's onboarding finish", () => {
        expect(x.finishPath).toBe(VERTICAL_ONBOARDING[bt].finish.path);
        expect(VERTICAL_ONBOARDING[bt].finish.cta.length).toBeGreaterThan(0);
        expect(VERTICAL_ONBOARDING[bt].finish.blurb.length).toBeGreaterThan(0);
      });

      it("checklist titles are the type's checklist, in order", () => {
        expect(x.checklistTitles).toEqual(ONBOARDING_CHECKLIST_DATA.checklists[bt].map((r) => r.title));
      });

      describe("provisioning", () => {
        beforeEach(() => vi.clearAllMocks());

        it("campaigns are exactly the ones provisionTemplates creates, as drafts", async () => {
          const { campaigns } = await provisionNames(bt);
          expect(campaigns.map((c) => c.name).sort()).toEqual([...x.campaigns].sort());
          for (const c of campaigns) expect(c.status, c.name).toBe("draft");
        });

        it("workflows are exactly the ones provisionTemplates installs, each recorded in the manifest", async () => {
          const { workflows, manifest } = await provisionNames(bt);
          expect([...workflows].sort()).toEqual([...x.workflows].sort());
          expect(manifest.map((m: any) => m.name).sort()).toEqual([...x.workflows].sort());
        });
      });

      it("sample counts are the type's fixture set", () => {
        const f = buildSampleFixtures(ORG_ID, bt) as any;
        expect({
          leads: f.leads.length,
          properties: f.properties.length,
          deals: f.deals.length,
          notes: f.notes.length,
        }).toEqual(x.samples);
        // The Pax leg reads the seeded deals: a walk that seeds none would
        // pass an empty read vacuously.
        expect(x.samples.deals).toBeGreaterThan(0);
      });
    });
  }
});

describe("onboarding walk specs — the gate can fail (canary)", () => {
  it("a drifted expectation is caught by the same comparisons", async () => {
    const drifted = { ...ONBOARDING_EXPECTED.residential_wholesaler, finishPath: "/today", campaigns: ["Motivated Seller Outreach"] };
    expect(drifted.finishPath).not.toBe(VERTICAL_ONBOARDING.residential_wholesaler.finish.path);
    const { campaigns } = await provisionNames("residential_wholesaler");
    expect(campaigns.map((c) => c.name).sort()).not.toEqual([...drifted.campaigns].sort());
  });
});
