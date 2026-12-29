// @vitest-environment jsdom
/**
 * /finance/commissions claims only what an agent_investor customer can reach
 * (W2-AGENT, 2026-11-06).
 *
 * The note on this page used to call net-of-split economics, a pipeline GCI
 * forecast, client-vs-own-book tagging, a dual-agency tracker and automatic
 * commission recording "live now". None had a screen. The note then swung
 * too far the other way and called rates, split, assignment, tagging and
 * forecast "not set up in RangeMeridian yet" — false on the walked build, where all
 * five were exercised through the API and a commission was recorded on close
 * (AI-DEF-2, 2026-12-01). The truth the note now carries: those five ARE set
 * up, through the API only — no screen sets them — while the records they
 * produce (saved rates in the Tier tab, per-agent records, a downloadable
 * statement) are live on this page. And the tier tab listed a built-in
 * 3/4/5/6% ladder as the org's own rates.
 *
 * The page itself is UNGATED (2026-11-25, agent_investor work item 1 —
 * tailor, never wall): it used to return NotFound for every
 * non-agent_investor org. The default-export assertions below pin that the
 * gate is gone and the honest scope note renders for any org.
 *
 * Pinned against RENDERED output:
 *   1. every "works today" item is tied to a real client caller of a real
 *      route, and an item the test cannot tie to one fails;
 *   2. no "works today" item presents an API-only capability as something
 *      the page does, and the API-only paragraph names each of them;
 *   3. those capabilities' server routes exist and they still have no
 *      client caller — the day one is lit up, this fails and says to move
 *      its claim into the live list;
 *   4. the recording claim ("recorded when an assigned client deal closes;
 *      your own investments record none") is pinned to the server close
 *      seam, not to a client caller;
 *   5. the tier tab shows the org's saved rates or says none are saved —
 *      never a rate the org did not set — and its empty state carries the
 *      same API-only truth, never "not available in RangeMeridian yet".
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

const h = vi.hoisted(() => ({
  request: vi.fn(),
  toast: vi.fn(),
  org: null as null | { onboardingData: { businessType: string } },
}));
vi.mock("../../client/src/lib/queryClient", async (importOriginal) => ({
  ...(await importOriginal<any>()),
  apiRequest: h.request,
}));
vi.mock("../../client/src/hooks/use-toast", () => ({ useToast: () => ({ toast: h.toast }) }));
vi.mock("../../client/src/hooks/use-organization", () => ({
  useOrganization: () => ({ data: h.org, isLoading: false }),
}));
// PageShell (rendered by CommissionsPage) calls usePaxRail; no page test in
// this repo mounts the real PaxRailProvider — the established pattern is the
// module-seam mock (tests/unit/embeddedShellKeepsRailOffsets.test.tsx:19,
// the only other test that renders the real PageShell).
vi.mock("@/contexts/pax-rail-context", () => ({ usePaxRail: () => ({ isOpen: false }) }));
// Cure round 2 (2026-11-25): the FULL provider surface of the real PageShell
// tree was enumerated before this cure (build record, CURE ROUND 2 section).
// Two more seams throw without their providers, and both are chrome, not the
// page under test — mocked at the module seam, Sidebar itself NOT mocked:
// (1) PageShell renders the real Sidebar, whose useAuth (layout-sidebar.tsx)
//     calls useClerk via @/hooks/use-auth and throws without ClerkProvider —
//     as do NotificationCenter and DevBanner, which read `user` off the same
//     hook. The mock returns the hook's real return shape in an
//     unauthenticated, loaded, non-founder state: exactly the ordinary
//     customer view this test asserts (isFounder=false keeps founder modules
//     hidden and the founder-sidebar branch off; user=null is the signed-out
//     branch the other consumers take).
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({
    user: null,
    isLoading: false,
    isAuthenticated: false,
    isFounder: false,
    authFailCount: 0,
    logout: async () => {},
  }),
}));
// (2) ThemeSettings — mounted unconditionally in the Sidebar footer — calls
//     useTheme, which throws without a ThemeProvider. It reads only
//     themeConfig.mode + resolvedMode (to pick its icon); the mock returns
//     the full context shape at the provider's own defaults.
vi.mock("@/contexts/theme-context", () => ({
  useTheme: () => ({
    themeConfig: { theme: "fieldstone", mode: "light" },
    setThemeConfig: () => {},
    resolvedMode: "light",
    theme: "light",
    setTheme: () => {},
    toggleTheme: () => {},
  }),
}));
// jsdom has no matchMedia; PageTopbar's useIsMobile effect calls it on mount
// (an effect hazard that only fires once the render itself succeeds). Inert
// stub, same precedent as tests/unit/landingCopyServedRender.test.tsx.
if (typeof window !== "undefined" && !window.matchMedia) {
  window.matchMedia = (query: string) =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider } from "@/components/ui/tooltip";
import FinanceCommissionsPage, { CommissionScopeNote } from "../../client/src/pages/finance-commissions";
import { CommissionTiers, type CommissionConfigResponse } from "../../client/src/pages/commissions";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => stripComments(fs.readFileSync(path.join(ROOT, rel), "utf8"));

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function render(node: React.ReactElement) {
  await act(async () => root.render(node));
}
const byId = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;

/** Elements named `tag` rendered in `rel`, with their `attr` initializer text. */
function jsxUses(rel: string, tag: string, attr: string): string[] {
  const file = path.join(ROOT, rel);
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) && n.tagName.getText(sf) === tag) {
      const a = n.attributes.properties.find(
        (p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === attr,
      );
      out.push(a?.initializer?.getText(sf) ?? "");
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * Each capability the note may claim as working, with the proof that a
 * customer can reach it: the panel calls the route, the server registers it,
 * and the deal detail renders the panel.
 */
const REACHABLE: Array<{ name: string; claim: RegExp; proven: () => void }> = [
  {
    name: "CMA",
    claim: /\bCMA\b/,
    proven: () => {
      expect(read("client/src/components/deals/CmaPanel.tsx")).toContain("`/api/deals/${dealId}/cma`");
      expect(read("server/routes-deals.ts")).toMatch(/api\.get\(\s*"\/api\/deals\/:id\/cma"/);
      expect(jsxUses("client/src/components/deal-detail-content.tsx", "CmaPanel", "dealId")).toEqual(["{deal.id}"]);
    },
  },
  {
    name: "agency disclosure record",
    claim: /agency disclosure record/i,
    proven: () => {
      expect(read("client/src/components/deals/AgencyDisclosurePanel.tsx")).toContain("`/api/deals/${dealId}/dual-agency`");
      expect(read("server/routes-deals.ts")).toMatch(/api\.put\(\s*"\/api\/deals\/:id\/dual-agency"/);
      expect(jsxUses("client/src/components/deal-detail-content.tsx", "AgencyDisclosurePanel", "dealId")).toEqual(["{deal.id}"]);
    },
  },
  {
    name: "commission records and statement",
    claim: /Commission records/,
    proven: () => {
      const page = read("client/src/pages/commissions.tsx");
      // Records + summaries render on this page, the statement downloads
      // from it, and saved rates display in its Tier config tab.
      expect(page).toContain("`/api/commissions/summaries?year=${year}`");
      expect(page).toContain("`/api/commissions/statement/${summary.teamMemberId}?year=${year}`");
      expect(page).toContain('apiRequest("GET", "/api/commissions/config")');
      const org = read("server/routes-organization.ts");
      expect(org).toMatch(/api\.get\(\s*"\/api\/commissions\/summaries"/);
      expect(org).toMatch(/api\.get\(\s*"\/api\/commissions\/statement\/:teamMemberId"/);
      expect(org).toMatch(/api\.get\(\s*"\/api\/commissions\/config"/);
    },
  },
];

/**
 * Capabilities that ARE set up in RangeMeridian but only through the API — no
 * screen sets them (AI-DEF-2, 2026-12-01). Each entry pins: the capability
 * is named in the note's API-only paragraph; the live list does not present
 * its setup/action as something this page does (displaying its results —
 * saved rates, records — is the live item above, and is not a setup claim);
 * its server route exists; and it still has no client caller.
 * `caller: null` marks one with no single client signature to scan for; its
 * copy and server route are still pinned. The assignment caller pattern is
 * the SINGULAR deals-route `/assignment` so the wholesale contract
 * assignment surface (`/assignments`, plural) cannot false-trip it.
 */
const API_ONLY: Array<{
  name: string;
  inNote: RegExp;
  liveClaim: RegExp;
  caller: RegExp | null;
  serverRoute: () => void;
}> = [
  {
    name: "commission rate setup",
    inNote: /commission rates/i,
    liveClaim: /rate setup|set up your rates|enter your rates/i,
    caller: /apiRequest\(\s*"PUT",\s*"\/api\/commissions\/config"/,
    serverRoute: () => {
      expect(read("server/routes-organization.ts")).toMatch(/api\.put\(\s*"\/api\/commissions\/config"/);
    },
  },
  {
    name: "broker split",
    inNote: /broker split/i,
    liveClaim: /split/i,
    caller: /["'`]\/api\/commissions\/split/,
    serverRoute: () => {
      expect(read("server/routes-organization.ts")).toMatch(/api\.put\(\s*"\/api\/commissions\/split\/config"/);
    },
  },
  {
    name: "pipeline forecast",
    inNote: /pipeline forecast/i,
    liveClaim: /forecast|GCI/i,
    caller: /["'`]\/api\/commissions\/forecast/,
    serverRoute: () => {
      expect(read("server/routes-organization.ts")).toMatch(/api\.get\(\s*"\/api\/commissions\/forecast"/);
    },
  },
  {
    name: "own-investment tagging",
    inNote: /own investments/i,
    liveClaim: /tagg|own investment/i,
    caller: /\bdealBook\b/,
    serverRoute: () => {
      const deals = read("server/routes-deals.ts");
      expect(deals).toContain("dealBook");
      expect(deals).toContain('"own_investment"');
    },
  },
  {
    name: "deal-to-agent assignment",
    inNote: /assigning a deal to an agent/i,
    liveClaim: /assign/i,
    caller: /["'`]\/api\/deals\/[^"'`]*\/assignment["'`]/,
    serverRoute: () => {
      expect(read("server/routes-deals.ts")).toMatch(/api\.put\(\s*"\/api\/deals\/:id\/assignment"/);
    },
  },
];

function clientSources(): Array<{ rel: string; src: string }> {
  const out: Array<{ rel: string; src: string }> = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name)) {
        out.push({ rel: path.relative(ROOT, p), src: stripComments(fs.readFileSync(p, "utf8")) });
      }
    }
  };
  walk(path.join(ROOT, "client/src"));
  return out;
}

describe("the commission scope note", () => {
  it("every 'works today' item is a capability with a real caller", async () => {
    await render(<CommissionScopeNote />);
    const items = [...byId("commission-scope-live")!.querySelectorAll("li")].map((li) => li.textContent ?? "");
    expect(items.length).toBeGreaterThan(0);
    for (const item of items) {
      const matches = REACHABLE.filter((c) => c.claim.test(item));
      expect(matches.map((m) => m.name), `no proof of reach for the claim: "${item}"`).toHaveLength(1);
      matches[0].proven();
    }
  });

  it("no 'works today' item presents an API-only capability as page-reachable; the API-only paragraph names each", async () => {
    await render(<CommissionScopeNote />);
    const live = byId("commission-scope-live")!.textContent ?? "";
    const notYet = byId("commission-scope-not-yet")!.textContent ?? "";
    // The paragraph's framing is the API-only truth, never the old lie.
    expect(notYet).toMatch(/No screen for these yet/i);
    expect(notYet).toMatch(/set up through the API/i);
    expect(notYet).not.toMatch(/Not set up in RangeMeridian yet/i);
    for (const c of API_ONLY) {
      expect(live, `"${c.name}" is presented as something this page does`).not.toMatch(c.liveClaim);
      expect(notYet, `"${c.name}" is not named in the API-only paragraph`).toMatch(c.inNote);
    }
  });

  it(
    "those capabilities' server routes exist and they still have no client caller (lighting one up must move its claim)",
    () => {
      const sources = clientSources();
      expect(sources.length).toBeGreaterThan(800);
      // Vacuity: the same scan does find the callers the live claims rely on.
      expect(sources.some((s) => s.src.includes("/api/commissions/summaries"))).toBe(true);
      expect(sources.some((s) => s.src.includes("/dual-agency`"))).toBe(true);
      for (const c of API_ONLY) {
        c.serverRoute();
        if (!c.caller) continue;
        const pattern = c.caller;
        const callers = sources.filter((s) => pattern.test(s.src)).map((s) => s.rel);
        expect(
          callers,
          `"${c.name}" now has a client caller — move it into the live list and update this test ` +
            "(client/src/pages/finance-commissions.tsx)",
        ).toEqual([]);
      }
    },
  );

  it("the recording claim is pinned to the server close seam, not a client caller", async () => {
    await render(<CommissionScopeNote />);
    const notYet = byId("commission-scope-not-yet")!.textContent ?? "";
    expect(notYet).toMatch(/recorded when an assigned client deal closes/i);
    expect(notYet).toMatch(/your own investments record none/i);
    expect(notYet).toMatch(/never estimates one/i);
    expect(notYet).not.toMatch(/records no new commission/i);
    // The seam: the deals close path calls recordDealCommission and skips
    // own-book deals outright.
    // (2026-12-21: one shared function, so the bulk close follows it too.
    // 2026-12-28: called where a close is written, both writers, so Pax,
    // workflows and the title company follow it; the routes no longer call it.
    // dealStageCloseCommission.realdb.test.ts closes a deal every way.)
    const deals = read("server/services/dealCloseCommission.ts");
    expect(read("server/storage/dealRepo.ts").match(/await recordCommissionOnClose\(/g)).toHaveLength(2);
    expect(read("server/routes-deals.ts")).not.toContain("recordCommissionOnClose");
    expect(deals).toContain("recordDealCommission");
    expect(deals).toMatch(/dealBook === "own_investment"\) return;/);
    expect(read("server/services/commissionService.ts")).toContain("recordDealCommission");
  });
});

describe("the tier tab shows only the org's own rates", () => {
  const noop = () => {};

  it("nothing saved: says so, and shows no rate at all", async () => {
    const data: CommissionConfigResponse = { configured: false, config: null };
    await render(<CommissionTiers data={data} isLoading={false} error={null} onRetry={noop} />);
    expect(byId("commission-tiers-unconfigured")).not.toBeNull();
    expect(container.textContent).not.toMatch(/\d\s*%/);
    expect(container.querySelector("table")).toBeNull();
    // The empty state carries the same API-only truth as the scope note
    // (AI-DEF-2): rates ARE set up, through the API — never "not available
    // in RangeMeridian yet".
    expect(container.textContent).toMatch(/set up through the API/i);
    expect(container.textContent).not.toMatch(/not available in RangeMeridian yet/i);
  });

  it("saved rates: lists exactly those tiers", async () => {
    const data: CommissionConfigResponse = {
      configured: true,
      config: { trackingPeriod: "annual", tiers: [{ label: "Base", minDeals: 0, ratePercent: 2.5 }] },
    };
    await render(<CommissionTiers data={data} isLoading={false} error={null} onRetry={noop} />);
    expect(byId("commission-tiers-unconfigured")).toBeNull();
    const rows = [...container.querySelectorAll("tbody tr")].map((tr) => tr.textContent);
    expect(rows).toEqual(["Base0+2.5%"]);
  });
});

describe("the page itself is ungated (agent_investor work item 1, 2026-11-25)", () => {
  const ok = (body: unknown) => ({ ok: true, status: 200, json: async () => body });

  it("a non-agent org renders the page with the honest scope note — not NotFound", async () => {
    // The org is a land_flipper: under the removed gate this render was
    // <NotFound />. Now the real commission surface renders, backed by the
    // org-scoped commission APIs returning an unconfigured org's data.
    h.org = { onboardingData: { businessType: "land_flipper" } };
    h.request.mockImplementation(async (_method: string, url: string) =>
      url.includes("/api/commissions/summaries")
        ? ok([])
        : ok({ configured: false, config: null } satisfies CommissionConfigResponse),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
    });
    // Cure round 3 (2026-11-25): the grep-driven sweep of the FULL mounted
    // tree (build record, CURE ROUND 3 section) found one more throwing
    // dependency the round-2 enumeration missed: PaxNotificationBadge —
    // mounted unconditionally in the Sidebar's expanded desktop header —
    // renders a Radix Tooltip, and Radix's Tooltip Root throws without a
    // TooltipProvider ancestor. Production supplies one at the App root
    // (App.tsx:1702), so the harness wraps the REAL provider here too —
    // no mock, the badge renders for real. The sweep's table proves every
    // other hook/Radix dependency in the tree is provider-present,
    // seam-mocked above, self-contained (Radix Roots: Popover, Dialog,
    // Select, Tabs, ScrollArea), default-valued (SidebarContext, wouter),
    // or in a branch this harness never mounts.
    await render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <FinanceCommissionsPage />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // The honest scope note renders, with its API-only line intact.
    expect(byId("commission-scope-not-yet")).not.toBeNull();
    expect(byId("commission-scope-not-yet")!.textContent).toMatch(/recorded when an assigned client deal closes/i);
    // And the underlying page's honest empty state — never a 404, never a
    // fabricated commission figure.
    expect(container.textContent).toContain("No team members found");
    client.clear();
  });

  it("the page source carries no persona gate (deep-link truth)", () => {
    const page = read("client/src/pages/finance-commissions.tsx");
    expect(page).not.toMatch(/businessType\s*!==\s*"agent_investor"/);
    expect(page).not.toContain("NotFound");
    expect(page).not.toContain("useOrganization");
  });
});

describe("the tier tab — loading and failure states", () => {
  const noop = () => {};

  it("loading is a skeleton and a failure is an error state with retry", async () => {
    await render(<CommissionTiers data={undefined} isLoading error={null} onRetry={noop} />);
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    const retry = vi.fn();
    await render(<CommissionTiers data={undefined} isLoading={false} error={new Error("500: boom")} onRetry={retry} />);
    expect(byId("query-error-state")).not.toBeNull();
    await act(async () => byId("query-error-state-retry-button")!.click());
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
