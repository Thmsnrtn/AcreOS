/**
 * "Try with sample data" for the tax_lien_deed persona, against a REAL database:
 * the sample certificates, sale lots and quiet-title case land through the real
 * storage layer, are invisible to the real-activity predicates and the nightly
 * redemption-clock job, and the wipe leaves ZERO of them while a customer's own
 * rows in the same org survive. SYNTHETIC data.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("sampleTaxRows.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `stx${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let orgId = 0;

describe.runIf(realDbAvailable)("sample tax rows — real database", () => {
  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    const [org] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    orgId = org.id;
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { eq } = await import("drizzle-orm");
    const t = await import("@shared/schema");
    const attempt = (p: Promise<unknown>) => p.catch(() => undefined);
    await attempt(db.delete(t.quietTitleSteps).where(eq(t.quietTitleSteps.organizationId, orgId)));
    await attempt(db.delete(t.noteQuietTitleCases).where(eq(t.noteQuietTitleCases.organizationId, orgId)));
    await attempt(db.delete(t.systemAlerts).where(eq(t.systemAlerts.organizationId, orgId)));
    await attempt(db.delete(t.taxCertificates).where(eq(t.taxCertificates.organizationId, orgId)));
    await attempt(db.delete(t.taxSaleListings).where(eq(t.taxSaleListings.organizationId, orgId)));
    await attempt(db.delete(t.taxSaleAuctions).where(eq(t.taxSaleAuctions.organizationId, orgId)));
    await attempt(db.delete(t.properties).where(eq(t.properties.organizationId, orgId)));
    await attempt(db.delete(t.leads).where(eq(t.leads.organizationId, orgId)));
    await attempt(db.delete(t.organizations).where(eq(t.organizations.id, orgId)));
    await pool.end();
  });

  it("seeds, hides from real-activity predicates and the nightly job, and wipes to zero without touching real rows", async () => {
    const { db } = await import("../../server/db");
    const { and, count, eq, like } = await import("drizzle-orm");
    const { taxCertificates, taxSaleListings, taxSaleAuctions, systemAlerts, quietTitleSteps, noteQuietTitleCases } = await import("@shared/schema");
    const { seedSampleDataForOrg, clearSampleDataForOrg } = await import("../../server/services/onboarding/sampleSeeder");
    const { realTaxCertificate } = await import("../../server/services/onboarding/sampleFilters");
    const { runRedemptionClockRefresh } = await import("../../server/jobs/redemptionClockRefresh");

    const r = await seedSampleDataForOrg(String(orgId), "tax_lien_deed");
    expect(r.counts).toMatchObject({ taxCertificates: 3, taxSaleAuctions: 1, taxSaleListings: 3, quietTitleCases: 1, quietTitleSteps: 10 });

    // The customer's own rows, same org.
    const [real] = await db.insert(taxCertificates).values({ organizationId: orgId, state: "FL", county: "SYNTHETIC", apn: `${tag}-REAL`, saleType: "lien", saleDate: "2026-01-01", purchaseAmountCents: 1000, redemptionDeadline: "2027-12-31", deadlineSource: "operator_entered" }).returning();
    await db.insert(taxSaleListings).values({ organizationId: orgId, apn: `${tag}-RL`, county: "SYNTHETIC", state: "FL", saleType: "lien" });

    // Real-activity predicates see only the customer's rows.
    const realCerts = await db.select({ apn: taxCertificates.apn }).from(taxCertificates).where(and(eq(taxCertificates.organizationId, orgId), realTaxCertificate()));
    expect(realCerts.map((c) => c.apn)).toEqual([`${tag}-REAL`]);

    // The nightly job raises no alert for the sample certificate that is inside 30 days.
    await runRedemptionClockRefresh();
    const sampleIds = (await db.select({ id: taxCertificates.id }).from(taxCertificates).where(and(eq(taxCertificates.organizationId, orgId), like(taxCertificates.apn, "SAMPLE-%")))).map((c) => c.id);
    expect(sampleIds).toHaveLength(3);
    const alerts = await db.select({ message: systemAlerts.message }).from(systemAlerts).where(eq(systemAlerts.organizationId, orgId));
    for (const id of sampleIds) expect(alerts.some((a) => String(a.message).includes(id))).toBe(false);

    // The wipe: zero sample rows of every kind; the customer's survive.
    const { cleared } = await clearSampleDataForOrg(String(orgId));
    expect(cleared).toMatchObject({ taxCertificates: 3, taxSaleAuctions: 1, taxSaleListings: 3, quietTitleCases: 1, quietTitleSteps: 10 });
    const n = async (q: Promise<Array<{ n: number }>>) => Number((await q)[0].n);
    const samples = (apn: any, org: any) => and(eq(org, orgId), like(apn, "SAMPLE-%"));
    expect(await n(db.select({ n: count() }).from(taxCertificates).where(samples(taxCertificates.apn, taxCertificates.organizationId)))).toBe(0);
    expect(await n(db.select({ n: count() }).from(taxSaleListings).where(samples(taxSaleListings.apn, taxSaleListings.organizationId)))).toBe(0);
    expect(await n(db.select({ n: count() }).from(noteQuietTitleCases).where(samples(noteQuietTitleCases.apn, noteQuietTitleCases.organizationId)))).toBe(0);
    expect(Number((await db.select({ n: count() }).from(quietTitleSteps).where(eq(quietTitleSteps.organizationId, orgId)))[0].n)).toBe(0);
    expect((await db.select({ id: taxSaleAuctions.id }).from(taxSaleAuctions).where(eq(taxSaleAuctions.organizationId, orgId))).length).toBe(0);
    expect((await db.select({ id: taxCertificates.id }).from(taxCertificates).where(eq(taxCertificates.id, real.id))).length).toBe(1);
    expect((await db.select({ id: taxSaleListings.id }).from(taxSaleListings).where(and(eq(taxSaleListings.organizationId, orgId), eq(taxSaleListings.apn, `${tag}-RL`)))).length).toBe(1);
  });
});
