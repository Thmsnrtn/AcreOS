/**
 * The setback envelope, computed on the server.
 *
 * The subdivision plan editor used to do this in the browser:
 *
 *     turf.buffer(parentBoundary, -(feet * 0.3048) / 1000, { units: "kilometers" })
 *     turf.booleanWithin(lot, envelope)
 *
 * Moving it must not move the line on the map. So every shape below is checked
 * two ways: against that exact expression (the browser's old answer), and
 * against numbers written down here (so a change in the library itself cannot
 * pass by changing both sides at once).
 *
 * Then the three places the server deliberately says something the browser
 * did not: a setback that leaves nothing, a lot that could not be checked,
 * and a lot that covers a hole in the envelope.
 */
import { describe, expect, it } from "vitest";
import * as turf from "@turf/turf";
import type { Feature, Polygon, Position } from "geojson";
import {
  SETBACK_LIMITS,
  computeSetbackEnvelope,
  setbackEnvelopeRequestSchema,
} from "../../server/services/subdivision/setbackEnvelope";
import {
  BOW_TIE,
  CONCAVE,
  CONVEX,
  DUMBBELL,
  HOLE_TOUCHES_SHELL,
  PINCHED,
  SPIKE,
  TINY,
  WITH_HOLE,
  rect,
} from "../helpers/setbackFixtures";

/** The browser's old envelope expression, verbatim. */
function browserEnvelope(boundary: Position[][], feet: number) {
  const parentBoundary: Feature<Polygon> = { type: "Feature", properties: { kind: "parent_boundary" }, geometry: { type: "Polygon", coordinates: boundary } };
  const setbackKm = (feet * 0.3048) / 1000;
  return turf.buffer(parentBoundary, -setbackKm, { units: "kilometers" });
}

const ringSizes = (g: { type: string; coordinates: unknown }): number[][] =>
  (g.type === "Polygon" ? [g.coordinates as Position[][]] : (g.coordinates as Position[][][])).map((p) => p.map((r) => r.length));

const firstPosition = (g: { type: string; coordinates: unknown }): Position =>
  g.type === "Polygon" ? (g.coordinates as Position[][])[0][0] : (g.coordinates as Position[][][])[0][0][0];

describe("the envelope is the line the browser used to draw", () => {
  const CASES = [
    { name: "convex tract, 25 ft", boundary: CONVEX, feet: 25, type: "Polygon", rings: [[5]], area: 38613.1195, first: [-97.743023824, 30.267264835] },
    { name: "L-shaped tract, 30 ft", boundary: CONCAVE, feet: 30, type: "Polygon", rings: [[15]], area: 39057.0643, first: [-97.749904755, 30.300082235] },
    { name: "tract with a pond, 50 ft", boundary: WITH_HOLE, feet: 50, type: "Polygon", rings: [[5, 37]], area: 109978.0423, first: [-96.803836984, 32.780137059] },
    { name: "town lot, 10 ft", boundary: TINY, feet: 10, type: "Polygon", rings: [[5]], area: 206.0452, first: [-96.999967677, 32.000027411] },
    { name: "dumbbell, 25 ft (neck survives)", boundary: DUMBBELL, feet: 25, type: "Polygon", rings: [[45]], area: 70911.4726, first: [-97.999920053, 31.000068529] },
    { name: "dumbbell, 50 ft (neck pinched off)", boundary: DUMBBELL, feet: 50, type: "MultiPolygon", rings: [[16], [16]], area: 59705.8193, first: [-97.999840105, 31.000137058] },
  ] as const;

  for (const c of CASES) {
    it(`${c.name}: identical coordinates to the browser expression`, async () => {
      const result = await computeSetbackEnvelope({ setbackFeet: c.feet, boundary: c.boundary, lots: [] });
      expect(result.status).toBe("ok");
      if (result.status !== "ok") return;
      const browser = browserEnvelope(c.boundary, c.feet);
      expect(browser, "the browser expression produced no envelope for this fixture").toBeDefined();
      // Exact equality, every coordinate: same library, same arguments.
      expect(result.envelope.geometry).toEqual(browser!.geometry);
    });

    it(`${c.name}: the pinned shape`, async () => {
      const result = await computeSetbackEnvelope({ setbackFeet: c.feet, boundary: c.boundary, lots: [] });
      if (result.status !== "ok") throw new Error(`expected an envelope, got ${result.status}`);
      const g = result.envelope.geometry;
      expect(g.type).toBe(c.type);
      expect(ringSizes(g)).toEqual(c.rings);
      expect(turf.area(result.envelope)).toBeCloseTo(c.area, 3);
      const [lng, lat] = firstPosition(g);
      expect(lng).toBeCloseTo(c.first[0], 9);
      expect(lat).toBeCloseTo(c.first[1], 9);
      // An inward offset is strictly smaller than the tract it came from.
      expect(turf.area(result.envelope)).toBeLessThan(turf.area(turf.polygon(c.boundary)));
    });
  }
});

describe("a lot's verdict", () => {
  // Lots inside the convex tract (about 190 m × 220 m; a 25 ft setback is 7.6 m).
  const INSIDE = rect(-97.7425, 30.2678, -97.7418, 30.2685);
  const STRADDLES_LINE = rect(-97.74308, 30.2678, -97.7425, 30.2685); // west edge inside the tract, outside the envelope
  const OUTSIDE_TRACT = rect(-97.745, 30.2678, -97.7445, 30.2685);

  it("matches the browser's booleanWithin for lots inside, across and outside the line", async () => {
    const lots = [
      { id: "inside", coordinates: INSIDE },
      { id: "straddles", coordinates: STRADDLES_LINE },
      { id: "outside", coordinates: OUTSIDE_TRACT },
    ];
    const result = await computeSetbackEnvelope({ setbackFeet: 25, boundary: CONVEX, lots });
    if (result.status !== "ok") throw new Error(result.status);
    const browser = browserEnvelope(CONVEX, 25)!;
    for (const lot of lots) {
      const browserSaysInside = turf.booleanWithin(turf.polygon(lot.coordinates), browser);
      const verdict = result.lots.find((l) => l.id === lot.id)!.verdict;
      expect(verdict, lot.id).toBe(browserSaysInside ? "within" : "outside");
    }
    expect(result.lots.map((l) => l.verdict)).toEqual(["within", "outside", "outside"]);
    expect(result.counts).toEqual({ within: 1, outside: 2, unchecked: 0 });
  });

  it("an L-shaped tract: a lot spanning the cut-out corner is outside", async () => {
    const inArm = rect(-97.7498, 30.3012, -97.7488, 30.3018);
    const acrossNotch = rect(-97.7495, 30.3005, -97.7475, 30.3015); // north-east corner lies in the cut-out
    const result = await computeSetbackEnvelope({
      setbackFeet: 30,
      boundary: CONCAVE,
      lots: [{ id: "arm", coordinates: inArm }, { id: "notch", coordinates: acrossNotch }],
    });
    expect(result.lots.map((l) => l.verdict)).toEqual(["within", "outside"]);
  });

  it("a pinched-off envelope: a lot in either half is within, a lot across the neck is outside", async () => {
    const west = rect(-97.9995, 31.0005, -97.9985, 31.0015);
    const east = rect(-97.9975, 31.0005, -97.9965, 31.0015);
    const neck = rect(-97.9985, 31.00095, -97.9975, 31.00105);
    const result = await computeSetbackEnvelope({
      setbackFeet: 50,
      boundary: DUMBBELL,
      lots: [{ id: "west", coordinates: west }, { id: "east", coordinates: east }, { id: "neck", coordinates: neck }],
    });
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.envelope.geometry.type).toBe("MultiPolygon");
    expect(result.lots.map((l) => l.verdict)).toEqual(["within", "within", "outside"]);
  });

  it("a lot that covers the pond is outside — where the browser said it passed", async () => {
    // Every corner of this lot is on buildable ground; the pond is in its middle.
    const overPond = rect(-96.8032, 32.7808, -96.8008, 32.7827);
    const clearOfPond = rect(-96.8037, 32.7803, -96.8031, 32.7808);
    const browser = browserEnvelope(WITH_HOLE, 50)!;
    // The defect being fixed, shown on the old expression itself:
    expect(turf.booleanWithin(turf.polygon(overPond), browser)).toBe(true);

    const result = await computeSetbackEnvelope({
      setbackFeet: 50,
      boundary: WITH_HOLE,
      lots: [{ id: "over-pond", coordinates: overPond }, { id: "clear", coordinates: clearOfPond }],
    });
    expect(result.lots).toEqual([
      { id: "over-pond", verdict: "outside" },
      { id: "clear", verdict: "within" },
    ]);
  });

  it("a lot whose own outline crosses itself is unchecked, with a reason — never a pass", async () => {
    const result = await computeSetbackEnvelope({
      setbackFeet: 25,
      boundary: CONVEX,
      lots: [{ id: "bad", coordinates: [[[-97.7425, 30.2678], [-97.7418, 30.2685], [-97.7418, 30.2678], [-97.7425, 30.2685], [-97.7425, 30.2678]]] }, { id: "good", coordinates: INSIDE }],
    });
    expect(result.status).toBe("ok");
    expect(result.lots[0].verdict).toBe("unchecked");
    expect(result.lots[0].reason).toMatch(/not a simple shape/);
    expect(result.lots[1]).toEqual({ id: "good", verdict: "within" });
    expect(result.counts).toEqual({ within: 1, outside: 0, unchecked: 1 });
  });
});

describe("a setback that leaves nothing", () => {
  it("is no_buildable_area with every lot outside — the browser drew nothing and counted zero violations", async () => {
    expect(browserEnvelope(TINY, 40)).toBeUndefined(); // what the browser had to work with
    const result = await computeSetbackEnvelope({
      setbackFeet: 40,
      boundary: TINY,
      lots: [{ id: "a", coordinates: rect(-96.99995, 32.00005, -96.99985, 32.00015) }],
    });
    expect(result).toEqual({
      status: "no_buildable_area",
      setbackFeet: 40,
      envelope: null,
      lots: [{ id: "a", verdict: "outside" }],
      counts: { within: 0, outside: 1, unchecked: 0 },
    });
  });
});

describe("a boundary that is not a simple shape is refused, not computed and not crashed", () => {
  const BAD = [
    { name: "bow-tie (crosses itself)", boundary: BOW_TIE },
    { name: "two triangles sharing a vertex (touches itself)", boundary: PINCHED },
    { name: "a spike that doubles back", boundary: SPIKE },
    { name: "a hole touching the outer ring", boundary: HOLE_TOUCHES_SHELL },
  ];
  for (const c of BAD) {
    it(c.name, async () => {
      const result = await computeSetbackEnvelope({
        setbackFeet: 25,
        boundary: c.boundary,
        lots: [{ id: "a", coordinates: rect(-96.9995, 32.0005, -96.9985, 32.0015) }],
      });
      expect(result.status).toBe("boundary_invalid");
      expect(result.envelope).toBeNull();
      if (result.status === "boundary_invalid") expect(result.reason).toMatch(/not a simple shape/);
      // Nothing was checked, and nothing is reported as passing.
      expect(result.lots).toHaveLength(1);
      expect(result.lots[0].verdict).toBe("unchecked");
      expect(result.counts).toEqual({ within: 0, outside: 0, unchecked: 1 });
    });
  }

  it("the library would have returned a polygon for each of these without complaint", async () => {
    // Why the refusal is ours to make: the buffer does not make it.
    for (const boundary of [BOW_TIE, PINCHED, SPIKE]) {
      expect(browserEnvelope(boundary, 25)?.geometry.type).toMatch(/Polygon/);
    }
  });

  it("the valid fixtures are computed; an unclosed ring and a flat ring are refused with the reason", async () => {
    const status = async (boundary: Position[][]) => await computeSetbackEnvelope({ setbackFeet: 1, boundary, lots: [] });
    for (const ok of [CONVEX, CONCAVE, WITH_HOLE, TINY, DUMBBELL]) expect((await status(ok)).status).toBe("ok");
    const unclosed = await status([[[0, 0], [1, 0], [1, 1], [0, 1]]]);
    expect(unclosed.status === "boundary_invalid" && unclosed.reason).toMatch(/not closed/);
    const flat = await status([[[0, 0], [1, 0], [2, 0], [0, 0]]]);
    expect(flat.status).toBe("boundary_invalid");
    const point = await status([[[0, 0], [0, 0], [0, 0], [0, 0]]]);
    expect(point.status === "boundary_invalid" && point.reason).toMatch(/three distinct corners/);
  });

  it("a doubled vertex is the same polygon, not a defect", async () => {
    const doubled: Position[][] = [[CONVEX[0][0], CONVEX[0][1], CONVEX[0][1], CONVEX[0][2], CONVEX[0][3], CONVEX[0][4]]];
    expect((await computeSetbackEnvelope({ setbackFeet: 25, boundary: doubled, lots: [] })).status).toBe("ok");
  });
});

describe("the request schema bounds what the endpoint will compute", () => {
  const base = { setbackFeet: 25, boundary: CONVEX, lots: [] as Array<{ id: string; coordinates: Position[][] }> };
  const ok = (body: unknown) => setbackEnvelopeRequestSchema.safeParse(body).success;

  /** A closed ring of n positions around a circle. */
  const ring = (n: number, cx = -97, cy = 32, r = 0.001): Position[] => {
    const pts: Position[] = [];
    for (let i = 0; i < n - 1; i++) {
      const t = (2 * Math.PI * i) / (n - 1);
      pts.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
    }
    pts.push(pts[0]);
    return pts;
  };

  it("accepts a real request", async () => {
    expect(ok(base)).toBe(true);
    expect(ok({ ...base, lots: [{ id: "1", coordinates: rect(-97.7425, 30.2678, -97.7418, 30.2685) }] })).toBe(true);
  });

  it("refuses a distance that is zero, negative, not finite or over the cap", async () => {
    for (const setbackFeet of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, SETBACK_LIMITS.maxSetbackFeet + 1, "25"]) {
      expect(ok({ ...base, setbackFeet }), String(setbackFeet)).toBe(false);
    }
    expect(ok({ ...base, setbackFeet: SETBACK_LIMITS.maxSetbackFeet })).toBe(true);
  });

  it("refuses coordinates that are not longitude/latitude", async () => {
    expect(ok({ ...base, boundary: [[[-197, 30], [-97, 30], [-97, 31], [-197, 30]]] })).toBe(false);
    expect(ok({ ...base, boundary: [[[-97, 95], [-96, 30], [-96, 31], [-97, 95]]] })).toBe(false);
    expect(ok({ ...base, boundary: [[[-97, null], [-96, 30], [-96, 31], [-97, 30]]] })).toBe(false);
    expect(ok({ ...base, boundary: [[[-97, 30], [-96, 30], [-97, 30]]] })).toBe(false); // three positions
  });

  it("refuses a boundary over the vertex cap, and accepts one at it", async () => {
    expect(ok({ ...base, boundary: [ring(SETBACK_LIMITS.maxBoundaryVertices)] })).toBe(true);
    expect(ok({ ...base, boundary: [ring(SETBACK_LIMITS.maxBoundaryVertices + 1)] })).toBe(false);
  });

  it("refuses too many rings, too many lots, an oversized lot and an oversized request", async () => {
    const small = ring(5);
    expect(ok({ ...base, boundary: Array.from({ length: SETBACK_LIMITS.maxRings + 1 }, () => small) })).toBe(false);
    const lot = (i: number, n = 5) => ({ id: `l${i}`, coordinates: [ring(n)] });
    expect(ok({ ...base, lots: Array.from({ length: SETBACK_LIMITS.maxLots }, (_, i) => lot(i)) })).toBe(true);
    expect(ok({ ...base, lots: Array.from({ length: SETBACK_LIMITS.maxLots + 1 }, (_, i) => lot(i)) })).toBe(false);
    expect(ok({ ...base, lots: [lot(0, SETBACK_LIMITS.maxLotVertices + 1)] })).toBe(false);
    // Each lot within its own cap, the request over the total.
    const heavy = Array.from({ length: 51 }, (_, i) => lot(i, SETBACK_LIMITS.maxLotVertices));
    expect(heavy.length * SETBACK_LIMITS.maxLotVertices).toBeGreaterThan(SETBACK_LIMITS.maxTotalVertices);
    expect(ok({ ...base, lots: heavy })).toBe(false);
  });

  it("the costliest request the schema admits is bounded by the work budget, and says which lots it left", async () => {
    // 2,000-vertex boundary; 40 lots of 200 vertices each = the 10,000-vertex total.
    const lots = Array.from({ length: 40 }, (_, i) => ({ id: `l${i}`, coordinates: [ring(SETBACK_LIMITS.maxLotVertices, -97, 32, 0.0005)] }));
    const body = { setbackFeet: 25, boundary: [ring(SETBACK_LIMITS.maxBoundaryVertices, -97, 32, 0.01)], lots };
    const parsed = setbackEnvelopeRequestSchema.parse(body);
    const started = performance.now();
    const result = await computeSetbackEnvelope(parsed);
    const elapsed = performance.now() - started;
    if (result.status !== "ok") throw new Error(result.status);
    // Without a budget this is 40 × 200 × ~2,000 = 16 million vertex pairs —
    // measured at over twenty seconds. Every lot here is over the per-lot cap.
    expect(result.counts).toEqual({ within: 0, outside: 0, unchecked: 40 });
    expect(result.lots[0].reason).toMatch(/more detail than one setback check covers/);
    // Generous: this measures "not a CPU sink", not a benchmark.
    expect(elapsed).toBeLessThan(3_000);
  });

  it("the total budget stops the checking part-way and the rest are unchecked, never passed", async () => {
    // Envelope of ~500 vertices; each 100-vertex lot costs ~50,000 pairs, so
    // twelve fit in 600,000 and the remaining eighteen do not.
    const lots = Array.from({ length: 30 }, (_, i) => ({ id: `l${i}`, coordinates: [ring(100, -97, 32, 0.0005)] }));
    const result = await computeSetbackEnvelope(
      setbackEnvelopeRequestSchema.parse({ setbackFeet: 25, boundary: [ring(500, -97, 32, 0.01)], lots }),
    );
    if (result.status !== "ok") throw new Error(result.status);
    expect(result.counts.within + result.counts.unchecked).toBe(30);
    expect(result.counts.within).toBeGreaterThan(0);
    expect(result.counts.unchecked).toBeGreaterThan(0);
    const firstUnchecked = result.lots.findIndex((l) => l.verdict === "unchecked");
    // Checked in order, then every later lot is unchecked.
    expect(result.lots.slice(firstUnchecked).every((l) => l.verdict === "unchecked")).toBe(true);
    expect(result.lots.slice(0, firstUnchecked).every((l) => l.verdict === "within")).toBe(true);
  });

  it("a plat-sized plan is checked in full: 300 eight-corner lots", async () => {
    const lots = Array.from({ length: 300 }, (_, i) => ({ id: `l${i}`, coordinates: [ring(9, -97 + (i % 20) * 0.0002 - 0.002, 32 + Math.floor(i / 20) * 0.0002 - 0.0015, 0.00008)] }));
    const result = await computeSetbackEnvelope(
      setbackEnvelopeRequestSchema.parse({ setbackFeet: 25, boundary: [ring(120, -97, 32, 0.01)], lots }),
    );
    expect(result.counts).toEqual({ within: 300, outside: 0, unchecked: 0 });
  });
});
