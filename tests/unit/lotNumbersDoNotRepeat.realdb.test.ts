/**
 * A lot number is on a parcel once. Added twice, it took a share of the parent's
 * cost and counted as unsold land until somebody noticed. The refusal is asked
 * for through the real route, against a real database.
 */
import express from "express";
import { and, eq, ne } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_req: unknown, _res: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: unknown, _res: unknown, next: () => void) => next() }));

useRealDb("lotNumbersDoNotRepeat");

describe.runIf(realDbAvailable)("lot numbers on a parcel (real database)", () => {
  const tag = `lots-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let app: express.Express;
  let orgId = 0;
  let parent = 0;

  const newParent = async () =>
    (await db.insert(s.properties).values({ organizationId: orgId, apn: `P-${Math.random()}`, county: "Hickman", state: "TN", sizeAcres: "40", status: "owned" }).returning())[0].id;
  const add = (...numbers: string[]) =>
    request(app).post(`/api/parcels/${parent}/lots`).send({ lots: numbers.map((childLotNumber) => ({ childLotNumber, sizeAcres: 2 })) });
  const lots = async (of = parent) =>
    (await db.select().from(s.properties).where(and(eq(s.properties.parentParcelId, of), ne(s.properties.status, "deleted")))).map((l) => l.childLotNumber).sort();

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orgId = (await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: tag }).returning())[0].id;
    const { registerSubdivisionRoutes } = await import("../../server/routes-subdivisions");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      Object.assign(req, { organization: { id: orgId, name: tag, settings: {} }, organizationId: orgId, user: { id: tag } });
      next();
    });
    registerSubdivisionRoutes(app);
  });
  afterAll(async () => { if (orgId) await deleteOrgRows(db, [orgId]); });
  beforeEach(async () => { parent = await newParent(); });

  it("refuses a number that is already there, however it is typed, and adds nothing", async () => {
    expect((await add("Lot 1", "02", "Block B Lot 3")).status).toBe(201);
    for (const typed of ["1", "lot #1", "LOT  01", "Lot1", "lot01", "Lot No. 1", "Lot number 2", "Lot no #2", "Lot 2", "#2", "block b  lot 3"]) {
      const res = await add("9", typed);
      expect(res.status, typed).toBe(409);
      expect(res.body.details).toEqual({ code: "LOT_NUMBER_REPEATED", lots: [typed.trim()] });
      expect(res.body.message).toBe(`Nothing was added. This parcel can hold each lot number once, and these are repeated: ${typed.trim()}.`);
    }
    expect(await lots()).toEqual(["02", "Block B Lot 3", "Lot 1"]);
  });

  it("refuses a number repeated inside one request", async () => {
    const res = await add("1", "2", "Lot 1", "2");
    expect(res.status).toBe(409);
    expect(res.body.details.lots).toEqual(["Lot 1", "2"]);
    expect(await lots()).toEqual([]);
  });

  it("two clicks at once add the lots once", async () => {
    const statuses = (await Promise.all([add("1", "2"), add("1", "2"), add("1", "2")])).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
    expect(await lots()).toEqual(["1", "2"]);
  });

  it("waits for lots another request is still adding, then refuses", async () => {
    let status = 0;
    let waiting: Promise<void> | undefined;
    await db.transaction(async (tx) => {
      await tx.select().from(s.properties).where(eq(s.properties.id, parent)).for("update");
      waiting = add("Lot 1").then((r) => { status = r.status; });
      await new Promise((done) => setTimeout(done, 400));
      expect(status).toBe(0);
      await tx.insert(s.properties).values({ organizationId: orgId, parentParcelId: parent, childLotNumber: "1", apn: "race", county: "Hickman", state: "TN", sizeAcres: "2", status: "owned" });
    });
    await waiting;
    expect(status).toBe(409);
    expect(await lots()).toEqual(["1"]);
  });

  it("numbers that differ are different lots, and another parcel has its own", async () => {
    expect((await add("1", "10", "1A", "2-1", "Block A Lot 1", "Block B Lot 1", "Lot", "#", "Lot A", "0", "Lot1A-2", "Lot North", "Lot No", "Lots 1", "rth", "s 1", "L1", "Unit 1")).status).toBe(201);
    parent = await newParent();
    expect((await add("1")).status).toBe(201);
  });

  it("a number is free again once its lot is removed", async () => {
    await add("1");
    const [first] = await db.select().from(s.properties).where(eq(s.properties.parentParcelId, parent));
    const { storage } = await import("../../server/storage");
    await storage.deleteProperty(first.id, orgId);
    expect(await lots()).toEqual([]);
    expect((await add("Lot 1")).status).toBe(201);
    expect(await lots()).toEqual(["Lot 1"]);
  });
});
