// @vitest-environment jsdom
/**
 * A reseller's customers see the reseller's brand and never ours.
 *
 * Renders the shared components that print a brand name, with the white-label
 * settings the server would return, and reads the page as text. The first case
 * renders the same components with no white-label settings, so the second one
 * cannot pass because nothing named a brand at all.
 *
 * Email has the same rule: tests/unit/sendRailBrandLane.test.ts sends real
 * counterparty mail and reads the message as the recipient gets it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RequiredDisclaimer } from "@/components/required-disclaimer";
import { DisclaimerBanner } from "@/components/disclaimer-banner";
import { NpsDialog } from "@/components/nps-dialog";
import AuthPage from "@/pages/auth-page";

vi.mock("@/lib/clerk-session-detect", () => ({ hasAnyClerkSession: () => true, hasAnyClerkCookie: () => false }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: null, isLoading: false }) }));
vi.mock("@clerk/react", () => ({
  SignIn: () => null,
  SignUp: () => null,
  useClerk: () => ({ signOut: async () => {} }),
  useUser: () => ({ isLoaded: true, isSignedIn: false, user: null }),
}));

const EITHER_NAME = /eighty\s*chains|acre\s*os/i;
const TYPES = ["financial", "legal", "ai", "valuation", "score", "document", "worksheet", "borrower"] as const;

const EVERY_BRANDED_PART = (
  <>
    {TYPES.map((t) => <RequiredDisclaimer key={t} type={t} />)}
    <DisclaimerBanner type="avm" />
    <NpsDialog open trigger="day_30" onClose={() => {}} />
  </>
);

let root: Root | null = null;
let host: HTMLDivElement | null = null;

async function show(config: { tenantId: string; brandName: string; footerText: string } | null, page: React.ReactNode = EVERY_BRANDED_PART) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ config }), { status: 200, headers: { "content-type": "application/json" } })));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(
    <QueryClientProvider client={client}>
      {page}
    </QueryClientProvider>,
  ));
  // The settings arrive over fetch; let the answer reach the page.
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
}

const timesShown = (name: string) => pageText().split(name).length - 1;

/** Everything on the page, dialogs included, with labels a screen reader says. */
const pageText = () =>
  [document.body.textContent ?? "", ...[...document.querySelectorAll("[aria-label],[title],[alt]")].flatMap((e) => ["aria-label", "title", "alt"].map((a) => e.getAttribute(a) ?? ""))].join("\n");

describe("white-label pages", () => {
  beforeEach(() => {
    localStorage.clear();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    // Without a key the sign-in page shows its "unavailable" card instead.
    vi.stubGlobal("__ENV__", { VITE_CLERK_PUBLISHABLE_KEY: "pk_test_example" });
  });
  afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    vi.unstubAllGlobals();
  });

  it("without white-label settings the product's own name is shown", async () => {
    await show(null);
    expect(timesShown("Eighty Chains")).toBeGreaterThanOrEqual(5);
    expect(pageText()).not.toMatch(/acre\s*os/i);
  });

  it("with them, the customer's brand is shown and neither of our names", async () => {
    await show({ tenantId: "t1", brandName: "Big Sky Land Desk", footerText: "Big Sky Land Desk" });
    expect(timesShown("Big Sky Land Desk")).toBeGreaterThanOrEqual(5);
    expect(pageText()).not.toMatch(EITHER_NAME);
  });

  it("the sign-in page draws our logo on our own site, and only the customer's name on theirs", async () => {
    await show(null, <AuthPage />);
    expect(host!.querySelector('[role="img"]'), "the logo disappeared from sign-in").not.toBeNull();
    act(() => root!.unmount());
    host!.remove();

    await show({ tenantId: "t1", brandName: "Big Sky Land Desk", footerText: "Big Sky Land Desk" }, <AuthPage />);
    expect(host!.querySelector('[role="img"]')).toBeNull();
    expect(host!.querySelector("h1")?.textContent).toBe("Sign in to Big Sky Land Desk");
  });
});
