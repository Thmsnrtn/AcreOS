/**
 * Getting Started honesty — a brand-new org's checklist is all false, against a
 * real Postgres.
 *
 * Staging walk (2026-12-05, build 5317b6f0): a fresh residential_wholesaler org
 * with ZERO leads showed Getting Started 1/3, because
 * GET /api/onboarding/checklist-status counted ANY `campaigns` row for
 * `hasCampaign` — and onboarding's `provisionTemplates` writes the stock
 * template campaigns (status "draft") for every org. The same leak was open on
 * `hasNotePayment`: the sample book's payments hang off sample notes and the
 * query did not exclude them.
 *
 * This runs the real seeders (templates + the sample book), then the real
 * handler, and asserts what an org that has done nothing sees: every flag
 * false. It then does the real work and asserts the flag turns true — so the
 * test fails on the defect in BOTH directions (a rule that counts seeded rows,
 * and a rule that never turns true).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("gettingStartedSeededOrg.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const tag = `gs-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const ids = { wholesale: 0, note: 0 };

async function checklist(orgId: number): Promise<Record<string, boolean>> {
  const { default: router } = await import("../../server/routes-onboarding");
  const app = express();
  app.use((req, _res, next) => {
    (req as unknown as { organization: { id: number } }).organization = { id: orgId };
    next();
  });
  app.use("/api/onboarding", router);
  const res = await request(app).get("/api/onboarding/checklist-status");
  expect(res.status).toBe(200);
  return res.body as Record<string, boolean>;
}

describe.runIf(realDbAvailable)("getting-started checklist ignores seeded rows (real database)", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    for (const key of ["wholesale", "note"] as const) {
      const [org] = await db
        .insert(organizations)
        .values({ name: `${tag}-${key}`, slug: `${tag}-${key}`, ownerId: `${tag}-${key}-owner`, subscriptionStatus: "active" } as never)
        .returning();
      ids[key] = org.id;
    }
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const { inArray, sql } = await import("drizzle-orm");
    const orgIds = [ids.wholesale, ids.note].filter(Boolean);
    // Onboarding writes audit rows that reference the org; clear them first.
    const idList = sql.join(orgIds.map((i) => sql`${i}`), sql`, `);
    await db.execute(sql`delete from payments where organization_id in (${idList})`);
    await db.execute(sql`delete from activity_log where organization_id in (${idList})`);
    // Provisioning also writes workflow rows that reference the org (PR #1132);
    // workflows.organization_id is NO ACTION, so clear them before the org delete.
    await db.execute(sql`delete from workflows where organization_id in (${idList})`);
    await db.delete(organizations).where(inArray(organizations.id, orgIds));
  });

  it("a wholesaler org with templates and the sample book provisioned reads all false", async () => {
    const { onboardingService } = await import("../../server/services/onboarding");
    const { seedSampleDataForOrg } = await import("../../server/services/onboarding/sampleSeeder");
    const { db } = await import("../../server/db");
    const { campaigns, leads } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");

    await onboardingService.provisionTemplates(ids.wholesale, "residential_wholesaler");
    await seedSampleDataForOrg(String(ids.wholesale), "residential_wholesaler");

    // Vacuity: the rows the old rule counted really are there.
    const templateCampaigns = await db.select().from(campaigns).where(eq(campaigns.organizationId, ids.wholesale));
    expect(templateCampaigns.length).toBeGreaterThan(0);
    expect(templateCampaigns.every((c) => c.status === "draft")).toBe(true);
    const sampleLeads = await db.select().from(leads).where(eq(leads.organizationId, ids.wholesale));
    expect(sampleLeads.length).toBeGreaterThan(0);

    const flags = await checklist(ids.wholesale);
    expect(flags).toEqual({
      hasLead: false,
      hasImport: false,
      hasCampaign: false,
      hasDeal: false,
      hasNotePayment: false,
      hasPropertyLookup: false,
      hasConnectedService: false,
      hasCommercialLease: false,
      hasUnderwrite: false,
      hasNote: false,
      hasNoteDeal: false,
      hasCertificate: false,
    });
  });

  it("hasCampaign turns true only when the customer sends or queues something", async () => {
    const { db } = await import("../../server/db");
    const { campaigns } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");

    // A draft the customer is still building is not a sent or queued campaign.
    const [draft] = await db
      .insert(campaigns)
      .values({ organizationId: ids.wholesale, name: `${tag} my draft`, type: "direct_mail", status: "draft" } as never)
      .returning();
    expect((await checklist(ids.wholesale)).hasCampaign).toBe(false);

    await db.update(campaigns).set({ status: "active" }).where(eq(campaigns.id, draft.id));
    expect((await checklist(ids.wholesale)).hasCampaign).toBe(true);

    await db.update(campaigns).set({ status: "draft", totalSent: 3 }).where(eq(campaigns.id, draft.id));
    expect((await checklist(ids.wholesale)).hasCampaign).toBe(true);
  });

  it("a payment on a SAMPLE note does not tick hasNotePayment; a payment on a real note does", async () => {
    const { onboardingService } = await import("../../server/services/onboarding");
    const { seedSampleDataForOrg } = await import("../../server/services/onboarding/sampleSeeder");
    const { db } = await import("../../server/db");
    const { notes, payments, properties } = await import("@shared/schema");
    const { eq, like, and } = await import("drizzle-orm");

    await onboardingService.provisionTemplates(ids.note, "note_investor");
    await seedSampleDataForOrg(String(ids.note), "note_investor");

    const [sampleNote] = await db
      .select({ id: notes.id })
      .from(notes)
      .innerJoin(properties, eq(properties.id, notes.propertyId))
      .where(and(eq(notes.organizationId, ids.note), like(properties.apn, "SAMPLE-%")))
      .limit(1);
    expect(sampleNote, "the sample book has a note on a SAMPLE- parcel").toBeTruthy();

    const when = new Date("2026-01-15T00:00:00Z");
    const pay = (noteId: number) => ({
      organizationId: ids.note, noteId, amount: "258.61", principalAmount: "170.00", interestAmount: "88.61",
      paymentDate: when, dueDate: when,
    });
    await db.insert(payments).values(pay(sampleNote.id) as never);
    expect((await checklist(ids.note)).hasNotePayment).toBe(false);

    const [realNote] = await db
      .insert(notes)
      .values({
        organizationId: ids.note, originalPrincipal: "10000", currentBalance: "9800", interestRate: "8",
        termMonths: 60, monthlyPayment: "202.76", startDate: when, firstPaymentDate: when,
        atrExemptionCode: "business_purpose",
      } as never)
      .returning();
    await db.insert(payments).values(pay(realNote.id) as never);
    expect((await checklist(ids.note)).hasNotePayment).toBe(true);
  });
});
