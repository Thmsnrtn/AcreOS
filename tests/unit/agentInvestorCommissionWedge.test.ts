/**
 * agent_investor commission wedge (Wave 2 pass C) → CORE (Wave 5).
 *
 * Pins the wedge that promoted agent_investor roadmap → beta, now kept current
 * through the Wave 5 beta → core flip:
 *
 *   1. The commission surface is reachable BEHIND the Finance door — a child
 *      of the money module + a /finance/commissions route — and is NOT a new
 *      top-level nav entry (the five customer doors are unchanged: "No new
 *      top-level nav entries EVER").
 *   2. It is NOT persona-gated (REWRITTEN 2026-11-25, agent_investor work
 *      item 1 — tailor, never wall: the page-level NotFound gate and the
 *      overflow child's businessTypeOnly gate were removed; the surface was
 *      the product's only page-level hard gate). Every org reaches it and
 *      gets honest empty states when unconfigured, never a fabricated
 *      commission number.
 *   3. The deal-close seam auto-records the closing agent's commission with the
 *      CORRECT recordDealCommission argument order (guards the swapped-arg bug),
 *      only when an explicit config exists (never fabricate).
 *   4. The duplicate standalone /api/commissions router is gone — one source of
 *      truth.
 *   5. The page claims only what a customer can reach. (Rewritten W2-AGENT,
 *      2026-11-06: it used to pin copy calling client-vs-own-book, split
 *      economics, a GCI forecast and a dual-agency tracker live while none had
 *      a client caller. CMA and the record-only agency disclosure record are
 *      reachable; the rest is named as not set up yet. The rendered, caller-
 *      backed proof is agentInvestorCommissionScope.test.tsx.)
 *
 * Source-shape assertions (node env, no DOM) — same pattern as
 * tailVerticalGates.test.ts.
 */
import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { getBusinessType } from "../../shared/business-types";
import { stripComments } from "../helpers/stripComments";

const ROOT = path.resolve(__dirname, "../..");
const SERVER = path.join(ROOT, "server");

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), "utf-8");
}

describe("agent_investor is REGISTRY-ONLY (FD1) — built, kept, not in the public promise", () => {
  it("the registry entry is registry_only", () => {
    // REWRITTEN at the Wave 5 core flip (not deleted): the wedge shipped in beta;
    // Wave 5 added the measured commission economics (split/cap/GCI, client-vs-
    // own-book), a record-only dual-agency tracker, AND MLS/CMA — the founder
    // lifted the land-persona ruling so comps route through the ATTOM seam (BYO
    // key, honest-unavailable when unkeyed).
    // REWRITTEN AGAIN at FD1 (2026-11-12, not deleted): the build above stands
    // and existing agent-investor books keep it; the launch promise is 5 core +
    // 0 beta, and agent_investor is one of the ten registry-only types.
    expect(getBusinessType("agent_investor")?.maturity).toBe("registry_only");
  });
});

describe("commission surface lives BEHIND the Finance door (no new nav entry)", () => {
  const sidebar = read("client/src/components/layout-sidebar.tsx");
  const navItems = read("client/src/lib/nav-items.ts");
  const app = read("client/src/App.tsx");

  it("the money (Finance) module carries an UNGATED Commissions child", () => {
    // The commission child must sit inside the money module (the Finance door),
    // between the `id: "money"` header and the next module (`id: "ai-hub"`).
    const moneyIdx = sidebar.indexOf('id: "money"');
    const nextModuleIdx = sidebar.indexOf('id: "ai-hub"', moneyIdx);
    expect(moneyIdx, "money module must exist").toBeGreaterThan(-1);
    expect(nextModuleIdx, "ai-hub module must follow money").toBeGreaterThan(moneyIdx);
    const block = sidebar.slice(moneyIdx, nextModuleIdx);
    // It IS the Finance door.
    expect(block).toMatch(/label:\s*"Finance"/);
    // A child (not a top-level module) with the commission route, carrying
    // NO businessTypeOnly gate (REWRITTEN 2026-11-25, not deleted: the child
    // was persona-gated to agent_investor; tailor-never-wall removed the
    // gate so nav visibility matches the ungated page).
    expect(block).toContain('href: "/finance/commissions"');
    const childLine = block.split("\n").find((l) => l.includes('href: "/finance/commissions"')) ?? "";
    expect(childLine).not.toContain("businessTypeOnly");
  });

  it("the child filter honours NavChild.businessTypeOnly (persona-gated children)", () => {
    // The mechanism survives for the children that still use it (e.g. the
    // rentals underwrite child); the Commissions child simply no longer
    // sets it, and childBusinessTypeAllows returns true for a child with
    // no businessTypeOnly — which is what makes the ungated child visible
    // to every org.
    expect(sidebar).toContain("childBusinessTypeAllows");
    expect(sidebar).toMatch(/if \(!child\.businessTypeOnly \|\| child\.businessTypeOnly\.length === 0\) return true;/);
    // The interface must actually carry the field the gated children set.
    expect(sidebar).toMatch(/interface NavChild[\s\S]*?businessTypeOnly\?:/);
  });

  it("/finance/commissions is NOT a top-level door — the door lists are unchanged", () => {
    // The five customer doors + Inbox/Settings, verbatim. Adding the commission
    // surface must not have touched these (that would be a new nav entry).
    expect(navItems).toMatch(
      /MOBILE_DOORS\s*=\s*\["today",\s*"map",\s*"deals",\s*"money",\s*"ai-hub"\]/,
    );
    expect(navItems).toMatch(
      /DEFAULT_SIDEBAR_ITEMS\s*=\s*\["today",\s*"map",\s*"deals",\s*"money",\s*"ai-hub",\s*"inbox",\s*"settings"\]/,
    );
    // The route is never a top-level NavModule href (only a child href).
    expect(sidebar).not.toMatch(/id:\s*"[^"]*",\s*label:[^\n]*\n\s*icon:[^\n]*\n\s*href:\s*"\/finance\/commissions"/);
  });

  it("App.tsx registers the /finance/commissions route (reachable)", () => {
    expect(app).toContain('<Route path="/finance/commissions">');
    expect(app).toContain("FinanceCommissionsPage");
  });
});

describe("the customer commission page is ungated + stays honest", () => {
  const page = read("client/src/pages/finance-commissions.tsx");
  const commissions = read("client/src/pages/commissions.tsx");

  it("renders for every persona — no businessType gate, no NotFound", () => {
    // REWRITTEN 2026-11-25 (agent_investor work item 1), not deleted: this
    // pinned the page returning NotFound unless businessType was
    // agent_investor — the product's only page-level hard gate. The
    // tailor-never-wall doctrine removes it: the page renders the
    // commission surface for a non-agent org exactly as for an agent org.
    const code = stripComments(page);
    expect(code).not.toMatch(/businessType\s*!==\s*"agent_investor"/);
    expect(code).not.toContain("<NotFound />");
    expect(code).not.toContain("useOrganization");
    expect(code).toContain("CommissionsPage");
    expect(code).toMatch(/return <CommissionsPage intro=\{<CommissionScopeNote \/>\} \/>;/);
  });

  it("claims only what a customer can reach, and says what is not set up yet", () => {
    // REWRITTEN in W2-AGENT (2026-11-06), not deleted. This pinned the claim
    // that own-book tagging, split economics, a GCI forecast and a dual-agency
    // tracker were live; none had a client caller, so the pin certified an
    // overclaim. Its invariant — the page tells the customer exactly what
    // works — now holds against RENDERED output and real callers in
    // agentInvestorCommissionScope.test.tsx. Here: the page renders that note,
    // and none of the old "live now" copy survives outside a comment.
    const code = stripComments(page);
    expect(code).toContain("<CommissionScopeNote />");
    expect(code).toContain('data-testid="commission-scope-live"');
    expect(code).toContain('data-testid="commission-scope-not-yet"');
    expect(code).not.toMatch(/Now also live|Live now/);
    // CMA stays honest about the unkeyed case; the agency record stays record only.
    expect(code).toMatch(/ATTOM/);
    expect(code).toMatch(/unavailable/);
    expect(code).toMatch(/Record only/);
  });

  it("the underlying page renders honest empty/zero states, never an invented number", () => {
    // The commission page must show explicit empty states when nothing is
    // configured rather than a placeholder commission figure.
    expect(commissions).toContain("No commission records for");
    expect(commissions).toContain("No team members found");
    // It accepts the disclosure intro slot the customer surface passes.
    expect(commissions).toMatch(/intro\?:\s*ReactNode/);
    expect(commissions).toContain("{intro}");
  });
});

describe("deal-close auto-record — correct signature + honesty gate", () => {
  // 2026-12-21: the seam moved out of routes-deals.ts so the bulk close shares it.
  const deals = read("server/services/dealCloseCommission.ts");
  const service = read("server/services/commissionService.ts");

  it("the service signature is (orgId, teamMemberId, dealId, salePriceCents)", () => {
    const sig = service.match(
      /export async function recordDealCommission\(\s*organizationId: number,\s*teamMemberId: number,\s*dealId: number,\s*salePriceCents: number/,
    );
    expect(sig, "recordDealCommission signature must be pinned").toBeTruthy();
  });

  it("the close seam calls recordDealCommission with args in the signature order (guards the swapped-arg bug)", () => {
    // organizationId → teamMemberId(deal.assignedTo) → dealId(deal.id) → salePriceCents(cents).
    // The prior bug passed (org.id, dealId, agentId, amount) — assignedTo MUST
    // come before deal.id here or the record is booked against the wrong ids.
    const call = deals.match(
      /recordDealCommission\(\s*organizationId\s*,\s*deal\.assignedTo!?\s*,\s*deal\.id\s*,\s*Math\.round\([^)]*\*\s*100\)/,
    );
    expect(call, "recordDealCommission must be called with (organizationId, deal.assignedTo, deal.id, cents)").toBeTruthy();
  });

  it("records ONLY when an explicit config exists — skips silently otherwise (never fabricate)", () => {
    // The honesty gate: hasCommissionConfig must be checked and short-circuit
    // BEFORE recordDealCommission runs.
    const gateIdx = deals.indexOf("hasCommissionConfig(organizationId)");
    const recordIdx = deals.indexOf("recordDealCommission(organizationId");
    expect(gateIdx, "hasCommissionConfig gate must be present").toBeGreaterThan(-1);
    expect(recordIdx, "recordDealCommission call must be present").toBeGreaterThan(-1);
    expect(gateIdx).toBeLessThan(recordIdx);
    expect(deals).toMatch(/hasCommissionConfig\(organizationId\)\)\)\s*return;/);
    // hasCommissionConfig only returns true for a real saved config row.
    expect(service).toContain("export async function hasCommissionConfig");
    expect(service).toMatch(/provider,\s*"commission_config"/);
  });
});

describe("single source of truth — the duplicate router is gone", () => {
  it("server/routes-commissions.ts no longer exists", () => {
    expect(fs.existsSync(path.join(SERVER, "routes-commissions.ts"))).toBe(false);
  });

  it("routes.ts no longer imports or mounts a second /api/commissions router", () => {
    const routes = read("server/routes.ts");
    expect(routes).not.toMatch(/import\s+commissionsRouter/);
    expect(routes).not.toMatch(/app\.use\(['"]\/api\/commissions['"][^)]*commissionsRouter/);
  });

  it("the surviving commission routes are the admin-scoped ones in routes-organization.ts", () => {
    const org = read("server/routes-organization.ts");
    expect(org).toContain('api.get("/api/commissions/summaries"');
    expect(org).toContain('api.post("/api/commissions/:id/pay"');
    // Config write stays admin-scoped (requireAdminOrAbove) — not widened.
    expect(org).toMatch(/api\.put\("\/api\/commissions\/config",[\s\S]*?requireAdminOrAbove\(\)/);
  });
});
