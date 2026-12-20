/**
 * Bar (b), "Code evidence at DECIDED (gradeable)", for the six parked
 * verticals whose (b) item the ledger still lists as owed: multifamily,
 * commercial, short_term_rental, mobile_home, creative_finance and
 * agent_investor.
 *
 * The bar's words (docs/company/bar-scorecard-2026-12-07.md): a production
 * surface, reachable from a customer surface, records a gradeable
 * decision_snapshot citing a scenario from an engine that declares the
 * vertical, with no reliance on FD1_CORE_ON_SURFACED_EVIDENCE.
 *
 * tests/unit/verticalReadiness.test.ts already measures every vertical and
 * pins creative_finance and agent_investor by name (their `underwritten`
 * rung pin). The other four reach `decided` and gradeable today, but nothing
 * pins either fact for them by name: a change that dropped multifamily's
 * review date, or unhooked its desk page, would move the vertical to
 * ungradeable or `underwritten` without a red test that names multifamily.
 *
 * This file pins, for each of the six, by name and through the same
 * measurement verticalReadiness uses (tests/support/verticalEvidence.ts):
 *   1. the vertical measures `decided`;
 *   2. it is credited through ITS OWN desk route file, by the engine rule
 *      (engineDecidedBy), never by the legacy owner map;
 *   3. the desk route is reachable: a client page calls its endpoint;
 *   4. the vertical is gradeable, and no route of it is ungradeable;
 *   5. the desk cites an engine that declares the vertical, under the
 *      vertical's own pack.
 *
 * It reads source and measures; it changes nothing and claims no ledger
 * status. The desk grades.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { BUSINESS_TYPES, type BusinessTypeId } from "../../shared/business-types";
import { readinessOf } from "../../shared/business-types/readiness";
import { engineVerticals, measureVerticalEvidence } from "../support/verticalEvidence";

// The measurement walks the source tree; its budget is declared, not inherited.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

type Desk = {
  route: string;
  endpoint: string;
  page: string;
  engine: string;
};

const DESKS: Record<string, Desk> = {
  multifamily: {
    route: "server/routes-multifamily-underwriting.ts",
    endpoint: "/api/multifamily/underwrite",
    page: "client/src/pages/multifamily/underwrite.tsx",
    engine: "multifamily_noi",
  },
  commercial: {
    route: "server/routes-commercial-underwriting.ts",
    endpoint: "/api/commercial/underwrite",
    page: "client/src/pages/commercial/underwrite.tsx",
    engine: "commercial_underwrite",
  },
  short_term_rental: {
    route: "server/routes-str-underwriting.ts",
    endpoint: "/api/short-term-rental/underwrite",
    page: "client/src/pages/rentals/underwrite-str.tsx",
    engine: "str_acquisition",
  },
  mobile_home: {
    route: "server/routes-mobile-home-underwriting.ts",
    endpoint: "/api/mobile-home/underwrite",
    page: "client/src/pages/mobile-home/underwrite.tsx",
    engine: "mobile_home_acquisition",
  },
  creative_finance: {
    route: "server/routes-creative-finance-decision.ts",
    endpoint: "/api/creative-finance/decide",
    page: "client/src/pages/creative-finance/terms.tsx",
    engine: "creative_finance_terms",
  },
  agent_investor: {
    route: "server/routes-agent-own-book-decision.ts",
    endpoint: "/api/agent-investor/own-book/decide",
    page: "client/src/pages/agent-investor/own-book.tsx",
    engine: "agent_own_book_valuation",
  },
};

const measured = measureVerticalEvidence();
const engines = engineVerticals();

describe("the measurement is real (vacuity guards, first)", () => {
  it("parsed a real population of route files and credited real decisions", () => {
    expect(measured.routeFilesRead).toBeGreaterThan(100);
    expect(measured.gradeableBusinessTypes.size).toBeGreaterThan(5);
    expect(measured.decidedBy.size).toBeGreaterThan(5);
  });

  it("every desk named here exists, and so does its page", () => {
    for (const [id, d] of Object.entries(DESKS)) {
      expect(fs.existsSync(path.join(ROOT, d.route)), `${id}: ${d.route}`).toBe(true);
      expect(fs.existsSync(path.join(ROOT, d.page)), `${id}: ${d.page}`).toBe(true);
      expect(BUSINESS_TYPES[id as BusinessTypeId], `${id} is a registered vertical`).toBeDefined();
    }
  });
});

describe.each(Object.entries(DESKS))("%s (b): code evidence at DECIDED (gradeable)", (id, desk) => {
  const vertical = id as BusinessTypeId;

  it("measures `decided`", () => {
    expect(readinessOf(BUSINESS_TYPES[vertical], measured)).toBe("decided");
  });

  it("is credited through its own desk route, by the engine rule", () => {
    expect(measured.decidedBy.get(vertical) ?? []).toContain(desk.route);
    expect(measured.engineDecidedBy.get(vertical) ?? []).toContain(desk.route);
  });

  it("the desk is reachable: its page calls the desk's endpoint", () => {
    const page = read(desk.page);
    expect(page).toContain(`decideEndpoint="${desk.endpoint}"`);
  });

  it("is gradeable, and none of its deciding routes is ungradeable", () => {
    expect(measured.gradeableBusinessTypes.has(vertical)).toBe(true);
    expect(measured.ungradeable.get(vertical) ?? []).toEqual([]);
  });

  it("the desk cites an engine that declares the vertical, under the vertical's own pack", () => {
    const src = read(desk.route);
    expect(src).toContain(`engineId: "${desk.engine}"`);
    expect(src).toContain(`strategyPackId: "${vertical}"`);
    const engine = engines.get(desk.engine);
    expect(engine, `${desk.engine} is a registered engine`).toBeDefined();
    expect(engine?.verticals ?? []).toContain(vertical);
    // An engine that predicts profit or total cost is what makes a recorded
    // decision gradeable against its outcome later.
    expect(engine?.gradeable).toBe(true);
  });
});
