/**
 * DEFECT-0183/0273 family — a deleted note frees its plan slot, against a
 * real database.
 *
 * Both note counters (the plan-cap enforcement count in usageLimits and
 * DatabaseStorage.getNoteCount) counted soft-deleted rows: neither WHERE
 * excluded notes.deletedAt, so a customer who deleted notes stayed pinned
 * at their plan cap (the same saturation the Stripe Land smoke fixture hit
 * on org 154, 2026-12-09). A mock cannot evaluate a WHERE clause, so the
 * counts are proven here against a database built from this repository:
 * one live note + one soft-deleted note on a free-tier org (notes limit 2)
 * must count as 1, not 2.
 */
import { afterAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("noteCountExcludesDeleted.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `ncxd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
let orgId = 0;

describe.runIf(realDbAvailable)("note counts exclude soft-deleted notes — real database", () => {
  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    if (orgId) await db.execute(sql`DELETE FROM organizations WHERE id = ${orgId}`).catch(() => undefined);
    await pool.end();
  });

  it("checkUsageLimit and storage.getNoteCount count only the live note", async () => {
    const { db } = await import("../../server/db");
    const { organizations, notes } = await import("@shared/schema");
    const { checkUsageLimit } = await import("../../server/services/usageLimits");
    const { storage } = await import("../../server/storage");

    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    orgId = org.id;

    const baseNote = {
      organizationId: org.id,
      originalPrincipal: "50000.00",
      currentBalance: "40000.00",
      interestRate: "9.5",
      termMonths: 120,
      monthlyPayment: "650.00",
      startDate: new Date("2024-01-01T00:00:00Z"),
      firstPaymentDate: new Date("2024-02-01T00:00:00Z"),
      // "active" requires an ATR determination or an exemption code
      // (notes_atr_origination_gate); "legacy" is the grandfather marker.
      status: "active",
      atrExemptionCode: "legacy",
    } as const;

    await db.insert(notes).values({ ...baseNote } as never);
    await db.insert(notes).values({ ...baseNote, deletedAt: new Date() } as never);

    // Vacuity: both rows are really there — the unfiltered count is 2.
    const { sql } = await import("drizzle-orm");
    const rawRes = await db.execute(sql`SELECT count(*)::int AS n FROM notes WHERE organization_id = ${org.id}`);
    expect((rawRes as unknown as { rows: Array<{ n: number }> }).rows[0].n).toBe(2);

    const usage = await checkUsageLimit(org.id, "notes");
    expect(usage.current).toBe(1);
    // Free tier allows 2 notes; counting the deleted row would pin the org
    // at its cap (current 2 → allowed false) for deleting a note.
    expect(usage.allowed).toBe(true);

    expect(await storage.getNoteCount(org.id)).toBe(1);
  });
});
