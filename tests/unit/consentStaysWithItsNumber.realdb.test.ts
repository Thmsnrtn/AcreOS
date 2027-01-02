/**
 * Consent to be called or texted belongs to the number it was given for
 * (2026-12-31).
 *
 * A lead's or tenant's consent, with its date and source, stayed on the record
 * when the phone number was changed. The new number then read as consented in
 * writing on the old number's evidence. Every lead write that carries a phone
 * goes through one stamp (services/consentStamp.ts); a tenant's goes through
 * PATCH /api/tenants/:id.
 *
 * And a lease can't start as its only tenant is taken off it.
 *
 * The real routes and repository over a real Postgres. Only sign-in and
 * organization lookup are mocked.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import * as S from "@shared/schema";
import { isSameNumber } from "@shared/phone/sameNumber";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("consentStaysWithItsNumber.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const pass = (_req: unknown, _res: unknown, next: () => void) => next();
vi.mock("../../server/auth", () => ({ isAuthenticated: pass, requireFounder: pass }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: pass }));

const tag = `number-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const GIVEN = new Date("2026-03-02T10:00:00.000Z");
const OLD = "(512) 555-0100";
const NEW = "5125550199";
type Db = (typeof import("../../server/db"))["db"];
let db: Db;
let storage: (typeof import("../../server/storage"))["storage"];
let hasWrittenSmsConsent: (typeof import("../../server/services/leadContactability"))["hasWrittenSmsConsent"];
let app: express.Express;
let org = 0;
let property = 0;

const consented = async (over: Partial<typeof S.leads.$inferInsert> = {}) =>
  (await db.insert(S.leads).values({ organizationId: org, firstName: "L", lastName: tag, phone: OLD, tcpaConsent: true, consentDate: GIVEN, consentSource: "sms_double_optin", ...over }).returning())[0].id;
const lead = async (id: number) => (await db.select().from(S.leads).where(eq(S.leads.id, id)))[0];
const KEPT = { tcpaConsent: true, consentDate: GIVEN, consentSource: "sms_double_optin" };
const GONE = { tcpaConsent: false, consentDate: null, consentSource: null };

it("a number is the same one however it is written, and a blank is not a number", () => {
  expect(isSameNumber("(512) 555-0100", "+1 512.555.0100")).toBe(true);
  expect(isSameNumber("5125550100", "5125550101")).toBe(false);
  expect(isSameNumber(null, "")).toBe(true);
  expect(isSameNumber(null, "5125550100")).toBe(false);
});

describe.runIf(realDbAvailable)("consent stays with its number", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    ({ hasWrittenSmsConsent } = await import("../../server/services/leadContactability"));
    const { registerRentalRoutes } = await import("../../server/routes-rentals");
    [{ id: org }] = await db.insert(S.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o`, subscriptionTier: "scale" }).returning();
    [{ id: property }] = await db.insert(S.properties).values({ organizationId: org, apn: tag, county: "Travis", state: "TX", sizeAcres: "0.2", status: "owned" }).returning();
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { user: { id: `${tag}-o` }, organization: { id: org }, organizationId: org });
      next();
    });
    registerRentalRoutes(app);
  }, 120_000);
  afterAll(async () => {
    if (db) await deleteOrgRows(db, [org]).catch(() => undefined);
  });

  describe("a lead", () => {
    it("with a new number can't be texted on the old one's consent", async () => {
      const id = await consented();
      expect(hasWrittenSmsConsent(await lead(id))).toBe(true);
      const saved = await storage.updateLead(id, { phone: NEW, firstName: "M" }, org);
      expect(saved).toMatchObject({ phone: NEW, firstName: "M", ...GONE });
      expect(hasWrittenSmsConsent(saved)).toBe(false);
    });

    it("keeps its consent when the number is only written another way, or not touched", async () => {
      const id = await consented();
      expect(await storage.updateLead(id, { phone: "+15125550100" }, org)).toMatchObject({ phone: "+15125550100", ...KEPT });
      expect(await storage.updateLead(id, { firstName: "N" }, org)).toMatchObject(KEPT);
    });

    it("loses it with a cleared number, and a number found later starts without it", async () => {
      const cleared = await consented();
      expect(await storage.updateLead(cleared, { phone: null }, org)).toMatchObject({ phone: null, ...GONE });
      const blank = await consented({ phone: null });
      expect(await storage.updateLead(blank, { phone: NEW }, org)).toMatchObject({ phone: NEW, ...GONE });
    });

    it("given consent in the same edit has it from today, as an operator's word", async () => {
      const id = await consented();
      const saved = await storage.updateLead(id, { phone: NEW, tcpaConsent: true }, org);
      expect(saved).toMatchObject({ tcpaConsent: true, consentSource: "admin_manual" });
      expect(saved.consentDate!.getTime()).toBeGreaterThan(GIVEN.getTime() + 86_400_000);
      expect(hasWrittenSmsConsent(saved)).toBe(false);
    });

    it("whose consent is taken off has none, whatever else the edit carries", async () => {
      for (const phone of [{}, { phone: "+15125550100" }, { phone: NEW }]) {
        const saved = await storage.updateLead(await consented(), { ...phone, tcpaConsent: false }, org);
        expect(saved.tcpaConsent).toBe(false);
        expect(hasWrittenSmsConsent(saved)).toBe(false);
      }
    });

    it("loses it the same way in a bulk edit and through the public API", async () => {
      const [bulk, viaApi, reformatted] = [await consented(), await consented(), await consented()];
      await storage.bulkUpdateLeads(org, [bulk], { phone: NEW });
      expect(await lead(bulk)).toMatchObject({ phone: NEW, ...GONE });

      const { leadsV1Router } = await import("../../server/api-v1/leads");
      type Layer = { route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: express.RequestHandler }> } };
      const route = (leadsV1Router.stack as unknown as Layer[]).find((l) => l.route?.path === "/:id" && l.route.methods.patch)!.route!;
      const api = express();
      api.use(express.json());
      api.use((req, _res, next) => { Object.assign(req, { apiKeyOrganization: { id: org } }); next(); });
      api.patch("/:id", route.stack.at(-1)!.handle);
      expect((await request(api).patch(`/${viaApi}`).send({ phone: NEW })).status).toBe(200);
      expect(await lead(viaApi)).toMatchObject({ phone: NEW, ...GONE });
      await request(api).patch(`/${reformatted}`).send({ phone: "512-555-0100" });
      expect(await lead(reformatted)).toMatchObject(KEPT);
    });

    it("and a list that says it consented changes nothing", async () => {
      const id = await consented();
      expect(await storage.updateLead(id, { phone: NEW, tcpaConsent: true, consentSource: "imported" }, org)).toMatchObject(GONE);
      const same = await consented();
      expect(await storage.updateLead(same, { phone: OLD, tcpaConsent: true, consentSource: "imported" }, org)).toMatchObject(KEPT);
    });

    it("that said STOP stays stopped, and a START can't bring back consent for another number", async () => {
      const stopped = await consented({ tcpaConsent: false, doNotContact: true, optOutDate: GIVEN, optOutReason: "SMS STOP keyword" });
      expect(await storage.updateLead(stopped, { phone: NEW }, org)).toMatchObject({ doNotContact: true, optOutDate: GIVEN, consentSource: null });
    });

    it("in a merge doesn't lend its consent to the duplicate's number", async () => {
      const [primary, duplicate] = [await consented({ phone: null, email: `${tag}@example.test` }), await consented({ phone: NEW, tcpaConsent: false, consentDate: null, consentSource: null })];
      expect(await storage.mergeLeads(org, primary, duplicate)).toMatchObject({ phone: NEW, ...GONE });
    });
  });

  describe("a tenant", () => {
    const tenant = async () => (await db.insert(S.tenants).values({ organizationId: org, firstName: "Ana", lastName: "Reyes", phone: OLD, smsConsent: true, smsConsentAt: GIVEN }).returning())[0].id;
    const row = async (id: string) => (await db.select().from(S.tenants).where(eq(S.tenants.id, id)))[0];
    const patch = (id: string, body: object) => request(app).patch(`/api/tenants/${id}`).send(body);

    it("with a new number has not agreed to texts there", async () => {
      const id = await tenant();
      expect((await patch(id, { phone: NEW })).status).toBe(200);
      expect(await row(id)).toMatchObject({ phone: NEW, smsConsent: false, smsConsentAt: null });
    });

    it("keeps the day when the number is only written another way", async () => {
      const id = await tenant();
      await patch(id, { phone: "512-555-0100" });
      expect(await row(id)).toMatchObject({ smsConsent: true, smsConsentAt: GIVEN });
      await patch(id, { phone: "+1 512 555 0100", smsConsent: true });
      expect(await row(id)).toMatchObject({ smsConsent: true, smsConsentAt: GIVEN });
    });

    it("who agreed on the new number too agreed today", async () => {
      const id = await tenant();
      await patch(id, { phone: NEW, smsConsent: true });
      const saved = await row(id);
      expect(saved.smsConsent).toBe(true);
      expect(saved.smsConsentAt!.getTime()).toBeGreaterThan(GIVEN.getTime() + 86_400_000);
    });
  });

  it("a lease doesn't start as its only tenant is taken off", async () => {
    const [lease] = await db.insert(S.rentalLeases).values({ organizationId: org, propertyId: property, startDate: "2026-12-01", monthlyRentCents: 120000, state: "TX", status: "draft" }).returning();
    const [person] = await db.insert(S.tenants).values({ organizationId: org, firstName: "Lee", lastName: "Chan" }).returning();
    await db.insert(S.leaseTenants).values({ organizationId: org, leaseId: lease.id, tenantId: person.id });
    const link = and(eq(S.leaseTenants.leaseId, lease.id), eq(S.leaseTenants.organizationId, org));

    // Taking the tenant off, as the route does it: lock the lease, then delete.
    let started!: Promise<request.Response>;
    await db.transaction(async (tx) => {
      await tx.select().from(S.rentalLeases).where(eq(S.rentalLeases.id, lease.id)).for("update");
      started = request(app).post(`/api/leases/${lease.id}/activate`).send({ leadPaintDisclosureConfirmed: true }).then((r) => r);
      await new Promise((r) => setTimeout(r, 300));
      await tx.delete(S.leaseTenants).where(link);
    });
    const res = await started;
    expect(res.status, JSON.stringify(res.body)).toBe(422);
    expect((await db.select().from(S.rentalLeases).where(eq(S.rentalLeases.id, lease.id)))[0].status).toBe("draft");
  });
});
