/**
 * The offer letter made from a deal prints the buyer's phone, email and address
 * — through the real route, against a real database. The route passed the first
 * two and left the address out, so a stored one never reached the letter.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

const h = vi.hoisted(() => ({ org: null as Record<string, unknown> | null, letters: [] as Array<Record<string, unknown>> }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: { user?: unknown }, _res: unknown, next: () => void) => {
    req.user = { id: h.org?.ownerId };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: { organization?: unknown; organizationId?: unknown }, _res: unknown, next: () => void) => {
    req.organization = h.org;
    req.organizationId = h.org?.id;
    next();
  },
}));
vi.mock("../../server/services/offerLetterPdf", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/offerLetterPdf")>();
  return {
    ...real,
    generateOfferLetterPdf: async (data: Parameters<typeof real.generateOfferLetterPdf>[0]) => {
      h.letters.push({ ...data });
      return real.generateOfferLetterPdf(data);
    },
  };
});

useRealDb("offerLetterPrintsCompanyContact");
vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });

describe.runIf(realDbAvailable)("the offer letter from a deal (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let app: express.Express;
  let orgId = 0;
  let dealId = 0;

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    const schema = await import("@shared/schema");
    const slug = `olc${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    [h.org] = await db.insert(schema.organizations).values({ name: slug, slug, ownerId: `${slug}-owner` } as never).returning();
    orgId = h.org!.id as number;
    const [p] = await db
      .insert(schema.properties)
      .values({ organizationId: orgId, apn: slug, county: "Llano", state: "TX", sizeAcres: "10", status: "prospect" } as never)
      .returning();
    const [d] = await db
      .insert(schema.deals)
      .values({ organizationId: orgId, propertyId: p.id, type: "acquisition", status: "offer_sent", offerAmount: "15000" } as never)
      .returning();
    dealId = d.id;
    expect((await db.select().from(schema.deals).where(eq(schema.deals.id, dealId))).length).toBe(1);
    const { registerDealRoutes } = await import("../../server/routes-deals");
    app = express();
    app.use(express.json());
    registerDealRoutes(app);
  });
  afterAll(async () => {
    if (orgId) await deleteOrgRows(db, [orgId]);
  });

  const letter = async (settings: Record<string, unknown> | null) => {
    h.org = { ...h.org, settings };
    h.letters = [];
    const res = await request(app).post(`/api/deals/${dealId}/offer-letter-pdf`).send({ sellerName: "Pat Doe" });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(h.letters).toHaveLength(1);
    return h.letters[0];
  };

  it("carries all three when they are stored", async () => {
    expect(
      await letter({ companyPhone: "(555) 010-2000", companyEmail: "office@example.com", companyAddress: "12 Main St, Pueblo, CO 81001" }),
    ).toMatchObject({ orgPhone: "(555) 010-2000", orgEmail: "office@example.com", orgAddress: "12 Main St, Pueblo, CO 81001" });
  });

  it("leaves the address off when there is none", async () => {
    expect((await letter({ companyAddress: "" })).orgAddress).toBeUndefined();
  });
});
