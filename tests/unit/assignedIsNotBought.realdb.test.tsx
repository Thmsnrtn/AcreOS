// @vitest-environment jsdom
/**
 * A contract assigned to a buyer is not a purchase in the two reports that
 * count purchases (2026-12-23): Portfolio P&L and "Your results".
 *
 * Both read every closed acquisition as land bought at the contract price, so
 * a wholesaler who assigned an $80,000 contract saw an $80,000 cost, a loss of
 * the same size, and "1 bought". Real database, real routes, and the P&L page
 * drawn from the route's own answer. SYNTHETIC data only.
 */
import express from "express";
import request from "supertest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("assignedIsNotBought.realdb.test.tsx");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isAuthenticated: (req: Record<string, any>, _res: unknown, next: () => void) => {
    req.user = { id: req.headers["x-test-user"] };
    next();
  },
}));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => React.createElement("main", null, children) }));

const tag = `anb${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("an assigned contract is not a purchase in the reports — real database", () => {
  vi.setConfig({ testTimeout: 90_000, hookTimeout: 90_000 });
  let app: express.Express;
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  const orgs: number[] = [];
  let root: Root | null = null;
  let host: HTMLElement | null = null;
  const clear = () => { if (root) act(() => root!.unmount()); host?.remove(); root = null; host = null; };

  /** A wholesaler of their own for each case. */
  async function newOrg() {
    const user = `${tag}-${orgs.length}`;
    const [org] = await db.insert(s.organizations).values({ name: user, slug: user, ownerId: user } as never).returning();
    await db.insert(s.teamMembers).values({ organizationId: org.id, userId: user, displayName: "Ann Owner", role: "owner" });
    orgs.push(org.id);
    return { orgId: org.id as number, user };
  }
  async function closedDeal(orgId: number, type = "acquisition", closingDate = new Date("2026-12-01T12:00:00Z")) {
    const [p] = await db.insert(s.properties).values({
      organizationId: orgId, apn: `${tag}-${Math.random()}`, county: "Navajo", state: "AZ", sizeAcres: "10", status: "prospect",
    } as never).returning();
    const [d] = await db.insert(s.deals).values({
      organizationId: orgId, propertyId: p.id, type, status: "closed", acceptedAmount: "80000", closingDate,
    } as never).returning();
    return { dealId: d.id as number, propertyId: p.id as number };
  }
  const assign = (orgId: number, dealId: number, status = "signed") => db.insert(s.contractAssignments).values({
    organizationId: orgId, dealId, endBuyerName: "Cash Buyer LLC", assignmentFeeCents: 1_000_000, status,
  } as never);
  async function reports(user: string) {
    const pnl = await request(app).get("/api/portfolio-pnl/2026").set("x-test-user", user).expect(200);
    const outcome = await request(app).get("/api/finance/outcome").set("x-test-user", user).expect(200);
    const r = pnl.body.report;
    return {
      body: pnl.body,
      cost: r.totals.acquisitionCost, fees: r.totals.assignmentFees, net: r.totals.netProfit, assigned: r.dealsAssigned,
      acquired: r.periods.reduce((n: number, p: { dealsAcquired: number }) => n + p.dealsAcquired, 0),
      deals: outcome.body.dealsClosed,
    };
  }

  beforeAll(async () => {
    (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    app = express();
    app.use(express.json());
    app.use("/api/portfolio-pnl", (await import("../../server/routes-portfolio-pnl")).default);
    (await import("../../server/routes-growth")).registerGrowthRoutes(app);
  });
  afterEach(() => { clear(); vi.unstubAllGlobals(); });
  afterAll(async () => {
    await deleteOrgRows(db, orgs).catch(() => undefined);
    await (await import("../../server/db")).pool.end();
  });

  // 2026-12-28: the $10,000 fee is income now. It was in no profit figure.
  it("a signed assignment: no cost, the fee as profit, nothing bought, and one assigned", async () => {
    const { orgId, user } = await newOrg();
    await assign(orgId, (await closedDeal(orgId)).dealId);
    expect(await reports(user)).toMatchObject({
      cost: 0, fees: 10000, net: 10000, assigned: 1, acquired: 0,
      deals: { total: 1, acquisitions: 0, dispositions: 0, assigned: 1 },
    });
  });

  it("beside a real purchase, only the purchase is a cost", async () => {
    const { orgId, user } = await newOrg();
    await assign(orgId, (await closedDeal(orgId)).dealId);
    await closedDeal(orgId);
    expect(await reports(user)).toMatchObject({ cost: 80000, fees: 10000, net: -70000, assigned: 1, acquired: 1, deals: { total: 2, acquisitions: 1, assigned: 1 } });
  });

  it.each(["draft", "sent_for_signature", "cancelled"])("an assignment that is %s did not happen: still a purchase", async (status) => {
    const { orgId, user } = await newOrg();
    await assign(orgId, (await closedDeal(orgId)).dealId, status);
    expect(await reports(user)).toMatchObject({ cost: 80000, fees: 0, assigned: 0, acquired: 1, deals: { acquisitions: 1, assigned: 0 } });
  });

  it("a double close recorded after the assignment took title; one recorded before it did not", async () => {
    const { orgId, user } = await newOrg();
    const after = await closedDeal(orgId);
    const before = await closedDeal(orgId);
    await assign(orgId, after.dealId);
    await assign(orgId, before.dealId);
    const side = (propertyId: number, updatedAt: Date) => db.insert(s.doubleCloseDeals).values({
      organizationId: orgId, propertyId, aSellerName: "Ann", aSidePurchasePriceCents: 8_000_000, status: "a_side_closed", updatedAt,
    } as never);
    await side(after.propertyId, new Date(Date.now() + 60_000));
    await side(before.propertyId, new Date("2020-01-01T00:00:00Z"));
    expect(await reports(user)).toMatchObject({ cost: 80000, fees: 10000, assigned: 1, acquired: 1, deals: { acquisitions: 1, assigned: 1 } });
  });

  it("the profit by business line: an assigned contract's price is not a cost, this month or in all", async () => {
    const { aggregateMultiVerticalPnL } = await import("../../server/services/multiVerticalPnL");
    const land = async (orgId: number) => {
      const pnl = await aggregateMultiVerticalPnL(orgId);
      return pnl.verticals.find((v) => v.vertical === "land");
    };
    const { orgId } = await newOrg();
    // 2026-12-28: the last 30 days go by the closing day, so these close today.
    await assign(orgId, (await closedDeal(orgId, "acquisition", new Date())).dealId);
    expect(await land(orgId)).toMatchObject({ costsCents: 0, netCents: 1_000_000, trailing30Days: { costsCents: 0 } });
    await closedDeal(orgId, "acquisition", new Date());
    expect(await land(orgId)).toMatchObject({ costsCents: 8_000_000, netCents: -7_000_000, trailing30Days: { costsCents: 8_000_000 } });
  });

  it("another account's assignment on the same deal number changes nothing", async () => {
    const mine = await newOrg();
    const other = await newOrg();
    await assign(other.orgId, (await closedDeal(mine.orgId)).dealId);
    expect(await reports(mine.user)).toMatchObject({ cost: 80000, fees: 0, assigned: 0, acquired: 1 });
  });

  it("the P&L page says why the deal is not a cost, and says nothing when there is none", async () => {
    const { orgId, user } = await newOrg();
    await closedDeal(orgId, "disposition");
    const { default: Page } = await import("../../client/src/pages/portfolio-pnl");
    const show = async () => {
      const { body } = await reports(user);
      vi.stubGlobal("fetch", async (url: string) => new Response(JSON.stringify(String(url).endsWith("/periods") ? { years: [2026] } : body), { status: 200 }));
      host = document.body.appendChild(document.createElement("div"));
      root = createRoot(host);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      act(() => root!.render(React.createElement(QueryClientProvider, { client }, React.createElement(Page))));
      await vi.waitFor(async () => {
        await act(async () => { await new Promise((done) => setTimeout(done, 15)); });
        expect(host!.textContent).toContain("Income statement");
      }, { timeout: 10_000 });
    };
    await show();
    expect(host!.textContent).not.toContain("Assignment fees");
    const note = () => host!.querySelector('[data-testid="pnl-assigned-note"]');
    expect(note()).toBeNull();
    clear();
    const assigned = await closedDeal(orgId);
    await assign(orgId, assigned.dealId);
    await show();
    expect(note()?.textContent).toBe(
      "1 closed deal was assigned to a buyer. You did not buy that land, so no purchase cost is counted. The fee in each signed assignment is counted as revenue on the day its deal closed; this page can't tell whether the money has arrived. Fees are not part of cash-on-cash return or IRR.",
    );
    const lines = [...host!.querySelectorAll("dl.space-y-2 > div")].map((row) => row.textContent);
    expect(lines.slice(0, 3)).toEqual(["Sales and interest+$80,000.00", "Assignment fees+$10,000.00", "Total revenue+$90,000.00"]);
    const otherHalf = () => host!.querySelector('[data-testid="pnl-counted-as-fee-note"]')?.textContent;
    expect(otherHalf()).toBeUndefined();
    clear();
    // The sale to that buyer, entered as a deal of its own.
    await db.insert(s.deals).values({
      organizationId: orgId, propertyId: assigned.propertyId, type: "disposition", status: "closed", acceptedAmount: "90000", closingDate: new Date("2026-12-01T12:00:00Z"),
    } as never);
    await show();
    expect(otherHalf()).toBe(
      "1 other closed deal is on land whose contract was assigned. The assignment fee is counted instead of its price, so the same money is not counted twice.",
    );
    expect(host!.textContent).toContain("Total revenue+$90,000.00");
  });
});
