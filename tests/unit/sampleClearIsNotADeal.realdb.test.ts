/**
 * Clearing sample data must not leave the customer with seller-financed deals
 * they never made — against a REAL database. SYNTHETIC data.
 *
 * The shape that goes wrong: an ACTIVE sample note passes the activation gate,
 * which writes an append-only `activation_gate_passed` row. The clear path
 * hard-deletes the note; the row stays (the table refuses DELETE) with
 * `note_id` NULL. The seller-finance counter reads rows of exactly that shape
 * as "a real deal whose note was later deleted" and counts them toward the
 * customer's origination thresholds. Before the seeder marked its records,
 * seeding then clearing sample data left one or two phantom deals in the
 * count.
 *
 * A mock cannot show this: the FK's SET NULL and the delete-refusing trigger
 * are the database's own behaviour.
 *
 *   1. For EVERY registered business type: seed, clear, and the counter sees
 *      nothing — for every seller key the seed's records name, on the day
 *      each was activated.
 *   2. Not vacuous: at least one type really wrote activation records, the
 *      clear really orphaned them, and they are still in the table.
 *   3. The exclusion is narrow: a REAL note in the same org, activated and
 *      then deleted, still counts.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("sampleClearIsNotADeal.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `scd${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const orgIds: number[] = [];

async function newOrg(suffix: string): Promise<number> {
  const { db } = await import("../../server/db");
  const { organizations } = await import("@shared/schema");
  const [org] = await db
    .insert(organizations)
    .values({ name: `${tag}${suffix}`, slug: `${tag}${suffix}`, ownerId: `${tag}-o${suffix}` } as never)
    .returning();
  orgIds.push(org.id);
  return org.id;
}

async function activationRecords(orgId: number) {
  const { db } = await import("../../server/db");
  const { noteOriginationRecords } = await import("@shared/schema");
  const { and, eq } = await import("drizzle-orm");
  return db
    .select()
    .from(noteOriginationRecords)
    .where(and(eq(noteOriginationRecords.organizationId, orgId), eq(noteOriginationRecords.kind, "activation_gate_passed")));
}

describe.runIf(realDbAvailable)("sample clear leaves no counted deal — real database", () => {
  beforeAll(async () => {
    // Touch the db module so a missing database fails here, not mid-test.
    await import("../../server/db");
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { inArray } = await import("drizzle-orm");
    const t = await import("@shared/schema");
    const attempt = (p: Promise<unknown>) => p.catch(() => undefined);
    if (orgIds.length > 0) {
      // note_origination_records is append-only by trigger; its rows stay, as
      // they do for every other suite that activates a note.
      await attempt(db.delete(t.notes).where(inArray(t.notes.organizationId, orgIds)));
      await attempt(db.delete(t.deals).where(inArray(t.deals.organizationId, orgIds)));
      await attempt(db.delete(t.properties).where(inArray(t.properties.organizationId, orgIds)));
      await attempt(db.delete(t.leads).where(inArray(t.leads.organizationId, orgIds)));
      await attempt(db.delete(t.organizations).where(inArray(t.organizations.id, orgIds)));
    }
    await pool.end();
  });

  it("every business type: seed then clear, and the counter sees no deal; a real deleted note still counts", async () => {
    const { db } = await import("../../server/db");
    const { notes } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const { BUSINESS_TYPE_IDS } = await import("@shared/business-types");
    const { seedSampleDataForOrg, clearSampleDataForOrg, SAMPLE_SEEDER_RECORDED_BY } = await import(
      "../../server/services/onboarding/sampleSeeder"
    );
    const { countSellerFinance, wallDateOf } = await import("../../server/services/notes/sellerFinanceCounter");

    let typesThatActivated = 0;
    let orphansLeftBehind = 0;
    let lastOrgWithOrphans = 0;

    for (const businessType of BUSINESS_TYPE_IDS) {
      const orgId = await newOrg(`-${businessType.replace(/_/g, "")}`);
      await seedSampleDataForOrg(String(orgId), businessType);

      const seeded = await activationRecords(orgId);
      if (seeded.length > 0) typesThatActivated++;
      // Every record the seed caused says who caused it.
      for (const rec of seeded) expect(rec.recordedBy, businessType).toBe(SAMPLE_SEEDER_RECORDED_BY);

      await clearSampleDataForOrg(String(orgId));

      const after = await activationRecords(orgId);
      // Append-only: the clear removed none of them...
      expect(after.length, businessType).toBe(seeded.length);
      // ...and every one is now the orphan shape the counter reads.
      for (const rec of after) expect(rec.noteId, businessType).toBeNull();
      if (after.length > 0) {
        orphansLeftBehind += after.length;
        lastOrgWithOrphans = orgId;
      }

      // The counter, asked exactly as the gate would ask it, for every seller
      // the records name, on the day each was activated.
      for (const rec of after) {
        const detail = rec.detail as { sellerKey: string | null; activatedAt: string };
        const c = await countSellerFinance(db, {
          organizationId: orgId,
          sellerKey: detail.sellerKey,
          consummationDate: wallDateOf(detail.activatedAt),
        });
        expect(c.orphanedActivationIds, businessType).toEqual([]);
        expect(
          [c.trackA, c.trackBRolling, c.trackBCalendarYear, c.trackC, c.unknownDwelling, c.unknownDwellingCalendarYear],
          businessType,
        ).toEqual([0, 0, 0, 0, 0, 0]);
      }
    }

    // Not vacuous: the defect's precondition really occurred.
    expect(typesThatActivated).toBeGreaterThan(0);
    expect(orphansLeftBehind).toBeGreaterThan(0);

    // The exclusion is narrow. In an org that carries sample orphans, a REAL
    // note — activated by a user, then deleted — is still a counted deal.
    const { noteRepo } = await import("../../server/storage/noteRepo");
    const created = (await noteRepo.createNote.call(
      { logActivity: async () => undefined } as never,
      {
        organizationId: lastOrgWithOrphans,
        originalPrincipal: "24000",
        currentBalance: "24000",
        interestRate: "9.5",
        termMonths: 24,
        monthlyPayment: "1102.50",
        startDate: new Date("2026-05-10T00:00:00Z"),
        firstPaymentDate: new Date("2026-06-10T00:00:00Z"),
        status: "active",
        atrExemptionCode: "raw_land",
      } as never,
      { recordedBy: `${tag}-user` },
    )) as { id: number };
    await db.delete(notes).where(eq(notes.id, created.id));
    const real = (await activationRecords(lastOrgWithOrphans)).find((r) => r.noteIdAtRecord === created.id);
    expect(real).toBeTruthy();
    expect(real!.noteId).toBeNull();
    const realDetail = real!.detail as { sellerKey: string | null; activatedAt: string };
    const counted = await countSellerFinance(db, {
      organizationId: lastOrgWithOrphans,
      sellerKey: realDetail.sellerKey,
      consummationDate: wallDateOf(realDetail.activatedAt),
    });
    expect(counted.orphanedActivationIds).toEqual([created.id]);
  }, 300_000);
});
