/**
 * "Generate AI dossier" writes a dossier (hunt 2026-12-31).
 *
 * Both request doors stopped at a "queued" row, and nothing picked it up: the
 * screen said "Queued for processing" for good, and each press left another
 * row behind. The real service runs here over a real database; the outside
 * lookups and the model are replaced.
 */
import { Column, eq, getTableName, is } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("dossierIsWritten");

const h = vi.hoisted(() => ({
  answers: {} as Record<string, Record<string, unknown> | undefined>,
  gate: null as Promise<void> | null,
  lookups: 0,
  ai: vi.fn(),
}));
vi.mock("../../server/services/data-source-broker", () => ({
  DataSourceBroker: class {
    async lookup(kind: string) {
      h.lookups += 1;
      if (h.gate) await h.gate;
      return h.answers[kind] ? { success: true, data: h.answers[kind] } : { success: false };
    }
  },
}));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => ({}) }));
vi.mock("../../server/services/aiSpendGuard", () => ({ meteredChatCompletion: h.ai }));

const QUIET = {
  parcel_data: { liens: [], encumbrances: [], access: { type: "Gravel", legal: true, maintenance: "County" } },
  tax_assessment: { delinquent: false },
  flood_zone: { status: "mapped", zone: "Zone X", riskLevel: "low" },
  wetlands: { hasWetlands: false },
  environmental: { superfundSites: [], echoFacilitiesWithViolations: 0, ustSitesNearby: 0 },
  zoning: { zoning: "A-1" },
  market_data: { pricePerAcre: 4000, salesCount: 6 },
};

describe.runIf(realDbAvailable)("a requested dossier", () => {
  let db: (typeof import("../../server/db"))["db"];
  let schema: typeof import("@shared/schema");
  let pods: (typeof import("../../server/services/dueDiligencePods"))["dueDiligencePodService"];
  let orgId = 0;
  let propertyId = 0;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    schema = await import("@shared/schema");
    ({ dueDiligencePodService: pods } = await import("../../server/services/dueDiligencePods"));
    const tag = `dossier-${process.pid}-${Date.now()}`;
    const [org] = await db.insert(schema.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-owner` }).returning();
    orgId = org.id;
  });
  afterAll(async () => {
    if (orgId) await deleteOrgRows(db, [orgId]);
  });
  beforeEach(async () => {
    h.answers = { ...QUIET };
    h.gate = null;
    h.lookups = 0;
    h.ai.mockReset().mockImplementation(async (_client: unknown, body: { messages: Array<{ content: string }> }) => ({
      choices: [{ message: { content: /executive summary/i.test(body.messages[1].content) ? "Six area sales, clear title." : "RECOMMENDATION: price_not_checked\nREASONING: Clear title and current taxes." } }],
    }));
    const [property] = await db.insert(schema.properties).values({
      organizationId: orgId, apn: `D-${Math.random()}`, county: "Mohave", state: "AZ", address: "1 Test Rd", sizeAcres: "10", latitude: "35.1", longitude: "-114.2",
    }).returning();
    propertyId = property.id;
  });

  const latest = async () => (await pods.getPropertyDossiers(orgId, propertyId))[0];
  const until = (status: string) => vi.waitFor(async () => {
    const d = await latest();
    expect(d.status).toBe(status);
    return d;
  }, { timeout: 15_000, interval: 50 });

  it("is written, with its findings, scores and summary", async () => {
    const started = await pods.startDossier(orgId, propertyId);
    const done = await until("completed");
    expect(done.id).toBe(started.id);
    expect(done.findings?.titleStatus).toMatchObject({ clear: true });
    expect(done.findings?.environmental).toMatchObject({ clean: true });
    expect(done.recommendation).toBe("Price not checked");
    expect(done.executiveSummary).toBe("Six area sales, clear title.");
    expect(done.completedAt).not.toBeNull();
  });

  it("reads where the seller lives, and leaves their phone and email on the lead", async () => {
    const [seller] = await db.insert(schema.leads).values({
      organizationId: orgId, type: "seller", firstName: "Dana", lastName: "Reyes", phone: "5205550142", email: "dana@example.test", state: "OH", source: "tax_list",
    }).returning();
    await db.update(schema.properties).set({ sellerId: seller.id }).where(eq(schema.properties.id, propertyId));
    const reads = vi.spyOn(db, "select");
    await pods.startDossier(orgId, propertyId);
    const done = await until("completed");
    // Read from the lead: three fields and no more, so nothing else can end up in the report.
    const fromLeads = reads.mock.calls.flatMap(([fields]) => (fields ? [fields as Record<string, unknown>] : [])).filter((f) => Object.values(f).some((c) => is(c, Column) && getTableName(c.table) === "leads"));
    reads.mockRestore();
    expect(fromLeads.map((f) => Object.keys(f).sort())).toEqual([["source", "state", "status"]]);
    expect(done.findings?.owner?.motivationSignals).toEqual(["Out-of-state owner", "Tax delinquent list source"]);
    expect(JSON.stringify(done)).not.toMatch(/5205550142|dana@example\.test/);
    expect(JSON.stringify(h.ai.mock.calls.map((c) => c[1]))).not.toMatch(/5205550142|dana@example\.test/);
  });

  it("with part of EPA down: environmental is not checked, and the summary says so", async () => {
    h.answers = { ...QUIET, environmental: { superfundSites: [], echoFacilitiesWithViolations: null, ustSitesNearby: 2 } };
    await pods.startDossier(orgId, propertyId);
    const done = await until("completed");
    expect(done.findings?.environmental).toMatchObject({
      clean: false,
      concerns: ["Underground storage tank sites within 1 mile: 2", "Not checked: EPA facilities in violation"],
    });
    expect(done.greenFlags ?? []).not.toContain("No environmental concerns");
  });

  it("is not called completed until its summary is saved", async () => {
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    h.ai.mockImplementation(async (_client: unknown, body: { messages: Array<{ content: string }> }) => {
      if (/executive summary/i.test(body.messages[1].content)) {
        await held;
        return { choices: [{ message: { content: "The summary." } }] };
      }
      return { choices: [{ message: { content: "RECOMMENDATION: hold\nREASONING: Wait." } }] };
    });
    await pods.startDossier(orgId, propertyId);
    await vi.waitFor(async () => expect((await latest()).recommendation).toBe("hold"), { timeout: 15_000, interval: 50 });
    expect((await latest()).status).toBe("running");
    release();
    expect((await until("completed")).executiveSummary).toBe("The summary.");
  });

  it("a second press while one is being written starts nothing", async () => {
    let release = () => {};
    h.gate = new Promise<void>((r) => { release = r; });
    const first = await pods.startDossier(orgId, propertyId);
    await vi.waitFor(() => expect(h.lookups).toBeGreaterThan(0), { timeout: 15_000 });
    expect((await pods.startDossier(orgId, propertyId)).id).toBe(first.id);
    release();
    await until("completed");
    expect(await pods.getPropertyDossiers(orgId, propertyId)).toHaveLength(1);
    // And once it is done, asking again writes a new one.
    expect((await pods.startDossier(orgId, propertyId)).id).not.toBe(first.id);
    await until("completed");
  });

  it("a run that throws is saved as failed", async () => {
    const boom = vi.spyOn(pods, "calculateScores").mockImplementation(() => { throw new Error("boom"); });
    try {
      await pods.startDossier(orgId, propertyId);
      await until("failed");
    } finally {
      boom.mockRestore();
    }
  });

  it("one left behind by a server that stopped reads as failed, and another try starts", async () => {
    const old = new Date(Date.now() - 20 * 60_000);
    const [stuck] = await db.insert(schema.dueDiligenceDossiers).values({
      organizationId: orgId, propertyId, status: "queued", createdAt: old, updatedAt: old,
    }).returning();
    expect((await latest()).status).toBe("failed");
    expect((await pods.getDossier(stuck.id, orgId))!.status).toBe("failed");
    expect((await pods.startDossier(orgId, propertyId)).id).not.toBe(stuck.id);
    await until("completed");
  });

  it("nothing answered: says so, scores nothing up, and spends nothing on a model", async () => {
    h.answers = {};
    await pods.startDossier(orgId, propertyId);
    const done = await until("completed");
    expect(done.recommendation).toBe("Not enough checked");
    expect(done.executiveSummary).toMatch(/^1 Test Rd in Mohave, AZ \(10 acres\): not enough was checked to give a recommendation\. No answer yet on: title, taxes, environmental, zoning, access\./);
    expect(done.executiveSummary).not.toMatch(/\/100/);
    expect(h.ai).not.toHaveBeenCalled();
  });
});
