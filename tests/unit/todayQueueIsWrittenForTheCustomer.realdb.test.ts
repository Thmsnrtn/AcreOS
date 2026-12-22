/**
 * Today's decision queue holds only what the customer can act on (staging walk,
 * 2026-12-21).
 *
 * The queue printed `system_alerts` rows as stored, and that table also holds
 * AcreOS's own operator alerts stamped with the customer's org: a stalled
 * Stripe onboarding naming a live Connect account id, "Low Credit Balance" on
 * an account that never bought credits. Seeded on a real database and read back
 * through the mounted /api/today router.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
useRealDb("todayQueueIsWrittenForTheCustomer.realdb.test.ts");

const tag = `todayq-${randomUUID().slice(0, 8)}`;
const ACCT = "acct_1QxYzRealLookingId";
type Item = { id: string; title: string; description?: string; actionLabel: string; actionUrl: string };

describe.runIf(realDbAvailable)("the decision queue is written for the customer", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  let db: any;
  let s: typeof import("@shared/schema");
  let eq: typeof import("drizzle-orm").eq;
  let app: express.Express;
  let org: { id: number };

  const queue = async (): Promise<Item[]> => {
    const res = await request(app).get("/api/today?tz=0");
    expect(res.status).toBe(200);
    return res.body.queue as Item[];
  };
  const alert = (type: string, title: string, message: string, metadata: Record<string, unknown> = {}) =>
    db.insert(s.systemAlerts).values({ organizationId: org.id, type, title, message, severity: "warning", status: "new", metadata });
  const stripe = (settings: Record<string, unknown>) =>
    db.insert(s.organizationIntegrations).values({ organizationId: org.id, provider: "stripe_connect", isEnabled: true, settings });
  const setBalance = (cents: number) =>
    db.update(s.organizations).set({ creditBalance: String(cents) }).where(eq(s.organizations.id, org.id));

  beforeAll(async () => {
    ({ eq } = await import("drizzle-orm"));
    s = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    const [row] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` }).returning();
    org = row;
    const { default: router } = await import("../../server/routes-today");
    app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = row;
      req.organizationId = row.id;
      req.user = { id: `${tag}-o` };
      next();
    });
    app.use("/api/today", router);
  });
  const wipe = async () => {
    for (const t of [s.systemAlerts, s.organizationIntegrations, s.creditTransactions, s.todayQueueState]) {
      await db.delete(t).where(eq((t as any).organizationId, org.id));
    }
  };
  beforeEach(async () => { await wipe(); await setBalance(0); });
  afterAll(async () => {
    if (!org) return;
    await wipe();
    await db.delete(s.organizations).where(eq(s.organizations.id, org.id)).catch(() => undefined);
  });

  it("an operator's alert never reaches the queue, listed type or not", async () => {
    await alert("stripe_connect_onboarding_stall", "Stripe onboarding stalled 9 days", `Org ${org.id} (${ACCT}) is stuck`);
    await alert("borrower_charge_dispute", "Borrower dispute on an unrecorded payment", "1 unreconciled item dp_1Abc");
    await alert("low_credits", "Low Credit Balance", "Your credit balance is low: $0.00 remaining.");
    await alert("a_type_added_next_year", "Internal", "secret");
    // Vacuity: one the customer is meant to see does arrive.
    await alert("conversion_drop", "Fewer leads are turning into deals", "Down on last month.");
    const items = await queue();
    const text = JSON.stringify(items);
    expect(items.map((i) => i.title)).toContain("Fewer leads are turning into deals");
    expect(text).not.toMatch(/acct_|dp_1|unreconciled|Low Credit|stalled|Internal|secret/);
  });

  it("an unfinished Stripe setup is told in plain words with a way there, and goes when it is done", async () => {
    await stripe({
      stripeConnectAccountId: ACCT,
      stripeConnectChargesEnabled: false,
      stripeConnectStallFirstSeenAt: "2026-12-10T08:00:00.000Z",
      stripeConnectStallRequirements: ["individual.verification.document", "external_account"],
    });
    const item = (await queue()).find((i) => i.id.startsWith("account-stripe-setup"))!;
    expect(item.title).toBe("Finish setting up your Stripe account");
    expect(item.actionUrl).toBe("/settings#billing");
    expect(item.actionLabel).toBe("Finish setup");
    expect(JSON.stringify(item)).not.toMatch(/acct_|individual\.|external_account/);

    await db.update(s.organizationIntegrations)
      .set({ settings: { stripeConnectAccountId: ACCT, stripeConnectChargesEnabled: true } })
      .where(eq(s.organizationIntegrations.organizationId, org.id));
    expect((await queue()).some((i) => i.id.startsWith("account-stripe-setup"))).toBe(false);
  });

  it("credits are mentioned only to a customer who bought some and has nearly run out", async () => {
    const low = async () => (await queue()).filter((i) => i.id.startsWith("account-credits-low"));
    expect(await low(), "a new account has simply bought none").toEqual([]);
    await db.insert(s.creditTransactions).values({ organizationId: org.id, type: "purchase", amountCents: 1000, balanceAfterCents: 1000, description: "pack" });
    const [item] = await low();
    expect(item.title).toBe("You've used all the credits you bought");
    expect(item.actionUrl).toBe("/settings#account");
    await setBalance(900);
    expect(await low()).toEqual([]);
  });

  it("a condition that lasted a week is one row, and every alert row has somewhere to go", async () => {
    for (let d = 0; d < 7; d++) await alert("mass_delinquency", `Several borrowers are late (${d})`, "Look at your notes.");
    await alert("lead_aging_41", "A lead is waiting", "No reply for 3 days.");
    const items = await queue();
    const late = items.filter((i) => i.title.startsWith("Several borrowers"));
    expect(late.map((i) => i.title)).toEqual(["Several borrowers are late (6)"]);
    expect(late[0].actionUrl).toBe("/money");
    expect(items.find((i) => i.title === "A lead is waiting")!.actionUrl).toBe("/pipeline#leads");
  });
});
