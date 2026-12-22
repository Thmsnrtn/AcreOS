/**
 * An email-only offer letter waiting in the queue does not hold up the mail,
 * against a real Postgres.
 *
 * The worker claims the oldest queued letters across every organization, 25 a
 * cycle, and skipped email-only ones without moving them. They stay the oldest,
 * so 25 of them stopped offer mail for every customer. SYNTHETIC rows dated
 * 1990, claimed one at a time, so no other queued row is touched. Nothing can
 * be sent: the letter has no recipient and the mail lane is stubbed.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("offerMailQueueIsNotBlocked.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/settlementRail/delivery", () => ({
  deliverRailLetterByMail: vi.fn(async () => { throw new Error("a test must never send mail"); }),
}));

const tag = `omq-${Math.random().toString(36).slice(2, 10)}`;
let org = 0;

describe.runIf(realDbAvailable)("the offer-mail queue", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    [{ id: org }] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: tag }).returning({ id: organizations.id });
  });
  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, offerLetters } = await import("@shared/schema");
    await db.delete(offerLetters).where(eq(offerLetters.organizationId, org));
    await db.delete(organizations).where(eq(organizations.id, org));
  });

  it("claims past an older email-only letter, which stays queued", async () => {
    const { db } = await import("../../server/db");
    const { offerLetters } = await import("@shared/schema");
    const add = async (deliveryMethod: string, year: number) =>
      (await db.insert(offerLetters)
        .values({ organizationId: org, offerAmount: "1000", deliveryMethod, status: "queued", letterContent: "x", createdAt: new Date(Date.UTC(year, 0, 1)) } as never)
        .returning({ id: offerLetters.id }))[0].id;
    const email = await add("email", 1990);
    const mail = await add("direct_mail", 1991);

    const { drainQueuedOfferLetters } = await import("../../server/services/settlementRail/offerMailTransport");
    expect(await drainQueuedOfferLetters(1)).toMatchObject({ claimed: 1, failed: 1, sent: 0 });

    const rows = await db.select({ id: offerLetters.id, status: offerLetters.status, why: offerLetters.responseNotes }).from(offerLetters).where(eq(offerLetters.organizationId, org));
    expect(rows.find((r) => r.id === mail)).toMatchObject({ status: "draft", why: expect.stringContaining("no recipient lead") });
    expect(rows.find((r) => r.id === email)?.status).toBe("queued");
  });
});
