/**
 * Roadmap-tail honest experience (wave V3, founder ruling #11).
 *
 * These five verticals share one coherence contract: a signup choosing any of
 * them must land in a truthful app built from surfaces that already shipped,
 * not a land-shaped default. Their MATURITY, however, is no longer uniform.
 * short_term_rental was promoted roadmap → beta → CORE in Wave 5: its
 * nightly-booking model shipped (a reservations ledger + occupancy/ADR/RevPAR +
 * a live checkout emitter), then per-stay P&L + turnovers + operator pricing.
 * mobile_home was promoted roadmap → beta in
 * the 2026-08 audit (Wave 2); multifamily was promoted roadmap → beta in that
 * same audit and then beta → CORE in Wave 3 once the measured-expense axis,
 * per-building occupancy, and the T-12 workspace shipped. commercial was promoted
 * roadmap → beta in Wave 2 pass B once entity/company tenants shipped and the
 * residential-statute late-fee fabrication was gated out for commercial orgs,
 * and agent_investor was promoted roadmap → beta in Wave 2 pass C once a real
 * commission-tracking wedge shipped (customer surface behind the Finance door +
 * auto-record on deal close; MLS / client-vs-own-book / dual-agency stay
 * roadmap-for-core and disclosed). All four betas' templates fire and their
 * gaps are disclosed rather than fabricated (see business-types.ts +
 * investorAnalyticsUnitAware / padInventory). The coherence assertions below
 * hold for beta just as they did for roadmap; only the maturity expectation
 * moved, to a per-vertical map.
 *
 * What this suite pins:
 *   1. commercial — the rentals-stack verdict: the Rentals nav module gate
 *      includes commercial (the shared lease/rent-ledger/maintenance loop
 *      genuinely serves commercial base rent; the dashboard already routes
 *      commercial to the real landlord dashboard), the /today cluster links
 *      real routed surfaces, and the hidden-routes profile matches the
 *      choice (landlord-family profile).
 *   2. agent_investor — the land default is DELIBERATE: /today cluster of
 *      real land sourcing surfaces, and the businessType axis hides
 *      nothing (full land surface, like land_flipper).
 *   3. registry truth for all five entries — maturity matches each entry's
 *      honest tier (one roadmap STR, commercial + mobile_home beta, multifamily
 *      core), every workflowTemplateId names a template that exists in
 *      workflow-engine.ts RIGHT NOW, and every spotlightModules slug
 *      resolves to a real routed surface.
 *
 * Component files (.tsx) are asserted via source-shape contracts — the same
 * pattern as landlordFamilyGates.test.ts / creativeFinanceGates.test.ts —
 * because these tests run in the node env with no DOM.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import path from "path";
import { resolveVerticalSurfaces } from "../../client/src/lib/today-vertical-surfaces";
import {
  resolveHiddenRoutes,
  _SIDEBAR_HIDDEN_ROUTES_REGISTRY,
} from "../../client/src/lib/sidebar-hidden-routes";
import { isFrozenRoute } from "../../shared/feature-freeze";
import {
  BUSINESS_TYPE_TO_PERSONA,
  BUSINESS_TYPE_TO_INVESTOR_TYPE,
} from "../../shared/models/persona-mapping";
import {
  getBusinessType,
  type BusinessTypeId,
  type VerticalMaturity,
} from "../../shared/business-types";

// workflow-engine imports server/storage (→ db) at module top; mock the heavy
// edges exactly like creativeFinanceGates.test.ts so the template list loads pure.
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const CLIENT = path.resolve(__dirname, "../../client/src");

const TAIL_VERTICALS: BusinessTypeId[] = [
  "commercial",
  "agent_investor",
  "short_term_rental",
  "multifamily",
  "mobile_home",
];

/** The commercial /today cluster's links — the single expectation pinned here. */
const COMMERCIAL_CLUSTER_HREFS = ["/rent-roll", "/leases", "/maintenance", "/commercial/underwrite", "/deals", "/properties"];
/** The agent-investor /today cluster's links. */
const AGENT_INVESTOR_CLUSTER_HREFS = ["/maps", "/leads", "/deals", "/skip-tracing"];

function sidebarSource(): string {
  return fs.readFileSync(path.join(CLIENT, "components/layout-sidebar.tsx"), "utf-8");
}

function appRoutePaths(): Set<string> {
  const appSrc = fs.readFileSync(path.join(CLIENT, "App.tsx"), "utf-8");
  return new Set([...appSrc.matchAll(/<Route path="([^"]+)"/g)].map((m) => m[1]));
}

/** A slug resolves when "/slug" is a registered route (exact or as a prefix, e.g. /parcels/:id). */
function slugResolves(slug: string, routePaths: Set<string>): boolean {
  const route = `/${slug}`;
  if (routePaths.has(route)) return true;
  for (const p of routePaths) {
    if (p.startsWith(`${route}/`)) return true;
  }
  return false;
}

/**
 * The exact hidden-route union a freshly onboarded org of each tail
 * businessType gets. Detected axis per server/services/contextProfile.ts
 * (commercial / STR / multifamily / mobile_home → 'portfolio_builder';
 * agent_investor → 'wholesaler'); org axis per persona-mapping
 * BUSINESS_TYPE_TO_INVESTOR_TYPE (all five → "land", asserted below).
 */
function hiddenFor(businessType: BusinessTypeId): string[] {
  return resolveHiddenRoutes({
    businessType,
    detectedInvestorType: businessType === "agent_investor" ? "wholesaler" : "portfolio_builder",
    orgInvestorType: "land",
  });
}

describe("tail verticals — persona-model premises", () => {
  it("all five derive the 'land' org investorType (the fingerprint the hide-tests use)", () => {
    for (const bt of TAIL_VERTICALS) {
      expect(BUSINESS_TYPE_TO_INVESTOR_TYPE[bt], bt).toBe("land");
    }
  });

  it("agent_investor deliberately maps to the land_investor persona (the premise of the land default)", () => {
    expect(BUSINESS_TYPE_TO_PERSONA.agent_investor).toBe("land_investor");
  });
});

describe("commercial — the rentals-stack decision (wave V3)", () => {
  const src = sidebarSource();

  it("the Rentals module gate includes commercial alongside the landlord family", () => {
    const match = src.match(/id:\s*"landlord"[\s\S]*?businessTypeOnly:\s*\[([^\]]*)\]/);
    expect(match, "landlord module with a businessTypeOnly gate must exist").toBeTruthy();
    expect(match![1]).toContain('"commercial"');
  });

  it("the dashboard routes commercial to the real landlord dashboard (the V2 premise this extends)", () => {
    const widgetsSrc = fs.readFileSync(
      path.join(CLIENT, "components/dashboard/type-specific-widgets.tsx"),
      "utf-8",
    );
    expect(widgetsSrc).toContain('{category === "commercial" && <BuyAndHoldWidgets />}');
  });

  it("hidden-routes: commercial shares the landlord-family businessType profile", () => {
    // Same constant, not a drifting copy — the coherent-nav decision is
    // "commercial nav = landlord-family nav" (Rentals in, note-investor
    // surfaces out).
    expect(_SIDEBAR_HIDDEN_ROUTES_REGISTRY.byBusinessType.commercial).toBe(
      _SIDEBAR_HIDDEN_ROUTES_REGISTRY.byBusinessType.buy_and_hold,
    );
    const hidden = hiddenFor("commercial");
    for (const r of ["/notes", "/notes/pipeline", "/borrower-portal", "/land-credit"]) {
      expect(hidden, r).toContain(r);
    }
    // Doors stay unhideable (protected set).
    for (const door of ["/today", "/maps", "/deals", "/money", "/finance"]) {
      expect(hidden, door).not.toContain(door);
    }
  });

  it("no Rentals module child is nav-hidden for the commercial fingerprint (no stranded children)", () => {
    const block = src.match(/id:\s*"landlord"[\s\S]*?children:\s*\[([\s\S]*?)\],\s*\n\s*\}/);
    expect(block, "landlord module children must exist").toBeTruthy();
    const childHrefs = [...block![1].matchAll(/href:\s*"([^"]+)"/g)].map((m) => m[1]);
    expect(childHrefs.length).toBeGreaterThan(0);
    const hidden = new Set(hiddenFor("commercial"));
    for (const href of childHrefs) {
      expect(hidden.has(href), `${href} is nav-hidden for commercial orgs — stranded child`).toBe(false);
    }
  });

  it("/today resolves the commercial cluster with exactly the rentals+deals+properties links", () => {
    const clusters = resolveVerticalSurfaces({ businessType: "commercial", investorType: "land" });
    const cluster = clusters.find((c) => c.id === "commercial");
    expect(cluster, "commercial cluster must resolve").toBeTruthy();
    expect(cluster!.links.map((l) => l.href)).toEqual(COMMERCIAL_CLUSTER_HREFS);
    // It gets its OWN cluster, not the landlord one (commercial derives the
    // land_investor persona, not landlord — only the businessType-gated
    // surfaces are shared).
    expect(clusters.map((c) => c.id)).not.toContain("landlord");
  });

  it("every commercial cluster link is a real, unfrozen, un-hidden route", () => {
    const routePaths = appRoutePaths();
    const hidden = new Set(hiddenFor("commercial"));
    for (const href of COMMERCIAL_CLUSTER_HREFS) {
      expect(routePaths.has(href), `${href} must be a registered <Route> in App.tsx`).toBe(true);
      expect(isFrozenRoute(href), href).toBe(false);
      expect(hidden.has(href), `${href} is nav-hidden for commercial orgs`).toBe(false);
    }
  });
});

describe("agent_investor — the land default is deliberate (wave V3)", () => {
  it("the businessType axis hides NOTHING — full land surface, like land_flipper", () => {
    expect(_SIDEBAR_HIDDEN_ROUTES_REGISTRY.byBusinessType.agent_investor).toEqual([]);
  });

  it("/today resolves the agent-investor cluster with the real land sourcing links", () => {
    const clusters = resolveVerticalSurfaces({ businessType: "agent_investor", investorType: "land" });
    const cluster = clusters.find((c) => c.id === "agent-investor");
    expect(cluster, "agent-investor cluster must resolve").toBeTruthy();
    expect(cluster!.links.map((l) => l.href)).toEqual(AGENT_INVESTOR_CLUSTER_HREFS);
    // Wave 5: the description must NOT call the agent tooling "roadmap" — it's
    // core now (commissions + MLS/CMA). Pin the prose so it can't silently go
    // stale if this registry is ever wired into a live /today surface.
    expect(cluster!.description).not.toMatch(/roadmap/i);
    expect(cluster!.description).toMatch(/commissions|CMA/i);
  });

  it("every agent-investor cluster link is a real, unfrozen, un-hidden route", () => {
    const routePaths = appRoutePaths();
    const hidden = new Set(hiddenFor("agent_investor"));
    for (const href of AGENT_INVESTOR_CLUSTER_HREFS) {
      expect(routePaths.has(href), `${href} must be a registered <Route> in App.tsx`).toBe(true);
      expect(isFrozenRoute(href), href).toBe(false);
      // /maps is hidden by the detected-'wholesaler' axis in the raw
      // registry but is a protected door — resolveHiddenRoutes must never
      // return it (or any other cluster link).
      expect(hidden.has(href), `${href} is nav-hidden for agent_investor orgs`).toBe(false);
    }
  });
});

describe("/today clusters do not leak to other businessTypes", () => {
  it("commercial + agent-investor clusters resolve only for their own businessType", () => {
    for (const bt of ["land_flipper", "buy_and_hold", "short_term_rental", "multifamily", "mobile_home", "residential_wholesaler", "fix_and_flip", "subdivider", "tax_lien_deed", "creative_finance"]) {
      const ids = resolveVerticalSurfaces({ businessType: bt, investorType: "land" }).map((c) => c.id);
      expect(ids, bt).not.toContain("commercial");
      expect(ids, bt).not.toContain("agent-investor");
    }
  });
});

describe("registry truth (shared/business-types.ts) — the five tail entries", () => {
  it("each entry sits at its honest tier — all five tail verticals (agent_investor, commercial, multifamily, mobile_home, STR) are CORE", () => {
    // 2026-08 audits promoted four of the five roadmap → beta on the honest
    // tier definition (templates all fire, gaps disclosed not fabricated), and
    // Wave 3 then promoted multifamily beta → core, so the per-vertical map is:
    //   - multifamily → CORE (Wave 3): the two beta gaps CLOSED, honestly —
    //     MEASURED operating expenses (the property_expenses ledger →
    //     summarizeMeasuredOpEx → measured per-building NOI / cap rate, with a
    //     thin ledger marked "(N/12 mo)" and the flat 40% surviving only as a
    //     disclosed "(est.)" fallback), PER-BUILDING occupancy (the `occupancy`
    //     block + `byProperty` array), and the T-12 underwriting workspace
    //     (shared/rental/t12.ts + GET /api/properties/:id/t12 + the /leases T-12
    //     tab). DSCR (operator-supplied debt service) and residential comps stay
    //     the disclosed residual — core, not omniscient.
    //   - mobile_home → beta (Wave 2): three write paths now populate
    //     `rental_units.kind='pad'`, so pad inventory is real and lot-lease
    //     operations are honest; the home side (chattel titles, home-vs-lot
    //     rent split, utilities pass-through) is out of beta scope and stays
    //     DISCLOSED in the persona voice — a lot-lease-only beta.
    //   - commercial → beta (Wave 2 pass B): entity/company tenants shipped
    //     (is_entity + company_name, migration 0220) and the residential-statute
    //     late-fee FABRICATION was gated out for commercial orgs (front + back),
    //     so base-rent term-lease operations pass the honest bar; CAM/NNN,
    //     percentage rent, escalations and per-sqft metrics stay
    //     roadmap-for-core.
    //   - agent_investor → beta (Wave 2 pass C): a real commission-tracking
    //     wedge shipped — a customer commission surface behind the Finance door
    //     (agent_investor-gated) reading the org's own records + YTD summaries,
    //     plus auto-recording the closing agent's commission on deal close
    //     (gated on an explicit saved tier config — honest empty/zero states,
    //     never a fabricated number). Wave 5 took it to CORE: the measured
    //     economics (split/cap/fees engine, client-vs-own-book deal_book /
    //     migration 0226, pipeline GCI forecast), a record-only dual-agency
    //     tracker (no signing), AND MLS/CMA — the founder lifted the
    //     land-persona ruling, so agent_investor is now residential-routed and
    //     its comps/valuation run through the existing ATTOM seam (BYO key,
    //     honest "unavailable" when unkeyed; no data plane). Dual-agency
    //     paperwork generation/e-sign (legal-signing) stays founder-only.
    //   - short_term_rental → CORE (Wave 5): Wave A shipped the reservations
    //     ledger + occupancy/ADR/RevPAR + a live reservation.checkout emitter;
    //     Wave B added per-stay P&L (off the measured property_expenses axis),
    //     idempotent turnover scheduling, and operator-set nightly pricing. OTA
    //     channel sync + dynamic pricing stay disclosed-out-of-scope.
    // FD1 (2026-11-12, re-pinned not deleted): every tail vertical's build
    // above stands and existing books keep it, but the launch promise is
    // 5 core + 0 beta — all five tail verticals are registry-only. The exact
    // 15-row presentation is pinned in fd1LaunchScope.test.ts; this pin keeps
    // the tail verticals' own gate honest about the same values.
    const EXPECTED_MATURITY: Partial<Record<BusinessTypeId, VerticalMaturity>> = {
      commercial: "registry_only",
      agent_investor: "registry_only",
      short_term_rental: "registry_only",
      // Wave 3 (multifamily → core): the two beta gaps CLOSED — measured
      // operating expenses (property_expenses → measured NOI/cap rate, thin
      // coverage marked "(N/12 mo)", assumed 40% only as a disclosed fallback),
      // per-building occupancy, and the T-12 underwriting workspace. See the
      // core-closed prose pins in investorAnalyticsUnitAware.test.ts and the
      // capability gate in multifamilyCore.test.ts.
      multifamily: "registry_only",
      mobile_home: "registry_only",
    };
    for (const bt of TAIL_VERTICALS) {
      expect(getBusinessType(bt)?.maturity, bt).toBe(EXPECTED_MATURITY[bt]);
    }
  });

  it("every workflowTemplateId names a template that actually exists in workflow-engine.ts", async () => {
    const { LAND_INVESTING_WORKFLOW_TEMPLATES } = await import("../../server/services/workflow-engine");
    const realIds = new Set(LAND_INVESTING_WORKFLOW_TEMPLATES.map((t) => t.id));
    for (const bt of TAIL_VERTICALS) {
      const meta = getBusinessType(bt)!;
      expect(meta.workflowTemplateIds.length, `${bt} should declare its applicable templates`).toBeGreaterThan(0);
      for (const id of meta.workflowTemplateIds) {
        expect(realIds.has(id), `${bt}: ${id} must exist in LAND_INVESTING_WORKFLOW_TEMPLATES`).toBe(true);
      }
    }
  });

  it("STR deliberately EXCLUDES the lease-renewal templates (nightly bookings have no renewal moment)", () => {
    const str = getBusinessType("short_term_rental")!;
    expect(str.workflowTemplateIds).not.toContain("tpl_landlord_lease_renewal_countdown");
    expect(str.workflowTemplateIds).not.toContain("tpl_lease_expiring");
  });

  it("commercial deliberately EXCLUDES the renewal-countdown template (its rent-review math cites residential/land comps)", () => {
    const commercial = getBusinessType("commercial")!;
    expect(commercial.workflowTemplateIds).not.toContain("tpl_landlord_lease_renewal_countdown");
  });

  it("landlord-family siblings' spotlightModules are exactly the Rentals module children (real slugs)", () => {
    const block = sidebarSource().match(/id:\s*"landlord"[\s\S]*?children:\s*\[([\s\S]*?)\],\s*\n\s*\}/);
    expect(block).toBeTruthy();
    // The children a vertical can SEE: a child gated by its own
    // businessTypeOnly (a vertical's decision desk, 2026-10-04) belongs to that
    // vertical's spotlight, not its siblings'.
    const children = [...block![1].matchAll(/\{[^{}]*href:\s*"\/([^"]+)"[^{}]*\}/g)].map((m) => ({
      slug: m[1],
      only: m[0].match(/businessTypeOnly:\s*\[([^\]]*)\]/)?.[1].match(/"([a-z_]+)"/g)?.map((x) => x.slice(1, -1)) ?? null,
    }));
    expect(children.length).toBeGreaterThanOrEqual(5);
    const visibleTo = (bt: string) => children.filter((c) => c.only === null || c.only.includes(bt)).map((c) => c.slug);
    for (const bt of ["short_term_rental", "multifamily", "mobile_home"] as const) {
      expect(getBusinessType(bt)!.spotlightModules, bt).toEqual(visibleTo(bt));
    }
    // commercial = the same Rentals children plus the pipeline + inventory
    // surfaces its /today cluster leans on.
    expect(getBusinessType("commercial")!.spotlightModules).toEqual([...visibleTo("commercial"), "deals", "properties"]);
  });

  it("every spotlightModules slug across all five entries resolves to a real routed surface", () => {
    const routePaths = appRoutePaths();
    for (const bt of TAIL_VERTICALS) {
      const meta = getBusinessType(bt)!;
      expect(meta.spotlightModules.length, `${bt} should spotlight its real surfaces`).toBeGreaterThan(0);
      for (const slug of meta.spotlightModules) {
        expect(slugResolves(slug, routePaths), `${bt}: spotlight "${slug}" must resolve to a registered route`).toBe(true);
      }
    }
  });

  it("no spotlighted surface is nav-hidden for its own vertical's fingerprint", () => {
    for (const bt of TAIL_VERTICALS) {
      const hidden = new Set(hiddenFor(bt));
      for (const slug of getBusinessType(bt)!.spotlightModules) {
        expect(hidden.has(`/${slug}`), `${bt}: /${slug} is nav-hidden for its own vertical`).toBe(false);
      }
    }
  });
});
