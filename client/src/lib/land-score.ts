import { landCreditScale } from "@shared/land-score/parts";

/** One saved score, as `GET /api/land-credit/property/:id` returns it. */
export interface SavedLandScore {
  overallScore?: number | null;
  grade?: string | null;
  createdAt: string;
  scoreBreakdown?: {
    factors?: Record<string, { score?: number; weight?: number }>;
    factorProvenance?: Record<string, Record<string, { status?: string; source?: string }>>;
  } | null;
}

/** A saved score on the 300–850 scale, or null when the row holds none. */
export function savedScore(row: SavedLandScore | null | undefined): number | null {
  const overall = row?.overallScore;
  return typeof overall === "number" && Number.isFinite(overall) ? landCreditScale(overall) : null;
}

/** "soilQuality" → "Soil quality" */
const partName = (key: string): string => {
  const words = key.replace(/([A-Z])/g, " $1").toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
};

export interface ScoreParts {
  measured: Array<{ name: string; source: string | null }>;
  assumed: string[];
}

/** Which parts of one dimension were measured for this property. Null on a score saved before that was kept. */
export function partsOf(row: SavedLandScore | null | undefined, dimension: string): ScoreParts | null {
  const parts = row?.scoreBreakdown?.factorProvenance?.[dimension];
  if (!parts) return null;
  const all = Object.entries(parts);
  return {
    measured: all.filter(([, p]) => p.status === "measured").map(([key, p]) => ({ name: partName(key), source: p.source ?? null })),
    assumed: all.filter(([, p]) => p.status !== "measured").map(([key]) => partName(key)),
  };
}

/** "3 of 29 parts measured. The rest are assumed." */
export function measuredLine(row: SavedLandScore | null | undefined): string | null {
  const parts = Object.keys(row?.scoreBreakdown?.factorProvenance ?? {}).map((d) => partsOf(row, d)!);
  const measured = parts.reduce((n, p) => n + p.measured.length, 0);
  const total = parts.reduce((n, p) => n + p.measured.length + p.assumed.length, 0);
  return total === 0 ? null : `${measured} of ${total} parts measured for this property. The rest are assumed.`;
}
