// @vitest-environment jsdom
/**
 * Settings → Billing, disconnecting Stripe: the lender is told when a payment
 * link they sent a borrower can still be paid, and where to turn it off.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { queryClient } from "../../client/src/lib/queryClient";
import { StripeConnectSettings } from "../../client/src/pages/settings/billing-sections";

const said = vi.hoisted(() => [] as Array<{ title?: string; description?: string }>);
vi.mock("../../client/src/hooks/use-toast", async (orig) => ({
  ...(await orig<typeof import("../../client/src/hooks/use-toast")>()),
  useToast: () => ({ toast: (t: { title?: string; description?: string }) => said.push(t) }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let answer: object;
let container: HTMLDivElement;
let root: Root;
async function flush() {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
beforeEach(() => {
  said.length = 0;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", async (input: string) =>
    new Response(
      JSON.stringify(
        String(input).endsWith("/disconnect")
          ? answer
          : { isConnected: true, accountId: "acct_1", chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true },
      ),
      { status: 200, headers: { "Content-Type": "application/json" } },
    ));
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  queryClient.clear();
});
afterAll(() => vi.unstubAllGlobals());

async function disconnect(body: object): Promise<string> {
  answer = { success: true, ...body };
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(StripeConnectSettings))));
  await flush();
  await act(async () => document.querySelector<HTMLElement>('[data-testid="button-disconnect-stripe"]')!.click());
  await flush();
  const confirm = [...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button, [role="dialog"] button')].find((b) => b.textContent === "Disconnect Stripe");
  await act(async () => confirm!.click());
  await flush();
  expect(said.map((t) => t.title)).toEqual(["Stripe disconnected"]);
  return said[0].description ?? "";
}

describe("what the lender is told after disconnecting", () => {
  it("every link is off: nothing more to do", async () => {
    expect(await disconnect({ paymentLinksStillOn: 0, paymentLinksChecked: true })).toBe("Your Stripe account has been disconnected.");
  });

  it("some are still on: how many, and where to turn them off", async () => {
    const words = await disconnect({ paymentLinksStillOn: 3, paymentLinksChecked: true });
    expect(words).toMatch(/^3 payment links .* can still be paid\. Turn them off under Payment Links in your Stripe account\.$/);
  });

  // 2026-12-31: "couldn't reach Stripe" and "can still be paid" said more than we
  // know. The links also go unchecked when Stripe answered that the account is
  // closed to us, and then some may be off already.
  it("the links couldn't be checked: no count is given as if it were complete", async () => {
    const words = await disconnect({ paymentLinksStillOn: 0, paymentLinksChecked: false });
    expect(words).not.toMatch(/reach Stripe/);
    expect(words).toMatch(/some may still work\. Turn them off under Payment Links in your Stripe account\.$/);
    expect(words).not.toMatch(/\d/);
  });
});
