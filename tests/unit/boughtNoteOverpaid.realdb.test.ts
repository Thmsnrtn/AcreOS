/**
 * What a bounce gives back when more principal was recorded than was owed.
 * Real route, real database.
 *
 * Before: $445.39 owed, a $500.00 principal payment recorded, balance $0. The
 * payment bounced and the balance came back as $500.00. The rule: the balance is
 * always what the note started with, less the principal of the payments that
 * held, and never below zero, whatever order they were taken back in.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("boughtNoteOverpaid.realdb.test.ts");

type Req = { user?: unknown; organization?: unknown; header: (name: string) => string | undefined };
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/workflow-engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/workflow-engine")>()),
  emitPaymentEvent: () => undefined,
}));
vi.mock("../../server/services/teamNotices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/teamNotices")>()),
  tellTeamNotePaidOff: async () => undefined,
}));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Req, _res: unknown, next: () => void) => {
    req.user = { id: "test-operator" };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/getOrCreateOrg")>()),
  getOrCreateOrg: (req: Req, _res: unknown, next: () => void) => {
    req.organization = { id: Number(req.header("x-test-org-id")) };
    next();
  },
}));
vi.mock("../../server/middleware/roleGuard", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/roleGuard")>()),
  requireRole: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

import express from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { acquiredNotes, noteOwnershipOfRecord, organizations } from "@shared/schema";
import { paymentApplications, periodicStatements } from "@shared/schema/reg-z";
import { clock, setSimulatedClockOffset } from "../../server/utils/clock";

const tag = `overpaid-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const MONTH = 81_250;
const OWED = 44_539;
let orgId = 0;
let app: express.Express;
let db: typeof import("../../server/db").db;
let seq = 0;

const setDay = (day: string) => setSimulatedClockOffset(Date.parse(`${day}T15:00:00Z`) - Date.now());

const NOTE = {
  originalPrincipalCents: 7_000_000,
  currentBalanceCents: OWED,
  interestRateBps: 900,
  termMonths: 120,
  paymentAmountCents: MONTH,
  paymentDueDay: 1,
  originationDate: "2026-01-15",
  acquisitionDate: "2026-01-20",
  firstPaymentDate: "2026-03-01",
  maturityDate: "2036-02-01",
  acquisitionPriceCents: 5_000_000,
  payerName: "Test Payer",
  paidThroughDate: "2026-10-01",
  nextPaymentDate: "2026-11-01",
  gracePeriodDays: 10,
  consecutiveOnTimePayments: 3,
};

async function makeNote(owed = OWED): Promise<string> {
  const [n] = await db
    .insert(acquiredNotes)
    .values({ ...NOTE, currentBalanceCents: owed, organizationId: orgId, noteNumber: `${tag}-${++seq}` })
    .returning({ id: acquiredNotes.id });
  return n.id;
}
const post = (noteId: string, body: Record<string, unknown>) =>
  request(app)
    .post(`/api/notes/${noteId}/payments`)
    .set({ "x-test-org-id": String(orgId) })
    .send({ paymentDate: clock.now().toISOString().slice(0, 10), ...body });
async function pay(noteId: string, principalCents: number, paymentType = "extra_principal"): Promise<string> {
  const res = await post(noteId, { paymentType, principalCents });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.payment.id;
}
async function bounce(noteId: string, originalPaymentId: string): Promise<void> {
  const res = await post(noteId, { paymentType: "nsf_reversal", originalPaymentId });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
}
async function state(noteId: string) {
  const [n] = await db.select().from(acquiredNotes).where(and(eq(acquiredNotes.id, noteId), eq(acquiredNotes.organizationId, orgId)));
  return { balance: n.currentBalanceCents, status: n.status };
}

describe.runIf(realDbAvailable)("a bought note paid more principal than was owed — real database", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` }).returning();
    orgId = org.id;
    const { registerNoteRoutes } = await import("../../server/routes-notes");
    app = express();
    app.use(express.json());
    registerNoteRoutes(app);
  }, 120_000);
  afterEach(() => setSimulatedClockOffset(0));
  afterAll(async () => {
    if (!orgId) return;
    await db.delete(periodicStatements).where(eq(periodicStatements.organizationId, orgId));
    await db.delete(noteOwnershipOfRecord).where(eq(noteOwnershipOfRecord.organizationId, orgId));
    await db.delete(paymentApplications).where(eq(paymentApplications.organizationId, orgId));
    await db.delete(acquiredNotes).where(eq(acquiredNotes.organizationId, orgId));
    await db.delete(organizations).where(eq(organizations.id, orgId));
  }, 60_000);

  it.each(["extra_principal", "payoff", "regular"])("the last payment (%s) bounces: what was owed is owed again, not what was typed", async (type) => {
    const id = await makeNote();
    setDay("2026-11-01");
    const last = await pay(id, 50_000, type);
    expect(await state(id)).toEqual({ balance: 0, status: "paid_off" });
    await bounce(id, last);
    expect((await state(id)).balance).toBe(OWED);
    expect((await state(id)).status).not.toBe("paid_off");
  });

  it("an earlier payment bounces that the last one more than covers: nothing is owed, and the note stays paid off", async () => {
    const id = await makeNote();
    setDay("2026-11-01");
    const first = await pay(id, 4_000);
    const last = await pay(id, 50_000);
    await bounce(id, first);
    expect(await state(id)).toEqual({ balance: 0, status: "paid_off" });
    await bounce(id, last);
    expect((await state(id)).balance).toBe(OWED);
  });

  it("an earlier payment bounces that the last one covers in part: only the difference is owed", async () => {
    const id = await makeNote();
    setDay("2026-11-01");
    const first = await pay(id, 10_000);
    await pay(id, 40_000);
    await bounce(id, first);
    expect((await state(id)).balance).toBe(OWED - 40_000);
  });

  it("a payoff bounces on a note other payments more than cover: it stays paid off", async () => {
    const id = await makeNote();
    setDay("2026-11-01");
    await pay(id, 50_000);
    const payoff = await pay(id, 1_000, "payoff");
    await bounce(id, payoff);
    expect(await state(id)).toEqual({ balance: 0, status: "paid_off" });
  });

  it("a balance somebody has since corrected by hand is taken as it stands", async () => {
    const id = await makeNote();
    setDay("2026-11-01");
    await pay(id, 50_000);
    await db.update(acquiredNotes).set({ currentBalanceCents: 20_000, status: "performing" }).where(eq(acquiredNotes.id, id));
    const next = await pay(id, 5_000);
    expect((await state(id)).balance).toBe(15_000);
    await bounce(id, next);
    expect((await state(id)).balance).toBe(20_000);
    // Paid past zero again: only this time's extra counts.
    const over = await pay(id, 21_000);
    await bounce(id, over);
    expect((await state(id)).balance).toBe(20_000);
  });

  it("random payments and bounces: the balance is always what the payments that held leave", async () => {
    let seed = 20_261_230;
    const rnd = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    let wentOver = 0;
    for (let run = 0; run < 12; run++) {
      const owed = 20_000 + rnd(60_000);
      const id = await makeNote(owed);
      setDay("2026-11-01");
      const held = new Map<string, number>();
      for (let step = 0; step < 12; step++) {
        const ids = [...held.keys()];
        if (ids.length > 0 && rnd(5) < 2) {
          const back = ids[rnd(ids.length)];
          await bounce(id, back);
          held.delete(back);
        } else {
          const cents = 1 + rnd(40_000);
          held.set(await pay(id, cents), cents);
        }
        const paid = [...held.values()].reduce((a, b) => a + b, 0);
        if (paid > owed) wentOver++;
        expect((await state(id)).balance, `run ${run}, step ${step}`).toBe(Math.max(0, owed - paid));
      }
    }
    expect(wentOver).toBeGreaterThan(20);
  }, 120_000);
});
