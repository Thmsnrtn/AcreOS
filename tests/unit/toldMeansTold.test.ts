/**
 * When a customer is told that somebody here knows, somebody has been told.
 *
 * Two sentences said so with nobody behind them (2026-12-29): checkout refused
 * because Stripe Tax is not set up left only a log line, and the message for a
 * missing AI provider raised nothing at all. Checkout now pages the founder;
 * the AI message no longer claims it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { RaiseAlertInput } from "../../server/services/alertSpine";
import { listServerSources, rel, REPO_ROOT } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const h = vi.hoisted(() => ({ code: "", alerts: [] as unknown[], alertFails: false }));
vi.mock("../../server/services/alertSpine", () => ({
  raiseAlert: async (input: unknown) => {
    if (h.alertFails) throw new Error("the alert layer is down");
    h.alerts.push(input);
  },
}));
vi.mock("../../server/stripeClient", () => ({
  getUncachableStripeClient: async () => ({
    checkout: {
      sessions: {
        create: async () => {
          if (h.code) throw Object.assign(new Error("Stripe refused the request."), { code: h.code });
          return { id: "cs_new", created: 2, url: "https://checkout.stripe.test/s" };
        },
        // Nothing else is open for this customer.
        list: async () => ({ data: [], has_more: false }),
      },
    },
  }),
}));

import { StripeService } from "../../server/stripeService";

const svc = new StripeService();
const doors = {
  "a plan": () => svc.createCheckoutSession("cus_1", "price_1", "https://a.test/ok", "https://a.test/no", { organizationId: "7" }),
  "a credit pack": () => svc.createCreditPurchaseCheckout("cus_1", "pack", 2000, "Pack", "https://a.test/ok", "https://a.test/no", { organizationId: "7" }),
};
const settled = () => new Promise((r) => setTimeout(r, 20));

beforeEach(() => {
  h.code = "";
  h.alerts.length = 0;
  h.alertFails = false;
});

describe.each(Object.entries(doors))("checkout for %s", (_name, open) => {
  it("pages the founder when Stripe Tax is not set up, and names the setting to finish", async () => {
    h.code = "stripe_tax_inactive";
    await expect(open()).rejects.toMatchObject({ code: "stripe_tax_inactive" });
    await settled();
    expect(h.alerts).toHaveLength(1);
    const alert = h.alerts[0] as RaiseAlertInput;
    expect(alert).toMatchObject({ severity: "critical", source: "checkout_unavailable", dedupeKey: "stripe_tax_inactive" });
    expect(alert.detail).toContain("Settings > Tax");
  });

  it("pages nobody for any other refusal, or when checkout opens", async () => {
    h.code = "resource_missing";
    await expect(open()).rejects.toMatchObject({ code: "resource_missing" });
    h.code = "";
    await expect(open()).resolves.toMatchObject({ url: "https://checkout.stripe.test/s" });
    await settled();
    expect(h.alerts).toEqual([]);
  });

  it("the customer still gets Stripe's refusal when the alert itself fails", async () => {
    h.code = "stripe_tax_inactive";
    h.alertFails = true;
    await expect(open()).rejects.toMatchObject({ code: "stripe_tax_inactive" });
    await settled();
  });
});

/** A sentence that says our side has been told. */
const CLAIM = /\b(?:team|support|founder|staff|engineers?|we)(?:['’]ve| have| has)? been (?:told|notified|alerted|informed|paged)\b/i;

/** Every such sentence in the app: how many each file has, and what makes them true. */
const CLAIMS: Record<string, { count: number; why: string }> = {
  "server/ai/executive.ts": { count: 1, why: "reportAiCreditRefusal pages the founder (aiCreditRunsOut.realdb.test.ts)" },
  "server/utils/errors.ts": { count: 1, why: "openCheckoutOrTellFounder pages the founder (above)" },
  "server/services/credits.ts": { count: 1, why: "a ledger line written after the failed top-up raises its own alert" },
  "server/services/aiProviderCredit.ts": { count: 1, why: "the alert's own reason, read by the founder" },
  "client/src/components/cancellation-dialog.tsx": { count: 1, why: "writeOffUnpaidBills raises the paid-after-the-plan-ended alert before it can answer that a bill was paid (planEndWriteOff.realdb.test.ts)" },
};

describe("every sentence that says we have been told", () => {
  const clientSources = () => {
    const out: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.tsx?$/.test(e.name)) out.push(p);
      }
    };
    walk(path.join(REPO_ROOT, "client/src"));
    return out;
  };

  it("is one of the listed ones", () => {
    const files = [...listServerSources(), ...clientSources()];
    expect(files.length).toBeGreaterThan(1500);
    const found: Record<string, number> = {};
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      if (!CLAIM.test(text)) continue;
      const visit = (node: ts.Node) => {
        if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node) || ts.isJsxText(node)) && CLAIM.test(node.text)) found[rel(file)] = (found[rel(file)] ?? 0) + 1;
        ts.forEachChild(node, visit);
      };
      visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(CLAIMS).map(([file, { count }]) => [file, count])));
  });
});
