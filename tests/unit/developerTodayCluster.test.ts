/**
 * `developer` derives the subdivider persona (shared/models/persona-mapping.ts)
 * and shares its Subdivision workspace, but used to get NO Today cluster (the
 * registry matched "subdivider" only) and read the persona's own name. The
 * cluster and the label override are asserted on the resolved output the Today
 * card renders from, not on source text.
 */
import { describe, it, expect } from "vitest";
import { resolveVerticalSurfaces } from "../../client/src/lib/today-vertical-surfaces";
import { getTerm, getTermForBusinessType } from "../../client/src/lib/personaVocabulary";
import { BUSINESS_TYPE_TO_PERSONA } from "../../shared/models/persona-mapping";

const resolve = (businessType: string) => resolveVerticalSurfaces({ businessType, investorType: "land" });

describe("developer's Today cluster and label", () => {
  it("vacuity: developer really derives the subdivider persona, and subdivider has a cluster", () => {
    expect(BUSINESS_TYPE_TO_PERSONA.developer).toBe("subdivider");
    expect(resolve("subdivider").map((c) => c.id)).toEqual(["subdivider"]);
  });

  it("developer gets exactly one cluster, with the subdivision links, under its own name", () => {
    const dev = resolve("developer");
    expect(dev.map((c) => c.id)).toEqual(["developer"]);
    expect(dev[0].title).toBe("Developer surfaces");
    expect(dev[0].links).toEqual(resolve("subdivider")[0].links);
    expect(dev[0].links.map((l) => l.href)).toEqual(["/permits", "/county-timelines", "/ccr-templates"]);
  });

  it("the subdivider's own label is untouched, and no other businessType gains the developer cluster", () => {
    expect(resolve("subdivider")[0].title).toBe("Subdivider surfaces");
    expect(getTermForBusinessType("persona.name", "subdivider", "subdivider")).toBe(getTerm("persona.name", "subdivider"));
    expect(getTermForBusinessType("persona.name", "subdivider", null)).toBe("Subdivider");
    expect(getTermForBusinessType("persona.name", "subdivider", "developer")).toBe("Developer");
    for (const bt of ["land_flipper", "tax_lien_deed", "hybrid", "note_investor"]) {
      expect(resolve(bt).some((c) => c.id === "developer"), bt).toBe(false);
    }
  });

  it("the override leaves every other term the subdivider's (a developer still reads Parent parcel)", () => {
    expect(getTermForBusinessType("entity.property", "subdivider", "developer")).toBe(getTerm("entity.property", "subdivider"));
  });
});
