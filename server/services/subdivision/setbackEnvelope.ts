/**
 * Setback envelope for the subdivision plan editor — the geometry the editor
 * used to compute in the browser.
 *
 * The editor drew the buildable envelope by shrinking the plan's parent
 * boundary inward by the zoning setback (`turf.buffer` with a negative
 * distance) and counted the lots not wholly inside it (`turf.booleanWithin`).
 * `turf.buffer` is JSTS underneath, and that one import put the whole geometry
 * engine in the customer bundle. The computation lives here now; the client
 * asks `POST /api/subdivision/setback-envelope` and draws what comes back.
 *
 * This module is pure: it reads the geometry it is handed and nothing else —
 * no database, no organization, no clock.
 *
 * WHAT IS THE SAME AS THE BROWSER VERSION, AND WHAT IS NOT
 *
 *   · The envelope is the same call with the same arguments
 *     (`buffer(boundary, -(feet × 0.3048) / 1000, { units: "kilometers" })`),
 *     so its coordinates are identical.
 *   · A lot's verdict starts from the same `booleanWithin(lot, envelope)`.
 *   · Three outcomes the browser version reported as "no violations" are now
 *     named for what they are:
 *       1. a setback that swallows the whole parcel (buffer returns nothing)
 *          is `no_buildable_area`, not zero violations;
 *       2. a lot whose check threw is `unchecked`, not a pass;
 *       3. a lot that covers a HOLE in the envelope is `outside`.
 *          `booleanWithin` tests the lot against the envelope's rings and
 *          answers `true` for a lot that swallows an interior ring whole.
 *   · A boundary that crosses or touches itself is refused
 *     (`boundary_invalid`). An inward offset of such a ring has no single
 *     meaning, and JSTS will return *a* polygon for it without complaint.
 */

import { z } from "zod";
import { booleanWithin, buffer, intersect, area, featureCollection, polygon } from "@turf/turf";
import type { Feature, MultiPolygon, Polygon, Position } from "geojson";
import {
  SETBACK_LIMITS,
  type LotSetbackResult,
  type LotVerdict,
  type SetbackEnvelopeRequest,
  type SetbackEnvelopeResult,
} from "@shared/subdivision/setbackEnvelope";

export { SETBACK_LIMITS };
export type { LotSetbackResult, LotVerdict, SetbackEnvelopeRequest, SetbackEnvelopeResult };

const positionSchema = z
  .array(z.number().finite())
  .min(2)
  .max(3)
  .refine((p) => p[0] >= -180 && p[0] <= 180 && p[1] >= -90 && p[1] <= 90, {
    message: "A position must be [longitude, latitude] in degrees",
  });

const ringSchema = z.array(positionSchema).min(4);

const vertexCount = (rings: Position[][]): number => rings.reduce((n, r) => n + r.length, 0);

export const setbackEnvelopeRequestSchema = z
  .object({
    /** Setback distance in feet (the editor sends the largest of front/rear/side). */
    setbackFeet: z.number().finite().positive().max(SETBACK_LIMITS.maxSetbackFeet),
    /** The parent boundary: GeoJSON Polygon coordinates. */
    boundary: z
      .array(ringSchema)
      .min(1)
      .max(SETBACK_LIMITS.maxRings)
      .refine((rings) => vertexCount(rings) <= SETBACK_LIMITS.maxBoundaryVertices, {
        message: `The parent boundary may have at most ${SETBACK_LIMITS.maxBoundaryVertices} vertices`,
      }),
    /** Lots to check: each is GeoJSON Polygon coordinates plus the caller's id for it. */
    lots: z
      .array(
        z.object({
          id: z.string().min(1).max(120),
          coordinates: z
            .array(ringSchema)
            .min(1)
            .max(SETBACK_LIMITS.maxRings)
            .refine((rings) => vertexCount(rings) <= SETBACK_LIMITS.maxLotVertices, {
              message: `A lot may have at most ${SETBACK_LIMITS.maxLotVertices} vertices`,
            }),
        }),
      )
      .max(SETBACK_LIMITS.maxLots),
  })
  .refine(
    (body) =>
      vertexCount(body.boundary) + body.lots.reduce((n, l) => n + vertexCount(l.coordinates), 0) <=
      SETBACK_LIMITS.maxTotalVertices,
    { message: `A request may carry at most ${SETBACK_LIMITS.maxTotalVertices} vertices in total` },
  );

// The schema's output must be exactly the shared wire type the client sends.
type Parsed = z.infer<typeof setbackEnvelopeRequestSchema>;
const _parsedIsWire: SetbackEnvelopeRequest = {} as Parsed;
const _wireIsParsed: Parsed = {} as SetbackEnvelopeRequest;
void _parsedIsWire;
void _wireIsParsed;

// ── Ring validity ───────────────────────────────────────────────────────────

/** Sign of the turn a→b→c: >0 left, <0 right, 0 collinear. */
function orient(a: Position, b: Position, c: Position): number {
  const v = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  return v > 0 ? 1 : v < 0 ? -1 : 0;
}

/** c lies on the closed segment a–b, given a, b, c are collinear. */
function onSegment(a: Position, b: Position, c: Position): boolean {
  return (
    Math.min(a[0], b[0]) <= c[0] &&
    c[0] <= Math.max(a[0], b[0]) &&
    Math.min(a[1], b[1]) <= c[1] &&
    c[1] <= Math.max(a[1], b[1])
  );
}

/** The closed segments p1–p2 and q1–q2 share at least one point (crossing OR touching). */
function segmentsMeet(p1: Position, p2: Position, q1: Position, q2: Position): boolean {
  const o1 = orient(p1, p2, q1);
  const o2 = orient(p1, p2, q2);
  const o3 = orient(q1, q2, p1);
  const o4 = orient(q1, q2, p2);
  if (o1 !== o2 && o3 !== o4) return true;
  if (o1 === 0 && onSegment(p1, p2, q1)) return true;
  if (o2 === 0 && onSegment(p1, p2, q2)) return true;
  if (o3 === 0 && onSegment(q1, q2, p1)) return true;
  if (o4 === 0 && onSegment(q1, q2, p2)) return true;
  return false;
}

const samePoint = (a: Position, b: Position): boolean => a[0] === b[0] && a[1] === b[1];

/**
 * Why a polygon's rings are not a simple polygon, or null when they are.
 *
 * Simple here means: every ring is closed, has at least three distinct
 * corners, and no two edges anywhere in the polygon share a point other than
 * the corner that joins two consecutive edges of the same ring. That refuses
 * a ring that crosses itself (a bow-tie), a ring that touches itself at a
 * vertex or along an edge, a spike that doubles back, and a hole that touches
 * or crosses the outer ring or another hole.
 *
 * Exact comparisons, no tolerance: the coordinates are the caller's own
 * doubles, and "nearly touching" is a valid polygon.
 */
function polygonDefect(rings: Position[][]): string | null {
  const cleaned: Position[][] = [];
  for (const ring of rings) {
    if (ring.length < 4) return "a ring has fewer than four positions";
    if (!samePoint(ring[0], ring[ring.length - 1])) return "a ring is not closed";
    // Drop the closing position and consecutive repeats: a doubled vertex is
    // the same polygon, and a zero-length edge would "touch" its neighbours.
    const open: Position[] = [];
    for (let i = 0; i < ring.length - 1; i++) {
      if (open.length === 0 || !samePoint(open[open.length - 1], ring[i])) open.push(ring[i]);
    }
    while (open.length > 1 && samePoint(open[0], open[open.length - 1])) open.pop();
    if (open.length < 3) return "a ring has fewer than three distinct corners";
    cleaned.push(open);
  }

  for (let r = 0; r < cleaned.length; r++) {
    const ring = cleaned[r];
    const n = ring.length;
    for (let i = 0; i < n; i++) {
      const a1 = ring[i];
      const a2 = ring[(i + 1) % n];
      // The edge that follows this one shares the corner a2 with it. That
      // shared corner is allowed; folding straight back over this edge is not.
      const a3 = ring[(i + 2) % n];
      if (orient(a1, a2, a3) === 0 && (a1[0] - a2[0]) * (a3[0] - a2[0]) + (a1[1] - a2[1]) * (a3[1] - a2[1]) > 0) {
        return "the outline doubles back on itself";
      }
      for (let j = i + 2; j < n; j++) {
        if (i === 0 && j === n - 1) continue; // first and last edge are neighbours
        if (segmentsMeet(a1, a2, ring[j], ring[(j + 1) % n])) {
          return "the outline crosses or touches itself";
        }
      }
      for (let s = r + 1; s < cleaned.length; s++) {
        const other = cleaned[s];
        for (let j = 0; j < other.length; j++) {
          if (segmentsMeet(a1, a2, other[j], other[(j + 1) % other.length])) {
            return "two rings of the outline cross or touch";
          }
        }
      }
    }
  }
  return null;
}

// ── The computation ─────────────────────────────────────────────────────────

/** Feet → the kilometre distance the editor has always passed to `buffer`. */
function setbackFeetToKilometers(feet: number): number {
  return (feet * 0.3048) / 1000;
}

function tally(lots: LotSetbackResult[]): Record<LotVerdict, number> {
  const counts: Record<LotVerdict, number> = { within: 0, outside: 0, unchecked: 0 };
  for (const l of lots) counts[l.verdict]++;
  return counts;
}

/** Each interior ring of the envelope, as its own polygon. */
function envelopeHoles(envelope: Feature<Polygon | MultiPolygon>): Feature<Polygon>[] {
  const polys =
    envelope.geometry.type === "Polygon" ? [envelope.geometry.coordinates] : envelope.geometry.coordinates;
  const holes: Feature<Polygon>[] = [];
  for (const rings of polys) for (const hole of rings.slice(1)) holes.push(polygon([hole]));
  return holes;
}

const vertexTotal = (polys: Position[][][]): number =>
  polys.reduce((n, rings) => n + rings.reduce((m, r) => m + r.length, 0), 0);

function checkLot(
  lot: { id: string; coordinates: Position[][] },
  envelope: Feature<Polygon | MultiPolygon>,
  holes: Feature<Polygon>[],
): LotSetbackResult {
  const defect = polygonDefect(lot.coordinates);
  if (defect) return { id: lot.id, verdict: "unchecked", reason: `This lot's outline is not a simple shape: ${defect}.` };
  try {
    const lotFeature = polygon(lot.coordinates);
    if (!booleanWithin(lotFeature, envelope)) return { id: lot.id, verdict: "outside" };
    // booleanWithin answers true for a lot that swallows an interior ring of
    // the envelope whole. Ground inside a hole is not buildable.
    for (const hole of holes) {
      const overlap = intersect(featureCollection([lotFeature, hole]));
      if (overlap && area(overlap) > 0) return { id: lot.id, verdict: "outside" };
    }
    return { id: lot.id, verdict: "within" };
  } catch {
    return { id: lot.id, verdict: "unchecked", reason: "This lot's shape could not be compared with the setback line." };
  }
}

/** Let other requests run. A plan with hundreds of lots is checked in slices. */
const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const SLICE_MS = 20;

/**
 * Compute the buildable envelope and each lot's verdict. Never rejects on
 * geometry: a shape that cannot be computed comes back as a named status or an
 * `unchecked` lot, never as an exception and never as a pass.
 *
 * The caller is expected to have parsed the input with
 * `setbackEnvelopeRequestSchema`; the size limits live there.
 */
export async function computeSetbackEnvelope(input: SetbackEnvelopeRequest): Promise<SetbackEnvelopeResult> {
  const { setbackFeet } = input;
  const unchecked = (reason: string): LotSetbackResult[] =>
    input.lots.map((l) => ({ id: l.id, verdict: "unchecked" as const, reason }));

  const defect = polygonDefect(input.boundary);
  if (defect) {
    const lots = unchecked("The parent boundary is not a simple shape, so no setback line was drawn.");
    return {
      status: "boundary_invalid",
      setbackFeet,
      envelope: null,
      reason: `The parent boundary is not a simple shape: ${defect}.`,
      lots,
      counts: tally(lots),
    };
  }

  let envelope: Feature<Polygon | MultiPolygon> | undefined;
  try {
    // Negative distance shrinks the polygon inward.
    envelope = buffer(polygon(input.boundary), -setbackFeetToKilometers(setbackFeet), { units: "kilometers" });
  } catch {
    const lots = unchecked("The setback line could not be computed for this boundary.");
    return {
      status: "boundary_invalid",
      setbackFeet,
      envelope: null,
      reason: "The setback line could not be computed for this boundary.",
      lots,
      counts: tally(lots),
    };
  }

  if (!envelope) {
    // The setback reaches the middle of the parcel from every side. No lot can
    // sit inside an envelope that does not exist.
    const lots: LotSetbackResult[] = input.lots.map((l) => ({ id: l.id, verdict: "outside" }));
    return { status: "no_buildable_area", setbackFeet, envelope: null, lots, counts: tally(lots) };
  }

  const holes = envelopeHoles(envelope);
  const envelopeVertices = vertexTotal(
    envelope.geometry.type === "Polygon" ? [envelope.geometry.coordinates] : envelope.geometry.coordinates,
  );
  const lots: LotSetbackResult[] = [];
  let workLeft: number = SETBACK_LIMITS.maxTotalCheckWork;
  let sliceStarted = performance.now();
  for (const lot of input.lots) {
    const work = envelopeVertices * vertexTotal([lot.coordinates]);
    if (work > SETBACK_LIMITS.maxLotCheckWork || work > workLeft) {
      lots.push({
        id: lot.id,
        verdict: "unchecked",
        reason: "This plan has more detail than one setback check covers, so this lot was not compared with the line.",
      });
      continue;
    }
    workLeft -= work;
    lots.push(checkLot(lot, envelope, holes));
    if (performance.now() - sliceStarted > SLICE_MS) {
      await yieldToEventLoop();
      sliceStarted = performance.now();
    }
  }
  return { status: "ok", setbackFeet, envelope, lots, counts: tally(lots) };
}
