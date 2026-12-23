/**
 * A link that carries a query parameter opens a page that reads it.
 *
 * `/leads?id=42` looks like a link to a lead and opens the whole Leads list:
 * the page never read `id`, and nothing said so. On 2026-12-23 the palette, the
 * search results, the inbox, the map and dozens of server-built links did this.
 *
 * Population: every string, template and sum of strings in client/src, server
 * and shared that spells `/path?name=`, PARSED (tests/helpers/inAppLinks.ts), so
 * a comment is neither a link nor a reader. For each one:
 *   - the path is a page, not a missing route and not a redirect (a redirect
 *     drops the query);
 *   - every parameter is read by that page, by something it imports, or by the
 *     app shell; and if the page acts on fixed values only, the value is one.
 */
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import {
  ROOT, closureOf, linksInSource, pageRoutes, readsInSource, routeFor, sourceFiles,
  type InAppLink, type PageRoute, type ParamRead,
} from "../helpers/inAppLinks";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const DIRS = ["client/src", "server", "shared"];
/** Measured 2026-12-23: 161 and 40. Fewer links than this means the parser stopped reading. */
const LINK_FLOOR: Record<string, number> = { "client/src": 150, server: 36 };

/** Run on every page (main.tsx calls the second), so what they read is read everywhere. */
const APP_SHELL = ["client/src/App.tsx", "client/src/lib/acquisition-utm.ts"];

/**
 * Links that are wrong or cannot be read here, each with its reason.
 * This list may only shrink: fix the link and delete the line.
 */
const EXCEPTIONS: Record<string, string> = {
  "client/src/components/dashboard/TasksDueWidget.tsx /tasks?overdue": "PR #1659 makes the Tasks page read it; delete this line when that lands",
  "client/src/components/dashboard/TasksDueWidget.tsx /tasks?due_date": "PR #1659 owns this widget and the Tasks page",
  "client/src/pages/marketplace.tsx /marketplace?listing": "the marketplace is frozen (no marketplace before ~25 customers); its share link opens the list",
  "client/src/components/tools/LandDealCalculator.tsx /tools/calculator?(built elsewhere)": "encodeInputsToQuery loops over the inputs; landDealCalculator.test.ts pins that every one survives the round trip",
};
const EXCEPTION_BASELINE = 4;

/** Files whose `/path?…` strings are requests to somebody else's API. */
const OTHER_APIS: Record<string, string> = {
  "server/services/connectors/executor.ts": "Google (Gmail, Drive, Calendar)",
  "server/services/founder/nightlySelfTest.ts": "GitHub",
  "server/services/founder-chat/providers/clerk-ops.ts": "Clerk",
  "server/services/founder-chat/providers/fly.ts": "Fly",
  "server/services/founder-chat/providers/github.ts": "GitHub",
  "server/services/founder-chat/providers/sentry-ops.ts": "Sentry",
  "server/services/providers/attom-provider.ts": "ATTOM",
  "server/vite.ts": "the dev server's own module address",
};

const read = (f: string) => fs.readFileSync(f, "utf8");
const abs = (f: string) => path.join(ROOT, f);

const routes = pageRoutes();
const routedPages = new Set(routes.flatMap((r) => r.pages));
const imports = new Map<string, string[]>();
const readsByFile = new Map<string, ParamRead[]>();
const readsOf = (f: string): ParamRead[] => {
  let r = readsByFile.get(f);
  if (!r) readsByFile.set(f, (r = readsInSource(f, read(f))));
  return r;
};
const shellReads = APP_SHELL.map(abs).flatMap(readsOf);
const readsByRoute = new Map<PageRoute, ParamRead[]>();
const pageReads = (r: PageRoute): ParamRead[] => {
  let out = readsByRoute.get(r);
  if (!out) readsByRoute.set(r, (out = [...r.pages.flatMap((p) => closureOf(p, routedPages, imports)).flatMap(readsOf), ...shellReads]));
  return out;
};

interface Problem { key: string; where: string; what: string }

function problemsOf(link: InAppLink): Problem[] {
  const at = (suffix: string, what: string): Problem => ({
    key: `${link.file} ${link.path}?${suffix}`,
    where: `${link.file}:${link.line}`,
    what: `${link.path}?${suffix} — ${what}`,
  });
  const names = link.params.map((p) => p.name).join("&") || "(built elsewhere)";
  const route = routeFor(link.path, routes);
  if (!route) {
    // An address on a host this file does not show to be ours is an API call.
    return link.host === "unknown" || link.file in OTHER_APIS ? [] : [at(names, "no page has this path")];
  }
  if (route.redirectTo) return [at(names, `the path only redirects (to ${route.redirectTo}), which drops the query`)];
  const out = link.opaque ? [at("(built elsewhere)", "the parameter names could not be read")] : [];
  for (const p of link.params) {
    const readers = pageReads(route).filter((r) => r.name === p.name);
    if (!readers.length) out.push(at(p.name, "the page never reads this parameter"));
    else if (p.value !== null && readers.every((r) => r.equals && !r.equals.includes(p.value!))) {
      out.push(at(p.name, `the page acts only on ${[...new Set(readers.flatMap((r) => r.equals!))].join(", ")}, not "${p.value}"`));
    }
  }
  return out;
}

describe("a link's parameters are read by the page it opens", () => {
  const linksByDir = new Map(DIRS.map((d) => [d, sourceFiles([d]).flatMap((f) => linksInSource(f, read(f)))]));
  const links = [...linksByDir.values()].flat();
  const problems = links.flatMap(problemsOf);

  it("every link opens a page that reads what it carries", () => {
    const open = problems.filter((p) => !(p.key in EXCEPTIONS)).map((p) => `${p.where}  ${p.what}`);
    expect(
      open,
      "Point the link at the record's own page (/leads/:id, /deals/:id, /parcels/:id), use a parameter the page reads, " +
        "or drop it and say what the link opens. A new outside API goes in OTHER_APIS.",
    ).toEqual([]);
  });

  it("the exceptions are all still needed, and there are no more of them", () => {
    const found = new Set(problems.map((p) => p.key));
    expect(Object.keys(EXCEPTIONS).filter((k) => !found.has(k)), "fixed: delete the line").toEqual([]);
    expect(Object.keys(EXCEPTIONS).length).toBeLessThanOrEqual(EXCEPTION_BASELINE);
    const unrouted = new Set(links.filter((l) => !routeFor(l.path, routes)).map((l) => l.file));
    expect(Object.keys(OTHER_APIS).filter((f) => !unrouted.has(f)), "no such request any more: delete the line").toEqual([]);
  });

  it("read the whole population", () => {
    for (const [dir, floor] of Object.entries(LINK_FLOOR)) {
      const ours = linksByDir.get(dir)!.filter((l) => routeFor(l.path, routes));
      expect(ours.length, `${dir}: links to our own pages`).toBeGreaterThanOrEqual(floor);
    }
    expect(sourceFiles(["shared"]).length).toBeGreaterThan(50);
    // Both route trees, and a page behind every route that is not a redirect.
    expect(routes.length).toBeGreaterThan(250);
    expect(routes.filter((r) => !r.redirectTo && !r.pages.length).map((r) => r.path)).toEqual([]);
    for (const f of APP_SHELL) expect(readsOf(abs(f)).length, f).toBeGreaterThan(0);
    for (const p of ["/leads", "/parcels/:id", "/documents", "/founder/decisions"]) expect(routeFor(p, routes), p).not.toBeNull();
  });

  // One fixture per spelling the parser relies on. Each hides the same defect.
  const SHAPES: Record<string, string> = {
    "plain string": `go("/leads?id=1")`,
    "single quotes": `go('/leads?id=1')`,
    "template": "go(`/leads?id=${lead.id}`)",
    "sum of strings": `go("/leads?id=" + lead.id)`,
    "either branch of a choice": "go(ok ? `/leads?id=${a}` : '/leads')",
    "JSX attribute": "const a = <a href={`/leads?id=${x}`}>Lead</a>;",
    "link inside an email's HTML": "const html = `<a href=\"${appUrl}/leads?id=${x}\">Open</a>`;",
    "our own host, by name": "const u = `${process.env.APP_URL}/leads?id=${x}`;",
    "our own host, through a const": "const host = appOrigin(req, 1); const u = `${host}/nowhere?id=${x}`;",
    "our own host, spelled out": `const u = "https://app.acreos.io/leads?id=1";`,
    "second parameter": "go(`/leads?stage=hot&id=${x}`)",
    "parameters built with URLSearchParams": "const q = new URLSearchParams({ id: x }); go(`/leads?${q.toString()}`)",
    "parameters added with set": "const q = new URLSearchParams(); q.set('id', x); const s = q.toString(); go(`/leads?${s}`)",
    "a page that does not exist": "go(`/nowhere?id=${x}`)",
    "a path that only redirects": "go(`/market-data?county=${x}`)",
    "a value the page ignores": `go("/leads?import=true")`,
  };
  it.each(Object.entries(SHAPES))("sees the defect in: %s", (_name, code) => {
    expect(linksInSource("fixture.tsx", code).flatMap(problemsOf).length).toBeGreaterThan(0);
  });
  it("and passes the same links when they are right, or are only mentioned", () => {
    const fine = [
      "go(`/leads/${lead.id}`)", `go("/leads?import=1")`, "go(`/leads?q=${x}&stage=hot`)", "// go('/leads?id=1')\nconst a = 1;",
      "fetch(`/api/leads?id=${x}`)", "fetch(`${layerUrl}/query?where=${x}`)", `const u = "https://example.com/leads?id=1";`,
    ];
    for (const code of fine) expect(linksInSource("fixture.tsx", code).flatMap(problemsOf), code).toEqual([]);
  });

  const names = (code: string) => readsInSource("fixture.tsx", code).map((r) => r.name);
  it("a reader is code that takes the parameter out of the address", () => {
    expect(names(`const p = new URLSearchParams(useSearch()); p.get("a"); p.has("b")`)).toEqual(["a", "b"]);
    expect(names(`new URL(u).searchParams.get("a")`)).toEqual(["a"]);
    expect(names(`function f(p: URLSearchParams) { return p.get("a"); }`)).toEqual(["a"]);
    expect(names(`const K = ["a", "b"] as const; const p = new URLSearchParams(s); for (const k of K) p.get(k)`)).toEqual(["a", "b"]);
    // Not readers: a comment, a query being built, another map, and the path alone.
    expect(names(`// new URLSearchParams(s).get("a")\nconst x = "URLSearchParams";`)).toEqual([]);
    expect(names(`const p = new URLSearchParams({ a: "1" }); p.get("a")`)).toEqual([]);
    expect(names(`const URLSearchParamsLike = new Map(); URLSearchParamsLike.get("a")`)).toEqual([]);
    expect(names(`const [location] = useLocation(); new URLSearchParams(location.split("?")[1]).get("a")`)).toEqual([]);
  });
});
