// @vitest-environment jsdom
/**
 * Settings → Billing after a lender disconnected Stripe: the account they had is
 * offered first, with what autopay will do, and a different one second.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

const STATUS = "GET /api/stripe/connect/status";
const FORMER = "GET /api/stripe/connect/former";
const RECONNECT = "POST /api/stripe/connect/reconnect";
const LINK = "POST /api/stripe/connect/link";
const DISCONNECT = "POST /api/stripe/connect/disconnect";
const OFF = { isConnected: false, chargesEnabled: false, payoutsEnabled: false, detailsSubmitted: false };
const ON = { isConnected: true, accountId: "acct_1wxyz", chargesEnabled: true, payoutsEnabled: true, detailsSubmitted: true };
const account = (over: object = {}) => ({
  id: 7, name: "Mesa Land Notes", last4: "wxyz", state: "available", needsInformation: false, autopay: { on: 0, dueNow: 0, staysOff: 0 }, ...over,
});

let answers: Record<string, { status?: number; body: unknown }>;
let sent: Array<{ key: string; body: unknown }>;
let container: HTMLDivElement;
let root: Root;
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const words = () => container.textContent ?? "";
async function flush() {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
}
async function click(id: string) {
  expect(byId(id), id).not.toBeNull();
  await act(async () => byId(id)!.click());
  await flush();
}
async function confirmDisconnect() {
  const confirm = [...document.querySelectorAll<HTMLElement>("button")].find((b) => b.textContent?.trim() === "Disconnect Stripe")!;
  await act(async () => confirm.click());
  await flush();
}
async function render() {
  await act(async () => root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(StripeConnectSettings))));
  await flush();
}

const DEFAULTS = queryClient.getDefaultOptions().queries;
beforeAll(() => {
  queryClient.setDefaultOptions({ queries: { ...DEFAULTS, retryDelay: 0 } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterAll(() => {
  queryClient.setDefaultOptions({ queries: DEFAULTS });
  vi.unstubAllGlobals();
});
beforeEach(() => {
  answers = { [STATUS]: { body: OFF }, [FORMER]: { body: { accounts: [] } } };
  sent = [];
  said.length = 0;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const key = `${(init?.method ?? "GET").toUpperCase()} ${String(input)}`;
    if (init?.method && init.method !== "GET") sent.push({ key, body: JSON.parse(String(init.body ?? "{}")) });
    const { status = 200, body } = answers[key] ?? { body: {} };
    return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  });
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  queryClient.clear();
});

describe("connecting Stripe in Settings", () => {
  it("offers the account they had first, a different one second, and says what autopay will do", async () => {
    answers[FORMER] = { body: { accounts: [account({ autopay: { on: 2, dueNow: 1, staysOff: 1 } })] } };
    await render();
    const buttons = [...container.querySelectorAll("button")].map((b) => b.textContent?.trim());
    expect(buttons).toEqual(["Reconnect Mesa Land Notes (ending in wxyz)", "Connect a different Stripe account"]);
    expect(byId("button-connect-stripe")).toBeNull();
    expect(words()).toContain("Autopay starts again for 2 notes, with the authorization each borrower already gave.");
    expect(words()).toContain("A payment is already due on 1 note and can be taken within the hour. If a borrower paid you another way, record it here before you reconnect.");
    expect(words()).toContain("Autopay stays off for 1 note until the borrower authorizes it again.");
    expect(words()).toContain("any borrower on autopay has to authorize it again");
    expect(sent).toEqual([]);
  });

  it("reconnects by our own record of the account, and then says what is on and what isn't", async () => {
    answers[FORMER] = { body: { accounts: [account({ autopay: { on: 1, dueNow: 0, staysOff: 0 } })] } };
    answers[RECONNECT] = { body: { last4: "wxyz", autopay: { on: 1, dueNow: 0, staysOff: 0 }, needsInformation: false, onboardingUrl: null } };
    await render();
    answers[STATUS] = { body: ON };
    await click("button-reconnect-stripe-7");
    expect(sent).toEqual([{ key: RECONNECT, body: { formerAccount: 7 } }]);
    const notice = byId("notice-stripe-reconnected")!;
    expect(notice.getAttribute("role")).toBe("status");
    expect(notice.textContent).toContain("Your Stripe account ending in wxyz is connected again");
    expect(notice.textContent).toContain("Autopay is on again for 1 note");
    expect(notice.textContent).toContain("Payment links that were turned off stay off");
    expect(byId("text-stripe-status")?.textContent).toBe("Active");
  });

  it("opens Stripe's page when it still needs information, and when that can't open says where to finish", async () => {
    answers[FORMER] = { body: { accounts: [account({ needsInformation: true })] } };
    answers[RECONNECT] = { body: { last4: "wxyz", autopay: { on: 0, dueNow: 0, staysOff: 0 }, needsInformation: true, onboardingUrl: "#stripe-onboarding" } };
    await render();
    expect(words()).toContain("Stripe needs some more information. Its page opens next.");
    // Submitted before, and Stripe wants more: the button to finish must be there.
    answers[STATUS] = { body: { ...ON, requirements: { currentlyDue: ["external_account"], eventuallyDue: [], pastDue: [] } } };
    await click("button-reconnect-stripe-7");
    expect(window.location.hash).toBe("#stripe-onboarding");
    window.location.hash = "";
    expect(byId("notice-stripe-reconnected")?.textContent).toContain("Complete onboarding");
    expect(byId("button-complete-onboarding")).not.toBeNull();
  });

  it("an account that is gone, or connected to someone else, is explained and has no button", async () => {
    answers[FORMER] = { body: { accounts: [account({ state: "gone", name: null }), account({ id: 8, last4: "aaaa", state: "connected_elsewhere", name: null })] } };
    await render();
    expect(byId("former-stripe-7")?.textContent).toMatch(/ending in wxyz\) no longer exists, or no longer lets RangeMeridian use it/);
    expect(byId("former-stripe-8")?.textContent).toMatch(/ending in aaaa\) is connected to another organization/);
    expect([...container.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual(["Connect a different Stripe account"]);
  });

  it("Stripe not answering is said, and they may still try", async () => {
    answers[FORMER] = { body: { accounts: [account({ state: "unknown", name: null })] } };
    answers[RECONNECT] = { status: 503, body: { error: "SERVICE_UNAVAILABLE", message: "We couldn't reach Stripe to check this account, so nothing was changed." } };
    await render();
    expect(words()).toContain("Reconnect your Stripe account (ending in wxyz)");
    expect(words()).toContain("couldn’t reach Stripe to check this account");
    await click("button-reconnect-stripe-7");
    expect(said).toEqual([expect.objectContaining({ title: "Couldn't reconnect Stripe", description: expect.stringContaining("nothing was changed") })]);
    expect(byId("notice-stripe-reconnected")).toBeNull();
  });

  it("asks for a different account only when that is the button pressed", async () => {
    answers[LINK] = { body: { onboardingUrl: "#new" } };
    await render();
    await click("button-connect-stripe");
    answers[FORMER] = { body: { accounts: [account()] } };
    await act(async () => void queryClient.invalidateQueries({ queryKey: ["/api/stripe/connect/former"] }));
    await flush();
    await click("button-connect-different-stripe");
    expect(sent.map((s) => s.body)).toEqual([{}, { differentAccount: true }]);
  });

  it("a page opened before the disconnect: refused, and the account they had appears", async () => {
    answers[LINK] = { status: 409, body: { error: "CONFLICT", message: "You had a Stripe account connected before.", details: { reason: "had_an_account_before" } } };
    await render();
    answers[FORMER] = { body: { accounts: [account()] } };
    await click("button-connect-stripe");
    expect(said[0]?.description).toContain("You had a Stripe account connected before");
    expect(byId("button-reconnect-stripe-7")).not.toBeNull();
  });

  it("when it can't check for an account they had, it says so and offers no new one", async () => {
    answers[FORMER] = { status: 500, body: { message: "boom" } };
    await render();
    expect(byId("error-former-stripe-accounts")).not.toBeNull();
    expect(byId("button-connect-stripe")).toBeNull();
  });

  it("right after a disconnect the account is on offer", async () => {
    answers[STATUS] = { body: ON };
    answers[DISCONNECT] = { body: { success: true, paymentLinksStillOn: 0 } };
    queryClient.setQueryData(["/api/stripe/connect/former"], { accounts: [] }); // read earlier, before there was one
    await render();
    await click("button-disconnect-stripe");
    expect(document.body.textContent).toContain("You can reconnect the same Stripe account later: autopay then starts again");
    answers[STATUS] = { body: OFF };
    answers[FORMER] = { body: { accounts: [account()] } };
    await confirmDisconnect();
    expect(byId("button-reconnect-stripe-7")).not.toBeNull();
  });

  it("refused because another account was connected meanwhile: says so, and shows the connected one", async () => {
    answers[FORMER] = { body: { accounts: [account()] } };
    answers[LINK] = { status: 409, body: { error: "CONFLICT", message: "Another Stripe account was connected here while the new one was being made.", details: { reason: "other_account_connected" } } };
    await render();
    answers[STATUS] = { body: ON };
    await click("button-connect-different-stripe");
    expect(said[0]?.description).toContain("Another Stripe account was connected here");
    expect(byId("text-stripe-status")?.textContent).toBe("Active");
    expect(byId("button-disconnect-stripe")).not.toBeNull();
  });

  it("an account Stripe says is gone is shown as that, and can be disconnected", async () => {
    answers[STATUS] = { body: { ...OFF, accountId: "acct_1wxyz", problem: "gone" } };
    answers[DISCONNECT] = { body: { success: true, paymentLinksStillOn: 0, paymentLinksChecked: false } };
    await render();
    expect(byId("text-stripe-status")?.textContent).toBe("Stripe says this account is gone");
    expect(byId("text-stripe-account-id")?.textContent).toBe("acct_1wxyz");
    expect(byId("notice-stripe-problem")?.textContent).toContain("no longer exists, or no longer lets RangeMeridian use it");
    expect(byId("button-connect-stripe")).toBeNull();
    expect(byId("button-complete-onboarding")).toBeNull();
    await click("button-disconnect-stripe");
    expect(document.body.textContent).toContain("Stripe no longer lets RangeMeridian use this account");
    expect(document.body.textContent).not.toContain("You can reconnect the same Stripe account later");
    answers[STATUS] = { body: OFF };
    answers[FORMER] = { body: { accounts: [account({ state: "gone", name: null })] } };
    await confirmDisconnect();
    expect(sent.map((x) => x.key)).toEqual([DISCONNECT]);
    expect(said[0]?.description).toContain("couldn't check every payment link");
    expect(byId("notice-stripe-problem")).toBeNull();
    expect(byId("button-connect-different-stripe")).not.toBeNull();
  });

  it("Stripe not answering is a temporary problem, not a disconnect", async () => {
    const unknown = { ...OFF, accountId: "acct_1wxyz", problem: "unknown" };
    answers[STATUS] = { body: unknown };
    answers["POST /api/stripe/connect/refresh"] = { body: unknown };
    await render();
    expect(byId("text-stripe-status")?.textContent).toBe("Couldn't check with Stripe");
    expect(byId("notice-stripe-problem")?.textContent).toContain("still connected, but we couldn't reach Stripe");
    expect(words()).not.toContain("Not connected");
    expect(byId("button-connect-stripe")).toBeNull();
    expect(byId("button-disconnect-stripe")).not.toBeNull();
    await click("button-refresh-stripe-status");
    expect(said.map((t) => t.title)).toEqual(["Couldn't reach Stripe"]);
    answers[STATUS] = { body: ON };
    answers["POST /api/stripe/connect/refresh"] = { body: ON };
    await click("button-refresh-stripe-status");
    expect(said[1]?.title).toBe("Status refreshed");
    expect(byId("text-stripe-status")?.textContent).toBe("Active");
    expect(byId("notice-stripe-problem")).toBeNull();
  });
});
