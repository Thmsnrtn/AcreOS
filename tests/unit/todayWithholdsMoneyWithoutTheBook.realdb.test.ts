/**
 * DEFECT-0276 (8) — Today's sample-parcel read, proved through the mounted
 * /api/today router on a REAL Postgres.
 *
 * The money figures count the real book only (DEFECT-0229): a deal on a
 * SAMPLE- parcel is not money. That needs the org's sample parcels, and the
 * read that fetches them was not wrapped like its neighbours, so when it
 * threw, Today answered 500. Now:
 *  - control: the read works, and only the real deal is money;
 *  - the read throws: Today still answers 200 with its queue, and every
 *    figure built on telling the books apart is WITHHELD — `cash` null with
 *    `cashUnavailable`, no headline, no brief card. It does not answer with
 *    zeros, and it does not count the sample deal as money.
 *  - (2026-12-20, ruling 5) the cash panel's late count is `classifyNote`'s,
 *    over the real book: a note stored "delinquent" and an "active" note a
 *    few days past due are late; a note due today, a paid-off note and a
 *    sample note are not. The old rule (stored status alone) counted 1 here.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("todayWithholdsMoneyWithoutTheBook.realdb.test.ts");

// The one switch: make the sample-parcel read throw.
const sample = vi.hoisted(() => ({ fail: false, calls: 0 }));
vi.mock("../../server/services/onboarding/sampleFilters", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    samplePropertyIds: async (orgId: number) => {
      sample.calls++;
      if (sample.fail) throw new Error("sample parcels unreadable (test)");
      return (actual.samplePropertyIds as (id: number) => Promise<Set<number>>)(orgId);
    },
  };
});
// The headline's AI composition stays off; the template is deterministic.
vi.mock("../../server/services/aiRouter", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, routeAITask: async () => { throw new Error("no provider (test)"); } };
});

const tag = `tmw-${randomUUID().slice(0, 8)}`;

describe.runIf(realDbAvailable)("Today withholds money it cannot separate from the sample book (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let app: express.Express;
  let orgId = 0;

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const schema = await import("@shared/schema");
    const [org] = await db
      .insert(schema.organizations)
      .values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never)
      .returning();
    orgId = org.id;
    const parcel = async (apn: string) =>
      (await db
        .insert(schema.properties)
        .values({ organizationId: orgId, apn, county: "Test", state: "AZ", sizeAcres: "1.00" } as never)
        .returning())[0].id as number;
    const realParcel = await parcel(`${tag}-REAL-1`);
    const sampleParcel = await parcel(`SAMPLE-${tag}-1`);
    await db.insert(schema.deals).values([
      { organizationId: orgId, propertyId: realParcel, type: "acquisition", status: "negotiating", offerAmount: "50000" },
      { organizationId: orgId, propertyId: sampleParcel, type: "acquisition", status: "negotiating", offerAmount: "900000" },
    ] as never);
    // The cash panel's notes (ruling 5): one per shape.
    const DAY = 24 * 60 * 60 * 1000;
    const noteRow = (status: string, dueInDays: number, propertyId: number) => ({
      organizationId: orgId, propertyId, originalPrincipal: "1000", currentBalance: "900", interestRate: "8", termMonths: 60,
      monthlyPayment: "20", startDate: new Date(Date.now() - 400 * DAY), firstPaymentDate: new Date(Date.now() - 370 * DAY),
      nextPaymentDate: new Date(Date.now() + dueInDays * DAY), status, atrExemptionCode: "legacy",
    });
    await db.insert(schema.notes).values([
      noteRow("delinquent", 10, realParcel), // late by its stored status
      noteRow("active", -3, realParcel),     // late by its date (the old rule missed it)
      noteRow("active", 0, realParcel),      // due today: not late
      noteRow("paid_off", -30, realParcel),  // not open
      noteRow("active", -30, sampleParcel),  // sample: not the real book
    ] as never);
    // A lead, so the org has data and a headline would be written.
    await db.insert(schema.leads).values({ organizationId: orgId, type: "seller", firstName: "Real", lastName: "Lead", source: "manual" } as never);

    const { default: router } = await import("../../server/routes-today");
    app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = org;
      req.organizationId = orgId;
      req.user = { id: `${tag}-o` };
      next();
    });
    app.use("/api/today", router);
  });

  afterAll(async () => {
    if (!orgId) return;
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    await db.delete(organizations).where(eq(organizations.id, orgId)).catch(() => undefined);
  });

  it("control: with the sample parcels read, only the real deal is money", async () => {
    sample.fail = false;
    const res = await request(app).get("/api/today?tz=0");
    expect(res.status).toBe(200);
    expect(res.body.cashUnavailable).toBe(false);
    expect(res.body.cash).toMatchObject({ openDealsValue: 50000, openDealsCount: 1 });
    expect(typeof res.body.brief).toBe("string");
    expect(res.body.briefCard).not.toBeNull();
  });

  it("the cash panel's late count is classifyNote's, over the real book (2026-12-20, ruling 5)", async () => {
    sample.fail = false;
    const res = await request(app).get("/api/today?tz=0");
    expect(res.status).toBe(200);
    expect(res.body.cash.lateCount).toBe(2);
    // The same answer the rule gives over the same real rows.
    const { readAllNotes } = await import("../../server/storage/wholeBookReads");
    const { summarizeNoteBook } = await import("../../shared/notes/noteBook");
    const real = await readAllNotes(orgId, { realOnly: true });
    expect(real).toHaveLength(4);
    expect(res.body.cash.lateCount).toBe(summarizeNoteBook(real, new Date()).lateCount);
  });

  it("the sample read throws: 200, the queue still answers, and the money is withheld, not zeroed", async () => {
    sample.fail = true;
    const before = sample.calls;
    const res = await request(app).get("/api/today?tz=0");
    sample.fail = false;
    expect(sample.calls, "the failing read was actually reached").toBeGreaterThan(before);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.queue)).toBe(true);
    expect(res.body.cashUnavailable).toBe(true);
    expect(res.body.cash).toBeNull();
    expect(res.body.brief).toBeNull();
    expect(res.body.briefCard).toBeNull();
    // Nothing anywhere in the answer counted the sample deal as money.
    expect(JSON.stringify(res.body)).not.toContain("900000");
    expect(res.body.meta?.hasAnyData).toBe(true);
  });
});
