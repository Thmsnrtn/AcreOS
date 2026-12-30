/**
 * DEFECT-0265 — the LIVE processor's answer to "is this card Checkout still
 * payable?". `achAutopayMoneyPath.test.ts` drives the engine with a fake
 * processor; this pins what `stripeAchProcessor.getCardCheckoutState` asks
 * Stripe: the org's CURRENT connected account first (where the card page
 * runs), the mandate's account second, and never RangeMeridian's own account.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const h = vi.hoisted(() => ({
  currentAccount: "acct_current" as string | null,
  sessions: new Map<string, string>(),
  retrieves: [] as Array<{ id: string; options: unknown }>,
}));

vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: async () => ({
    checkout: {
      sessions: {
        retrieve: async (id: string, _p: unknown, options: { stripeAccount?: string }) => {
          h.retrieves.push({ id, options });
          const status = options?.stripeAccount ? h.sessions.get(`${options.stripeAccount}/${id}`) : undefined;
          if (!status) throw Object.assign(new Error("No such checkout.session"), { code: "resource_missing", statusCode: 404 });
          return { id, status };
        },
      },
    },
  }),
}));

vi.mock("../../server/services/customerMoneyRouting", async (orig) => {
  const real = await orig<typeof import("../../server/services/customerMoneyRouting")>();
  return {
    ...real,
    defaultCustomerMoneyRoutingDeps: {
      ...real.defaultCustomerMoneyRoutingDeps,
      getConnectedAccountId: async () => h.currentAccount,
    },
  };
});

import { stripeAchProcessor } from "../../server/services/achAutopay";

beforeEach(() => {
  h.currentAccount = "acct_current";
  h.sessions = new Map();
  h.retrieves = [];
});

const ask = (sessionId = "cs_1") =>
  stripeAchProcessor.getCardCheckoutState({ organizationId: 7, mandateAccountId: "acct_mandate", sessionId });

describe("stripeAchProcessor.getCardCheckoutState", () => {
  it("asks the org's CURRENT connected account first — where the card page runs", async () => {
    h.sessions.set("acct_current/cs_1", "open");
    expect(await ask()).toBe("open");
    expect(h.retrieves).toEqual([{ id: "cs_1", options: { stripeAccount: "acct_current" } }]);
  });

  it("falls back to the mandate's account (the lender reconnected since the card page opened)", async () => {
    h.sessions.set("acct_mandate/cs_1", "complete");
    expect(await ask()).toBe("complete");
    expect(h.retrieves.map((r) => r.options)).toEqual([{ stripeAccount: "acct_current" }, { stripeAccount: "acct_mandate" }]);
  });

  it("with no current account, asks the mandate's — never an unscoped (RangeMeridian-account) retrieve", async () => {
    h.currentAccount = null;
    h.sessions.set("acct_mandate/cs_1", "expired");
    expect(await ask()).toBe("expired");
    for (const r of h.retrieves) expect(r.options).toEqual({ stripeAccount: expect.stringMatching(/^acct_/) });
  });

  it("absent on every account it could be on reads absent", async () => {
    expect(await ask("cs_gone")).toBe("absent");
  });
});
