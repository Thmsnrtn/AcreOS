/**
 * A seller-finance note's stored installment schedule falls due on the dates
 * the note itself is serviced on: installment 1 on `firstPaymentDate`, then one
 * calendar month apart. Run against a REAL database built from this
 * repository, through both writers of `notes.amortization_schedule`:
 *
 *   - `storage.createNote` (the Finance form, Close & Carry and the note
 *     import all create through it), and
 *   - `POST /api/notes/:id/schedule/generate` (only authentication stubbed).
 *
 * Found by the land journey walk (LWALK-OBS-1, docs/evidence/2026-11-26/
 * land-journey-walk.md:63): a note starting 2026-11-26 with its first payment
 * on 2026-12-19 stored installments due 12-26, 01-26, ... while its
 * `next_payment_date` said 12-19 and the posting advanced it to 01-19.
 *
 * The consequence is pinned too, not just the dates: the dunning read
 * (`deriveServicedDelinquency`) counts installments past due from the stored
 * schedule measured against `nextPaymentDate`. With the old dates a borrower
 * who had missed two installments was reported as missing one.
 *
 * SYNTHETIC data only; every run uses its own tagged org.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("noteScheduleFirstPaymentDate.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/auth")>();
  return { ...original, isAuthenticated: (req: any, _res: any, next: any) => { req.user = { id: "test-operator" }; next(); } };
});
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>();
  return { ...original, getOrCreateOrg: (req: any, _res: any, next: any) => { req.organization = { id: Number(req.header("x-test-org-id")) }; next(); } };
});

import express from "express";
import request from "supertest";

const tag = `nsf${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let otherOrgId = 0;
let app: express.Express;

/** The walk's note: starts 2026-11-26, first payment 2026-12-19. */
const START = "2026-11-26T12:00:00.000Z";
const FIRST = "2026-12-19T12:00:00.000Z";

async function createNote(org: number, over: Record<string, unknown> = {}) {
  const { storage } = await import("../../server/storage");
  return storage.createNote({
    organizationId: org,
    originalPrincipal: "24000.00",
    interestRate: "9.00",
    termMonths: 36,
    monthlyPayment: "763.20",
    startDate: new Date(START),
    firstPaymentDate: new Date(FIRST),
    status: "pending",
    ...over,
  } as never);
}

const day = (iso: string) => iso.slice(0, 10);

describe.runIf(realDbAvailable)("a note's stored schedule falls due on its first payment date — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    const [other] = await db.insert(organizations).values({ name: `${tag}x`, slug: `${tag}x`, ownerId: `${tag}-x` } as never).returning();
    orgId = org.id;
    otherOrgId = other.id;
    const { registerFinanceRoutes } = await import("../../server/routes-finance");
    app = express();
    app.use(express.json());
    registerFinanceRoutes(app);
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const id of [orgId, otherOrgId]) {
      for (const t of ["activity_log", "notes"]) {
        await db.execute(sql.raw("DELETE FROM " + t + " WHERE organization_id = " + id)).catch(() => undefined);
      }
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("createNote: installment 1 is due on the first payment date, and the note's next payment date agrees", async () => {
    const note = await createNote(orgId);
    const schedule = note.amortizationSchedule ?? [];
    expect(schedule).toHaveLength(36);
    expect(day(schedule[0].dueDate)).toBe("2026-12-19");
    expect(day(schedule[1].dueDate)).toBe("2027-01-19");
    expect(day(schedule[35].dueDate)).toBe("2029-11-19");
    expect(day(new Date(note.nextPaymentDate as Date).toISOString())).toBe(day(schedule[0].dueDate));
    // The money is unchanged: 9% on $24,000 is $180.00 interest in month 1.
    expect(schedule[0].interest).toBe(180);
    expect(schedule[35].balance).toBe(0);
  });

  it("createNote: a month-end first payment stays at month end instead of drifting with short months", async () => {
    const note = await createNote(orgId, {
      startDate: new Date("2027-01-01T12:00:00.000Z"),
      firstPaymentDate: new Date("2027-01-31T12:00:00.000Z"),
      termMonths: 4,
    });
    const due = (note.amortizationSchedule ?? []).map((r) => day(r.dueDate));
    expect(due).toEqual(["2027-01-31", "2027-02-28", "2027-03-31", "2027-04-30"]);
  });

  it("the dunning read counts both missed installments on a note created this way", async () => {
    const { deriveServicedDelinquency } = await import("../../server/services/notes/servicedDelinquency");
    const note = await createNote(orgId);
    // Nothing posted; the day after installment 2 fell due.
    const read = deriveServicedDelinquency({ ...note, status: "active" }, new Date("2027-01-20T12:00:00.000Z"));
    expect(read.daysDelinquent).toBe(32);
    expect(read.installmentsPastDue).toBe(2);
  });

  it("the regenerate route dates the schedule from the first payment date too", async () => {
    const note = await createNote(orgId);
    const { db } = await import("../../server/db");
    const { notes } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    // Drop the stored schedule so only the route's own output can satisfy this.
    await db.update(notes).set({ amortizationSchedule: null }).where(eq(notes.id, note.id));

    const res = await request(app).post(`/api/notes/${note.id}/schedule/generate`).set("x-test-org-id", String(orgId)).send({});
    expect(res.status).toBe(200);
    expect(day(res.body.schedule[0].dueDate)).toBe("2026-12-19");
    expect(day(res.body.schedule[1].dueDate)).toBe("2027-01-19");

    const [stored] = await db.select().from(notes).where(eq(notes.id, note.id));
    expect((stored.amortizationSchedule ?? []).map((r) => day(r.dueDate)).slice(0, 2)).toEqual(["2026-12-19", "2027-01-19"]);
  });

  it("the regenerate route still refuses another org's note", async () => {
    const foreign = await createNote(otherOrgId);
    const res = await request(app).post(`/api/notes/${foreign.id}/schedule/generate`).set("x-test-org-id", String(orgId)).send({});
    expect(res.status).toBe(404);
  });
});
