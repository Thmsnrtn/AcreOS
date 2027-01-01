/**
 * The earlier drawings of a subdivision plan.
 *
 * Saving a new drawing keeps the one it replaces as a row of its own in
 * `subdivision_plans`: status "superseded", with `versionOf` in its GeoJSON
 * naming the plan it belonged to. That status is not one a person can choose
 * (it is not in SUBDIVISION_PLAN_STATUSES), so an earlier drawing can't be sent
 * to the county or marked recorded.
 *
 * Every read that means "the customer's plans" uses `livePlan()`; a read that
 * leaves it out would count each earlier drawing as one more plan
 * (tests/unit/subdivisionPlanVersions.test.ts).
 */
import { and, eq, ne, sql, type SQL } from "drizzle-orm";
import { subdivisionPlans } from "@shared/schema";
import { areaAcres, localProjection, type AreaGeometry, type Position } from "../landData/geometry";

export const SUPERSEDED = "superseded";
type Drawing = NonNullable<typeof subdivisionPlans.$inferSelect["geojson"]>;

/** A plan as the customer knows it, not one of its earlier drawings. */
export const livePlan = (): SQL => ne(subdivisionPlans.status, SUPERSEDED);

/** The plan an earlier drawing belonged to; null on a live plan. */
export const versionOf = sql<string | null>`${subdivisionPlans.geojson} ->> 'versionOf'`;

/** The earlier drawings of one plan. */
export const versionsOf = (planId: string): SQL | undefined =>
  and(eq(subdivisionPlans.status, SUPERSEDED), sql`${versionOf} = ${planId}`);

const FEET_PER_METRE = 1 / 0.3048;
const measured = (n: number): number | null => (Number.isFinite(n) && n > 0 ? n : null);

function acresOf(geometry: Drawing["features"][number]["geometry"]): number | null {
  if (geometry.type === "LineString") return null;
  try {
    return measured(areaAcres(geometry as AreaGeometry));
  } catch {
    return null; // Not a shape that can be measured.
  }
}

function feetOf(geometry: Drawing["features"][number]["geometry"]): number | null {
  if (geometry.type !== "LineString") return null;
  try {
    const points = geometry.coordinates as Position[];
    const xy = points.map(localProjection(points[0][0], points[0][1]).fwd);
    return measured(xy.slice(1).reduce((m, p, i) => m + Math.hypot(p[0] - xy[i][0], p[1] - xy[i][1]), 0) * FEET_PER_METRE);
  } catch {
    return null;
  }
}

/** Typed figures count as typed; the rest is measured from the drawing. One shape with neither makes the total unknown, not short. */
function total(shapes: Array<{ typed: number | undefined; drawn: number | null }>, places: number): number | null {
  if (shapes.length === 0) return null;
  let typed = 0;
  let drawn = 0;
  for (const s of shapes) {
    if (s.typed !== undefined && Number.isFinite(s.typed)) typed += s.typed;
    else if (s.drawn !== null) drawn += s.drawn;
    else return null;
  }
  return typed + Number(drawn.toFixed(places));
}

/** What a drawing holds. A total is null when there is nothing to total or a shape can't be measured. */
export function measureDrawing(drawing: Drawing | null | undefined) {
  const features = drawing?.features ?? [];
  const lots = features.filter((f) => f.properties?.kind === "lot");
  const roads = features.filter((f) => f.properties?.kind === "road_centerline");
  return {
    lotCount: lots.length,
    roadCount: roads.length,
    totalAcres: total(lots.map((f) => ({ typed: f.properties.areaAcres, drawn: acresOf(f.geometry) })), 2),
    totalRoadFeet: total(roads.map((f) => ({ typed: f.properties.frontageFeet, drawn: feetOf(f.geometry) })), 0),
  };
}

/** The columns that store it. */
export function drawingColumns(drawing: Drawing | null | undefined) {
  const m = measureDrawing(drawing);
  return {
    lotCount: m.lotCount || null,
    totalRoadFeet: m.totalRoadFeet || null,
    totalAcres: m.totalAcres ? String(m.totalAcres) : null,
  };
}
