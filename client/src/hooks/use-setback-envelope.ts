/**
 * The setback check for the subdivision plan editor, asked of the server.
 *
 * The editor used to shrink the parent boundary and test each lot in the
 * browser, which put a whole geometry engine in the customer bundle. It now
 * sends the shapes to `POST /api/subdivision/setback-envelope` and renders the
 * answer.
 *
 * The one promise this hook makes: `result` is only ever the answer for the
 * shapes on screen RIGHT NOW. While the user is still editing (the debounce
 * has not settled), while the request is in flight, and after a failure, the
 * state is `pending` or `error` — never the previous answer. A setback line
 * for a boundary the user has since moved would be a drawing of something
 * that is not there, and a violation count from before the last edit would
 * read as a verdict on the current plan.
 */

import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import {
  SETBACK_ENVELOPE_PATH,
  type SetbackEnvelopeRequest,
  type SetbackEnvelopeResult,
} from "@shared/subdivision/setbackEnvelope";

/** How long the shapes must hold still before the server is asked. */
export const SETBACK_DEBOUNCE_MS = 400;

export interface SetbackRequestPlan {
  body: SetbackEnvelopeRequest;
  /**
   * Lots the plan holds that are not single polygons. They are not sent and
   * so not checked; the editor says so rather than leaving them out silently.
   */
  lotsNotSent: number;
}

/**
 * Turn the editor's features into the request, or say why there is none:
 * `"no_setback"` when zoning gives no setback distance to apply, and
 * `"no_boundary"` when the plan has no polygon tagged as the parent boundary.
 */
export function buildSetbackRequest(
  fc: GeoJSON.FeatureCollection | null | undefined,
  setbackFeet: number | null,
): SetbackRequestPlan | "no_setback" | "no_boundary" {
  if (setbackFeet === null || !Number.isFinite(setbackFeet) || setbackFeet <= 0) return "no_setback";
  const features = fc?.features ?? [];
  const boundary = features.find(
    (f) => f.properties?.kind === "parent_boundary" && f.geometry?.type === "Polygon",
  );
  if (!boundary || boundary.geometry.type !== "Polygon") return "no_boundary";

  const lots: SetbackEnvelopeRequest["lots"] = [];
  let lotsNotSent = 0;
  features.forEach((f, index) => {
    if (f.properties?.kind !== "lot") return;
    if (f.geometry?.type !== "Polygon") {
      lotsNotSent++;
      return;
    }
    lots.push({ id: f.id !== undefined && f.id !== null ? String(f.id) : `lot-${index}`, coordinates: f.geometry.coordinates });
  });
  return { body: { setbackFeet, boundary: boundary.geometry.coordinates, lots }, lotsNotSent };
}

export type SetbackCheckState =
  /** Zoning gives no setback distance: there is nothing to check. */
  | { kind: "no_setback" }
  /** There is a setback, but no parent boundary to measure it from. */
  | { kind: "no_boundary" }
  /** Waiting for the shapes to settle, or for the server's answer. */
  | { kind: "pending" }
  /** The check did not happen. Nothing is known about the lots. */
  | { kind: "error"; error: Error; retry: () => void; isRetrying: boolean }
  /** The server's answer for exactly the shapes on screen. */
  | { kind: "result"; result: SetbackEnvelopeResult; lotsNotSent: number };

export function useSetbackEnvelope(
  fc: GeoJSON.FeatureCollection | null | undefined,
  setbackFeet: number | null,
): SetbackCheckState {
  const plan = useMemo(() => buildSetbackRequest(fc, setbackFeet), [fc, setbackFeet]);
  const liveKey = typeof plan === "string" ? null : JSON.stringify(plan.body);

  // The request the server is asked about trails the live shapes by the
  // debounce, so a drag asks once when it stops rather than on every frame.
  const [settledKey, setSettledKey] = useState<string | null>(null);
  useEffect(() => {
    if (liveKey === null) {
      setSettledKey(null);
      return;
    }
    const timer = setTimeout(() => setSettledKey(liveKey), SETBACK_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [liveKey]);

  const query = useQuery<SetbackEnvelopeResult, Error>({
    queryKey: [SETBACK_ENVELOPE_PATH, settledKey],
    enabled: settledKey !== null,
    queryFn: async () => {
      const res = await apiRequest("POST", SETBACK_ENVELOPE_PATH, JSON.parse(settledKey as string));
      return res.json();
    },
    // The answer is a pure function of the request, so it never goes stale;
    // a failure is shown with a retry rather than retried behind the user.
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
  });

  if (plan === "no_setback") return { kind: "no_setback" };
  if (plan === "no_boundary") return { kind: "no_boundary" };
  // Still editing: the query below is keyed to the PREVIOUS shapes.
  if (liveKey !== settledKey) return { kind: "pending" };
  if (query.error && !query.isFetching) {
    return { kind: "error", error: query.error, retry: () => void query.refetch(), isRetrying: false };
  }
  if (query.error) return { kind: "error", error: query.error, retry: () => {}, isRetrying: true };
  if (!query.data) return { kind: "pending" };
  return { kind: "result", result: query.data, lotsNotSent: plan.lotsNotSent };
}
