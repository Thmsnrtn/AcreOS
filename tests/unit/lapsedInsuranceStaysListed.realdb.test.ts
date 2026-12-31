/**
 * A bought note's insurance and tax-escrow fields, through the real routes and
 * a real database.
 *
 * Before: a policy marked "verified" was on the Compliance watch for its last
 * 60 days and dropped off it the day after it ran out. And a carrier, policy
 * number or due date that was blanked on the note's page was kept, under a
 * "Saved" message.
 *
 * The organization is in Los Angeles and the clock is Dec 2 2026, 04:00 UTC:
 * still Dec 1 there.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("lapsedInsuranceStaysListed.realdb.test.ts");

const TIME_ZONE = "America/Los_Angeles";
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: "test-operator" };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: { organization?: unknown; header(n: string): string | undefined }, _res: unknown, next: () => void) => {
    req.organization = { id: Number(req.header("x-test-org-id")), timezone: TIME_ZONE };
    next();
  },
}));
vi.mock("../../server/middleware/roleGuard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/roleGuard")>()),
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { acquiredNotes, organizations } from "@shared/schema";
import { setSimulatedClockOffset } from "../../server/utils/clock";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

const tag = `lapsed-ins-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let orgId = 0;
let otherOrgId = 0;
let app: express.Express;
let db: typeof import("../../server/db").db;
let seq = 0;

const setClock = (iso: string) => setSimulatedClockOffset(Date.parse(iso) - Date.now());

async function makeNote(over: Partial<typeof acquiredNotes.$inferInsert> = {}, org = orgId): Promise<string> {
  const [n] = await db
    .insert(acquiredNotes)
    .values({
      payerName: "Test Payer", originalPrincipalCents: 7_000_000, currentBalanceCents: 6_000_000, interestRateBps: 900, termMonths: 120,
      paymentAmountCents: 81_250, paymentDueDay: 1, originationDate: "2026-01-15", acquisitionDate: "2026-01-20", firstPaymentDate: "2026-03-01",
      maturityDate: "2036-02-01", acquisitionPriceCents: 5_000_000, paidThroughDate: "2026-11-01", nextPaymentDate: "2026-12-01",
      ...over, organizationId: org, noteNumber: `${tag}-${++seq}`,
    })
    .returning({ id: acquiredNotes.id });
  return n.id;
}
const get = async (path: string) => {
  const res = await request(app).get(path).set("x-test-org-id", String(orgId));
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body;
};
const patch = (id: string, body: Record<string, unknown>) => request(app).patch(`/api/notes/${id}`).set("x-test-org-id", String(orgId)).send(body);
const noteRow = async (id: string) => (await db.select().from(acquiredNotes).where(eq(acquiredNotes.id, id)))[0];
type Watch = { notes: Array<{ id: string; insurance: { summary: string; state: string } }>; withoutDateCount: number };
const watch = async () => {
  const body: Watch = await get("/api/notes/insurance-watch");
  return { listed: body.notes.map((n) => [n.id, n.insurance.summary]), withoutDateCount: body.withoutDateCount };
};

const POLICY = { insuranceStatus: "verified", insuranceCarrier: "Acme Mutual", insurancePolicyNumber: "P-1" };

describe.runIf(realDbAvailable)("a bought note's insurance and tax fields — real database", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    const orgs = await db
      .insert(organizations)
      .values([1, 2].map((n) => ({ name: `${tag}-${n}`, slug: `${tag}-${n}`, ownerId: `${tag}-o${n}`, timezone: TIME_ZONE })))
      .returning();
    [orgId, otherOrgId] = orgs.map((o) => o.id);
    const { registerNoteRoutes } = await import("../../server/routes-notes");
    app = express();
    app.use(express.json());
    registerNoteRoutes(app);
  }, 120_000);
  beforeEach(async () => {
    setClock("2026-12-02T04:00:00Z");
    await db.delete(acquiredNotes).where(eq(acquiredNotes.organizationId, orgId));
  });
  afterEach(() => setSimulatedClockOffset(0));
  afterAll(async () => {
    if (!orgId) return;
    await deleteOrgRows(db, [orgId, otherOrgId]);
  });

  it("a policy that has run out stays listed, however long ago, until a new date is entered", async () => {
    const id = await makeNote({ ...POLICY, insuranceExpiresAt: "2026-12-01" });
    expect((await watch()).listed, "the last day it covers").toEqual([[id, "Expires today"]]);

    setClock("2026-12-02T20:00:00Z");
    expect((await watch()).listed).toEqual([[id, "Lapsed 1 day ago"]]);
    setClock("2027-06-01T20:00:00Z");
    expect((await watch()).listed).toEqual([[id, "Lapsed 182 days ago"]]);

    expect((await patch(id, { insuranceExpiresAt: "2027-12-01" })).status).toBe(200);
    expect((await watch()).listed).toEqual([]);
  });

  it("lists lapsed policies first, counts the notes with no date, and leaves out good ones, ended notes and other organizations", async () => {
    const soon = await makeNote({ ...POLICY, insuranceExpiresAt: "2026-12-20" });
    const forced = await makeNote({ insuranceStatus: "force_placed" });
    const byHand = await makeNote({ ...POLICY, insuranceStatus: "lapsed" });
    const ranOut = await makeNote({ ...POLICY, insuranceExpiresAt: "2026-11-01" });
    await makeNote({ ...POLICY, insuranceExpiresAt: "2027-01-31" }); // 61 days
    const edge = await makeNote({ ...POLICY, insuranceExpiresAt: "2027-01-30" }); // 60 days
    await makeNote(); // nothing on file
    await makeNote(POLICY); // a policy with no date
    await makeNote({ ...POLICY, insuranceExpiresAt: "2026-11-01", status: "sold" });
    await makeNote({ status: "paid_off" });
    await makeNote({ ...POLICY, insuranceExpiresAt: "2026-11-01" }, otherOrgId);
    expect(await watch()).toEqual({
      listed: [
        [ranOut, "Lapsed 30 days ago"],
        [byHand, "Lapsed"],
        [soon, "Expires in 19 days"],
        [edge, "Expires in 60 days"],
        [forced, "Force-placed"],
      ],
      withoutDateCount: 2,
    });
  });

  it("the note says which day it is for the organization, and when its escrow balance was last typed", async () => {
    const id = await makeNote({ taxEscrowEnabled: true });
    expect((await get(`/api/notes/${id}`)).note).toMatchObject({ today: "2026-12-01", taxEscrowBalanceChangedOn: null });
    expect((await patch(id, { taxEscrowBalanceCents: 50_000 })).status).toBe(200);
    setClock("2026-12-09T20:00:00Z");
    expect((await patch(id, { taxAuthorityName: "Pinal County" })).status).toBe(200);
    expect((await get(`/api/notes/${id}`)).note).toMatchObject({ today: "2026-12-09", taxEscrowBalanceChangedOn: "2026-12-01", taxEscrowBalanceCents: 50_000 });
  });

  it("a blank clears the field; a field that isn't sent is kept", async () => {
    const filled = {
      ...POLICY, insuranceExpiresAt: "2027-06-01", taxEscrowEnabled: true, taxDisbursementDueDate: "2026-11-15",
      taxDisbursementAmountCents: 240_000, taxAuthorityName: "Pinal County",
    };
    const id = await makeNote(filled);
    const due = async () => (await get("/api/notes/escrow-disbursements")).notes.map((n: { id: string }) => n.id);
    expect(await due()).toEqual([id]);

    expect((await patch(id, { taxDisbursementDueDate: null })).status).toBe(200);
    expect(await noteRow(id)).toMatchObject({ ...filled, taxDisbursementDueDate: null });
    expect(await due(), "paid, so no longer due").toEqual([]);

    const blanks = {
      insuranceCarrier: null, insurancePolicyNumber: null, insuranceExpiresAt: null, taxDisbursementAmountCents: null, taxAuthorityName: null,
    };
    expect((await patch(id, blanks)).status).toBe(200);
    expect(await noteRow(id)).toMatchObject(blanks);
  });

  it("only those fields can be cleared", async () => {
    const id = await makeNote({ taxEscrowBalanceCents: 5_000 });
    for (const field of ["insuranceStatus", "taxEscrowBalanceCents", "taxEscrowEnabled", "payerName", "currentBalanceCents", "maturityDate"]) {
      expect((await patch(id, { [field]: null })).status, field).toBe(422);
    }
  });
});
