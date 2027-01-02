/**
 * A breadcrumb tells search engines where the parent page is. The county pages
 * named /learn/county/<state> and the state guides /learn/<topic>; neither is a
 * page. Every address a Learn breadcrumb builds must be one the site has.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { listCountyContentRoutes, listLearnContentRoutes } from "../../shared/seo/content-routes";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const LEARN = join(process.cwd(), "client/src/pages/learn");
const PAGES = ["/learn", ...[...listLearnContentRoutes(), ...listCountyContentRoutes()].map((r) => r.path)];
/** "/learn/county/*" is a page when some real address fits it, one part per star. */
const exists = (crumb: string) =>
  PAGES.some((p) => p.split("/").length === crumb.split("/").length && p.split("/").every((part, i) => crumb.split("/")[i] === "*" || crumb.split("/")[i] === part));

const sources = readdirSync(LEARN)
  .filter((f) => f.endsWith(".tsx"))
  .map((f) => ({ f, src: stripComments(readFileSync(join(LEARN, f), "utf8")) }))
  .filter(({ src }) => src.includes("BreadcrumbList"))
  .map(({ f, src }) => {
    const list = src.slice(src.indexOf("BreadcrumbList")).split("} as const")[0];
    return {
      f,
      crumbs: [...list.matchAll(/item:\s*`\$\{SITE_URL\}([^`]*)`/g)].map((m) => m[1].replace(/\$\{[^}]+\}/g, "*")),
      positions: [...list.matchAll(/position:\s*(\d+)/g)].map((m) => Number(m[1])),
    };
  });

describe("Learn breadcrumbs", () => {
  it("reads the county and state pages, and knows a page from a gap", () => {
    for (const f of ["county.tsx", "state-vertical.tsx"]) expect(sources.find((s) => s.f === f)?.crumbs).toContain("/learn");
    expect(exists("/learn/county/*/*")).toBe(true);
    expect(exists("/learn/*/*")).toBe(true);
    expect(exists("/learn/county/*")).toBe(false);
    expect(exists("/learn/*")).toBe(false);
  });

  it.each(sources)("$f only names pages that exist, counted up from one", ({ crumbs, positions }) => {
    expect(crumbs.filter((c) => !exists(c))).toEqual([]);
    expect(positions).toEqual(positions.map((_, i) => i + 1));
  });
});
