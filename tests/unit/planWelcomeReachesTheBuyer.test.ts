/**
 * The welcome a customer gets for buying a plan. Drives the real webhook
 * method with a session shaped the way our checkout produces one: opened with
 * an existing Stripe customer, so `customer_email` is null and the address is
 * on `customer_details`. It read the wrong field and was never sent.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ sent: [] as any[], tier: "free" as string, owner: null as string | null, warned: [] as string[], stripeTier: "pro" as string | null }));
vi.mock("../../server/services/emailService", () => ({
  emailService: { sendEmail: async (o: any) => { h.sent.push(o); return { success: true }; } },
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: (m: string) => { h.warned.push(m); }, error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/services/autopilot/delegationRules", () => ({ ownerEmailOf: async () => h.owner }));
vi.mock("../../server/stripeClient", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/stripeClient")>()),
  getUncachableStripeClient: async () => ({
    subscriptions: {
      retrieve: async (id: string) => {
        if (h.stripeTier === null) throw new Error("Stripe is down");
        return { id, items: { data: [{ price: { id: "price_1", product: { metadata: { tier: h.stripeTier } } } }] } };
      },
    },
  }),
}));
vi.mock("../../server/storage", () => ({
  storage: { getOrganization: async (id: number) => ({ id, name: "Mesa Notes", subscriptionTier: h.tier }) },
  db: {},
}));

import { TIER_LIMITS } from "@shared/billing/tier-limits";
import { WebhookHandlers } from "../../server/webhookHandlers";

const session = (over: Record<string, unknown> = {}) =>
  ({
    id: "cs_1",
    customer_email: null,
    customer_details: { email: "buyer@x.test" },
    subscription: "sub_1",
    // What checkout writes when the price itself names no plan, as ours do not.
    metadata: { organizationId: "7", auto_renewal_plan: "Eighty Chains" },
    ...over,
  }) as any;

beforeEach(() => {
  h.sent = [];
  h.warned = [];
  h.tier = "free";
  h.owner = null;
  h.stripeTier = "pro";
});

describe("the plan welcome email", () => {
  it("goes to the address Stripe collected, once per checkout, on the system lane", async () => {
    await WebhookHandlers.sendPlanWelcome(session(), 7);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toMatchObject({
      to: "buyer@x.test",
      purpose: "system",
      organizationId: 7,
      idempotencyKey: "plan-welcome:cs_1",
    });
  });

  it("names the plan bought and its real limits, though the org row still says free", async () => {
    await WebhookHandlers.sendPlanWelcome(session(), 7);
    expect(h.sent[0].subject).toBe("Welcome to Eighty Chains Pro!");
    const leads = TIER_LIMITS.pro.leads;
    expect(h.sent[0].text).toContain(`- Leads: ${leads == null ? "Unlimited" : leads.toLocaleString("en-US")}`);
  });

  it("falls back to the owner's address, and to the org's plan when Stripe cannot be read", async () => {
    h.stripeTier = null;
    h.owner = "owner@x.test";
    h.tier = "starter";
    await WebhookHandlers.sendPlanWelcome(session({ customer_details: null }), 7);
    expect(h.sent[0]).toMatchObject({ to: "owner@x.test", subject: "Welcome to Eighty Chains Starter!" });
  });

  it("never welcomes a paying customer to the free plan: with no plan known it says so in the log", async () => {
    h.stripeTier = null;
    await WebhookHandlers.sendPlanWelcome(session(), 7);
    expect(h.sent).toHaveLength(0);
    expect(h.warned.join()).toMatch(/not known yet/);
  });

  it("is what a completed plan checkout sends", async () => {
    const { readFileSync } = await import("node:fs");
    const { stripComments } = await import("../helpers/stripComments");
    const src = stripComments(readFileSync("server/webhookHandlers.ts", "utf8"));
    const body = src.slice(src.indexOf("static async processSubscriptionCheckoutCompleted"), src.indexOf("static async sendPlanWelcome"));
    expect(body).toContain("await WebhookHandlers.sendPlanWelcome(session, organizationId);");
  });
});
