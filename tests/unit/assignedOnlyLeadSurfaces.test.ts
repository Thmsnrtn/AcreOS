/**
 * Every place that hands leads to a signed-in person says how the
 * assigned-only rule reaches it (2026-12-21).
 *
 * A person limited to the leads assigned to them was limited on some REST
 * routes, missed on others (search, aging, duplicate clusters, the two TCPA
 * lists), and not limited at all through Pax. The behaviour is proved against
 * a database in paxAssignedOnlyLeads.realdb.test.ts and
 * assignedOnlyLeadRoutes.realdb.test.ts. This file holds the POPULATION, so a
 * new route or tool that reaches leads fails until someone classifies it.
 *
 * REST population: the lead-reading routes purposeLedgerCensus.test.ts derives
 * from source. That census is exact in both directions — a new lead-reading
 * route fails it until its key is added — and every key added there arrives
 * here. A route is accepted when its own source shows one of:
 *
 *   path      the path names the lead, under a prefix assignedLeadScopeGate reads
 *   narrowed  the handler applies the shared rule
 *   body      the handler takes the leads from a body field the gate reads
 *   role      only a founder, owner or admin (or a permission only they hold)
 *   outsider  no team member calls it: a borrower link, a webhook, a public
 *             page, an API key
 *
 * or it is written down in REVIEWED (tests/helpers/leadRoutePopulation.ts): `no_lead` with the reason, or `open`, a
 * known gap. The open list may only shrink.
 *
 * What would leave this green with the defect present? A handler that calls the
 * shared rule and ignores the answer (the database tests are for that), or a
 * route returning rows ABOUT a lead that never reads `leads` (the inbox,
 * offers, seller communications): those are not lead reads, are not in the
 * census, and are recorded as open in the 2026-12-21 entry.
 */
import { describe, expect, it, vi } from "vitest";
import { effectivePermissions } from "../../server/utils/permissions";
import { PAX_LEAD_RULES } from "../../server/ai/paxLeadScope";
import { toolDefinitions } from "../../server/ai/tools";
import { ADMIN_PERMISSIONS, REVIEWED, classOf, routeFor, routeKeys, routesOf, toolKeys, type Route } from "../helpers/leadRoutePopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** Known gaps. Close one and lower this; never raise it. */
const OPEN_BASELINE = 2;

describe("every REST route that returns leads is held to the assigned-only rule or written down", () => {
  const routes = routeKeys.map((k) => [k, routeFor(k)] as const);

  it("finds the whole population in source", () => {
    expect(routeKeys.length).toBeGreaterThanOrEqual(190);
    expect(routes.filter(([, r]) => !r).map(([k]) => k), "a census route this file could not locate would go unread").toEqual([]);
  });

  it("every route has a class", () => {
    const unclassified = routes.filter(([k, r]) => r && classOf(r) === null && !REVIEWED[k]).map(([k]) => k);
    expect(
      unclassified,
      "This route reads leads and nothing limits an assigned-only person on it. Narrow it with assignedLeadScopeForRequest (server/utils/assignedLeadScope.ts), or add it to REVIEWED with the reason.",
    ).toEqual([]);
  });

  it("the reviewed list has no dead entry, and the open gaps only shrink", () => {
    expect(Object.keys(REVIEWED).filter((k) => !routeKeys.includes(k))).toEqual([]);
    expect(Object.values(REVIEWED).every((r) => r.why.length > 10)).toBe(true);
    expect(Object.values(REVIEWED).filter((r) => r.kind === "open").length).toBeLessThanOrEqual(OPEN_BASELINE);
  });

  it("the routes the finding named apply the shared rule in their handler", () => {
    for (const k of [
      "server/routes.ts route:GET /api/search",
      "server/routes-leads.ts route:GET /api/leads/aging",
      "server/routes-leads.ts route:GET /api/leads/duplicate-clusters",
      "server/routes-import-export.ts route:GET /api/compliance/tcpa/no-consent",
      "server/routes-import-export.ts route:GET /api/compliance/tcpa/opted-out",
    ]) {
      const r = routeFor(k);
      expect(r && classOf(r), k).toBe("narrowed");
    }
  });

  it("the role class rests on permissions an assigned-only role does not hold", () => {
    for (const role of ["member", "va", "viewer"] as const) {
      for (const p of ADMIN_PERMISSIONS) expect(effectivePermissions({ role })[p], `${role} ${p}`).toBe(false);
    }
  });

  it("canary — a new lead route with no rule is unclassified, and each class is recognised", () => {
    const route = (over: Partial<Route>): Route => ({
      key: "server/routes-new.ts route:GET /api/new",
      verb: "GET",
      fullPath: "/api/new",
      middleware: "isAuthenticated , getOrCreateOrg",
      handler: "async (req, res) => { res.json(await storage.getLeads(req.organization.id)); }",
      ...over,
    });
    expect(classOf(route({}))).toBeNull();
    // A GET that echoes a leadId is not the body class, and a mention of the role helper in the handler is not the role class.
    expect(classOf(route({ handler: "async (req, res) => { const leadId = req.body; requireFounder; }" }))).toBeNull();
    expect(classOf(route({ fullPath: "/api/leads/:id" }))).toBe("path");
    expect(classOf(route({ fullPath: "/api/deals/:id" }))).toBeNull();
    expect(classOf(route({ handler: "async (req, res) => res.json(await f(o, await assignedLeadScopeForRequest(req)))" }))).toBe("narrowed");
    expect(classOf(route({ middleware: 'requirePermission("canExportData")' }))).toBe("role");
    expect(classOf(route({ middleware: 'requirePermission("canEditLeads")' }))).toBeNull();
    expect(classOf(route({ verb: "POST", handler: "async (req, res) => { const { leadIds } = req.body; }" }))).toBe("body");
  });
});

describe("every Pax tool says whether it reaches leads", () => {
  it("the table holds exactly the tools Pax has", () => {
    const names = Object.keys(toolDefinitions);
    expect(names.length).toBeGreaterThan(100);
    expect(names.filter((n) => !PAX_LEAD_RULES[n]), "a new Pax tool: classify it in server/ai/paxLeadScope.ts").toEqual([]);
    expect(Object.keys(PAX_LEAD_RULES).filter((n) => !names.includes(n))).toEqual([]);
  });

  it("a tool the census saw read lead contact details is not classed as reaching none", () => {
    // These read a parcel or the open web, or make a property; the census lists them for an owner's mailing address.
    const LAND = ["browse_search", "create_properties_batch", "create_property"];
    expect(toolKeys.length).toBeGreaterThanOrEqual(10);
    expect(toolKeys.filter((t) => PAX_LEAD_RULES[t]?.kind !== "scoped" && !LAND.includes(t))).toEqual([]);
  });

  it("every scoped tool says how: by the leads it names, the address it writes to, or its read", () => {
    const vague = Object.entries(PAX_LEAD_RULES).filter(([, r]) => r.kind === "scoped" && !r.leadIds && !r.sendsTo && !r.narrowsRead);
    expect(vague.map(([n]) => n)).toEqual([]);
  });
});

// Added 2026-12-23: a new route that shows a document's signing links read the
// document from storage itself, so a limited person got a colleague's links.
describe("a route about one document asks who may open it", () => {
  const ASKS = /\b(?:documentFor|isHiddenDocument)\(req,/;
  /** The document read from storage, with nothing before it asking who is there. */
  const readsUnasked = (handler: string): boolean => {
    const read = handler.indexOf("storage.getGeneratedDocument(");
    const asked = handler.search(ASKS);
    return read >= 0 && (asked < 0 || asked > read);
  };

  it("in every document route, by id or in the body", () => {
    const routes = [...routesOf("server/routes-doc-system.ts").values()];
    const byId = routes.filter((r) => /\/generated-documents\/:\w+/.test(r.fullPath));
    expect(byId.length).toBeGreaterThanOrEqual(8);
    expect(byId.filter((r) => !ASKS.test(r.handler)).map((r) => r.key)).toEqual([]);
    expect(routes.filter((r) => readsUnasked(r.handler)).map((r) => r.key)).toEqual([]);
  });

  it("the check sees the shape it forbids", () => {
    expect(readsUnasked("async (req, res) => { const d = await storage.getGeneratedDocument(org.id, id); }")).toBe(true);
    expect(readsUnasked("async (req, res) => { const d = await storage.getGeneratedDocument(org.id, id); await documentFor(req, id); }")).toBe(true);
    expect(readsUnasked("async (req, res) => { if (!(await documentFor(req, id))) return; await storage.getGeneratedDocument(org.id, id); }")).toBe(false);
  });
});
