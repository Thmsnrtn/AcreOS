/**
 * Risk-money audit (#1099), two S3 findings on the billing rails:
 *
 *  - M13: `POST /api/outreach/mail/credits/recharge` opened a card checkout
 *    against the org's Stripe customer for ANY member; `/api/credits/purchase`
 *    requires `canManageBilling`. Now both do. The role gate here is the real
 *    one; only the membership lookup is faked.
 *  - M16: when the webhook's claim insert threw, `claimEvent` returned true
 *    and processed the event anyway — no de-duplication for exactly the
 *    deliveries where the database was struggling. A failed claim now refuses,
 *    so the route answers non-2xx and Stripe retries.
 */
import { describe, expect, it, vi, beforeEach } from "vitest";
import express from "express";
import request from "supertest";

const h = vi.hoisted(() => ({ role: "member" as string, checkouts: 0, claimThrows: false, dispatched: 0 }));

vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: unknown, next: () => void) => {
    req.user = { id: "user-1", email: "pat@example.com" };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: unknown, next: () => void) => {
    req.organization = { id: 42, name: "Acme", stripeCustomerId: "cus_1" };
    req.organizationId = 42;
    next();
  },
}));
vi.mock("../../server/storage", () => ({
  storage: {
    getTeamMember: async (orgId: number, userId: string) => ({ id: 1, organizationId: orgId, userId, role: h.role, isActive: true }),
    updateOrganization: async () => undefined,
  },
  db: {
    insert: () => ({
      values: () => ({
        onConflictDoNothing: () => ({
          returning: async () => {
            if (h.claimThrows) throw new Error("connection terminated unexpectedly");
            return [{ id: 1 }];
          },
        }),
      }),
    }),
  },
}));
vi.mock("../../server/stripeService", () => ({
  stripeService: {
    createCustomer: async () => ({ id: "cus_new" }),
    createCreditPurchaseCheckout: async () => {
      h.checkouts++;
      return { url: "https://checkout.stripe.test/session" };
    },
  },
}));

beforeEach(() => {
  h.role = "member";
  h.checkouts = 0;
  h.claimThrows = false;
  h.dispatched = 0;
});

describe("M13: a mail-credit recharge needs the billing permission", () => {
  async function app() {
    const { registerOutreachMailRoutes } = await import("../../server/routes-outreach-mail");
    const a = express();
    a.use(express.json());
    registerOutreachMailRoutes(a);
    return a;
  }

  it("a member is refused and no checkout is opened", async () => {
    const res = await request(await app()).post("/api/outreach/mail/credits/recharge").send({ packCents: 5000 });
    expect(res.status, JSON.stringify(res.body)).toBe(403);
    expect(h.checkouts).toBe(0);
  });

  it("the owner opens the checkout", async () => {
    h.role = "owner";
    const res = await request(await app()).post("/api/outreach/mail/credits/recharge").send({ packCents: 5000 });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(h.checkouts).toBe(1);
  });
});

describe("M16: a webhook event whose claim could not be written is not processed", () => {
  async function handlers() {
    const { WebhookHandlers, StripeWebhookProcessingError } = await import("../../server/webhookHandlers");
    const w = WebhookHandlers as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    vi.spyOn(w, "verifyAndParseEvent").mockResolvedValue({ id: "evt_1", type: "invoice.paid", data: { object: {} } });
    vi.spyOn(w, "dispatchEvent").mockImplementation(async () => {
      h.dispatched++;
    });
    return { WebhookHandlers, StripeWebhookProcessingError };
  }

  it("a failed claim refuses (Stripe retries), and nothing is dispatched", async () => {
    h.claimThrows = true;
    const { WebhookHandlers, StripeWebhookProcessingError } = await handlers();
    await expect(WebhookHandlers.processWebhook(Buffer.from("{}"), "sig")).rejects.toBeInstanceOf(StripeWebhookProcessingError);
    expect(h.dispatched).toBe(0);
  });

  it("a claim that is written dispatches once", async () => {
    const { WebhookHandlers } = await handlers();
    await WebhookHandlers.processWebhook(Buffer.from("{}"), "sig");
    expect(h.dispatched).toBe(1);
  });
});
