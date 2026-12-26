/**
 * The payment link Pax makes on the customer's own Stripe account. The product
 * name was sent as a JSON string in a form field, which Stripe refuses, so
 * every link failed. Stripe itself is never called here.
 */
import { afterAll, beforeEach, expect, it, vi } from "vitest";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/storage", () => ({
  db: {},
  storage: { getPaxConnector: async () => ({ status: "connected", credentialsEncrypted: "sealed" }) },
}));
vi.mock("../../server/services/fieldEncryption", async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  decryptCredentials: () => JSON.stringify({ secretKey: "stubbed" }),
}));

import type { Organization } from "@shared/schema";
import { createStripePaymentLink } from "../../server/services/connectors/executor";

const sent: Array<{ url: string; body: string }> = [];
beforeEach(() => {
  sent.length = 0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    sent.push({ url, body: String(init.body) });
    return Response.json(url.endsWith("/prices") ? { id: "price_1" } : { id: "plink_1", url: "https://buy.example/1" });
  });
});
afterAll(() => vi.unstubAllGlobals());

it("names the product with a bracketed key and charges the exact cents", async () => {
  const result = await createStripePaymentLink({ id: 7 } as Organization, { amount: 1250.1, description: "Option fee & survey" });
  expect(result).toMatchObject({ success: true, data: { url: "https://buy.example/1" } });
  expect(sent.map((s) => s.url)).toEqual(["https://api.stripe.com/v1/prices", "https://api.stripe.com/v1/payment_links"]);
  expect(Object.fromEntries(new URLSearchParams(sent[0].body))).toEqual({
    unit_amount: "125010",
    currency: "usd",
    "product_data[name]": "Option fee & survey",
  });
  expect(Object.fromEntries(new URLSearchParams(sent[1].body))).toEqual({
    "line_items[0][price]": "price_1",
    "line_items[0][quantity]": "1",
  });
});
