import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/**
 * permitTemplateFiguresRemoval.test.ts — S-F1 (founder decision 2026-12-01:
 * REMOVE). The subdivider permit templates carried hard-coded per-county
 * lead-time days and plat fees with no source that could be named, and the
 * figures flowed into operator-visible places as if they were county fact:
 * gate rows were seeded with the template fee, submitting a gate
 * auto-computed its expected-return date as submittedAt + template days,
 * and the vendor-milestone event carried the next stage's template days.
 *
 * The cure removes the constants and every flow of them, keeping the
 * templates' gate keys, labels, and sequences (the sourced part — the
 * county workflows) intact. Every figure on a live gate is now
 * operator-recorded or withheld. These pins fail if a platform-supplied
 * figure is reintroduced on a template gate or if any removed flow returns.
 */

const src = readFileSync("server/routes-permit-tracker.ts", "utf8");
const templatesRegion = src.slice(
  src.indexOf("const TEMPLATES"),
  src.indexOf("const TEMPLATE_BY_KEY"),
);

describe("S-F1 — permit templates carry no platform-supplied figures", () => {
  it("template gates carry neither lead-time days nor fees", () => {
    expect(templatesRegion).not.toContain("expectedDays");
    expect(templatesRegion).not.toContain("feeCents");
  });

  it("no lead-time figure survives anywhere in the permit tracker", () => {
    // The PATCH auto-computation and the milestone lookup were the other
    // two carriers; both are gone, so the identifier is gone entirely.
    expect(src).not.toContain("expectedDays");
  });

  it("checklist creation seeds no fee — operator-recorded or null", () => {
    expect(src).toContain("feeCents: null,");
    expect(src).not.toMatch(/feeCents:\s*g\.feeCents/);
  });

  it("the gate sequences themselves are intact (keys, labels, order)", () => {
    for (const key of [
      "tn_williamson_residential_subdivision_v1",
      "tn_hickman_residential_subdivision_v1",
      "tn_maury_residential_subdivision_v1",
      "tn_davidson_residential_subdivision_v1",
      "generic_residential_subdivision_v1",
    ]) {
      expect(templatesRegion).toContain(`templateKey: "${key}"`);
    }
    // 46 gates across the five templates, unchanged by the removal.
    expect(templatesRegion.match(/gateKey:/g)).toHaveLength(46);
  });
});
