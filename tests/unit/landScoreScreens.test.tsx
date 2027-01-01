// @vitest-environment jsdom
/**
 * A saved land score, as the Properties card and the score page show it: the
 * figure on the 300–850 scale, its six dimensions, and which parts were
 * measured. The card read a field the row never had, so every scored property
 * showed 300; the page added a flat 3, 8 or 13 points and called it
 * "personalized".
 *
 * 2027-01-01: replaces landCreditBadge.test.ts, which tested copies of the
 * badge's rules written inside the test and never drew the badge.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

vi.mock("@/hooks/use-toast", () => ({ toast: vi.fn(), useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/components/property-combobox", () => ({
  PropertyCombobox: ({ onChange }: { onChange: (id: number) => void }) => <button data-testid="pick" onClick={() => onChange(7)}>pick</button>,
}));

let LandCreditBadge: typeof import("../../client/src/components/land-credit-badge")["LandCreditBadge"];
let LandCreditPage: typeof import("../../client/src/pages/land-credit")["default"];
beforeAll(async () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  ({ LandCreditBadge } = await import("../../client/src/components/land-credit-badge"));
  ({ default: LandCreditPage } = await import("../../client/src/pages/land-credit"));
});

const row = (over: Record<string, unknown> = {}) => ({
  id: 1, propertyId: 7, overallScore: 64, grade: "B", createdAt: "2026-12-30T15:00:00Z",
  scoreBreakdown: {
    factors: { location: { score: 60, weight: 25 }, physical: { score: 58, weight: 20 }, legal: { score: 69, weight: 15 }, financial: { score: 62, weight: 20 }, environmental: { score: 87, weight: 10 }, market: { score: 63, weight: 10 } },
    factorProvenance: {
      location: { growthRate: { status: "assumed", basis: "x" } },
      physical: { soilQuality: { status: "measured", source: "USDA NRCS SDA" }, topography: { status: "assumed", basis: "x" } },
      environmental: { floodRisk: { status: "measured", source: "FEMA NFHL" }, wildfire: { status: "assumed", basis: "x" } },
    },
  },
  ...over,
});

let container: HTMLDivElement;
let root: Root;
let history: unknown[];
beforeEach(() => {
  history = [row()];
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    const body = String(url).includes("/property/") ? { history } : String(url).includes("/portfolio") ? { distribution: { avgScore: 0, gradeDistribution: [], riskDistribution: [] } } : { features: [] };
    return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); document.body.innerHTML = ""; });

const show = (node: React.ReactElement) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() => root.render(<QueryClientProvider client={client}>{node}</QueryClientProvider>));
};
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const until = async (ok: () => unknown) => { for (let i = 0; i < 100 && !ok(); i++) await settle(); };
const $ = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const click = (el: HTMLElement) => act(() => { el.dispatchEvent(new MouseEvent("click", { bubbles: true })); });

describe("the score on a property card", () => {
  it("is the saved score on the 300–850 scale, with its parts one tap away", async () => {
    show(<LandCreditBadge propertyId={7} />);
    await until(() => $("land-credit-badge-7"));
    // 300 + 64% of 550
    expect($("land-credit-badge-7")!.textContent).toBe("652B");
    click($("land-credit-badge-7")!);
    await until(() => $("land-credit-badge-detail"));
    const detail = $("land-credit-badge-detail")!.textContent!;
    expect(detail).toContain("Land Credit Score: 652 (B)");
    expect(detail).toContain("Environmental87");
    expect(detail).toContain("2 of 5 parts measured for this property. The rest are assumed.");
  });

  it("is absent when the property has no score, and never a made-up dimension", async () => {
    history = [];
    show(<LandCreditBadge propertyId={7} />);
    await settle(); await settle();
    expect(container.textContent).toBe("");

    act(() => root.unmount());
    root = createRoot(container);
    // A row that holds no figure is no score, not a 300.
    history = [row({ overallScore: null })];
    show(<LandCreditBadge propertyId={7} />);
    await settle(); await settle();
    expect(container.textContent).toBe("");

    act(() => root.unmount());
    root = createRoot(container);
    history = [row({ scoreBreakdown: null })];
    show(<LandCreditBadge propertyId={7} />);
    await until(() => $("land-credit-badge-7"));
    click($("land-credit-badge-7")!);
    await until(() => $("land-credit-badge-detail"));
    expect($("land-credit-badge-detail")!.textContent).toBe("Land Credit Score: 652 (B)");
  });
});

describe("the score page", () => {
  const open = async () => {
    show(<LandCreditPage />);
    click($("pick")!);
    await until(() => $("land-credit-measured"));
  };

  it("says how much of the score was measured, and adds nothing to it", async () => {
    await open();
    expect($("land-credit-measured")!.textContent).toBe("2 of 5 parts measured for this property. The rest are assumed.");
    expect(container.textContent).toContain("652");
    expect(container.textContent).not.toMatch(/Personalized|Adjusted score|Investor strategy/);
  });

  it("with nothing scored, the portfolio says so instead of an average of 300", async () => {
    show(<LandCreditPage />);
    await settle();
    act(() => { [...document.querySelectorAll('[role="tab"]')].find((t) => t.textContent === "Portfolio overview")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
    await until(() => container.textContent!.includes("No portfolio data yet"));
    expect(container.textContent).toContain("No portfolio data yet");
    expect(container.textContent).not.toContain("Average score");
  });

  it("'Why this score?' names each measured part and its source", async () => {
    await open();
    click([...document.querySelectorAll("button")].find((b) => b.textContent?.includes("Why this score?"))!);
    await until(() => document.querySelector('[role="dialog"]'));
    const said = document.querySelector('[role="dialog"]')!.textContent!;
    expect(said).toContain("Measured: Soil quality (USDA NRCS SDA)");
    expect(said).toContain("Assumed: Topography");
    expect(said).toContain("Measured: Flood risk (FEMA NFHL)");
    expect(said).not.toMatch(/performing well|Improvement needed/);
  });
});
