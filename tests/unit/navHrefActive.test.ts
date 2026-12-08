/**
 * Sidebar active state for nav entries whose href carries a query string.
 *
 * wouter's `location` is the path only, so the sidebar's old rule
 * (`location === href || location.startsWith(href + "/")`) could never light
 * `/founder/pax-traces?tab=all` or `/founder/prompt-evolutions?tab=history`
 * (independent audit of PR #1163). isNavHrefActive() is the one rule; this file
 * pins its behaviour and that both sidebar rules actually call it.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { isNavHrefActive } from "../../client/src/lib/nav-active";
import { stripComments } from "../helpers/stripComments";

describe("isNavHrefActive", () => {
  it("lights a query-string entry only when its parameters match", () => {
    expect(isNavHrefActive("/founder/pax-traces", "?tab=all", "/founder/pax-traces?tab=all")).toBe(true);
    expect(isNavHrefActive("/founder/pax-traces", "tab=all", "/founder/pax-traces?tab=all")).toBe(true);
    expect(isNavHrefActive("/founder/pax-traces", "", "/founder/pax-traces?tab=all")).toBe(false);
    expect(isNavHrefActive("/founder/pax-traces", "?tab=pax", "/founder/pax-traces?tab=all")).toBe(false);
    // Extra parameters on the current URL do not unlight it.
    expect(
      isNavHrefActive("/founder/prompt-evolutions", "?tab=history&x=1", "/founder/prompt-evolutions?tab=history"),
    ).toBe(true);
  });

  it("a query-string entry needs the exact path, not a descendant", () => {
    expect(isNavHrefActive("/founder/pax-traces/42", "?tab=all", "/founder/pax-traces?tab=all")).toBe(false);
  });

  it("plain entries keep the path rule (exact or ancestor; '/' only matches '/')", () => {
    expect(isNavHrefActive("/founder/decisions", "", "/founder/decisions")).toBe(true);
    expect(isNavHrefActive("/founder/inspector/org/7", "", "/founder/inspector")).toBe(true);
    expect(isNavHrefActive("/founder/decisionsx", "", "/founder/decisions")).toBe(false);
    expect(isNavHrefActive("/today", "", "/")).toBe(false);
    expect(isNavHrefActive("/", "", "/")).toBe(true);
  });
});

describe("the sidebar uses the one rule", () => {
  const src = stripComments(
    fs.readFileSync(path.resolve(__dirname, "../../client/src/components/layout-sidebar.tsx"), "utf8"),
  );

  it("both active-state rules delegate to isNavHrefActive", () => {
    expect(src).toContain("const isRouteActive = (href: string) => isNavHrefActive(location, search, href)");
    expect(src).toContain("const isActive = (href: string) => isNavHrefActive(location, search, href)");
  });

  it("no hand-rolled path-only comparison survives beside it", () => {
    expect(src).not.toMatch(/location === href \|\| location\.startsWith\(href \+ "\/"\)/);
    // The retired /founder/today special case is gone too.
    expect(src).not.toContain('href === "/founder/today"');
  });
});
