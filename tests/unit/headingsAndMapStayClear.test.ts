/**
 * Two layout facts from the staging walk (2026-12-21). jsdom draws nothing, so
 * these pin the rules; both were measured in a real browser when written.
 *  - Dark mode: no brand-coloured bloom behind the page headings. The dark
 *    brand colour is pale green, so the bloom was a light patch there.
 *  - Phones: the map ends above the fixed bottom bar. The header above it
 *    measured 292px at 375 to 540px wide (early-access strip showing) and the
 *    bar is 72px.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { stripComments } from "../helpers/stripComments";

const read = (p: string) => stripComments(readFileSync(resolve(__dirname, "../..", p), "utf8"));

describe("dark page background", () => {
  const css = read("client/src/index.css");
  const rule = (selector: string) => css.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`))?.[1];

  it("the light theme keeps its bloom and the dark theme has none behind the headings", () => {
    expect(rule(".desert-gradient")).toContain("--acr-brand");
    const dark = rule(".dark .desert-gradient");
    expect(dark, "dark needs its own background").toBeTruthy();
    expect(dark).toContain("linear-gradient(160deg");
    expect(dark).not.toMatch(/--acr-brand|--primary|--acr-accent/);
    const blooms = [...dark!.matchAll(/radial-gradient\(ellipse \d+% \d+% at \d+% (\d+)%/g)].map((m) => Number(m[1]));
    expect(blooms.length).toBe(dark!.split("radial-gradient(").length - 1);
    for (const y of blooms) expect(y).toBeGreaterThanOrEqual(60);
  });
});

describe("the map on a phone", () => {
  it("is sized to end above the bottom bar when it has parcels to pan", () => {
    const src = read("client/src/pages/maps.tsx");
    const at = src.indexOf('data-testid="map-canvas-row"');
    expect(at).toBeGreaterThan(-1);
    const row = src.slice(src.lastIndexOf("<div", at), at);
    const phone = row.match(/filteredProperties\.length > 0\s*\?\s*"h-\[calc\(100dvh-(\d+)px-env\(safe-area-inset-bottom,0px\)\)\]/);
    expect(phone, "no phone height found").not.toBeNull();
    expect(Number(phone![1])).toBeGreaterThanOrEqual(292 + 72);
    expect(row, "an inline height would beat the phone class").not.toContain("style=");
  });
});
