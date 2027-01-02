/**
 * Records a customer keeps can be put right, and an import read twice is read
 * once (2026-12-31).
 *
 *   - a "Take turns" rule goes in without a location, and as null;
 *   - a tenant's details can be edited, with the day texting consent was given
 *     kept by the row itself;
 *   - a wrong tenant comes off a lease that has not started, and only that;
 *   - a unit's measured facts can be cleared, and clearing is not zero;
 *   - the same property file twice adds nothing the second time, and "Owned"
 *     is stored as the status the owned totals read;
 *   - deleting a custom field is the owner's and admins', and is counted first.
 *
 * The real routes and services over a real Postgres. Only sign-in and
 * organization lookup are mocked.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import * as S from "@shared/schema";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("recordsCanBeCorrected.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const pass = (_req: unknown, _res: unknown, next: () => void) => next();
vi.mock("../../server/auth", () => ({ isAuthenticated: pass, requireFounder: pass }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: pass }));

type Db = (typeof import("../../server/db"))["db"];
let db: Db;
let app: express.Express;
let importProperties: (typeof import("../../server/services/importExport"))["importProperties"];
let previewImport: (typeof import("../../server/services/importExport"))["previewImport"];

const tag = `correct-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let mine = 0;
let theirs = 0;
let property = 0;
let owner = 0;

const as = (method: "get" | "post" | "patch" | "delete", url: string, who = "owner", org = mine) =>
  request(app)[method](url).set("x-org", String(org)).set("x-who", `${tag}-${who}`);

async function newTenant(over: Partial<typeof S.tenants.$inferInsert> = {}, organizationId = mine): Promise<string> {
  const [t] = await db.insert(S.tenants).values({ organizationId, firstName: "Ana", lastName: "Reyes", email: "ana@example.test", phone: "5125550100", ...over }).returning();
  return t.id;
}
async function newLease(status: "draft" | "active" = "draft", organizationId = mine): Promise<string> {
  const [l] = await db.insert(S.rentalLeases).values({ organizationId, propertyId: property, startDate: "2026-12-01", monthlyRentCents: 120000, state: "TX", status }).returning();
  return l.id;
}
const tenantRow = async (id: string) => (await db.select().from(S.tenants).where(eq(S.tenants.id, id)))[0];
const linksOf = async (leaseId: string) => db.select().from(S.leaseTenants).where(eq(S.leaseTenants.leaseId, leaseId));

describe.runIf(realDbAvailable)("records can be corrected", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    ({ importProperties, previewImport } = await import("../../server/services/importExport"));
    const { registerRentalRoutes } = await import("../../server/routes-rentals");
    const { registerTeamReadinessRoutes } = await import("../../server/routes-team-readiness");
    const { registerIntegrationRoutes } = await import("../../server/routes-integrations");
    const org = async (suffix: string) =>
      (await db.insert(S.organizations).values({ name: `${tag}-${suffix}`, slug: `${tag}-${suffix}`, ownerId: `${tag}-owner`, subscriptionTier: "scale" }).returning())[0].id;
    mine = await org("mine");
    theirs = await org("theirs");
    const member = async (organizationId: number, who: string, role: string) =>
      (await db.insert(S.teamMembers).values({ organizationId, userId: `${tag}-${who}`, role, displayName: who, email: `${who}@example.test`, isActive: true }).returning())[0].id;
    owner = await member(mine, "owner", "owner");
    await member(mine, "member", "member");
    [{ id: property }] = await db.insert(S.properties).values({ organizationId: mine, apn: `HOME-${tag}-1`, county: "Travis", state: "TX", sizeAcres: "0.2", status: "owned" }).returning();

    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      const id = Number(req.header("x-org"));
      Object.assign(req, { user: { id: req.header("x-who") }, organization: { id }, organizationId: id });
      next();
    });
    registerRentalRoutes(app);
    registerTeamReadinessRoutes(app);
    registerIntegrationRoutes(app);
  }, 120_000);

  afterAll(async () => {
    if (db) await deleteOrgRows(db, [mine, theirs]).catch(() => undefined);
  });

  describe("lead routing rules", () => {
    const rule = (over: object = {}) => ({ name: "Turns", ruleType: "round_robin", priority: 100, weightedAssignees: [{ teamMemberId: owner, weight: 1 }], isDefault: false, isActive: true, ...over });

    it("saves a rule with no location, and moves it with the row it read back", async () => {
      const made = await as("post", "/api/team-readiness/lead-assignment-rules").send(rule({ territoryFilter: null }));
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect(made.body.rule.territoryFilter).toBeNull();
      const moved = await as("post", "/api/team-readiness/lead-assignment-rules").send({ ...made.body.rule, priority: 90 });
      expect(moved.status, JSON.stringify(moved.body)).toBe(200);
      expect(moved.body.rule.priority).toBe(90);
    });

    it("still refuses a location that isn't one", async () => {
      expect((await as("post", "/api/team-readiness/lead-assignment-rules").send(rule({ territoryFilter: "TX" }))).status).toBe(422);
    });
  });

  describe("a tenant", () => {
    it("is corrected, and a cleared email is none", async () => {
      const id = await newTenant();
      const res = await as("patch", `/api/tenants/${id}`).send({ firstName: "Anna", email: "", phone: "5125550199" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      expect(await tenantRow(id)).toMatchObject({ firstName: "Anna", lastName: "Reyes", email: null, phone: "5125550199", status: "applicant" });
    });

    it("keeps the day consent was given, through other edits, and loses it with the consent", async () => {
      const id = await newTenant();
      await as("patch", `/api/tenants/${id}`).send({ smsConsent: true });
      const given = (await tenantRow(id)).smsConsentAt;
      expect(given).toBeInstanceOf(Date);
      // 2026-12-31: these two edits used a new phone number and expected the day
      // to stay; consent belongs to the number (consentStaysWithItsNumber).
      await as("patch", `/api/tenants/${id}`).send({ smsConsent: true, email: "ana2@example.test" });
      expect((await tenantRow(id)).smsConsentAt).toEqual(given);
      await as("patch", `/api/tenants/${id}`).send({ lastName: "Reyes-Cole" });
      expect((await tenantRow(id)).smsConsentAt).toEqual(given);
      await as("patch", `/api/tenants/${id}`).send({ smsConsent: false });
      expect(await tenantRow(id)).toMatchObject({ smsConsent: false, smsConsentAt: null });
    });

    it("can become a company only with a company name", async () => {
      const id = await newTenant();
      expect((await as("patch", `/api/tenants/${id}`).send({ isEntity: true })).status).toBe(422);
      expect((await tenantRow(id)).isEntity).toBe(false);
      expect((await as("patch", `/api/tenants/${id}`).send({ isEntity: true, companyName: "Reyes LLC" })).status).toBe(200);
      expect(await tenantRow(id)).toMatchObject({ isEntity: true, companyName: "Reyes LLC" });
    });

    it("of another account is not found", async () => {
      const id = await newTenant({}, theirs);
      expect((await as("patch", `/api/tenants/${id}`).send({ firstName: "X" })).status).toBe(404);
      expect((await tenantRow(id)).firstName).toBe("Ana");
    });
  });

  describe("the tenants on a lease", () => {
    it("are named in the list, and a wrong one comes off a draft", async () => {
      const [leaseId, wrong, right] = [await newLease(), await newTenant({ firstName: "Wrong" }), await newTenant({ firstName: "Right" })];
      for (const tenantId of [wrong, right]) {
        expect((await as("post", `/api/leases/${leaseId}/tenants`).send({ tenantId })).status).toBe(201);
      }
      const listed = async () =>
        (await as("get", "/api/leases")).body.leases.find((l: { id: string }) => l.id === leaseId).tenants.map((t: { name: string }) => t.name).sort();
      expect(await listed()).toEqual(["Right Reyes", "Wrong Reyes"]);
      expect((await as("delete", `/api/leases/${leaseId}/tenants/${wrong}`)).status).toBe(200);
      expect(await listed()).toEqual(["Right Reyes"]);
      expect((await as("delete", `/api/leases/${leaseId}/tenants/${wrong}`)).status).toBe(404);
    });

    it("stay on a lease that has started", async () => {
      const [leaseId, tenantId] = [await newLease("active"), await newTenant()];
      await db.insert(S.leaseTenants).values({ organizationId: mine, leaseId, tenantId });
      const res = await as("delete", `/api/leases/${leaseId}/tenants/${tenantId}`);
      expect(res.status).toBe(409);
      expect(res.body.message).toContain("already started");
      expect(await linksOf(leaseId)).toHaveLength(1);
    });

    it("and the lease are both the account's own", async () => {
      const [ours, notOurs] = [await newLease(), await newLease("draft", theirs)];
      const [tenant, stranger] = [await newTenant(), await newTenant({}, theirs)];
      expect((await as("post", `/api/leases/${ours}/tenants`).send({ tenantId: stranger })).status).toBe(404);
      expect((await as("post", `/api/leases/${notOurs}/tenants`).send({ tenantId: tenant })).status).toBe(404);
      expect([...(await linksOf(ours)), ...(await linksOf(notOurs))]).toEqual([]);
    });
  });

  it("a unit's facts can be cleared, and cleared is not zero", async () => {
    const [unit] = await db.insert(S.rentalUnits).values({ organizationId: mine, propertyId: property, label: `U-${tag}`, bedrooms: 2, bathrooms: "1.5", squareFeet: 900, marketRentCents: 120000 }).returning();
    const res = await as("patch", `/api/rentals/units/${unit.id}`).send({ bedrooms: null, bathrooms: null, squareFeet: null, marketRentCents: null });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.unit).toMatchObject({ label: `U-${tag}`, bedrooms: null, bathrooms: null, squareFeet: null, marketRentCents: null });
    const again = await as("patch", `/api/rentals/units/${unit.id}`).send({ bedrooms: 0, bathrooms: 1 });
    expect(again.body.unit).toMatchObject({ bedrooms: 0, squareFeet: null });
    expect(Number(again.body.unit.bathrooms)).toBe(1);
  });

  describe("a property file", () => {
    const row = (apn: string, over: Record<string, string> = {}) => ({ apn: `${tag}-${apn}`, county: "Hidalgo", state: "TX", "Size (Acres)": "5", ...over });
    const stored = async (apn: string) => db.select().from(S.properties).where(and(eq(S.properties.organizationId, mine), eq(S.properties.apn, `${tag}-${apn}`)));

    it("read twice adds nothing the second time, and says so", async () => {
      const file = [row("100-1"), row("100-2")];
      expect(await importProperties(file, mine)).toMatchObject({ successCount: 2, duplicatesSkipped: 0, errorCount: 0 });
      const again = await importProperties([row("100-1", { county: "hidalgo county", address: "1 New St" }), row("100-2"), row("100-3")], mine);
      expect(again).toMatchObject({ totalRows: 3, successCount: 1, duplicatesSkipped: 2, errorCount: 0 });
      expect(again.skipReasons).toEqual([{ reason: "This parcel (APN, state and county) is already one of your properties", count: 2, rows: [2, 3] }]);
      expect(await stored("100-1")).toHaveLength(1);
    });

    it("naming a parcel twice adds it once, but a row that failed keeps nothing out", async () => {
      const res = await importProperties([row("200-1", { "Market Value": "lots" }), row("200-1"), row("200-1")], mine);
      expect(res).toMatchObject({ successCount: 1, errorCount: 1, duplicatesSkipped: 1 });
      expect(res.skipReasons).toEqual([{ reason: "The same parcel appears earlier in the file", count: 1, rows: [4] }]);
      expect(await stored("200-1")).toHaveLength(1);
    });

    it("keeps apart the same number in another county, lots of one tract, and another account's parcels", async () => {
      const res = await importProperties([row("300-1"), row("300-1", { county: "Starr" }), row("300-1", { "Lot Number": "1" }), row("300-1", { "Lot Number": "2" })], mine);
      expect(res).toMatchObject({ successCount: 4, duplicatesSkipped: 0 });
      expect(await importProperties([row("300-1")], theirs)).toMatchObject({ successCount: 1 });
      const later = await importProperties([row("300-1", { "Lot Number": "2" }), row("300-1", { "Lot Number": "3" })], mine);
      expect(later).toMatchObject({ successCount: 1, duplicatesSkipped: 1 });
    });

    it("can bring back a parcel that was deleted", async () => {
      await importProperties([row("400-1")], mine);
      await db.update(S.properties).set({ status: "deleted" }).where(and(eq(S.properties.organizationId, mine), eq(S.properties.apn, `${tag}-400-1`)));
      expect(await importProperties([row("400-1")], mine)).toMatchObject({ successCount: 1, duplicatesSkipped: 0 });
    });

    it("stores the status people type as the one the totals read, and refuses a word that isn't one", async () => {
      const res = await importProperties([row("500-1", { status: "Owned" }), row("500-2", { status: "Under Contract" }), row("500-3"), row("500-4", { status: "Available" }), row("500-5", { status: "Vacant" })], mine);
      expect(res).toMatchObject({ successCount: 4, errorCount: 1 });
      const statuses = await Promise.all(["500-1", "500-2", "500-3", "500-4"].map(async (a) => (await stored(a))[0].status));
      expect(statuses).toEqual(["owned", "under_contract", "prospect", "prospect"]);
      expect(res.errors[0]).toMatchObject({ row: 6, error: '"Vacant" isn\'t a property status. Use Prospect, Due diligence, Offer sent, Under contract, Owned, Listed or Sold, or leave it blank.' });
      expect(previewImport([row("1", { status: "Vacant" }), row("2", { status: "Listed" })], "properties")).toMatchObject({ validRows: 1, invalidRows: 1 });
    });
  });

  describe("a custom field", () => {
    const newField = async (values: Array<string | null>, organizationId = mine) => {
      const [f] = await db.insert(S.customFieldDefinitions).values({ organizationId, entityType: "lead", fieldName: `gate_${values.length}`, fieldLabel: "Gate code", fieldType: "text" }).returning();
      if (values.length) await db.insert(S.customFieldValues).values(values.map((value, i) => ({ definitionId: f.id, entityId: i + 1, value })));
      return f.id;
    };

    it("says how many records use it: blanks don't, and another account's is not found", async () => {
      const id = await newField(["1234", "9", "", null]);
      expect((await as("get", `/api/custom-fields/definitions/${id}/usage`)).body).toEqual({ records: 2 });
      const stranger = await newField(["1"], theirs);
      expect((await as("get", `/api/custom-fields/definitions/${stranger}/usage`)).status).toBe(404);
      const { storage } = await import("../../server/storage");
      expect(await storage.countCustomFieldRecords(mine, stranger)).toBe(0);
      expect(await storage.countCustomFieldRecords(theirs, stranger)).toBe(1);
    });

    it("is deleted by an owner, not by a member", async () => {
      const id = await newField(["1234"]);
      expect((await as("delete", `/api/custom-fields/definitions/${id}`, "member")).status).toBe(403);
      expect(await db.select().from(S.customFieldValues).where(eq(S.customFieldValues.definitionId, id))).toHaveLength(1);
      expect((await as("delete", `/api/custom-fields/definitions/${id}`)).status).toBeLessThan(300);
      expect(await db.select().from(S.customFieldDefinitions).where(eq(S.customFieldDefinitions.id, id))).toEqual([]);
    });
  });
});
