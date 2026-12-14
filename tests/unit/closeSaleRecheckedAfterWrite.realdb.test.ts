/**
 * DEFECT-0258 (1) — a close judges its sale before it writes it, so a Close &
 * Carry (or a reopen) that commits in between must not leave the deal recorded
 * as a cash sale. Against a REAL database. SYNTHETIC data.
 *
 * The carry route retracts the sale label right after it creates the note.
 * In the window it ran that retraction against nothing — the training row did
 * not exist yet — and the close then wrote it, so a seller-financed deal stayed
 * a cash comp. The close now judges the sale again once the row exists.
 *
 * The window is opened deterministically: the training write is wrapped so
 * the carried note (and the carry's own, still-empty retraction), or a reopen,
 * commits immediately before the real insert. The close is driven through its
 * production entry, the fire-and-forget `recordDealCloseEvidenceAsync`, and
 * the test waits on the row's final state.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("closeSaleRecheckedAfterWrite.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/teamWebhookDispatcher", () => ({ dispatchTeamEvent: () => undefined }));

const tag = `csr${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
const hashes: string[] = [];

async function closedDisposition(key: string): Promise<{ dealId: number; propertyId: number }> {
  const { db } = await import("../../server/db");
  const { properties, deals } = await import("@shared/schema");
  const [p] = await db
    .insert(properties)
    .values({ organizationId: orgId, apn: `${tag}-${key}`, county: "Llano", state: "TX", sizeAcres: "10" } as never)
    .returning();
  // Inserted already closed: no transition hook runs, so only the explicit
  // call below records anything.
  const [d] = await db
    .insert(deals)
    .values({ organizationId: orgId, propertyId: p.id, type: "disposition", status: "closed", acceptedAmount: "30000" } as never)
    .returning();
  return { dealId: d.id, propertyId: p.id };
}

async function keyFor(dealId: number): Promise<string> {
  const { closedSaleDealKey } = await import("../../server/services/marketNetworkContributor");
  const h = `deal:${closedSaleDealKey(orgId, dealId)}`;
  if (!hashes.includes(h)) hashes.push(h);
  return h;
}

async function trainingRow(dealId: number) {
  const { db } = await import("../../server/db");
  const { transactionTraining } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  const [row] = await db.select().from(transactionTraining).where(eq(transactionTraining.transactionHash, await keyFor(dealId)));
  return row;
}

async function carryNote(dealId: number, propertyId: number) {
  const { db } = await import("../../server/db");
  const { notes } = await import("@shared/schema");
  await db.insert(notes).values({
    organizationId: orgId,
    propertyId,
    originatingDealId: dealId,
    originalPrincipal: "24000",
    currentBalance: "24000",
    interestRate: "9.5",
    termMonths: 24,
    monthlyPayment: "1102.50",
    startDate: new Date("2026-05-10T00:00:00Z"),
    firstPaymentDate: new Date("2026-06-10T00:00:00Z"),
    status: "active",
    atrExemptionCode: "raw_land",
  } as never);
}

async function poll<T>(read: () => Promise<T | undefined>, ms = 30_000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (v !== undefined || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

/** Run `between` immediately before the real training insert, once. */
async function openWindow(between: () => Promise<void>) {
  const { acreOSValuation } = await import("../../server/services/acreOSValuation");
  const real = acreOSValuation.recordTransactionForTraining.bind(acreOSValuation);
  return vi.spyOn(acreOSValuation, "recordTransactionForTraining").mockImplementationOnce(async (...args) => {
    await between();
    return real(...args);
  });
}

describe.runIf(realDbAvailable)("a close re-judges its sale after writing it (DEFECT-0258 (1))", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    orgId = org.id;
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const h of hashes) await db.execute(sql`DELETE FROM transaction_training WHERE transaction_hash = ${h}`).catch(() => undefined);
    if (orgId) {
      // One literal statement per table, so the raw-SQL column gate can resolve
      // each one (a table name held in a variable reads as unresolved).
      const cleanups = [
        sql`DELETE FROM ml_training_snapshots WHERE organization_id = ${orgId}`,
        sql`DELETE FROM outcome_telemetry WHERE organization_id = ${orgId}`,
        sql`DELETE FROM model_calibration_log WHERE organization_id = ${orgId}`,
        sql`DELETE FROM activation_events WHERE organization_id = ${orgId}`,
        sql`DELETE FROM deal_patterns WHERE organization_id = ${orgId}`,
        sql`DELETE FROM notes WHERE organization_id = ${orgId}`,
        sql`DELETE FROM deals WHERE organization_id = ${orgId}`,
        sql`DELETE FROM properties WHERE organization_id = ${orgId}`,
      ];
      for (const q of cleanups) await db.execute(q).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    }
    await pool.end();
  });

  it("control: with nothing in the window, the cash sale is recorded and stands", async () => {
    const { recordDealCloseEvidenceAsync } = await import("../../server/services/dealCloseEvidence");
    const { dealId } = await closedDisposition("control");
    recordDealCloseEvidenceAsync(orgId, dealId, "closed_won");
    const row = await poll(() => trainingRow(dealId));
    expect(row).toBeDefined();
    expect(Number(row!.salePrice)).toBe(30000);
    // The re-check runs after the write; give it its window, then read again.
    await new Promise((r) => setTimeout(r, 1500));
    expect((await trainingRow(dealId))!.isOutlier).toBe(false);
  });

  it("a Close & Carry that commits in the window: the sale is written, then retracted", async () => {
    const { recordDealCloseEvidenceAsync } = await import("../../server/services/dealCloseEvidence");
    const { acreOSValuation } = await import("../../server/services/acreOSValuation");
    const { dealId, propertyId } = await closedDisposition("carried");
    const key = await keyFor(dealId);
    let carryRetracted: boolean | null = null;
    const spy = await openWindow(async () => {
      await carryNote(dealId, propertyId);
      // The carry route's own retraction, run as it runs: right after the
      // note — and, in this window, before the row exists.
      carryRetracted = await acreOSValuation.retractTrainingTransaction(orgId, key);
    });
    recordDealCloseEvidenceAsync(orgId, dealId, "closed_won");
    const row = await poll(async () => {
      const r = await trainingRow(dealId);
      return r?.isOutlier ? r : undefined;
    });
    spy.mockRestore();

    // Not vacuous: the window was opened, and the carry's retraction found nothing.
    expect(carryRetracted).toBe(false);
    expect((await trainingRow(dealId))).toBeDefined();
    expect(row, "the written sale was never retracted").toBeDefined();
    expect(row!.dataQuality).toBe("low");
  });

  it("a reopen that commits in the window: the sale is written, then retracted", async () => {
    const { recordDealCloseEvidenceAsync } = await import("../../server/services/dealCloseEvidence");
    const { db } = await import("../../server/db");
    const { deals } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const { dealId } = await closedDisposition("reopened");
    let opened = false;
    const spy = await openWindow(async () => {
      await db.update(deals).set({ status: "in_escrow" } as never).where(eq(deals.id, dealId));
      opened = true;
    });
    recordDealCloseEvidenceAsync(orgId, dealId, "closed_won");
    const row = await poll(async () => {
      const r = await trainingRow(dealId);
      return r?.isOutlier ? r : undefined;
    });
    spy.mockRestore();

    expect(opened).toBe(true);
    expect((await trainingRow(dealId))).toBeDefined();
    expect(row, "the written sale was never retracted").toBeDefined();
  });
});
