/**
 * When comparing a lot with the setback line throws, the lot is `unchecked`.
 *
 * The browser version wrapped the comparison in `try { … } catch { ignore }`,
 * which left the lot out of the violation count — a failed check that read as
 * a pass. This forces the library to throw and requires the lot to come back
 * as not checked, with the envelope still drawn and the other counts intact.
 */
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ throwFor: new Set<string>() }));
vi.mock("@turf/turf", async (importOriginal) => {
  const real = await importOriginal<typeof import("@turf/turf")>();
  return {
    ...real,
    booleanWithin: (lot: { geometry: { coordinates: number[][][] } }, envelope: never) => {
      if (h.throwFor.has(JSON.stringify(lot.geometry.coordinates))) throw new Error("synthetic geometry failure");
      return real.booleanWithin(lot as never, envelope);
    },
  };
});

import { computeSetbackEnvelope } from "../../server/services/subdivision/setbackEnvelope";
import { CONVEX, rect } from "../helpers/setbackFixtures";

describe("a lot whose comparison throws", () => {
  it("is unchecked with a reason; it is not a pass, and the rest of the answer stands", async () => {
    const good = rect(-97.7425, 30.2678, -97.7418, 30.2685);
    const breaks = rect(-97.7417, 30.2678, -97.7414, 30.2685);
    h.throwFor.add(JSON.stringify(breaks));
    const result = await computeSetbackEnvelope({
      setbackFeet: 25,
      boundary: CONVEX,
      lots: [{ id: "good", coordinates: good }, { id: "breaks", coordinates: breaks }],
    });
    expect(result.status).toBe("ok");
    expect(result.envelope).not.toBeNull();
    expect(result.lots[0]).toEqual({ id: "good", verdict: "within" });
    expect(result.lots[1].verdict).toBe("unchecked");
    expect(result.lots[1].reason).toMatch(/could not be compared/);
    expect(result.counts).toEqual({ within: 1, outside: 0, unchecked: 1 });
  });
});
