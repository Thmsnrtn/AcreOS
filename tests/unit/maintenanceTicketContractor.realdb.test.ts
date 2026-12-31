/**
 * Who has a maintenance job is recorded, shown, changed and cleared through the
 * REAL routes on a real database. Before 2026-12-31 the list never said who was
 * picked and the choice could not be taken back. SYNTHETIC data, own orgs.
 */
import express from "express";
import request from "supertest";
import { eq, inArray } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("maintenanceTicketContractor.realdb.test.ts");

const h = vi.hoisted(() => ({ org: { id: 0 } }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { id: "mtc-user" }; next(); } }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown; organizationId?: number }, _res: unknown, next: () => void) => { req.organization = h.org; req.organizationId = h.org.id; next(); },
}));

const tag = `mtc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let app: express.Express;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
const orgIds: number[] = [];
let propertyId = 0;
const who: Record<string, string> = {};

describe.runIf(realDbAvailable)("who has a maintenance job", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    for (const n of ["a", "b"]) {
      const [org] = await db.insert(s.organizations).values({ name: `${tag}${n}`, slug: `${tag}${n}`, ownerId: `${tag}${n}` } as never).returning();
      orgIds.push(org.id);
    }
    h.org = { id: orgIds[0] };
    const [p] = await db.insert(s.properties).values({
      organizationId: orgIds[0], apn: `${tag}-1`, county: "Travis", state: "TX", address: "12 Oak St", city: "Austin", zip: "78701", sizeAcres: "1",
    } as never).returning();
    propertyId = p.id;
    for (const [key, org, name] of [["roberto", 0, "Roberto"], ["ana", 0, "Ana"], ["stranger", 1, "Stranger"]] as const) {
      const [c] = await db.insert(s.contractors).values({ organizationId: orgIds[org], name, phone: "512-555-0100", email: `${key}@example.test` } as never).returning();
      who[key] = c.id;
    }
    app = express();
    app.use(express.json());
    (await import("../../server/routes-maintenance-tickets")).registerMaintenanceTicketRoutes(app);
  });
  afterAll(async () => {
    await deleteOrgRows(db, orgIds);
    await db.delete(s.organizations).where(inArray(s.organizations.id, orgIds)).catch(() => undefined);
  });

  async function ticket(over: Record<string, unknown> = {}): Promise<string> {
    const [t] = await db.insert(s.maintenanceTickets).values({ organizationId: orgIds[0], propertyId, title: "No hot water", ...over } as never).returning();
    return t.id;
  }
  const give = (id: string, contractorId: string | null) => request(app).post(`/api/maintenance-tickets/${id}/dispatch`).send({ contractorId });
  const listed = async (id: string) => (await request(app).get("/api/maintenance-tickets")).body.tickets.find((t: { id: string }) => t.id === id);

  it("the list names who has the job, where it is and which unit", async () => {
    const [lease] = await db.insert(s.rentalLeases).values({
      organizationId: orgIds[0], propertyId, unitLabel: "3B", startDate: "2026-01-01", monthlyRentCents: 140_000, state: "TX",
    } as never).returning();
    const id = await ticket({ leaseId: lease.id });
    expect((await listed(id)).assignedContractor).toBeNull();
    expect((await give(id, who.roberto)).status).toBe(200);
    expect(await listed(id)).toMatchObject({
      status: "dispatched", unitLabel: "3B",
      property: { address: "12 Oak St", city: "Austin", state: "TX", zip: "78701" },
      assignedContractor: { id: who.roberto, name: "Roberto", phone: "512-555-0100", email: "roberto@example.test" },
    });
  });

  // The audit of 2026-12-31: with no street address the whole place read as nothing.
  it("land with no street address is still named, by its parcel number", async () => {
    const [land] = await db.insert(s.properties).values({
      organizationId: orgIds[0], apn: "12-34-567", county: "Travis", state: "TX", sizeAcres: "5",
    } as never).returning();
    const row = await listed(await ticket({ propertyId: land.id }));
    expect(row.property).toMatchObject({ address: null, apn: "12-34-567", county: "Travis", state: "TX" });
    const { jobPlace } = await import("../../client/src/lib/contractor-message");
    expect(jobPlace(row)).toBe("Parcel 12-34-567, Travis County, TX");
  });

  it("the choice can be changed, and cleared back to open", async () => {
    const id = await ticket();
    await give(id, who.roberto);
    await give(id, who.ana);
    expect((await listed(id)).assignedContractor.name).toBe("Ana");
    const res = await give(id, null);
    expect(res.status, res.text).toBe(200);
    expect(await listed(id)).toMatchObject({ status: "open", assignedContractorId: null, assignedContractor: null, dispatchedAt: null });
  });

  it.each(["completed", "cancelled"])("a %s ticket keeps who had it", async (status) => {
    const id = await ticket({ status, assignedContractorId: who.roberto });
    for (const next of [who.ana, null]) {
      const res = await give(id, next);
      expect(res.status).toBe(409);
      expect(res.body.message).toBe("This ticket is already finished, so who has the job can't be changed.");
    }
    expect(await listed(id)).toMatchObject({ status, assignedContractorId: who.roberto });
  });

  it("another organization's contractor or ticket is refused, and one already saved is never named", async () => {
    const id = await ticket();
    expect((await give(id, who.stranger)).status).toBe(404);
    expect((await listed(id)).assignedContractorId).toBeNull();
    await db.update(s.maintenanceTickets).set({ assignedContractorId: who.stranger }).where(eq(s.maintenanceTickets.id, id));
    expect((await listed(id)).assignedContractor).toBeNull();
    h.org = { id: orgIds[1] };
    try {
      expect((await give(id, null)).status).toBe(404);
      expect((await give(id, who.stranger)).status).toBe(404);
    } finally { h.org = { id: orgIds[0] }; }
    expect((await listed(id)).assignedContractorId).toBe(who.stranger);
  });
});
