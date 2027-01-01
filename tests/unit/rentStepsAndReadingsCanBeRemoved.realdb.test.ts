/**
 * A rent step or a meter reading typed wrong can be taken back, through the
 * real routes on a real database, until something was worked out from it. Then
 * it is kept, and the answer names what used it.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentStepsAndReadingsCanBeRemoved.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request & { user?: unknown }, res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    (req as unknown as { user: unknown }).user = { id, email: `${id}@removal.test` };
    next();
  },
}));

describe.runIf(realDbAvailable)("taking back what was typed wrong", () => {
  const tag = `rsr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const mine = `${tag}-mine`;
  const other = `${tag}-other`;
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  const orgs: number[] = [];
  let orgId = 0;
  let propertyId = 0;
  const as = (r: request.Test, who = mine) => r.set("x-test-user", who);

  beforeAll(async () => {
    const express = (await import("express")).default;
    ({ db } = await import("../../server/db"));
    schema = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    app = express();
    app.use(express.json());
    (await import("../../server/routes-rent-ledger")).registerRentLedgerRoutes(app);
    for (const who of [mine, other]) {
      const [org] = await db.insert(schema.organizations).values({ name: who, slug: who, ownerId: who } as never).returning();
      await db.insert(schema.teamMembers).values({ organizationId: org.id, userId: who, role: "owner", isActive: true } as never);
      orgs.push(org.id);
    }
    [orgId] = orgs;
    const [property] = await db.insert(schema.properties).values({ organizationId: orgId, apn: tag, county: "X", state: "TX", sizeAcres: "1" } as never).returning();
    propertyId = property.id;
  }, 180_000);
  afterAll(async () => {
    if (orgs.length) await deleteOrgRows(db, orgs).catch(() => undefined);
  }, 180_000);

  describe("a rent step", () => {
    const makeLease = async () =>
      (await db.insert(schema.rentalLeases).values({ organizationId: orgId, propertyId, startDate: "2025-01-01", monthlyRentCents: 500_000, state: "TX", status: "active", leaseType: "nnn" } as never).returning())[0].id;
    const add = async (id: string, month: string, over: object = { stepType: "fixed_pct", pctBps: 300 }) => {
      const res = await as(request(app).post(`/api/leases/${id}/rent-schedule`)).send({ effectiveMonth: `${month}-01`, ...over });
      expect(res.status).toBe(200);
      return res.body.step.id as string;
    };
    const remove = (id: string, stepId: string, who = mine) => as(request(app).delete(`/api/leases/${id}/rent-schedule/${stepId}`), who);
    const left = async (id: string) => (await as(request(app).get(`/api/leases/${id}/rent-schedule`))).body.steps.map((s: { effectiveMonth: string }) => s.effectiveMonth.slice(0, 7));
    const charge = async (id: string, month: string, over: object = {}) =>
      (await db.insert(schema.rentCharges).values({ organizationId: orgId, leaseId: id, chargedForMonth: `${month}-01`, dueDate: `${month}-01`, amountCents: 1, balanceCents: 1, ...over } as never).returning())[0].id;

    it("goes, when no rent was charged with it", async () => {
      const id = await makeLease();
      await charge(id, "2026-02"); // Charged before the step was typed.
      const step = await add(id, "2026-01");
      await charge(id, "2025-12"); // A month before the step.
      await charge(id, "2026-03", { chargeType: "cam" }); // Not rent.
      expect((await remove(id, step)).body).toEqual({ removed: true, id: step });
      expect(await left(id)).toEqual([]);
      expect((await remove(id, step)).status, "already gone").toBe(404);
    });

    it("is kept once rent was charged with it, and the months are named", async () => {
      const id = await makeLease();
      const step = await add(id, "2026-01");
      const first = await charge(id, "2026-01");
      await charge(id, "2026-02");
      const kept = await remove(id, step);
      expect(kept.status).toBe(409);
      expect(kept.body.message).toBe(
        "Rent for 2026-01 and 2026-02 was charged with this step, so it was kept. If the step is wrong, add the right one for 2026-01 and it replaces this one. Rent already charged stays as it is.",
      );
      for (const m of ["2026-03", "2026-04"]) await charge(id, m);
      expect((await remove(id, step)).body.message).toContain("Rent for 2026-01 to 2026-04 (4 months) was charged");
      await db.update(schema.rentCharges).set({ voidedAt: new Date() }).where(orm.eq(schema.rentCharges.id, first));
      expect((await remove(id, step)).body.message).toContain("Rent for 2026-02, 2026-03 and 2026-04 was");
      expect(await left(id)).toEqual(["2026-01"]);
    });

    it("goes when a later step set the rent afresh before any month was charged", async () => {
      const id = await makeLease();
      const early = await add(id, "2026-01");
      const late = await add(id, "2026-06", { stepType: "fixed_amount", amountCents: 600_000 });
      await charge(id, "2026-06");
      expect((await remove(id, late)).status).toBe(409);
      expect((await remove(id, early)).status).toBe(200);
      expect(await left(id)).toEqual(["2026-06"]);
      const before = await add(id, "2026-01");
      await charge(id, "2026-03"); // Before the set rent takes over.
      expect((await remove(id, before)).body.message).toContain("Rent for 2026-03 was charged with this step");
    });

    // 2027-01-01: a set rent typed after the rent was charged excused the step that charge had used.
    it("is kept when the step that sets the rent afresh was typed after the month was charged", async () => {
      const id = await makeLease();
      const early = await add(id, "2026-01");
      await charge(id, "2026-06");
      await add(id, "2026-06", { stepType: "fixed_amount", amountCents: 600_000 });
      await charge(id, "2026-07"); // This one came from the set rent.
      const kept = await remove(id, early);
      expect(kept.status).toBe(409);
      expect(kept.body.message).toContain("Rent for 2026-06 was charged with this step");
    });

    it("is not found by another account or under another lease", async () => {
      const id = await makeLease();
      const step = await add(id, "2026-01");
      expect((await remove(id, step, other)).status).toBe(404);
      expect((await remove(await makeLease(), step)).status).toBe(404);
      expect(await left(id)).toEqual(["2026-01"]);
    });
  });

  describe("a meter reading", () => {
    let pads = 0;
    const makePad = async () => {
      const [unit] = await db.insert(schema.rentalUnits).values({ organizationId: orgId, propertyId, label: `Lot ${++pads}`, kind: "pad", status: "active" } as never).returning();
      await db.insert(schema.rentalLeases).values({ organizationId: orgId, propertyId, unitId: unit.id, unitLabel: unit.label, startDate: "2025-01-01", monthlyRentCents: 50_000, state: "TX", status: "active" } as never);
      return unit.id;
    };
    const read = async (unit: string, readOn: string, reading: number, utilityKind = "water") => {
      const res = await as(request(app).post(`/api/rentals/units/${unit}/meter-reads`)).send({ utilityKind, readOn, reading });
      expect(res.status).toBe(200);
      return res.body.meterRead.id as string;
    };
    const remove = (unit: string, id: string, who = mine) => as(request(app).delete(`/api/rentals/units/${unit}/meter-reads/${id}`), who);
    const split = async (periodStart: string, periodEnd: string) => {
      const res = await as(request(app).post(`/api/properties/${propertyId}/utility-billback/generate`)).send({ utilityKind: "water", periodStart, periodEnd, method: "submeter", ratePerUnitCents: 2 });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
    };

    it("goes, until a saved statement was worked out from it; then the statement is named", async () => {
      const unit = await makePad();
      const wrong = await read(unit, "2026-01-01", 999);
      expect((await remove(unit, wrong)).body).toEqual({ removed: true, id: wrong });
      const opening = await read(unit, "2026-01-02", 100);
      const between = await read(unit, "2026-01-15", 120);
      const closing = await read(unit, "2026-01-31", 150);
      const electric = await read(unit, "2026-01-02", 7, "electric");
      await split("2026-01-01", "2026-01-31");
      const after = await read(unit, "2026-01-01", 90); // Typed after the statement, which never saw it.
      for (const id of [opening, closing]) {
        const kept = await remove(unit, id);
        expect(kept.status).toBe(409);
        expect(kept.body.message).toContain("The saved water statement for 2026-01-01 to 2026-01-31 was worked out from this reading, so it was kept.");
      }
      expect((await remove(unit, opening)).body.message).toContain("record the right one for 2026-01-02 and it replaces this one. Then split that bill again.");
      for (const id of [between, electric, after]) expect((await remove(unit, id)).status).toBe(200);
      const reads = (await as(request(app).get(`/api/rentals/units/${unit}/meter-reads`))).body.reads;
      expect(reads.map((r: { id: string }) => r.id)).toEqual([closing, opening]);
    });

    it("is not found by another account or on another unit", async () => {
      const unit = await makePad();
      const id = await read(unit, "2027-01-01", 5);
      expect((await remove(unit, id, other)).status).toBe(404);
      expect((await remove(await makePad(), id)).status).toBe(404);
    });
  });
});
