/**
 * A note's stored maturity date is its last scheduled payment — real database.
 *
 * LWALK-OBS-1 follow-up. createNote anchors the schedule on the borrower's
 * first payment date, but stored maturity as start + term. With a first
 * payment later than one month after the start, maturity landed before the
 * final row: the portfolio projection (which stops at maturity) dropped the
 * last payment and the forecaster flagged the second-to-last as the balloon.
 *
 * This drives the real noteRepo.createNote against a real database and reads
 * the row back: the stored maturity must equal the stored schedule's last due
 * date, for an offset first payment and for a note with none.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("noteMaturityIsLastPayment.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `nml${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];

async function newOrg(): Promise<number> {
  const { db } = await import("../../server/db");
  const { organizations } = await import("@shared/schema");
  const [org] = await db
    .insert(organizations)
    .values({ name: tag, slug: tag, ownerId: `${tag}-owner` } as never)
    .returning();
  orgIds.push(org.id);
  return org.id;
}

function day(d: Date | string | null | undefined): string {
  return new Date(d as string).toISOString().slice(0, 10);
}

async function createAndRead(orgId: number, firstPaymentDate: Date) {
  const { noteRepo } = await import("../../server/storage/noteRepo");
  const { db } = await import("../../server/db");
  const { notes } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  const created = (await (noteRepo as unknown as { createNote: Function }).createNote.call(
    { logActivity: async () => undefined } as never,
    {
      organizationId: orgId,
      originalPrincipal: "24000",
      currentBalance: "24000",
      interestRate: "9.5",
      termMonths: 24,
      monthlyPayment: "1102.50",
      startDate: new Date("2026-05-10T00:00:00Z"),
      firstPaymentDate,
      status: "pending",
    } as never,
    { recordedBy: `${tag}-user` },
  )) as { id: number };
  const [row] = await db.select().from(notes).where(eq(notes.id, created.id));
  return row;
}

describe.runIf(realDbAvailable)("note maturity is the last scheduled payment — real database", () => {
  let orgId = 0;

  beforeAll(async () => {
    orgId = await newOrg();
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { inArray } = await import("drizzle-orm");
    const t = await import("@shared/schema");
    const attempt = (p: Promise<unknown>) => p.catch(() => undefined);
    if (orgIds.length > 0) {
      await attempt(db.delete(t.notes).where(inArray(t.notes.organizationId, orgIds)));
      await attempt(db.delete(t.organizations).where(inArray(t.organizations.id, orgIds)));
    }
    await pool.end();
  });

  it("a first payment two months after the start: maturity is payment 24, not start + 24 months", async () => {
    const row = await createAndRead(orgId, new Date("2026-07-19T00:00:00Z"));
    const schedule = row.amortizationSchedule as { dueDate: string }[];
    expect(schedule).toHaveLength(24);
    expect(day(schedule[0]!.dueDate)).toBe("2026-07-19");
    expect(day(row.maturityDate)).toBe(day(schedule[23]!.dueDate));
    expect(day(row.maturityDate)).toBe("2028-06-19");
  });

  it("the usual case, first payment one month after the start: maturity is start + term, unchanged", async () => {
    // first_payment_date is NOT NULL, so every stored note has an anchor; the
    // common one-month anchor is where the old rule happened to be right.
    const row = await createAndRead(orgId, new Date("2026-06-10T00:00:00Z"));
    const schedule = row.amortizationSchedule as { dueDate: string }[];
    expect(day(row.maturityDate)).toBe(day(schedule[schedule.length - 1]!.dueDate));
    expect(day(row.maturityDate)).toBe("2028-05-10");
  });
});
