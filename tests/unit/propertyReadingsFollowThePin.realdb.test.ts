/**
 * What was looked up about a property is about its pin (2026-12-31).
 *
 * Moving the pin used to leave the old point's flood zone, wetlands and risk on
 * file, and the refill it started was thrown away. Every run replaced the whole
 * record, so one source being down wiped the reading it gave the day before.
 * And a save that failed was answered as a success.
 * Real handlers, REAL database, SYNTHETIC readings, own organization.
 */
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("propertyReadingsFollowThePin.realdb.test.ts");

const h = vi.hoisted(() => ({
  org: { id: 0 },
  answers: {} as Record<string, unknown>,
  asked: [] as Array<{ lat: number; categories: string[] }>,
  whileLooking: null as null | (() => Promise<unknown>),
}));
const pass = (_q: unknown, _s: unknown, n: () => void) => n();
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: { user?: unknown }, _s: unknown, n: () => void) => { req.user = { id: "prfp" }; n(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (req: object, _s: unknown, n: () => void) => { Object.assign(req, { organization: h.org, organizationId: h.org.id }); n(); } }));
vi.mock("../../server/utils/permissions", () => ({ requirePermission: () => pass, attachPermissionContext: () => pass }));
vi.mock("../../server/services/usageLimits", () => ({ checkUsageLimit: async () => ({ allowed: true, current: 0, limit: null }) }));
vi.mock("../../server/services/propertyEvents", () => ({ emitPropertyCreated: vi.fn(), emitPropertyStatusChanged: vi.fn() }));
vi.mock("../../server/services/data-cache/observation-log", () => ({ recordParcelObservations: vi.fn(async () => undefined) }));
vi.mock("../../server/services/activation", () => ({ recordActivationEventAsync: vi.fn() }));
vi.mock("../../server/services/dataQualityMonitor", () => ({ recordSourceSuccess: vi.fn(), recordSourceFailure: vi.fn() }));
vi.mock("../../server/services/evidence/evidenceStore", () => ({ recordClaims: vi.fn(async () => 0) }));
vi.mock("../../server/services/data-source-broker", () => ({
  dataSourceBroker: {
    lookupMultiple: async (categories: string[], options: { latitude: number }) => {
      h.asked.push({ lat: options.latitude, categories });
      await h.whileLooking?.();
      return {
        totalLookupTimeMs: 1,
        results: Object.fromEntries(categories.map((c) => [c, h.answers[c]
          ? { success: true, data: h.answers[c], source: { title: "Test" }, fallbacksUsed: [], lookupTimeMs: 1 }
          : { success: false, data: null, source: { title: "Test" }, fallbacksUsed: ["down"], lookupTimeMs: 1 }])),
      };
    },
  },
}));

const tag = `prfp${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const FLOOD = { zone: "Zone AE", riskLevel: "high" };
const DRY = { zone: "Zone X", riskLevel: "low" };
const SOIL = { soilType: "Loam", suitability: "good" };
let app: express.Express;

describe.runIf(realDbAvailable)("a property's readings follow its pin — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    h.org.id = (await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning())[0].id;
    const { registerPropertyRoutes } = await import("../../server/routes-properties");
    app = express();
    app.use(express.json());
    registerPropertyRoutes(app);
  });
  beforeEach(() => { Object.assign(h, { answers: {}, asked: [], whileLooking: null }); });
  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    // Saving a property writes the append-only audit log, which keeps its organization.
    await deleteOrgRows(db, [h.org.id]).catch(() => undefined);
    await pool.end();
  });

  const add = async (extra: object = {}) => {
    const { db } = await import("../../server/db");
    const { properties } = await import("@shared/schema");
    const [p] = await db.insert(properties).values({ organizationId: h.org.id, apn: tag, county: "Navajo", state: "AZ", sizeAcres: "10", latitude: "35.1", longitude: "-110", ...extra } as never).returning();
    return p.id;
  };
  const row = async (id: number) => (await (await import("../../server/storage")).storage.getProperty(h.org.id, id))!;
  const facts = async (id: number) => (await row(id)).enrichmentData as Record<string, any> | null;
  const look = async (id: number) => (await import("../../server/services/propertyEnrichment")).propertyEnrichmentService.enrichProperty(h.org.id, id, true);
  const edit = (id: number, body: object) => request(app).put(`/api/properties/${id}`).send(body);

  it("moving the pin takes the old readings away and puts the new point's on file", async () => {
    const id = await add();
    h.answers = { flood_zone: FLOOD, soil: SOIL };
    await look(id);
    expect((await facts(id))?.hazards.floodZone).toBe("Zone AE");

    // Hold the refill, so what is on file in between can be read.
    let release = () => undefined as void;
    const held = new Promise<void>((r) => { release = () => r(); });
    h.whileLooking = () => held;
    h.answers = { flood_zone: DRY };
    const answer = await edit(id, { latitude: "35.2" });
    expect(answer.status).toBe(200);
    expect(answer.body.enrichmentData).toBeNull();
    expect(await row(id)).toMatchObject({ enrichmentData: null, enrichmentStatus: null, enrichedAt: null });

    release();
    await vi.waitFor(async () => expect((await facts(id))?.hazards?.floodZone).toBe("Zone X"), { timeout: 20_000, interval: 100 });
    expect(h.asked.at(-1)!.lat).toBe(35.2);
    // The soil source was silent at the new point; the old point's soil isn't borrowed.
    expect((await facts(id))?.environment?.soilType).toBeUndefined();
    expect((await facts(id))?.kept).toBeUndefined();
  });

  it("another edit, or the same place written differently, leaves them alone", async () => {
    const id = await add();
    h.answers = { flood_zone: FLOOD };
    await look(id);
    const before = await facts(id);
    expect((await edit(id, { latitude: "35.10", longitude: "-110.0", address: "1 Test Rd" })).status).toBe(200);
    // 2027-01-01: nothing is looked up again either. That second look used to
    // start anyway, and this test only noticed when it finished early.
    await new Promise((r) => setTimeout(r, 60));
    expect(h.asked).toHaveLength(1);
    expect(await facts(id)).toEqual(before);
  });

  it("a source that is silent this time keeps its earlier reading, with the day it was read", async () => {
    const id = await add();
    h.answers = { flood_zone: FLOOD, soil: SOIL };
    const first = await look(id);
    h.answers = { flood_zone: DRY };
    const second = await look(id);
    const now = (await facts(id))!;
    expect(now.hazards.floodZone).toBe("Zone X"); // a new answer wins
    expect(now.environment.soilType).toBe("Loam");
    expect(now.kept).toEqual({ soil: first.enrichedAt.toISOString() });
    expect(second.kept).toEqual(now.kept);
    expect(now.errors.soil).toBeTruthy(); // it still says the source was silent
    // The day stays the day it was read, however many quiet runs follow.
    await look(id);
    expect((await facts(id))!.kept).toEqual({ soil: first.enrichedAt.toISOString() });
    // The score is worked out from what is on file, not from the last run alone.
    h.answers = { soil: SOIL };
    await look(id);
    expect((await facts(id))!.scores).toEqual({ riskScore: 0 });
  });

  it("a run nobody answered changes nothing, so the next look isn't put off a month", async () => {
    const id = await add();
    await look(id);
    expect(await row(id)).toMatchObject({ enrichmentData: null, enrichmentStatus: null, enrichedAt: null });
    h.answers = { flood_zone: FLOOD };
    await look(id);
    const before = await row(id);
    h.answers = {};
    const quiet = await look(id);
    expect(quiet.hazards?.floodZone).toBe("Zone AE");
    expect(Object.keys(quiet.errors ?? {})).toContain("flood_zone");
    expect(await row(id)).toEqual(before);
  });

  it("a pin moved while the lookups ran: the old point's answers are not saved", async () => {
    const id = await add();
    h.answers = { flood_zone: FLOOD };
    h.whileLooking = async () => {
      h.whileLooking = null;
      await (await import("../../server/storage")).storage.updateProperty(id, { latitude: "36.5" }, h.org.id);
    };
    await look(id);
    expect(await row(id)).toMatchObject({ latitude: "36.5", enrichmentData: null });
  });

  it("a pin moved east or west is a move too", async () => {
    const id = await add();
    h.answers = { flood_zone: FLOOD };
    await look(id);
    h.answers = {};
    expect((await edit(id, { longitude: "-110.2" })).body.enrichmentData).toBeNull();
    await vi.waitFor(() => expect(h.asked).toHaveLength(2), { timeout: 20_000, interval: 50 });
    // And one moved while the lookups ran.
    const other = await add();
    h.answers = { flood_zone: FLOOD };
    h.whileLooking = async () => {
      h.whileLooking = null;
      await (await import("../../server/storage")).storage.updateProperty(other, { longitude: "-111" }, h.org.id);
    };
    await look(other);
    expect(await row(other)).toMatchObject({ longitude: "-111", enrichmentData: null });
  });

  it("a pin moved while the readings are being saved waits, and the readings go with the old pin", async () => {
    const id = await add();
    const { db } = await import("../../server/db");
    const { properties } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    h.answers = { flood_zone: FLOOD };
    let run: Promise<unknown> = Promise.resolve();
    let saved = false;
    await db.transaction(async (tx) => {
      await tx.update(properties).set({ latitude: "36.9" }).where(eq(properties.id, id));
      run = look(id).then(() => { saved = true; });
      await vi.waitFor(() => expect(h.asked).toHaveLength(1), { timeout: 20_000, interval: 50 });
      await new Promise((r) => setTimeout(r, 400));
      expect(saved).toBe(false); // it waits for the move to finish
    });
    await run;
    expect(await row(id)).toMatchObject({ latitude: "36.9", enrichmentData: null });
  });

  it("a kept reading keeps the name of the source that gave it", async () => {
    const id = await add();
    h.answers = { flood_zone: FLOOD, soil: SOIL };
    await look(id);
    const source = (await facts(id))!.provenance.soil;
    expect(source).toBeTruthy();
    h.answers = { flood_zone: DRY };
    await look(id);
    expect((await facts(id))!.provenance.soil).toEqual(source);
  });

  it("the figure the Census sends for \"held back\" is not an income", async () => {
    const id = await add();
    h.answers = { demographics: { population: 1200, medianHouseholdIncome: -666666666, medianHomeValue: -666666666 } };
    const said = await look(id);
    expect(said.demographics?.population).toBe(1200);
    expect(said.demographics?.medianIncome).toBeUndefined();
    expect(said.demographics?.medianHomeValue).toBeUndefined();
  });

  it("the EPA count on file is how many there are, not how many are listed", async () => {
    const id = await add();
    h.answers = { environmental: { superfundSites: Array.from({ length: 10 }, () => ({})), facilityCount: 23, riskLevel: "high" } };
    expect((await look(id)).environment?.epaFacilitiesNearby).toBe(23);
    h.answers = { environmental: { superfundSites: [{}], riskLevel: "medium" } }; // an answer stored before the count was
    expect((await look(id)).environment?.epaFacilitiesNearby).toBe(1);
  });

  it("a save that fails is a failure, not a success", async () => {
    const id = await add();
    h.answers = { flood_zone: { zone: "Zone \u0000", riskLevel: "high" } }; // Postgres refuses this character
    await expect(look(id)).rejects.toThrow();
    expect(await facts(id)).toBeNull();
  });

  it("a silent public land or highway source is \"not checked\", and the income is filled in", async () => {
    const id = await add();
    h.answers = {
      public_lands: { blmLand: null, npsLand: null, isOnPublicLand: null },
      transportation: { highways: null },
      demographics: { population: 1200, medianHouseholdIncome: 48000 },
    };
    const said = await look(id);
    expect(said.publicLands).toEqual({ onBLM: false, onUSFS: null, onNPS: false });
    expect(said.transportation).toEqual({ highwaysWithin5Miles: null });
    expect(Object.keys(said.errors ?? {})).toEqual(expect.arrayContaining(["public_lands", "transportation"]));
    expect(said.demographics).toMatchObject({ population: 1200, medianIncome: 48000 });
  });
});
