/**
 * An earlier drawing of a plan shares the plans table, so a read that means
 * "the customer's plans" and forgets `livePlan()` counts it as one more plan.
 * This reads every query on that table in the server. It also pins that no
 * request can choose or leave the status that marks one.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { SUBDIVISION_PLAN_STATUSES } from "@shared/schema";
import { listServerSources, REPO_ROOT } from "../helpers/serverPopulation";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { measureDrawing, SUPERSEDED } from "../../server/services/subdivision/planVersions";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

/** Reads that take in earlier drawings on purpose, and why. */
const TAKES_VERSIONS: Record<string, { reads: number; why: string }> = {
  "server/routes-subdivision-plans.ts": { reads: 3, why: "the list nests them, one opens by id, and a change to one is refused" },
  "server/storage/sampleSeedRepo.ts": { reads: 1, why: "clearing the sample book removes a parcel's plans, earlier drawings too" },
};

/** Each `.from(subdivisionPlans)` with the where clause after it. */
function readsOf(src: string): string[] {
  return src.split(/\.from\(\s*subdivisionPlans\s*\)/).slice(1).map((after) => after.slice(0, 320).split(/;|\.from\(/)[0]);
}

describe("earlier drawings are not plans", () => {
  it("every read of the plans table leaves them out, or is listed here", () => {
    const loose: Record<string, number> = {};
    let read = 0;
    for (const file of listServerSources()) {
      const rel = path.relative(REPO_ROOT, file).split(path.sep).join("/");
      for (const query of readsOf(stripComments(fs.readFileSync(file, "utf8")))) {
        read++;
        if (!query.includes("livePlan()")) loose[rel] = (loose[rel] ?? 0) + 1;
      }
    }
    expect(read, "the scan found too few reads: it went blind").toBeGreaterThanOrEqual(8);
    expect(loose).toEqual(Object.fromEntries(Object.entries(TAKES_VERSIONS).map(([f, v]) => [f, v.reads])));
  });

  it("no raw SQL reads the table where the scan can't see it", () => {
    const raw = listServerSources().filter((f) => /\b(from|join)\s+"?subdivision_plans\b/i.test(stripComments(fs.readFileSync(f, "utf8"))));
    expect(raw.map((f) => path.relative(REPO_ROOT, f))).toEqual([]);
  });

  it("the status that marks one is not a status a person can set", () => {
    expect(SUBDIVISION_PLAN_STATUSES as readonly string[]).not.toContain(SUPERSEDED);
  });
});

describe("measuring a drawing", () => {
  const acre = 4046.8564224;
  const metre = 1 / (6_371_008.8 * (Math.PI / 180));
  /** A square of `acres`, near Llano, Texas. */
  const square = (acres: number) => {
    const lat = 30.75;
    const h = Math.sqrt(acres * acre) * metre;
    const w = h / Math.cos(lat * (Math.PI / 180));
    return { type: "Polygon" as const, coordinates: [[[-98.7, lat], [-98.7 + w, lat], [-98.7 + w, lat + h], [-98.7, lat + h], [-98.7, lat]]] };
  };
  const road = (feet: number) => ({ type: "LineString" as const, coordinates: [[-98.7, 30.75], [-98.7, 30.75 + feet * 0.3048 * metre]] });
  type F = NonNullable<Parameters<typeof measureDrawing>[0]>["features"][number];
  const drawing = (...features: Array<[F["properties"], F["geometry"]]>) =>
    measureDrawing({ type: "FeatureCollection", features: features.map(([properties, geometry]) => ({ type: "Feature", properties, geometry })) });

  it("totals the lots' acres and the roads' length, and not the parcel's outline", () => {
    const m = drawing([{ kind: "lot" }, square(5)], [{ kind: "lot" }, square(2.5)], [{ kind: "road_centerline" }, road(1200)], [{ kind: "parent_boundary" }, square(100)]);
    expect(m).toMatchObject({ lotCount: 2, roadCount: 1, totalRoadFeet: 1200 });
    expect(m.totalAcres).toBeCloseTo(7.5, 1);
  });

  it("a typed figure counts as typed", () => {
    expect(drawing([{ kind: "lot", areaAcres: 4 }, square(5)], [{ kind: "road_centerline", frontageFeet: 120.5 }, road(900)])).toMatchObject({ totalAcres: 4, totalRoadFeet: 120.5 });
  });

  it("one shape that can't be measured makes the total unknown, never short", () => {
    const line = { type: "LineString" as const, coordinates: [[-98.7, 30.75]] };
    expect(drawing([{ kind: "lot" }, square(5)], [{ kind: "lot" }, line], [{ kind: "road_centerline" }, line])).toMatchObject({ lotCount: 2, totalAcres: null, totalRoadFeet: null });
    expect(measureDrawing(null)).toEqual({ lotCount: 0, roadCount: 0, totalAcres: null, totalRoadFeet: null });
  });
});
