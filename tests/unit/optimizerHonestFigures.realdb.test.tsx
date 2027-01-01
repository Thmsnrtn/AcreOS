// @vitest-environment jsdom
/**
 * Finance > Optimizer, from the owned property's row to the words on screen
 * (2026-12-30).
 *
 * Growth was typed as 5 (a percent) and applied as 5 (a fraction), so one
 * $50,000 parcel was shown at about $388 million after five years. The unit
 * test fed the simulation fractions and stayed green. Here the row is inserted,
 * the real routes run, and the real page draws their own answers, so no test
 * chooses the unit. SYNTHETIC data only.
 */
import express from "express";
import request from "supertest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("optimizerHonestFigures.realdb.test.tsx");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `ohf${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const BASE = "/api/portfolio-optimizer";

describe.runIf(realDbAvailable)("the Optimizer states only what it can back up — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  const orgs: number[] = [];
  let root: Root | null = null;
  let host: HTMLElement | null = null;
  const clear = () => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; };

  async function newOrg() {
    const slug = `${tag}-${orgs.length}`;
    const [org] = await db.insert(s.organizations).values({ name: slug, slug, ownerId: slug } as never).returning();
    orgs.push(org.id);
    return org.id as number;
  }
  const own = (orgId: number, over: Record<string, unknown> = {}) => db.insert(s.properties).values({
    organizationId: orgId, apn: `${tag}-${Math.random()}`, county: "Navajo", state: "AZ", sizeAcres: "10", status: "owned", ...over,
  } as never);
  const simulate = (orgId: number, yearsForward = 5) =>
    request(app).post(`${BASE}/simulate`).set("x-org", String(orgId)).send({ yearsForward, numSimulations: 10000 });

  const $ = (id: string) => host!.querySelector(`[data-testid="${id}"]`);
  const text = () => host!.textContent ?? "";
  const settle = (check: () => void) => vi.waitFor(async () => {
    await act(async () => { await new Promise((done) => setTimeout(done, 15)); });
    check();
  }, { timeout: 20_000 });
  const tab = async (name: string) => {
    const t = [...host!.querySelectorAll('[role="tab"]')].find((e) => e.textContent === name)!;
    await act(async () => { t.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  };
  /** The page's own requests, answered by the real routes for this account. */
  async function show(orgId: number) {
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      if (!String(url).startsWith(BASE)) return new Response("{}", { status: 200 });
      const call = init?.method === "POST" ? request(app).post(url).send(JSON.parse(String(init.body))) : request(app).get(url);
      const res = await call.set("x-org", String(orgId));
      return new Response(JSON.stringify(res.body), { status: res.status });
    });
    const { default: Page } = await import("../../client/src/pages/portfolio-optimizer");
    host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    act(() => root!.render(React.createElement(QueryClientProvider, { client }, React.createElement(Page))));
    await settle(() => {
      expect(text()).toContain("Properties you own");
      expect(host!.querySelector('[aria-busy="true"]')).toBeNull();
    });
  }

  beforeAll(async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { organization: { id: number } }).organization = { id: Number(req.headers["x-org"]) };
      next();
    });
    app.use(BASE, (await import("../../server/routes-portfolio-optimizer")).default);
  });
  afterEach(clear);
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (!db) return;
    await deleteOrgRows(db, orgs).catch(() => undefined);
    await (await import("../../server/db")).pool.end();
  });

  it("a $50,000 parcel is shown near $63,000 after five years at 5%, not $388 million", async () => {
    const orgId = await newOrg();
    await own(orgId, { marketValue: "50000" });
    await show(orgId);
    expect(text()).toContain("No simulation yet");
    await act(async () => { (host!.querySelector('[data-testid="optimizer-empty-simulate"]') as HTMLElement).click(); });
    await settle(() => expect($("text-simulation-assumptions")).not.toBeNull());

    const middle = text().match(/Middle \(half end below, half above\)\$(\d+)K([+-][\d.]+)% over 5 years/);
    expect(middle, text().slice(0, 1500)).not.toBeNull();
    // 1.05^5 is +27.6%; the yearly swing takes about a point and a half off.
    expect(Number(middle![1])).toBeGreaterThanOrEqual(61);
    expect(Number(middle![1])).toBeLessThanOrEqual(65);
    expect(Number(middle![2])).toBeGreaterThan(22);
    expect(Number(middle![2])).toBeLessThan(30);
    expect($("text-simulation-assumptions")!.textContent).toContain(
      "Starting from $50K, every property is assumed to gain about 5% a year, and about two years in three are assumed to come within 7.5 points of that.",
    );
  });

  it("a run saved the old way is kept, not shown, and the page says to run it again", async () => {
    const orgId = await newOrg();
    await own(orgId, { marketValue: "50000" });
    const wrong = { pessimistic: { value: 3e8, roi: 6e5 }, base: { value: 388_000_000, roi: 777_000 }, optimistic: { value: 4e8, roi: 8e5 } };
    await db.insert(s.portfolioSimulations).values({
      organizationId: orgId, name: "Monte Carlo 2026-12-01", timeHorizonMonths: 60, iterations: 10000, status: "completed",
      assumptions: { marketVolatility: 0.075 },
      results: {
        portfolioValue: { p10: 3e8, p50: 388_000_000, p90: 4e8 }, totalReturn: { p10: 6e5, p50: 777_000, p90: 8e5 },
        cashFlow: { p10: 0, p50: 0, p90: 0 }, riskOfLoss: 0, scenarios: wrong,
        timeline: [{ year: 0, values: { p10: 5e4, p25: 5e4, p50: 5e4, p75: 5e4, p90: 5e4 } }],
      },
    });
    await show(orgId);
    expect(text()).not.toMatch(/388|777/);
    expect(text()).toContain("Run it again to see the right figures");
    clear();

    await simulate(orgId).expect(200);
    await show(orgId);
    expect(text()).toContain("over 5 years");
    expect(text()).not.toMatch(/388|777/);
    expect(await db.select().from(s.portfolioSimulations).where(eq(s.portfolioSimulations.organizationId, orgId))).toHaveLength(2);
  });

  it("a property with no value is said to be left out, with the count, and never counted at $0", async () => {
    const orgId = await newOrg();
    await own(orgId, { marketValue: "50000", address: "1 Valued Rd" });
    await own(orgId, { purchasePrice: "30000", address: "2 Bought Rd" });
    await own(orgId, { address: "3 Blank Rd", state: "NM", county: "Luna" });
    await own(orgId, { marketValue: "0", purchasePrice: "0", address: "4 Zero Rd" });
    await own(orgId, { marketValue: "999999", status: "prospect" });
    await show(orgId);
    expect(text()).toContain("Portfolio value$80KFrom 2 properties with a value");
    expect($("text-left-out")!.textContent).toBe(
      "2 properties have no market value or purchase price, so they are left out of the values, charts and simulation below.",
    );
    expect($("text-at-purchase-price")!.textContent).toBe(
      "1 property is counted at the purchase price, because no market value is recorded.",
    );
    await tab("By Property");
    const rows = [...host!.querySelectorAll('[data-testid="list-by-property"] > li')].map((r) => r.textContent);
    expect(rows).toHaveLength(4);
    expect(rows).toEqual(expect.arrayContaining([
      "1 Valued RdNavajo, AZ$50K62.5% of total",
      "2 Bought RdNavajo, AZ$30K37.5% of total · purchase price",
      "3 Blank RdLuna, NMNo value recorded",
      "4 Zero RdNavajo, AZNo value recorded",
    ]));
    await tab("Diversification");
    await settle(() => expect($("text-not-scored")).not.toBeNull());
    expect($("text-not-scored")!.textContent).toBe("Zoning isn't recorded on every property, so the score leaves it out.");
    expect(text()).toContain("100% of the value is in AZ");
    const sim = await simulate(orgId).expect(200);
    expect(sim.body.monteCarlo.timeline[0].values.p50).toBe(80000);
  });

  it("with no value anywhere it says so: no $0, no score, no simulation", async () => {
    const orgId = await newOrg();
    await own(orgId);
    await show(orgId);
    expect(text()).toContain("Portfolio value—No property you own has a value yet");
    expect($("text-left-out")!.textContent).toContain("1 property has no market value or purchase price, so it is left out");
    expect($("optimizer-sims-no-values")).not.toBeNull();
    expect(text()).not.toContain("Run simulation");
    await tab("Diversification");
    await settle(() => expect($("optimizer-diversification-empty")).not.toBeNull());
    await tab("Stress Test");
    expect($("stress-test-empty")).not.toBeNull();
    expect(text()).not.toMatch(/\$0/);
    await simulate(orgId).expect(400);
  });

  it("advice saved earlier with made-up figures is never served or shown, and is not deleted", async () => {
    const orgId = await newOrg();
    await own(orgId, { marketValue: "150000", sizeAcres: "80" });
    const invented = "Large parcel (80 acres) with low cash flow yield (0.0%). Consider development or rezoning.";
    await db.insert(s.optimizationRecommendations).values({
      organizationId: orgId, recommendationType: "develop", title: "Develop recommendation", description: invented, reasoning: invented,
      estimatedImpact: { returnIncrease: 75000 }, status: "new",
    });
    await show(orgId);
    expect(text()).not.toMatch(/recommendation|cash flow yield|Export PDF/i);
    expect([...host!.querySelectorAll('[role="tab"]')].map((t) => t.textContent)).toEqual(["Monte Carlo", "Diversification", "Stress Test", "By Property", "Concentration"]);
    await request(app).get(`${BASE}/recommendations`).set("x-org", String(orgId)).expect(404);
    expect(await db.select().from(s.optimizationRecommendations).where(and(eq(s.optimizationRecommendations.organizationId, orgId), eq(s.optimizationRecommendations.status, "new")))).toHaveLength(1);
  });

  it("the property list carries no growth, risk or cash flow nobody recorded", async () => {
    const orgId = await newOrg();
    await own(orgId, { marketValue: "50000" });
    const { body } = await request(app).get(`${BASE}/metrics`).set("x-org", String(orgId)).expect(200);
    expect(Object.keys(body.holdings[0]).sort()).toEqual(["acres", "address", "county", "currentValue", "propertyId", "state", "valueSource", "zoning"]);
    expect(Object.keys(body.metrics).sort()).toEqual(["propertiesAtPurchasePrice", "propertiesWithoutAcres", "propertiesWithoutValue", "totalAcres", "totalProperties", "totalValue"]);
  });
});
