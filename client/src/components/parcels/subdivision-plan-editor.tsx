/**
 * Subdivision plan editor — mapbox-gl-draw (engine-neutral drawing tools,
 * MIT) on a MapLibre map over NAIP imagery (CT-2; MapLibre since W2).
 *
 * Brigid §1.2: "Multiple plans per parcel ('Plan A — 12 lots,' 'Plan B
 * — 8 lots, two estate'), so I can A/B them. Earl will redline whichever
 * I send him; I want the previous plans intact when he comes back two
 * weeks later asking why I changed the cul-de-sac."
 *
 * Wires to the existing SD-7 backend:
 *   GET    /api/plans/:planId       — load existing plan's GeoJSON
 *   PATCH  /api/plans/:planId       — save GeoJSON (keeps the drawing it replaces)
 *   POST   /api/subdivision/setback-envelope — the setback line and which
 *                                     lots cross it (computed server-side; no
 *                                     geometry library ships to the browser)
 *
 * Lot polygons get persisted to /api/plans/:planId; per-lot summary
 * (lotCount + totalAcres + totalRoadFeet) is measured server-side.
 * An earlier version opens to look at, with nothing to draw or save.
 */

import { useProperty } from "@/hooks/use-properties";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import * as mapboxgl from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import MapboxDraw from "@mapbox/mapbox-gl-draw";
import "@mapbox/mapbox-gl-draw/dist/mapbox-gl-draw.css";
import { Save, MapPin, Loader2, AlertTriangle } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { STYLE_URLS } from "@/lib/map-engine";
import { drawStylesForMapLibre } from "@/lib/map-draw-styles";
import { QueryErrorState } from "@/components/query-error-state";
import { useSetbackEnvelope, type SetbackCheckState } from "@/hooks/use-setback-envelope";

// mapbox-gl-draw finds the map canvas and control containers by class name;
// MapLibre uses the maplibregl- prefix. Point the draw tools at it once.
const drawClasses = (MapboxDraw as unknown as { constants: { classes: Record<string, string> } }).constants.classes;
drawClasses.CANVAS = "maplibregl-canvas";
drawClasses.CONTROL_BASE = "maplibregl-ctrl";
drawClasses.CONTROL_PREFIX = "maplibregl-ctrl-";
drawClasses.CONTROL_GROUP = "maplibregl-ctrl-group";
drawClasses.ATTRIBUTION = "maplibregl-ctrl-attrib";

/** Shows a drawing without letting it be picked up, moved or drawn on. */
const VIEW_ONLY_MODE: MapboxDraw.DrawCustomMode = {
  onSetup() {
    this.setActionableState({ trash: false, combineFeatures: false, uncombineFeatures: false });
    return {};
  },
  toDisplayFeatures(_state, feature, display) {
    display(feature);
  },
};

interface PlanResponse {
  plan: {
    id: string;
    name: string;
    versionNumber: number;
    status: string;
    parentParcelId: number;
    geojson: GeoJSON.FeatureCollection | null;
    lotCount: number | null;
    totalAcres: string | null;
    totalRoadFeet: number | null;
  };
}

interface ZoningInfo {
  zoningCode: string;
  zoningDescription: string;
  setbacks?: { front?: number; rear?: number; side?: number };
  minimumLotSize?: number;
}

interface ParcelSummary {
  id: number;
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
}

function csrfHeader(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return { "Content-Type": "application/json", "x-csrf-token": decodeURIComponent(m?.[1] ?? "") };
}

interface Props {
  planId: string;
  /** Optional initial map center; falls back to first feature centroid or US center. */
  defaultCenter?: [number, number];
  /** The person's role can look but not change. */
  readOnly?: boolean;
}

const KIND_OPTIONS = [
  { value: "lot", label: "Lot", color: "#3b82f6" },
  { value: "road_centerline", label: "Road", color: "#f59e0b" },
  { value: "parent_boundary", label: "Parent boundary", color: "#10b981" },
  { value: "setback_overlay", label: "Setback", color: "#a855f7" },
] as const;

export function SubdivisionPlanEditor({ planId, defaultCenter, readOnly = false }: Props) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<mapboxgl.Map | null>(null);
  const drawRef = useRef<MapboxDraw | null>(null);
  const [activeKind, setActiveKind] = useState<typeof KIND_OPTIONS[number]["value"]>("lot");
  const [dirty, setDirty] = useState(false);
  // True once the map's style has loaded: sources and layers can be added.
  const [styleReady, setStyleReady] = useState(false);
  // The features as they stand on the map after the user's edits; null until
  // the first edit, when the saved plan is still what is on screen.
  const [editedGeojson, setEditedGeojson] = useState<GeoJSON.FeatureCollection | null>(null);
  // The draw handlers are bound once; they read the kind chip through a ref.
  const activeKindRef = useRef(activeKind);
  useEffect(() => { activeKindRef.current = activeKind; }, [activeKind]);

  const planQuery = useQuery<PlanResponse>({
    queryKey: ["/api/plans", planId],
    queryFn: async () => {
      const res = await fetch(`/api/plans/${planId}`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  // Fetch parent parcel address — needed to look up zoning setbacks.
  // By id (DEFECT-0168). This asked for `/api/properties?id=N` — a param
  // the list route ignores — and read `.properties` off a `{ data }`
  // envelope, so the parent parcel was never found and the zoning setback
  // lookup never ran.
  const parcelQuery = useProperty(planQuery.data?.plan.parentParcelId ?? null);

  const parentParcel: ParcelSummary | null | undefined = parcelQuery.data;
  const fullAddress = parentParcel
    ? [parentParcel.address, parentParcel.city, parentParcel.state, parentParcel.zip].filter(Boolean).join(", ")
    : null;

  const zoningQuery = useQuery<ZoningInfo>({
    queryKey: ["/api/zoning/lookup", fullAddress],
    enabled: !!fullAddress,
    queryFn: async () => {
      const res = await fetch("/api/zoning/lookup", {
        method: "POST",
        credentials: "include",
        headers: csrfHeader(),
        body: JSON.stringify({ address: fullAddress }),
      });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
    staleTime: 30 * 60_000,
  });

  const setbacks = zoningQuery.data?.setbacks ?? null;
  // Use the largest of front/rear/side as the buffer distance for visualization.
  // (A precise treatment would buffer the parent-boundary's edges separately, but
  // a single-distance inward buffer is the right first cut.)
  const setbackFt = setbacks
    ? Math.max(setbacks.front ?? 0, setbacks.rear ?? 0, setbacks.side ?? 0)
    : null;

  const saveMutation = useMutation({
    mutationFn: async (geojson: GeoJSON.FeatureCollection) => {
      const res = await fetch(`/api/plans/${planId}`, {
        method: "PATCH",
        credentials: "include",
        headers: csrfHeader(),
        body: JSON.stringify({ geojson }),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: (data) => {
      toast({ title: "Plan saved", description: `Version ${data.plan?.versionNumber ?? "?"}` });
      queryClient.invalidateQueries({ queryKey: ["/api/plans", planId] });
      // The list under it shows the totals and the version just kept.
      queryClient.invalidateQueries({ queryKey: ["/api/parcels", data.plan?.parentParcelId, "plans"] });
      setDirty(false);
    },
    onError: (err: any) => toast({ title: "Save failed", description: err.message, variant: "destructive" }),
  });

  // Initialize map + draw once the container exists. While the plan loads the
  // component renders a Skeleton and the ref is null, so this must re-run when
  // the plan arrives — with `[]` deps it ran only on that first, loading
  // render and the editor never built a map.
  const planReady = !!planQuery.data;
  const earlier = planQuery.data?.plan.status === "superseded";
  const viewOnly = earlier || readOnly;
  useEffect(() => {
    if (!containerRef.current || mapRef.current) return;

    const map = new mapboxgl.Map({
      container: containerRef.current,
      style: STYLE_URLS.satellite,
      center: defaultCenter ?? [-98.5, 39.8],
      zoom: defaultCenter ? 16 : 4,
    });

    const draw = new MapboxDraw({
      displayControlsDefault: false,
      ...(viewOnly
        ? { defaultMode: "view_only", modes: { ...(MapboxDraw.modes as unknown as Record<string, MapboxDraw.DrawCustomMode>), view_only: VIEW_ONLY_MODE } }
        : { controls: { polygon: true, line_string: true, trash: true }, defaultMode: "simple_select" }),
      // MapLibre rejects the default theme's bare dash arrays (the line
      // layers never existed); see map-draw-styles.ts.
      styles: drawStylesForMapLibre(),
    });

    map.addControl(draw as any);
    map.addControl(new mapboxgl.NavigationControl(), "top-right");

    mapRef.current = map;
    drawRef.current = draw;

    map.on("load", () => setStyleReady(true));

    const onChange = () => {
      setDirty(true);
      setEditedGeojson(draw.getAll() as GeoJSON.FeatureCollection);
    };
    // mapbox-gl-draw fires its own event names, which MapLibre's typed
    // event map does not list; the runtime accepts any string.
    const onDraw = map.on.bind(map) as unknown as (type: string, fn: (e: any) => void) => void;
    onDraw("draw.create", (e: any) => {
      // Tag new features with the active kind.
      for (const f of e.features) {
        if (f && f.id) draw.setFeatureProperty(f.id as string, "kind", activeKindRef.current);
      }
      onChange();
    });
    onDraw("draw.update", onChange);
    onDraw("draw.delete", onChange);

    return () => {
      map.remove();
      mapRef.current = null;
      drawRef.current = null;
      setStyleReady(false);
    };
    // activeKind is read through activeKindRef, and a plan is one or the other
    // for as long as it is open, so neither is a dependency.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planReady]);

  // FW-5: the setback line and the lots that cross it. The geometry is
  // computed by the server from the shapes on the map (the user's edits once
  // there are any, the saved plan before that) and the zoning setback.
  const setback = useSetbackEnvelope(editedGeojson ?? planQuery.data?.plan.geojson, setbackFt);

  // The buildable envelope to draw: only ever the server's answer for the
  // shapes on screen now. While a check is pending or has failed there is no
  // envelope, and the overlay is emptied rather than left showing the last one.
  const envelope = useMemo(
    () => (setback.kind === "result" && setback.result.status === "ok" ? setback.result.envelope : null),
    [setback],
  );
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReady) return;
    const data: GeoJSON.FeatureCollection = { type: "FeatureCollection", features: envelope ? [envelope] : [] };
    const existing = map.getSource("setback-overlay") as mapboxgl.GeoJSONSource | undefined;
    if (existing) {
      existing.setData(data);
    } else if (envelope) {
      map.addSource("setback-overlay", { type: "geojson", data });
      // Buildable envelope: parent boundary minus setback, as a translucent
      // purple band with a dashed edge.
      map.addLayer({
        id: "setback-overlay-fill",
        type: "fill",
        source: "setback-overlay",
        paint: { "fill-color": "#a855f7", "fill-opacity": 0.10 },
      });
      map.addLayer({
        id: "setback-overlay-line",
        type: "line",
        source: "setback-overlay",
        paint: { "line-color": "#a855f7", "line-width": 2, "line-dasharray": [3, 2] },
      });
    }
  }, [styleReady, envelope]);

  // Load existing plan GeoJSON when query resolves.
  useEffect(() => {
    const draw = drawRef.current;
    const map = mapRef.current;
    if (!draw || !map || !planQuery.data?.plan.geojson) return;
    draw.deleteAll();
    draw.add(planQuery.data.plan.geojson);
    setEditedGeojson(null);

    // Center on first feature if we have one and no defaultCenter was provided.
    if (!defaultCenter) {
      const first = planQuery.data.plan.geojson.features?.[0];
      if (first?.geometry) {
        try {
          const bounds = new mapboxgl.LngLatBounds();
          collectCoords(first.geometry as any, (c) => bounds.extend(c as [number, number]));
          map.fitBounds(bounds, { padding: 40, duration: 0 });
        } catch {/* ignore */}
      }
    }
    setDirty(false);
  }, [planQuery.data?.plan.id, defaultCenter]);

  const handleSave = () => {
    const draw = drawRef.current;
    if (!draw) return;
    const fc = draw.getAll() as GeoJSON.FeatureCollection;
    // Ensure each feature has a kind property (default to lot).
    fc.features = fc.features.map((f) => {
      const kind = (f.properties as any)?.kind ?? "lot";
      return { ...f, properties: { ...(f.properties ?? {}), kind } };
    });
    saveMutation.mutate(fc);
  };

  if (planQuery.isLoading) return <Skeleton className="h-96" />;
  if (planQuery.error || !planQuery.data) {
    return <Card><CardContent className="py-8 text-sm text-muted-foreground">Could not load plan.</CardContent></Card>;
  }

  const plan = planQuery.data.plan;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-base">
          <MapPin className="w-4 h-4 text-primary" aria-hidden="true" />
          {plan.name}
          <Badge variant="outline" className="text-xs">v{plan.versionNumber}</Badge>
        </CardTitle>
        <CardDescription>
          {earlier
            ? "An earlier version, kept as it was. You can look at it, not change it."
            : readOnly
              ? "Your role can look at this plan but not change it."
              : "Draw each lot and the middle line of each road. Saving a changed drawing keeps the one before it as an earlier version."}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-2">
        {/* FW-5: zoning + setback summary */}
        {zoningQuery.data && (
          <div className="flex items-center justify-between gap-3 p-2 rounded-md bg-acr-accent/5 border border-acr-accent/20 text-xs">
            <div className="flex items-center gap-2">
              <Badge variant="outline" className="text-xs">{zoningQuery.data.zoningCode}</Badge>
              <span className="text-muted-foreground">{zoningQuery.data.zoningDescription}</span>
              {setbacks && (
                <span className="text-muted-foreground">
                  · setbacks F{setbacks.front ?? "—"} / R{setbacks.rear ?? "—"} / S{setbacks.side ?? "—"} ft
                </span>
              )}
            </div>
            <SetbackStatus state={setback} />
          </div>
        )}
        {setback.kind === "error" && (
          <QueryErrorState
            compact
            error={setback.error}
            onRetry={setback.retry}
            isRetrying={setback.isRetrying}
            title="Setbacks not checked"
            testId="setback-check-error"
          />
        )}
        {!viewOnly && <div className="flex items-center gap-2 flex-wrap">
          <span className="text-xs text-muted-foreground">Drawing as:</span>
          {KIND_OPTIONS.map((k) => (
            <button
              key={k.value}
              type="button"
              onClick={() => setActiveKind(k.value)}
              className={`text-xs px-2 py-1 rounded-md border transition-colors ${
                activeKind === k.value ? "border-primary bg-primary/10" : "border-border hover:border-primary/40"
              }`}
              style={{ borderLeft: `4px solid ${k.color}` }}
            >
              {k.label}
            </button>
          ))}
          <div className="ml-auto flex items-center gap-2">
            {dirty && <span className="text-xs text-acr-warning">Unsaved changes</span>}
            <Button size="sm" disabled={!dirty || saveMutation.isPending} onClick={handleSave}>
              {saveMutation.isPending ? (
                <><Loader2 className="w-3.5 h-3.5 mr-1 animate-spin" /> Saving…</>
              ) : (
                <><Save className="w-3.5 h-3.5 mr-1" /> Save plan</>
              )}
            </Button>
          </div>
        </div>}
        <div ref={containerRef} className="h-96 w-full rounded-md border" />
        {!viewOnly && (
          <p className="text-xs text-muted-foreground">
            Use the polygon tool on the map controls to draw lots. Use the line tool for roads.
            The trash icon deletes selected features. The plan's acres and road length are measured
            from the drawing when you save. They are not a survey.
          </p>
        )}
      </CardContent>
    </Card>
  );
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The setback check, in words, beside the zoning summary. Every state that is
 * not a completed check says so: nothing here reads as "no violations" unless
 * the server checked the shapes on screen and found none.
 */
function SetbackStatus({ state }: { state: SetbackCheckState }) {
  if (state.kind === "no_setback") return null;
  if (state.kind === "no_boundary") {
    return (
      <span className="text-muted-foreground" data-testid="setback-status-no-boundary">
        Setbacks not checked — draw a parent boundary
      </span>
    );
  }
  if (state.kind === "pending") {
    return (
      <span className="flex items-center gap-2" role="status" data-testid="setback-status-pending">
        <span className="sr-only">Checking setbacks</span>
        <Skeleton className="h-4 w-36" aria-hidden="true" />
      </span>
    );
  }
  if (state.kind === "error") {
    return (
      <span className="flex items-center gap-1 text-acr-warning font-semibold" data-testid="setback-status-error">
        <AlertTriangle className="w-3 h-3" aria-hidden="true" />
        Setbacks not checked
      </span>
    );
  }

  const { result, lotsNotSent } = state;
  if (result.status === "boundary_invalid") {
    return (
      <span className="flex items-center gap-1 text-acr-warning font-semibold" data-testid="setback-status-invalid">
        <AlertTriangle className="w-3 h-3" aria-hidden="true" />
        Setbacks not checked — {result.reason}
      </span>
    );
  }
  if (result.status === "no_buildable_area") {
    return (
      <span className="flex items-center gap-1 text-acr-warning font-semibold" data-testid="setback-status-no-area">
        <AlertTriangle className="w-3 h-3" aria-hidden="true" />
        A {result.setbackFeet} ft setback leaves no buildable area inside this boundary
      </span>
    );
  }

  const violations = result.counts.outside;
  const notChecked = result.counts.unchecked + lotsNotSent;
  if (violations === 0 && notChecked === 0) {
    if (result.counts.within === 0) return null;
    return (
      <span className="text-muted-foreground" data-testid="setback-status-clear">
        {plural(result.counts.within, "lot clears", "lots clear")} the setback
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1 text-acr-warning font-semibold" data-testid="setback-status-result">
      <AlertTriangle className="w-3 h-3" aria-hidden="true" />
      {[
        violations > 0 ? `${plural(violations, "lot violates", "lots violate")} setback` : null,
        notChecked > 0 ? `${plural(notChecked, "lot", "lots")} not checked` : null,
      ].filter(Boolean).join(" · ")}
    </span>
  );
}

function collectCoords(geom: any, push: (c: number[]) => void) {
  if (!geom) return;
  if (geom.type === "Point") push(geom.coordinates);
  else if (geom.type === "LineString") geom.coordinates.forEach(push);
  else if (geom.type === "Polygon") geom.coordinates.forEach((ring: number[][]) => ring.forEach(push));
  else if (geom.type === "MultiPolygon")
    geom.coordinates.forEach((poly: number[][][]) => poly.forEach((ring: number[][]) => ring.forEach(push)));
}
