// @vitest-environment jsdom
/**
 * G2-2, the surfaces: an unreviewed `unrestricted` state rule must not READ as
 * a silent pass anywhere an operator looks — the assignment panel's banner and
 * the rules directory. Both consume the one shared rule
 * (shared/wholesalerRuleReview.ts); this renders them.
 *
 * FALSIFYING on pre-ruling main: the panel showed no banner for an
 * `unrestricted` row (its condition read only the restriction flags), and the
 * directory painted every `unrestricted` row with the green "Unrestricted"
 * shield whether or not counsel had reviewed it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("../../client/src/components/page-shell", () => ({
  PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children),
}));
vi.mock("../../client/src/hooks/use-document-title", () => ({ useDocumentTitle: () => undefined }));

import { AssignmentStateRuleBanner } from "../../client/src/components/deals/AssignmentPanel";
import WholesalerStateRulesPage from "../../client/src/pages/wholesaler-state-rules";
import { isUnreviewedUnrestricted, silentlyPermitsAssignment } from "../../shared/wholesalerRuleReview";

const REVIEWED = "2026-12-01T00:00:00.000Z";
const base = { licenseRequired: false, advertisingRestricted: false, recommendation: "unrestricted", citation: null as string | null };
const rule = (state: string, over: Record<string, unknown> = {}) => ({
  state,
  status: "unrestricted",
  ...base,
  summary: `${state} permits assignment-for-fee.`,
  detail: null,
  attorneyReviewedAt: null as string | null,
  attorneyReviewedBy: null,
  updatedAt: REVIEWED,
  ...over,
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const banner = () => container.querySelector('[data-testid="assignment-state-rule-banner"]');

describe("the shared rule", () => {
  it("only a reviewed `unrestricted` row is silent", () => {
    expect(silentlyPermitsAssignment({ status: "unrestricted", attorneyReviewedAt: REVIEWED })).toBe(true);
    for (const attorneyReviewedAt of [null, undefined, ""]) {
      expect(silentlyPermitsAssignment({ status: "unrestricted", attorneyReviewedAt })).toBe(false);
      expect(isUnreviewedUnrestricted({ status: "unrestricted", attorneyReviewedAt })).toBe(true);
    }
    for (const status of ["license_required", "advertising_restricted", "pending_legislation"]) {
      expect(silentlyPermitsAssignment({ status, attorneyReviewedAt: REVIEWED }), status).toBe(false);
    }
  });
});

describe("the assignment panel banner", () => {
  async function mount(r: ReturnType<typeof rule>) {
    await act(async () => {
      root.render(React.createElement(AssignmentStateRuleBanner, { stateRule: r }));
    });
  }

  it("an unreviewed `unrestricted` state shows the banner, says counsel has not reviewed it, and puts the duties on the operator", async () => {
    await mount(rule("AZ"));
    expect(banner()).not.toBeNull();
    expect(banner()!.textContent).toContain("AZ rules not yet reviewed by counsel");
    expect(banner()!.textContent).toContain("duties are yours");
    expect(banner()!.textContent).toContain("AZ permits assignment-for-fee.");
  });

  it("a counsel-reviewed `unrestricted` state is silent", async () => {
    await mount(rule("AZ", { attorneyReviewedAt: REVIEWED }));
    expect(banner()).toBeNull();
  });

  it("a restricted state still shows its own summary", async () => {
    await mount(rule("TX", { status: "advertising_restricted", advertisingRestricted: true, recommendation: "consult_counsel", summary: "Disclose equitable interest." }));
    expect(banner()!.textContent).toContain("TX assignment rules apply");
    expect(banner()!.textContent).toContain("Disclose equitable interest.");
  });
});

describe("the rules directory", () => {
  async function renderIndex(rules: Array<ReturnType<typeof rule>>) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({ rules, totalStates: rules.length, reviewedCount: rules.filter((r) => r.attorneyReviewedAt).length, restrictedCount: 0 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      root.render(React.createElement(QueryClientProvider, { client }, React.createElement(WholesalerStateRulesPage)));
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
  }
  const card = (state: string) => container.querySelector(`a[href="/wholesaler-state-rules/${state}"]`);

  it("an unreviewed `unrestricted` row is labelled for acknowledgement; a reviewed one reads Unrestricted", async () => {
    await renderIndex([rule("AZ"), rule("GA", { attorneyReviewedAt: REVIEWED })]);
    expect(card("AZ"), "AZ card rendered").not.toBeNull();
    expect(card("AZ")!.getAttribute("aria-label")).toBe("AZ — Not yet reviewed: acknowledge before use");
    expect(card("AZ")!.textContent).not.toContain("Unrestricted");
    expect(card("GA")!.getAttribute("aria-label")).toBe("GA — Unrestricted");
  });
});
