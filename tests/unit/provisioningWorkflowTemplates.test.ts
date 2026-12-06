/**
 * Provisioning installs the vertical's workflow templates (BH-2 family).
 *
 * The registry (shared/business-types.ts) declares every vertical's
 * workflowTemplateIds, but until this change nothing consumed them — the
 * templates went live only via the manual install endpoint
 * (POST /api/workflow-templates/:templateId/install), so a freshly
 * provisioned org had zero workflows (walk org 146 census: workflows = 0).
 *
 * Pins:
 *   1. buy_and_hold provisioning installs exactly its four advertised
 *      landlord templates — the manual endpoint's row shape (org-scoped,
 *      isActive, trigger/actions copied from the engine template) and its
 *      audit-log provenance (source: "template", templateId named).
 *   2. A second vertical family (note_investor) installs its declared set.
 *   3. Idempotency: re-provisioning installs nothing twice (skip-by-name,
 *      the same rule provisionTemplates applies to campaigns), and a
 *      template the org already installed manually is not duplicated.
 *   4. A type that declares no templates installs zero and still succeeds.
 *      (All 15 registry types currently declare templates — verified against
 *      the registry in this suite — so the empty case is exercised through
 *      an unknown type, which resolves to no registry entry.)
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => {
  const state: { org: any; workflows: any[]; audit: any[] } = {
    org: null,
    workflows: [],
    audit: [],
  };
  let nextId = 100;
  const storage = {
    getOrganization: vi.fn(async (_id: number) => state.org),
    updateOrganization: vi.fn(async (_id: number, updates: any) => {
      state.org = { ...state.org, ...updates };
      return state.org;
    }),
    getCampaigns: vi.fn(async (_orgId: number) => [] as Array<{ name: string }>),
    createCampaign: vi.fn(async (d: any) => ({ id: 1, ...d })),
    getWorkflows: vi.fn(async (orgId: number) =>
      state.workflows.filter((w) => w.organizationId === orgId),
    ),
    createWorkflow: vi.fn(async (d: any) => {
      const w = { id: nextId++, ...d };
      state.workflows.push(w);
      return w;
    }),
    createAuditLogEntry: vi.fn(async (d: any) => {
      state.audit.push(d);
      return { id: 1, ...d };
    }),
  };
  return { state, storage };
});

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../server/storage", () => ({ storage: h.storage, db: {} }));

vi.mock("../../server/db", () => ({ db: {} }));

vi.mock("../../server/services/onboarding/sampleSeeder", () => ({
  seedSampleDataForOrg: vi.fn(async () => ({ seeded: false, counts: {} })),
  clearSampleDataForOrg: vi.fn(async () => ({ cleared: {} })),
  buildSampleFixtures: vi.fn(() => ({})),
}));

vi.mock("../../server/utils/openaiClient", () => ({
  getOpenAIClient: () => null,
}));

import { onboardingService } from "../../server/services/onboarding";
import { BUSINESS_TYPES as BUSINESS_TYPE_REGISTRY } from "@shared/business-types";
import { LAND_INVESTING_WORKFLOW_TEMPLATES } from "../../server/services/workflow-engine";

function freshOrg() {
  return {
    id: 42,
    name: "Test Org",
    onboardingCompleted: false,
    onboardingStep: 0,
    onboardingData: null,
    settings: {},
    ownerId: "user-1",
  };
}

function templateById(id: string) {
  const t = LAND_INVESTING_WORKFLOW_TEMPLATES.find((x) => x.id === id);
  if (!t) throw new Error(`engine template missing: ${id}`);
  return t;
}

describe("provisionTemplates workflow-template install (BH-2)", () => {
  beforeEach(() => {
    h.state.org = freshOrg();
    h.state.workflows = [];
    h.state.audit = [];
    vi.clearAllMocks();
  });

  it("every registry vertical declares at least one workflow template (none empty by design)", () => {
    for (const [id, meta] of Object.entries(BUSINESS_TYPE_REGISTRY)) {
      expect(meta.workflowTemplateIds.length, id).toBeGreaterThan(0);
      for (const templateId of meta.workflowTemplateIds) {
        expect(templateById(templateId).id).toBe(templateId);
      }
    }
  });

  it("buy_and_hold installs exactly its four advertised landlord templates", async () => {
    const expectedIds = [
      "tpl_landlord_lease_renewal_countdown",
      "tpl_landlord_maintenance_request_triage",
      "tpl_landlord_rent_received_receipt",
      "tpl_lease_expiring",
    ];
    expect(BUSINESS_TYPE_REGISTRY.buy_and_hold.workflowTemplateIds).toEqual(expectedIds);

    const result = await onboardingService.provisionTemplates(42, "buy_and_hold", "user-1");

    expect(result.success).toBe(true);
    expect(result.provisioned.workflows).toBe(4);
    expect(h.state.workflows).toHaveLength(4);

    // The manual endpoint's exact row shape + provenance, per template.
    for (const [i, templateId] of expectedIds.entries()) {
      const template = templateById(templateId);
      const row = h.state.workflows[i];
      expect(row.organizationId).toBe(42);
      expect(row.name).toBe(template.name);
      expect(row.description).toBe(template.description);
      expect(row.trigger).toEqual(template.trigger);
      expect(row.actions).toEqual(template.actions);
      expect(row.isActive).toBe(true);

      const entry = h.state.audit[i];
      expect(entry.organizationId).toBe(42);
      expect(entry.userId).toBe("user-1");
      expect(entry.action).toBe("create");
      expect(entry.entityType).toBe("workflow");
      expect(entry.entityId).toBe(row.id);
      expect(entry.changes.after).toEqual({ templateId, name: template.name });
      expect(entry.changes.fields).toEqual(["templateId", "name"]);
      expect(entry.metadata.source).toBe("template");
      expect(entry.metadata.installedVia).toBe("onboarding_provisioning");
    }
  });

  it("note_investor installs its declared set (second vertical family)", async () => {
    const expectedIds = BUSINESS_TYPE_REGISTRY.note_investor.workflowTemplateIds;
    expect(expectedIds.length).toBeGreaterThan(0);

    const result = await onboardingService.provisionTemplates(42, "note_investor");

    expect(result.provisioned.workflows).toBe(expectedIds.length);
    expect(h.state.workflows.map((w) => w.name)).toEqual(
      expectedIds.map((id) => templateById(id).name),
    );
    expect(h.state.audit.map((a) => a.changes.after.templateId)).toEqual(expectedIds);
  });

  it("re-provisioning installs nothing twice (idempotent by name)", async () => {
    await onboardingService.provisionTemplates(42, "buy_and_hold");
    expect(h.state.workflows).toHaveLength(4);
    h.storage.createWorkflow.mockClear();

    const again = await onboardingService.provisionTemplates(42, "buy_and_hold");

    expect(again.provisioned.workflows).toBe(0);
    expect(h.storage.createWorkflow).not.toHaveBeenCalled();
    expect(h.state.workflows).toHaveLength(4);
  });

  it("a template the org already installed manually is not duplicated", async () => {
    const manual = templateById("tpl_lease_expiring");
    h.state.workflows.push({
      id: 7,
      organizationId: 42,
      name: manual.name,
      description: manual.description,
      trigger: manual.trigger,
      actions: manual.actions,
      isActive: true,
    });

    const result = await onboardingService.provisionTemplates(42, "buy_and_hold");

    expect(result.provisioned.workflows).toBe(3);
    expect(h.state.workflows.filter((w) => w.name === manual.name)).toHaveLength(1);
    expect(h.state.workflows).toHaveLength(4);
  });

  it("a type with no declared templates installs zero workflows and still succeeds", async () => {
    // All 15 registry types declare templates (pinned above); an unknown
    // type resolves to no registry entry — the empty-set path.
    const result = await onboardingService.provisionTemplates(42, "vacation_rental" as any);

    expect(result.success).toBe(true);
    expect(result.provisioned.workflows).toBe(0);
    expect(h.storage.createWorkflow).not.toHaveBeenCalled();
    expect(h.state.workflows).toHaveLength(0);
  });
});
