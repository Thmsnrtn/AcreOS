/**
 * The 90-day "recently mailed" rule counts pieces that went out, against a
 * real Postgres.
 *
 * Every row of `mailing_order_pieces` counted, so a "test mail" run (the
 * default mode) or a piece Lob rejected made the real mailing answer "All
 * recipients were filtered by the pre-mail dedupe scanner" for 90 days. A
 * piece whose outcome was lost may have been printed, so it still counts.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { eq } from "drizzle-orm";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("preMailDedupeCountsOnlyMailedPieces.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `pmd-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const CASES = { sent: "skipped", delivered: "skipped", unconfirmed: "skipped", failed: "mailed", test: "mailed" } as const;
let org = 0;
let order = 0;
const lead: Record<string, number> = {};

describe.runIf(realDbAvailable)("pre-mail dedupe (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, leads, mailingOrders, mailingOrderPieces } = await import("@shared/schema");
    [{ id: org }] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: tag }).returning({ id: organizations.id });
    [{ id: order }] = await db
      .insert(mailingOrders)
      .values({ organizationId: org, mailType: "letter_1_page", totalPieces: 5, costPerPiece: 0, totalCost: 0 } as never)
      .returning({ id: mailingOrders.id });
    for (const status of Object.keys(CASES)) {
      const [row] = await db
        .insert(leads)
        .values({ organizationId: org, firstName: status, lastName: tag, address: `${status} ${tag} Rd`, city: "Llano", state: "TX", zip: "78643" })
        .returning({ id: leads.id });
      lead[status] = row.id;
      await db.insert(mailingOrderPieces).values({
        mailingOrderId: order, leadId: row.id, recipientName: "A", recipientAddressLine1: "1", recipientCity: "Llano",
        recipientState: "TX", recipientZipCode: "78643", status,
      });
    }
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, leads, mailingOrders, mailingOrderPieces } = await import("@shared/schema");
    if (order) await db.delete(mailingOrderPieces).where(eq(mailingOrderPieces.mailingOrderId, order));
    if (order) await db.delete(mailingOrders).where(eq(mailingOrders.id, order));
    if (org) await db.delete(leads).where(eq(leads.organizationId, org));
    if (org) await db.delete(organizations).where(eq(organizations.id, org));
  });

  it("a rejected or test piece does not hold the lead out of real mail; one that went out, or may have, does", async () => {
    const { runPreMailDedupe } = await import("../../server/services/preMailDedupe");
    const r = await runPreMailDedupe({ organizationId: org, leadIds: Object.values(lead) });
    const verdict = Object.fromEntries(
      Object.entries(lead).map(([status, id]) => [status, r.acceptedLeads.some((l) => l.id === id) ? "mailed" : "skipped"]),
    );
    expect(verdict).toEqual(CASES);
    expect(r.skipped.recentlyMailed).toHaveLength(3);
  });
});
