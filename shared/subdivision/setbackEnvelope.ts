/**
 * The wire contract of `POST /api/subdivision/setback-envelope` — types and
 * limits only, so the browser can import it without pulling a geometry
 * library after it. The computation is server/services/subdivision/setbackEnvelope.ts.
 */

import type { Feature, MultiPolygon, Polygon, Position } from "geojson";

export const SETBACK_ENVELOPE_PATH = "/api/subdivision/setback-envelope";

/**
 * Hard limits. The endpoint computes on caller-supplied geometry, so every
 * dimension that drives CPU has a ceiling. They sit well above anything a plat
 * needs (a surveyed boundary is tens of vertices, a setback is tens of feet)
 * and keep the request under the 1 MB JSON body limit.
 */
export const SETBACK_LIMITS = {
  /** Largest setback distance accepted, in feet. */
  maxSetbackFeet: 1_000,
  /** Rings in one polygon (1 outer + holes). */
  maxRings: 21,
  /** Vertices across all rings of the parent boundary. */
  maxBoundaryVertices: 2_000,
  /** Lots checked per request. */
  maxLots: 500,
  /** Vertices across all rings of one lot. */
  maxLotVertices: 200,
  /** Vertices across the whole request. */
  maxTotalVertices: 10_000,
  /**
   * Budget for comparing lots with the envelope, in vertex pairs (a lot's
   * vertices × the envelope's). The comparison costs about a microsecond a
   * pair, and the envelope can have several times the boundary's vertices
   * (every inside corner becomes an arc), so the request's size alone does not
   * bound it. A lot over `maxLotCheckWork`, and every lot after the request's
   * `maxTotalCheckWork` is spent, comes back `unchecked` — said, not skipped.
   * 300 lots of 8 corners against a 150-vertex envelope is 360,000.
   */
  maxLotCheckWork: 150_000,
  maxTotalCheckWork: 600_000,
} as const;

export interface SetbackEnvelopeRequest {
  /** Setback distance in feet. */
  setbackFeet: number;
  /** The parent boundary: GeoJSON Polygon coordinates. */
  boundary: Position[][];
  /** Lots to check: GeoJSON Polygon coordinates plus the caller's own id for each. */
  lots: Array<{ id: string; coordinates: Position[][] }>;
}

export type LotVerdict = "within" | "outside" | "unchecked";

export interface LotSetbackResult {
  id: string;
  verdict: LotVerdict;
  /** Present when the verdict is `unchecked`: why this lot could not be checked. */
  reason?: string;
}

interface SetbackResultBase {
  setbackFeet: number;
  lots: LotSetbackResult[];
  counts: Record<LotVerdict, number>;
}

export type SetbackEnvelopeResult =
  | (SetbackResultBase & {
      status: "ok";
      /** The buildable envelope: the parent boundary shrunk inward by the setback. */
      envelope: Feature<Polygon | MultiPolygon>;
    })
  | (SetbackResultBase & {
      /** The setback is at least as deep as the parcel: nothing is left to build on. */
      status: "no_buildable_area";
      envelope: null;
    })
  | (SetbackResultBase & {
      /** The parent boundary is not a simple polygon; nothing was computed. */
      status: "boundary_invalid";
      envelope: null;
      reason: string;
    });
