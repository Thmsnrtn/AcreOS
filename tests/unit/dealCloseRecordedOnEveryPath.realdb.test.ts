/**
 * DEFECT-0244, against a REAL database built from this repository: a deal
 * closed or cancelled WITHOUT `PUT /api/deals/:id` still records what a close
 * records. Before the fix these effects lived in that one route, so the two
 * paths exercised here (the bulk stage move, and the repository's
 * `updateDeal`, which advance-stage, the undo, workflows and Pax use)
 * recorded nothing.
 *
 *  - a closed cash DISPOSITION: the deal_outcome snapshot (closed_won) and the
 *    sale's valuation-training row, keyed by the deal's anonymous dealKey;
 *  - a closed ACQUISITION: the outcome, but no sale (what the investor paid
 *    is not a market price);
 *  - a CANCELLED deal: the outcome as closed_lost, and no sale.
 *  - the team webhook (`deal_closed`): exactly one dispatch per close on
 *    every path, and never on a cancel (founder ruling 2026-12-11 — it
 *    fires on EVERY close, bulk included). Captured by mock, never sent.
 *
 * SYNTHETIC data only; every run uses its own tagged orgs.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("dealCloseRecordedOnEveryPath.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

// The team webhook is captured, never sent: the producer's seventh effect
// (founder ruling 2026-12-11) is asserted from this array.
const WH = vi.hoisted(() => ({
  dispatched: [] as Array<{
    orgId: number;
    event: string;
    payload: { title: string; body: string; context?: Record<string, unknown> };
  }>,
}));
vi.mock("../../server/services/teamWebhookDispatcher", () => ({
  dispatchTeamEvent: (
    orgId: number,
    event: string,
    payload: { title: string; body: string; context?: Record<string, unknown> },
  ) => void WH.dispatched.push({ orgId, event, payload }),
}));

function dispatchesFor(dealId: number) {
  return WH.dispatched.filter((d) => d.event === "deal_closed" && d.payload.context?.dealId === dealId);
}

const tag = `dce${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;
let otherOrgId = 0;
const dealIds: Record<string, number> = {};
const propertyIds: Record<string, number> = {};
const trainingHashes: string[] = [];

// The close evidence is fire-and-forget, so a positive read waits for it. Under
// the full suite's load the producer's first cold dynamic imports alone have
// taken longer than 10s, so the budget sits just inside the 60s test timeout.
async function poll<T>(read: () => Promise<T | undefined>, ms = 40_000): Promise<T | undefined> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await read();
    if (v !== undefined || Date.now() > end) return v;
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function outcomeSnapshot(dealId: number) {
  const { db } = await import("../../server/db");
  const { mlTrainingSnapshots } = await import("@shared/schema");
  const { and, eq } = await import("drizzle-orm");
  const [row] = await db
    .select()
    .from(mlTrainingSnapshots)
    .where(and(eq(mlTrainingSnapshots.snapshotType, "deal_outcome"), eq(mlTrainingSnapshots.subjectType, "deal"), eq(mlTrainingSnapshots.subjectId, String(dealId))));
  return row;
}

async function trainingRow(dealId: number) {
  const { db } = await import("../../server/db");
  const { transactionTraining } = await import("@shared/schema");
  const { eq } = await import("drizzle-orm");
  const { closedSaleDealKey } = await import("../../server/services/marketNetworkContributor");
  const hash = `deal:${closedSaleDealKey(orgId, dealId)}`;
  if (!trainingHashes.includes(hash)) trainingHashes.push(hash);
  const [row] = await db.select().from(transactionTraining).where(eq(transactionTraining.transactionHash, hash));
  return row;
}

/** The deal_won outcome-telemetry row a close writes (DEFECT-0244 residue). */
async function wonTelemetry(org: number, dealId: number) {
  const { db } = await import("../../server/db");
  const { outcomeTelemetry } = await import("@shared/schema");
  const { and, eq } = await import("drizzle-orm");
  const [row] = await db
    .select()
    .from(outcomeTelemetry)
    .where(and(eq(outcomeTelemetry.organizationId, org), eq(outcomeTelemetry.outcomeType, "deal_won"), eq(outcomeTelemetry.relatedDealId, dealId)));
  return row;
}

/** The LCS calibration ledger row the outcome loop writes for a terminal deal. */
async function calibrationRow(org: number, outcome: "won" | "lost", propertyId: number) {
  const { db } = await import("../../server/db");
  const { modelCalibrationLog } = await import("@shared/schema");
  const { and, eq } = await import("drizzle-orm");
  const [row] = await db
    .select()
    .from(modelCalibrationLog)
    .where(
      and(
        eq(modelCalibrationLog.organizationId, org),
        eq(modelCalibrationLog.modelName, "lcs_outcome"),
        eq(modelCalibrationLog.reason, `deal ${outcome} — property ${propertyId}`),
      ),
    );
  return row;
}

async function activation(org: number, eventName: string) {
  const { db } = await import("../../server/db");
  const { activationEvents } = await import("@shared/schema");
  const { and, eq } = await import("drizzle-orm");
  const [row] = await db
    .select()
    .from(activationEvents)
    .where(and(eq(activationEvents.organizationId, org), eq(activationEvents.eventName, eventName)));
  return row;
}

describe.runIf(realDbAvailable)("a close records its outcome and its sale on every path (DEFECT-0244)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    // Warm the modules the producer loads lazily, so the first test measures
    // the close path rather than a cold module graph.
    await Promise.all([
      import("../../server/services/dealCloseEvidence"),
      import("../../server/services/mlSnapshots"),
      import("../../server/services/marketNetworkContributor"),
      import("../../server/services/acreOSValuation"),
    ]);
    const { db } = await import("../../server/db");
    const { organizations, properties, deals } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    const [other] = await db.insert(organizations).values({ name: `${tag}x`, slug: `${tag}x`, ownerId: `${tag}-x` } as never).returning();
    orgId = org.id;
    otherOrgId = other.id;
    const deal = async (key: string, type: "acquisition" | "disposition", accepted: string, status = "in_escrow") => {
      const [p] = await db
        .insert(properties)
        .values({ organizationId: orgId, apn: `${tag}-${key}`, county: "Llano", state: "TX", sizeAcres: "10" } as never)
        .returning();
      const [d] = await db
        .insert(deals)
        .values({ organizationId: orgId, propertyId: p.id, type, status, acceptedAmount: accepted } as never)
        .returning();
      dealIds[key] = d.id;
      propertyIds[key] = p.id;
    };
    await deal("bulkSale", "disposition", "30000");
    await deal("repoAcquisition", "acquisition", "20000");
    await deal("bulkCancel", "disposition", "25000");
    // Already closed and never recorded (inserted directly, so no hook ran):
    // the cross-org canary needs a deal whose outcome no one has written yet,
    // or the snapshot's own idempotency would hide a leaked write.
    await deal("unrecorded", "disposition", "40000", "closed");
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const h of trainingHashes) await db.execute(sql`DELETE FROM transaction_training WHERE transaction_hash = ${h}`).catch(() => undefined);
    for (const id of [orgId, otherOrgId].filter(Boolean)) {
      await db.execute(sql`DELETE FROM ml_training_snapshots WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM outcome_telemetry WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM model_calibration_log WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM activation_events WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM deal_patterns WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM deals WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM properties WHERE organization_id = ${id}`).catch(() => undefined);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${id}`).catch(() => undefined);
    }
  });

  it("a bulk move to closed records the outcome and the cash sale", async () => {
    const { storage } = await import("../../server/storage");
    await storage.bulkUpdateDeals(orgId, [dealIds.bulkSale], { status: "closed" });
    const snap = await poll(() => outcomeSnapshot(dealIds.bulkSale));
    expect(snap).toBeDefined();
    expect(snap!.organizationId).toBe(orgId);
    expect((snap!.labels as Record<string, unknown>).outcome).toBe("closed_won");
    const sale = await poll(() => trainingRow(dealIds.bulkSale));
    expect(sale).toBeDefined();
    expect(Number(sale!.salePrice)).toBe(30000);
    expect(Number(sale!.sizeAcres)).toBe(10);
    expect(sale!.county).toBe("Llano");
    // The residue that was PUT-only: the deal_won telemetry row, the calibration
    // ledger's won row, and the org's first_deal_closed activation event.
    const tel = await poll(() => wonTelemetry(orgId, dealIds.bulkSale));
    expect(tel).toBeDefined();
    expect((tel!.outcome as { value?: number }).value).toBe(30000);
    expect(await poll(() => calibrationRow(orgId, "won", propertyIds.bulkSale))).toBeDefined();
    const act = await poll(() => activation(orgId, "first_deal_closed"));
    expect((act!.eventValue as { dealId?: number }).dealId).toBe(dealIds.bulkSale);
    // The team webhook fires on the bulk path too (founder ruling 2026-12-11),
    // exactly once, with the payload the PUT route used to send.
    const wh = await poll(async () => {
      const ds = dispatchesFor(dealIds.bulkSale);
      return ds.length ? ds : undefined;
    });
    expect(wh).toHaveLength(1);
    expect(wh![0].orgId).toBe(orgId);
    expect(wh![0].payload.title).toBe("Deal closed");
    expect(wh![0].payload.body).toBe(`Deal #${dealIds.bulkSale} closed at $30,000.`);
    expect(wh![0].payload.context).toEqual({ dealId: dealIds.bulkSale, acceptedAmount: "30000", dealType: "disposition" });
  });

  it("re-closing an already-closed deal fires no second webhook (no transition, no dispatch)", async () => {
    const { storage } = await import("../../server/storage");
    await storage.bulkUpdateDeals(orgId, [dealIds.bulkSale], { status: "closed" });
    // A leaked second dispatch would ride the same fire-and-forget path the
    // first one took; give it the window, then count.
    await new Promise((r) => setTimeout(r, 1500));
    expect(dispatchesFor(dealIds.bulkSale)).toHaveLength(1);
  });

  it("the repository's updateDeal (advance-stage, Pax, workflows) records an acquisition's outcome and no sale", async () => {
    const { storage } = await import("../../server/storage");
    await storage.updateDeal(dealIds.repoAcquisition, { status: "closed" }, undefined, orgId);
    const snap = await poll(() => outcomeSnapshot(dealIds.repoAcquisition));
    expect(snap).toBeDefined();
    expect((snap!.labels as Record<string, unknown>).outcome).toBe("closed_won");
    // The sale rule ran (the outcome is written first, then the evidence read);
    // give it the same window, then assert nothing was trained.
    await new Promise((r) => setTimeout(r, 1500));
    expect(await trainingRow(dealIds.repoAcquisition)).toBeUndefined();
    // The stage-change path fires the team webhook exactly once as well.
    const wh = await poll(async () => {
      const ds = dispatchesFor(dealIds.repoAcquisition);
      return ds.length ? ds : undefined;
    });
    expect(wh).toHaveLength(1);
    expect(wh![0].orgId).toBe(orgId);
    expect(wh![0].payload.body).toBe(`Deal #${dealIds.repoAcquisition} closed at $20,000.`);
    expect(wh![0].payload.context).toEqual({ dealId: dealIds.repoAcquisition, acceptedAmount: "20000", dealType: "acquisition" });
  });

  it("a cancel records closed_lost and no sale", async () => {
    const { storage } = await import("../../server/storage");
    await storage.bulkUpdateDeals(orgId, [dealIds.bulkCancel], { status: "cancelled" });
    const snap = await poll(() => outcomeSnapshot(dealIds.bulkCancel));
    expect(snap).toBeDefined();
    expect((snap!.labels as Record<string, unknown>).outcome).toBe("closed_lost");
    // A cancel is a loss to the calibration loop, and never a won telemetry row.
    expect(await poll(() => calibrationRow(orgId, "lost", propertyIds.bulkCancel))).toBeDefined();
    await new Promise((r) => setTimeout(r, 1500));
    expect(await trainingRow(dealIds.bulkCancel)).toBeUndefined();
    expect(await wonTelemetry(orgId, dealIds.bulkCancel)).toBeUndefined();
    // A cancel never fires the deal_closed webhook.
    expect(dispatchesFor(dealIds.bulkCancel)).toHaveLength(0);
  });

  it("another org cannot record a close for a deal it does not own", async () => {
    const { recordDealCloseEvidenceAsync } = await import("../../server/services/dealCloseEvidence");
    const { db } = await import("../../server/db");
    const { mlTrainingSnapshots } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    recordDealCloseEvidenceAsync(otherOrgId, dealIds.unrecorded, "closed_won");
    await new Promise((r) => setTimeout(r, 1500));
    const rows = await db.select().from(mlTrainingSnapshots).where(eq(mlTrainingSnapshots.organizationId, otherOrgId));
    expect(rows).toHaveLength(0);
    expect(await wonTelemetry(otherOrgId, dealIds.unrecorded)).toBeUndefined();
    expect(await calibrationRow(otherOrgId, "won", propertyIds.unrecorded)).toBeUndefined();
    // Control: its own org does record it, so the zero above is a refusal.
    recordDealCloseEvidenceAsync(orgId, dealIds.unrecorded, "closed_won");
    expect(await poll(() => outcomeSnapshot(dealIds.unrecorded))).toBeDefined();
    expect(Number((await poll(() => trainingRow(dealIds.unrecorded)))?.salePrice)).toBe(40000);
    // Re-read once the control has landed: a slow leaked write would be here by now.
    const late = await db.select().from(mlTrainingSnapshots).where(eq(mlTrainingSnapshots.organizationId, otherOrgId));
    expect(late).toHaveLength(0);
    expect(await poll(() => wonTelemetry(orgId, dealIds.unrecorded))).toBeDefined();
    expect(await wonTelemetry(otherOrgId, dealIds.unrecorded)).toBeUndefined();
    // The webhook obeys the same org scope: the control's one dispatch is
    // the owning org's; the other org's refused attempt dispatched nothing.
    const wh = await poll(async () => {
      const ds = dispatchesFor(dealIds.unrecorded);
      return ds.length ? ds : undefined;
    });
    expect(wh).toHaveLength(1);
    expect(wh![0].orgId).toBe(orgId);
  });
});
