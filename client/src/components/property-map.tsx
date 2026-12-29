import { useRef, useEffect, useState, useCallback } from "react";
import * as mapboxgl from "maplibre-gl";
import { MapPin, Maximize2, Minimize2, Mountain, Satellite, Map as MapIcon, Play, Pause, Layers, ChevronDown, ChevronUp, Loader2, Ruler, Square, Camera, Download, X, Clipboard, MapPinned, BarChart3, CircleDot, Database, Box, TreePine, Tractor, Sun, Clock, Wind, Compass, TrendingUp, TrendingDown, Minus as MinusIcon, RefreshCw, CheckCircle2, AlertTriangle } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Slider } from "@/components/ui/slider";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Label } from "@/components/ui/label";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Badge } from "@/components/ui/badge";
import { Separator } from "@/components/ui/separator";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { useToast } from "@/hooks/use-toast";
import { useDynamicMapLayers, buildArcGISRasterTileUrl, isArcGISMapServerUrl, type MapLayer } from "@/hooks/use-dynamic-map-layers";
import { clientLogger } from "@/lib/clientLogger";
import { okOrThrow } from "@/lib/fetch-honesty";
import { useIsMobile } from "@/hooks/use-mobile";
import { OverlayLegend } from "@/components/maps/OverlayLegend";
import { ParcelOwnerCard, type ParcelPick } from "@/components/maps/ParcelOwnerCard";
import {
  STYLE_URLS,
  isMapEngineConfigured,
  ensureDemSource,
  safeBeforeId,
  applySolarSky,
  buildingsSourceAvailable,
  contourTileUrl,
  LABEL_FONT,
  LABEL_FONT_ITALIC,
  naipStaticImageUrl,
  lngLatToMercator,
  NAIP_ATTRIBUTION,
  type MapStyleName,
} from "@/lib/map-engine";
import "maplibre-gl/dist/maplibre-gl.css";
import { formatDate } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { todayForInput } from "@/lib/calendar-date";

type MapStyle = MapStyleName;

const MAP_STYLES = STYLE_URLS;

// FEMA migrated the public NFHL service off the old "gis" + "nfhl" path (now
// a WebSEAL gateway that returns an HTML error page) to `/arcgis/` — same fix
// as the server-side broker (server/services/data-source-broker.ts,
// open-data-provider.ts healthCheck). Keep this on the `/arcgis/` host; the
// propertyMapFemaUrl source-shape test forbids the dead path re-appearing.
const FEMA_NFHL_URL = "https://hazards.fema.gov/arcgis/rest/services/public/NFHL/MapServer";
// Flood Hazard Zones layer index on the /arcgis/ NFHL service. Layer 28 is the
// layer the server-side broker queries successfully on this host (flood zones:
// FLD_ZONE/ZONE_SUBTY/STATIC_BFE), so the tile export pins to it rather than
// relying on the service's default visible-layer set.
const FEMA_NFHL_FLOOD_LAYER = 28;
const USGS_LAND_USE_URL = "https://www.sciencebase.gov/arcgis/rest/services/Catalog/5f9637fad34eb2e5df3d40a2/MapServer";
const USDA_CDL_URL = "https://nassgeodata.gmu.edu/arcgis/rest/services/CropScapeService/WMS_CroplandRaster/MapServer";
const USDA_CLU_URL = "https://gis.sc.egov.usda.gov/appgeodb/rest/services/common_land_unit/MapServer";
const USGS_HILLSHADE_URL = "https://carto.nationalmap.gov/arcgis/rest/services/USGSShadedReliefOnly/MapServer";
const USGS_TOPO_URL = "https://basemap.nationalmap.gov/arcgis/rest/services/USGSTopo/MapServer";
// Open-Data Phase 1 (docs/company/open-data-program.md): wetlands + soil
// overlays. Both public-domain federal services, verified 2026-07-13.
const USFWS_NWI_URL = "https://fwspublicservices.wim.usgs.gov/wetlandsmapservice/rest/services/Wetlands/MapServer";
const USDA_SSURGO_WMS_TILES =
  "https://SDMDataAccess.sc.egov.usda.gov/Spatial/SDM.wms?SERVICE=WMS&VERSION=1.1.1&REQUEST=GetMap&LAYERS=MapunitPoly&STYLES=&SRS=EPSG:3857&BBOX={bbox-epsg-3857}&WIDTH=256&HEIGHT=256&FORMAT=image/png&TRANSPARENT=TRUE";

const LAYER_STORAGE_KEY = "property-map-layers";

// Mobile overlay perf budget (Krieger #6): stacking FEMA + NLCD + CDL +
// hillshade rasters on a throttled phone blows the LCP/TTI budget. Cap the
// number of concurrently-active HEAVY raster overlays on mobile; when a toggle
// would exceed it, evict the oldest-enabled raster (FIFO) and tell the
// customer "showing N of M". Desktop is uncapped.
const MOBILE_MAX_ACTIVE_RASTERS = 3;

// The heavy raster overlays subject to the mobile budget. propertyHeatmap is a
// lightweight fill; terrainContours/osmBuildings are vector — none count here.
const HEAVY_RASTER_LAYERS = [
  "femaFloodZone",
  "zoningDistricts",
  "usdaCropland",
  "usdaClu",
  "usgsHillshade",
  "hypsometricHillshade",
  "slopeGradient",
  "nwiWetlands",
  "ssurgoSoils",
] as const;
type HeavyRasterLayer = (typeof HEAVY_RASTER_LAYERS)[number];

function isHeavyRaster(key: string): key is HeavyRasterLayer {
  return (HEAVY_RASTER_LAYERS as readonly string[]).includes(key);
}
const MEASUREMENT_UNITS_KEY = "property-map-measurement-units";

// Per-layer load lifecycle. Free federal/state GIS servers (FEMA NFHL, USDA
// WMS, USGS) flake regularly; a silent failure makes the whole product feel
// broken. We track loading -> ready -> error per raster SOURCE id so each
// toggle gets honest feedback + a retry, instead of an overlay that just never
// appears. Maps a raster source id to its customer-facing name.
type LayerLoadStatus = "loading" | "ready" | "error";
const OVERLAY_SOURCE_LABELS: Record<string, string> = {
  "fema-flood": "FEMA Flood Zones",
  // The raster at USGS_LAND_USE_URL is NLCD LAND COVER (forest / crop /
  // developed …), not zoning. It was labelled "Zoning Districts", which a buyer
  // reads as a legal land-use designation it is not.
  "zoning-land-use": "Land cover (USGS NLCD)",
  "usda-cdl": "USDA Cropland",
  "usda-clu": "USDA Farm Units",
  "usgs-hillshade": "USGS Hillshade",
  "nwi-wetlands": "USFWS Wetlands",
  "ssurgo-soils": "USDA Soil Survey",
};

type MeasurementMode = "none" | "distance" | "area";
type MeasurementUnits = "imperial" | "metric";

interface MeasurementPoint {
  lng: number;
  lat: number;
  marker?: mapboxgl.Marker;
}

function loadMeasurementUnits(): MeasurementUnits {
  try {
    const stored = localStorage.getItem(MEASUREMENT_UNITS_KEY);
    if (stored === "metric" || stored === "imperial") {
      return stored;
    }
  } catch {
    clientLogger.info("Could not load measurement units from localStorage");
  }
  return "imperial";
}

function saveMeasurementUnits(units: MeasurementUnits): void {
  try {
    localStorage.setItem(MEASUREMENT_UNITS_KEY, units);
  } catch {
    clientLogger.info("Could not save measurement units to localStorage");
  }
}

function calculateDistance(points: MeasurementPoint[]): number {
  if (points.length < 2) return 0;
  let totalDistance = 0;
  for (let i = 0; i < points.length - 1; i++) {
    const from = points[i];
    const to = points[i + 1];
    const R = 6371000;
    const lat1 = from.lat * Math.PI / 180;
    const lat2 = to.lat * Math.PI / 180;
    const deltaLat = (to.lat - from.lat) * Math.PI / 180;
    const deltaLng = (to.lng - from.lng) * Math.PI / 180;
    const a = Math.sin(deltaLat / 2) * Math.sin(deltaLat / 2) +
              Math.cos(lat1) * Math.cos(lat2) *
              Math.sin(deltaLng / 2) * Math.sin(deltaLng / 2);
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    totalDistance += R * c;
  }
  return totalDistance;
}

function calculatePolygonArea(points: MeasurementPoint[]): number {
  if (points.length < 3) return 0;
  const R = 6371000;
  let area = 0;
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const lat1 = points[i].lat * Math.PI / 180;
    const lat2 = points[j].lat * Math.PI / 180;
    const lng1 = points[i].lng * Math.PI / 180;
    const lng2 = points[j].lng * Math.PI / 180;
    area += (lng2 - lng1) * (2 + Math.sin(lat1) + Math.sin(lat2));
  }
  area = Math.abs(area * R * R / 2);
  return area;
}

function formatDistance(meters: number, units: MeasurementUnits): string {
  if (units === "metric") {
    if (meters >= 1000) {
      return `${(meters / 1000).toFixed(2)} km`;
    }
    return `${meters.toFixed(0)} m`;
  }
  const feet = meters * 3.28084;
  if (feet >= 5280) {
    return `${(feet / 5280).toFixed(2)} mi`;
  }
  return `${feet.toFixed(0)} ft`;
}

function formatArea(sqMeters: number, units: MeasurementUnits): string {
  if (units === "metric") {
    if (sqMeters >= 10000) {
      return `${(sqMeters / 10000).toFixed(2)} ha`;
    }
    return `${sqMeters.toFixed(0)} m²`;
  }
  const acres = sqMeters / 4046.86;
  if (acres >= 1) {
    return `${acres.toFixed(2)} acres`;
  }
  const sqFeet = sqMeters * 10.7639;
  return `${sqFeet.toFixed(0)} sq ft`;
}

// ── Solar Geometry Engine ─────────────────────────────────────────────────────
// Implements the Spencer (1971) solar position algorithm with equation-of-time
// correction for accurate sun azimuth/altitude at any lat/lng/time.

interface SolarPosition {
  azimuth: number;   // 0–360° compass bearing (0=N, 90=E, 180=S, 270=W)
  altitude: number;  // –90 to 90° (0=horizon, 90=zenith, negative=below horizon)
  sunrise: number;   // fractional hours in approximate local solar time
  sunset: number;
  isDaytime: boolean;
  phase: "night" | "astronomical" | "nautical" | "civil" | "golden" | "day";
}

function calculateSolarPosition(lat: number, lng: number, hourOfDay: number): SolarPosition {
  const d2r = Math.PI / 180;
  const r2d = 180 / Math.PI;

  const now = new Date();
  const dayOfYear = Math.floor(
    (now.getTime() - new Date(now.getFullYear(), 0, 0).getTime()) / (1000 * 60 * 60 * 24)
  );

  // Solar declination via Spencer (1971)
  const B = (2 * Math.PI * (dayOfYear - 1)) / 365;
  const declinationRad =
    (0.006918 - 0.399912 * Math.cos(B) + 0.070257 * Math.sin(B) -
      0.006758 * Math.cos(2 * B) + 0.000907 * Math.sin(2 * B) -
      0.002697 * Math.cos(3 * B) + 0.00148 * Math.sin(3 * B));

  // Equation of time (minutes)
  const eot =
    229.18 * (0.000075 + 0.001868 * Math.cos(B) - 0.032077 * Math.sin(B) -
      0.014615 * Math.cos(2 * B) - 0.04089 * Math.sin(2 * B));

  // Timezone offset from longitude (approximate)
  const tzOffset = Math.round(lng / 15);
  const solarNoon = 12 - (lng - tzOffset * 15) / 15 - eot / 60;

  const hourAngleRad = (hourOfDay - solarNoon) * 15 * d2r;
  const latRad = lat * d2r;

  // Solar altitude (elevation)
  const sinAlt =
    Math.sin(latRad) * Math.sin(declinationRad) +
    Math.cos(latRad) * Math.cos(declinationRad) * Math.cos(hourAngleRad);
  const altitude = Math.asin(Math.max(-1, Math.min(1, sinAlt))) * r2d;

  // Solar azimuth (compass bearing, 0=N, clockwise)
  const cosAz =
    (Math.sin(declinationRad) - Math.sin(latRad) * sinAlt) /
    (Math.cos(latRad) * Math.cos(Math.asin(sinAlt) || 0.0001));
  let azimuth = Math.acos(Math.max(-1, Math.min(1, cosAz))) * r2d;
  if (hourAngleRad > 0) azimuth = 360 - azimuth;
  azimuth = (azimuth + 360) % 360;

  // Sunrise / sunset
  const cosHasr = -Math.tan(latRad) * Math.tan(declinationRad);
  let sunrise = 6, sunset = 18;
  if (Math.abs(cosHasr) <= 1) {
    const hasr = (Math.acos(cosHasr) * r2d) / 15;
    sunrise = solarNoon - hasr;
    sunset = solarNoon + hasr;
  }

  // Sun phase
  let phase: SolarPosition["phase"] = "night";
  if (altitude > 0) phase = altitude < 6 ? "civil" : altitude < 12 ? "golden" : "day";
  else if (altitude > -6) phase = "civil";
  else if (altitude > -12) phase = "nautical";
  else if (altitude > -18) phase = "astronomical";

  return { azimuth, altitude, sunrise, sunset, isDaytime: altitude > 0, phase };
}

function formatSolarTime(hours: number): string {
  const totalMins = Math.max(0, hours) * 60;
  const h = Math.floor(totalMins / 60) % 24;
  const m = Math.round(totalMins % 60);
  const period = h < 12 ? "AM" : "PM";
  const displayH = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${displayH}:${m.toString().padStart(2, "0")} ${period}`;
}

function getSkyGradientClass(phase: SolarPosition["phase"]): string {
  switch (phase) {
    case "night": return "from-muted via-acr-accent to-muted";
    case "astronomical": return "from-muted via-acr-accent to-muted";
    case "nautical": return "from-acr-accent via-acr-accent to-acr-accent";
    case "civil": return "from-acr-warn via-acr-neg to-acr-warn";
    case "golden": return "from-acr-warn via-acr-warn to-acr-warn";
    case "day": return "from-acr-accent via-acr-accent to-acr-accent";
  }
}

// ── Elevation Profile ─────────────────────────────────────────────────────────

interface ElevationPoint {
  distance: number; // metres from start
  elevation: number; // metres above sea level (from Mapbox terrain)
}

function sampleElevationAlongLine(
  mapRef: mapboxgl.Map,
  points: MeasurementPoint[],
  samples = 60
): ElevationPoint[] {
  if (points.length < 2) return [];
  const totalDist = calculateDistance(points);
  const result: ElevationPoint[] = [];

  for (let i = 0; i <= samples; i++) {
    const t = i / samples;
    const targetDist = t * totalDist;
    let cumDist = 0;
    let segStart = points[0];
    let segEnd = points[points.length - 1];
    let segT = t;

    if (points.length > 2) {
      for (let j = 0; j < points.length - 1; j++) {
        const segDist = calculateDistance([points[j], points[j + 1]]);
        if (cumDist + segDist >= targetDist) {
          segStart = points[j];
          segEnd = points[j + 1];
          segT = segDist > 0 ? (targetDist - cumDist) / segDist : 0;
          break;
        }
        cumDist += segDist;
      }
    }

    const lng = segStart.lng + (segEnd.lng - segStart.lng) * segT;
    const lat = segStart.lat + (segEnd.lat - segStart.lat) * segT;
    const elevation = mapRef.queryTerrainElevation([lng, lat]) ?? 0;
    result.push({ distance: t * totalDist, elevation });
  }
  return result;
}

function ElevationProfileOverlay({
  points,
  totalDistance,
  units,
  onClose,
}: {
  points: ElevationPoint[];
  totalDistance: number;
  units: MeasurementUnits;
  onClose: () => void;
}) {
  if (points.length < 2) return null;
  const elevations = points.map((p) => p.elevation);
  const minElev = Math.min(...elevations);
  const maxElev = Math.max(...elevations);
  const elevRange = maxElev - minElev;

  // Calculate cumulative gain/loss
  let gainM = 0, lossM = 0;
  for (let i = 1; i < elevations.length; i++) {
    const diff = elevations[i] - elevations[i - 1];
    if (diff > 0) gainM += diff;
    else lossM += Math.abs(diff);
  }

  const toDisplay = (m: number) =>
    units === "metric" ? `${m.toFixed(0)}m` : `${(m * 3.28084).toFixed(0)}ft`;

  const W = 260, H = 56;
  const pathData = points
    .map((p, i) => {
      const x = (p.distance / (totalDistance || 1)) * W;
      const y =
        H - ((p.elevation - minElev) / (elevRange || 1)) * (H - 8) - 4;
      return `${i === 0 ? "M" : "L"} ${x.toFixed(1)} ${y.toFixed(1)}`;
    })
    .join(" ");
  const areaPath = `${pathData} L ${W} ${H} L 0 ${H} Z`;

  return (
    <div className="absolute bottom-20 left-1/2 -translate-x-1/2 z-docked bg-background/97 backdrop-blur-md rounded-xl shadow-2xl border border-border/60 p-3 w-80">
      <div className="flex items-center justify-between mb-2">
        <div className="flex items-center gap-1.5">
          <Mountain className="h-3.5 w-3.5 text-acr-warn" />
          <span className="text-xs font-semibold">Elevation Profile</span>
          <span className="text-micro text-muted-foreground">
            ({formatDistance(totalDistance, units)})
          </span>
        </div>
        <button aria-label="Close"
          onClick={onClose}
          className="text-muted-foreground hover:text-foreground transition-colors"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      <svg width={W} height={H} className="w-full overflow-visible mb-2">
        <defs>
          <linearGradient id="elev-grad" x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="#22c55e" stopOpacity="0.7" />
            <stop offset="100%" stopColor="#22c55e" stopOpacity="0.05" />
          </linearGradient>
        </defs>
        {/* Zero line */}
        {minElev <= 0 && (
          <line
            x1="0"
            y1={H - ((0 - minElev) / (elevRange || 1)) * (H - 8) - 4}
            x2={W}
            y2={H - ((0 - minElev) / (elevRange || 1)) * (H - 8) - 4}
            stroke="rgba(59,130,246,0.4)"
            strokeDasharray="3,2"
            strokeWidth="1"
          />
        )}
        <path d={areaPath} fill="url(#elev-grad)" />
        <path
          d={pathData}
          fill="none"
          stroke="#22c55e"
          strokeWidth="1.8"
          strokeLinejoin="round"
        />
      </svg>

      <div className="grid grid-cols-4 gap-1 text-micro">
        <div className="text-center">
          <div className="text-muted-foreground">Min</div>
          <div className="font-semibold">{toDisplay(minElev)}</div>
        </div>
        <div className="text-center">
          <div className="text-muted-foreground">Max</div>
          <div className="font-semibold">{toDisplay(maxElev)}</div>
        </div>
        <div className="text-center">
          <div className="text-acr-pos">↑ Gain</div>
          <div className="font-semibold text-acr-pos">{toDisplay(gainM)}</div>
        </div>
        <div className="text-center">
          <div className="text-acr-neg">↓ Loss</div>
          <div className="font-semibold text-acr-neg">{toDisplay(lossM)}</div>
        </div>
      </div>
    </div>
  );
}

// ── Compass Rose ──────────────────────────────────────────────────────────────

function CompassRose({ bearing }: { bearing: number }) {
  return (
    <div
      className="absolute bottom-12 right-3 z-docked pointer-events-none select-none"
      data-testid="compass-rose"
      title={`Bearing: ${Math.round(bearing)}°`}
    >
      <div
        className="w-11 h-11 relative"
        style={{ transform: `rotate(${-bearing}deg)` }}
      >
        <svg viewBox="0 0 44 44" className="w-full h-full drop-shadow-lg">
          <circle
            cx="22"
            cy="22"
            r="20"
            fill="rgba(0,0,0,0.55)"
            stroke="rgba(255,255,255,0.25)"
            strokeWidth="1"
          />
          {/* Tick marks */}
          {Array.from({ length: 8 }).map((_, i) => {
            const angle = (i * 45 * Math.PI) / 180;
            const inner = i % 2 === 0 ? 15 : 17;
            const outer = 20;
            return (
              <line
                key={i}
                x1={22 + inner * Math.sin(angle)}
                y1={22 - inner * Math.cos(angle)}
                x2={22 + outer * Math.sin(angle)}
                y2={22 - outer * Math.cos(angle)}
                stroke="rgba(255,255,255,0.4)"
                strokeWidth={i % 2 === 0 ? 1.5 : 0.8}
              />
            );
          })}
          {/* North arrow (red) */}
          <polygon points="22,3 19,20 25,20" fill="#ef4444" opacity="0.95" />
          {/* South arrow (white) */}
          <polygon points="22,41 19,24 25,24" fill="rgba(255,255,255,0.75)" />
          {/* Center hub */}
          <circle cx="22" cy="22" r="2.5" fill="white" />
          {/* N label */}
          <text
            x="22"
            y="2"
            textAnchor="middle"
            fontSize="5.5"
            fill="white"
            fontWeight="bold"
            dominantBaseline="hanging"
          >
            N
          </text>
        </svg>
      </div>
    </div>
  );
}

// ── Sun Control Panel ─────────────────────────────────────────────────────────

function SunControlPanel({
  lat,
  lng,
  sunHour,
  onSunHourChange,
  isAnimating,
  onToggleAnimation,
  onClose,
}: {
  lat: number;
  lng: number;
  sunHour: number;
  onSunHourChange: (h: number) => void;
  isAnimating: boolean;
  onToggleAnimation: () => void;
  onClose: () => void;
}) {
  const solar = calculateSolarPosition(lat, lng, sunHour);
  const gradient = getSkyGradientClass(solar.phase);

  const phaseLabel: Record<SolarPosition["phase"], string> = {
    night: "Night",
    astronomical: "Astro. Twilight",
    nautical: "Nautical Twilight",
    civil: "Civil Twilight",
    golden: "Golden Hour",
    day: "Daylight",
  };

  return (
    <div
      className="absolute bottom-28 right-3 z-dropdown bg-background/97 backdrop-blur-md rounded-xl shadow-2xl border border-border/60 p-3 w-60"
      data-testid="sun-control-panel"
    >
      <div className="flex items-center justify-between mb-2.5">
        <div className="flex items-center gap-1.5">
          <Sun className="h-3.5 w-3.5 text-acr-warn" />
          <span className="text-xs font-semibold">Solar Simulation</span>
        </div>
        <button aria-label="Close"
          onClick={onClose}
          className="text-muted-foreground hover:text-foreground transition-colors"
        >
          <X className="h-3.5 w-3.5" />
        </button>
      </div>

      {/* Sky gradient preview strip */}
      <div
        className={`h-12 rounded-card mb-2.5 bg-gradient-to-b ${gradient} flex items-center justify-center relative overflow-hidden`}
      >
        {solar.isDaytime && (
          <div
            className="absolute w-5 h-5 rounded-full bg-acr-warn-soft shadow-[0_0_12px_4px_rgba(253,224,71,0.8)] pointer-events-none"
            style={{
              left: `${(solar.azimuth / 360) * 100}%`,
              top: `${Math.max(8, 80 - solar.altitude)}%`,
              transform: "translate(-50%, -50%)",
            }}
          />
        )}
        <span className="text-white text-xs font-bold drop-shadow-md z-docked">
          {formatSolarTime(sunHour)}
        </span>
      </div>

      <Slider
        value={[sunHour]}
        onValueChange={([v]) => onSunHourChange(v)}
        min={0}
        max={23.75}
        step={0.25}
        className="mb-3"
        data-testid="sun-hour-slider"
      />

      <div className="grid grid-cols-3 gap-1 text-center mb-2.5">
        <div className="bg-muted/50 rounded p-1.5">
          <div className="text-[9px] text-muted-foreground">Azimuth</div>
          <div className="text-xs font-bold">{solar.azimuth.toFixed(0)}°</div>
        </div>
        <div className="bg-muted/50 rounded p-1.5">
          <div className="text-[9px] text-muted-foreground">Elevation</div>
          <div
            className={`text-xs font-bold ${solar.altitude > 0 ? "text-acr-warn" : "text-muted-foreground"}`}
          >
            {solar.altitude.toFixed(1)}°
          </div>
        </div>
        <div className="bg-muted/50 rounded p-1.5">
          <div className="text-[9px] text-muted-foreground">Phase</div>
          <div className="text-[9px] font-bold leading-tight">
            {phaseLabel[solar.phase]}
          </div>
        </div>
      </div>

      <div className="flex justify-between text-micro text-muted-foreground mb-2.5">
        <span>
          ☀ Rise: <strong>{formatSolarTime(solar.sunrise)}</strong>
        </span>
        <span>
          ☽ Set: <strong>{formatSolarTime(solar.sunset)}</strong>
        </span>
      </div>

      <div className="flex gap-1.5">
        <Button
          size="sm"
          variant={isAnimating ? "default" : "outline"}
          className="flex-1 h-7 text-xs gap-1"
          onClick={onToggleAnimation}
        >
          {isAnimating ? (
            <>
              <Pause className="h-3 w-3" /> Pause
            </>
          ) : (
            <>
              <Play className="h-3 w-3" /> Animate
            </>
          )}
        </Button>
        <Button aria-label="Reset to current time"
          size="sm"
          variant="ghost"
          className="h-7 text-xs px-2"
          onClick={() => onSunHourChange(new Date().getHours() + new Date().getMinutes() / 60)}
          title="Reset to current time"
        >
          <Clock className="h-3 w-3" />
        </Button>
      </div>
    </div>
  );
}

interface LayerState {
  femaFloodZone: boolean;
  propertyHeatmap: boolean;
  zoningDistricts: boolean;
  heatmapOpacity: number;
  osmBuildings: boolean;
  terrainContours: boolean;
  usdaCropland: boolean;
  usdaClu: boolean;
  usgsHillshade: boolean;
  hypsometricHillshade: boolean;
  slopeGradient: boolean;
  nwiWetlands: boolean;
  ssurgoSoils: boolean;
}

const DEFAULT_LAYER_STATE: LayerState = {
  femaFloodZone: false,
  propertyHeatmap: true,
  zoningDistricts: false,
  heatmapOpacity: 0.35,
  osmBuildings: false,
  terrainContours: false,
  usdaCropland: false,
  usdaClu: false,
  usgsHillshade: false,
  hypsometricHillshade: false,
  slopeGradient: false,
  nwiWetlands: false,
  ssurgoSoils: false,
};

function loadLayerState(): LayerState {
  try {
    const stored = localStorage.getItem(LAYER_STORAGE_KEY);
    if (stored) {
      return { ...DEFAULT_LAYER_STATE, ...JSON.parse(stored) };
    }
  } catch {
    clientLogger.info("Could not load layer state from localStorage");
  }
  return DEFAULT_LAYER_STATE;
}

function saveLayerState(state: LayerState): void {
  try {
    localStorage.setItem(LAYER_STORAGE_KEY, JSON.stringify(state));
  } catch {
    clientLogger.info("Could not save layer state to localStorage");
  }
}

// ── Boundary provenance / honesty signal ─────────────────────────────────────
//
// A parcel footprint can come from an AUTHORITATIVE surveyed/county-GIS polygon
// or from a DERIVED/INFERRED shape (a paid-aggregator best-guess, a cached
// snapshot of unknown vintage, or a synthetic box around a geocoded point).
// Rendering both with the same solid outline would lie to the user — they must
// be able to tell an inferred footprint from a real one at a glance.
//
// `boundarySource` mirrors the upstream parcel resolver's `source` field
// (server/services/parcel.ts: "county_gis" | "regrid" | "rapidapi" | "cache").
// Only "county_gis" is an authoritative surveyed/assessor boundary; everything
// else — and anything unrecognized or absent — is treated as APPROXIMATE and
// drawn dashed. Callers may also force the signal via `approximate` directly.
//
// Default posture is intentionally conservative: when provenance is UNKNOWN we
// default to dashed + "approximate", never solid. Honesty over flattery.
type BoundarySource =
  | "county_gis"
  | "regrid"
  | "rapidapi"
  | "cache"
  | "unknown"
  | (string & {});

/** The single source of truth for "is this footprint authoritative?". */
function isAuthoritativeBoundary(source: BoundarySource | undefined): boolean {
  return source === "county_gis";
}

/**
 * Resolve the honesty signal for a parcel. An explicit `approximate` flag wins;
 * otherwise we derive it from provenance, defaulting to approximate (dashed)
 * whenever the source is non-authoritative, unrecognized, or absent.
 */
function isApproximateBoundary(opts: {
  approximate?: boolean;
  boundarySource?: BoundarySource;
}): boolean {
  if (typeof opts.approximate === "boolean") return opts.approximate;
  return !isAuthoritativeBoundary(opts.boundarySource);
}

// Dash pattern for inferred outlines (in line-widths). Distinct enough from the
// solid authoritative outline to read instantly, subtle enough not to shout.
const APPROXIMATE_DASH_ARRAY: [number, number] = [2, 1.5];

interface PropertyBoundary {
  id: number;
  apn: string;
  name?: string;
  boundary: {
    type: "Polygon" | "MultiPolygon";
    coordinates: number[][][] | number[][][][];
  };
  centroid: {
    lat: number;
    lng: number;
  };
  status?: string;
  /** Upstream parcel resolver provenance — drives the dashed "approximate" outline. */
  boundarySource?: BoundarySource;
  /** Explicit override of the approximate-extent honesty signal. */
  approximate?: boolean;
}

interface PropertyMapProps {
  properties: PropertyBoundary[];
  selectedPropertyId?: number;
  onPropertySelect?: (propertyId: number) => void;
  height?: string;
  showLabels?: boolean;
  interactive?: boolean;
  enable3DTerrain?: boolean;
  showControls?: boolean;
  initialViewState?: {
    longitude: number;
    latitude: number;
    zoom: number;
    pitch?: number;
  };
}

const STATUS_COLORS: Record<string, string> = {
  prospect: "#fbbf24",
  due_diligence: "#f97316",
  offer_sent: "#8b5cf6",
  under_contract: "#3b82f6",
  owned: "#22c55e",
  listed: "#06b6d4",
  sold: "#6b7280",
  available: "#22c55e",
  default: "#22c55e",
};

// Measurement-tool marker color. Mapbox's built-in `Marker({ color })`
// rasterizes this into an inline SVG at construction and does NOT resolve CSS
// custom properties, so a `var(--…)` reference cannot be used here. This literal
// mirrors the theme brand/accent (`--acr-brand`); the marker is a transient
// measurement pin on the map canvas (not themed chrome), so a fixed brand-blue
// reads correctly in both light and dark map styles.
const MEASUREMENT_MARKER_COLOR = "#3b82f6";

interface NearbyParcelData {
  apn: string;
  boundary: GeoJSON.Geometry;
  centroid: { lat: number; lng: number };
  distance: number;
  acres?: number;
  owner?: string;
}

interface CompProperty {
  id: string;
  apn?: string;
  address?: string;
  salePrice?: number;
  saleDate?: string;
  acres?: number;
  pricePerAcre?: number;
  lat: number;
  lng: number;
  distance?: number;
  adjustedValue?: number;
  desirabilityScore?: number;
}

type NearbyRadius = "0.5" | "1" | "2" | "5";

const COMP_RECENCY_COLORS = {
  recent: "#22c55e",
  moderate: "#84cc16",
  older: "#eab308",
  old: "#f97316",
};

function getCompRecencyColor(saleDate?: string): string {
  if (!saleDate) return COMP_RECENCY_COLORS.old;
  const monthsAgo = (Date.now() - new Date(saleDate).getTime()) / (1000 * 60 * 60 * 24 * 30);
  if (monthsAgo <= 6) return COMP_RECENCY_COLORS.recent;
  if (monthsAgo <= 12) return COMP_RECENCY_COLORS.moderate;
  if (monthsAgo <= 24) return COMP_RECENCY_COLORS.older;
  return COMP_RECENCY_COLORS.old;
}

function getCompRecencyOpacity(saleDate?: string): number {
  if (!saleDate) return 0.5;
  const monthsAgo = (Date.now() - new Date(saleDate).getTime()) / (1000 * 60 * 60 * 24 * 30);
  if (monthsAgo <= 6) return 1;
  if (monthsAgo <= 12) return 0.85;
  if (monthsAgo <= 24) return 0.7;
  return 0.5;
}

export function PropertyMap({
  properties,
  selectedPropertyId,
  onPropertySelect,
  height = "400px",
  showLabels = true,
  interactive = true,
  enable3DTerrain = true,
  showControls = true,
  initialViewState,
}: PropertyMapProps) {
  const mapContainer = useRef<HTMLDivElement>(null);
  const map = useRef<mapboxgl.Map | null>(null);
  const [mapLoaded, setMapLoaded] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [currentStyle, setCurrentStyle] = useState<MapStyle>("satellite");
  const [isFlyoverActive, setIsFlyoverActive] = useState(false);
  const flyoverAnimationRef = useRef<number | null>(null);
  
  const [layerState, setLayerState] = useState<LayerState>(loadLayerState);
  const [isLayerPanelOpen, setIsLayerPanelOpen] = useState(false);
  // Real per-layer status keyed by raster source id (see OVERLAY_SOURCE_LABELS).
  const [layerStatus, setLayerStatus] = useState<Record<string, LayerLoadStatus>>({});
  // One error toast per layer per session — carrier-NAT-shared sessions must
  // not get spammed when a free GIS endpoint flaps.
  const erroredLayersRef = useRef<Set<string>>(new Set());
  
  const [measurementMode, setMeasurementMode] = useState<MeasurementMode>("none");
  const [measurementPoints, setMeasurementPoints] = useState<MeasurementPoint[]>([]);
  const [measurementUnits, setMeasurementUnits] = useState<MeasurementUnits>(loadMeasurementUnits);
  const [isExporting, setIsExporting] = useState(false);
  const measurementClickHandlerRef = useRef<((e: mapboxgl.MapMouseEvent) => void) | null>(null);
  
  const [nearbyParcels, setNearbyParcels] = useState<NearbyParcelData[]>([]);
  const [nearbyRadius, setNearbyRadius] = useState<NearbyRadius>("1");
  const [nearbyLoading, setNearbyLoading] = useState(false);
  const [showNearbyParcels, setShowNearbyParcels] = useState(false);
  const [nearbyPanelOpen, setNearbyPanelOpen] = useState(false);
  
  const [comps, setComps] = useState<CompProperty[]>([]);
  const [compsLoading, setCompsLoading] = useState(false);
  const [showComps, setShowComps] = useState(false);
  const [compsPanelOpen, setCompsPanelOpen] = useState(false);
  
  // Click-a-parcel owner lookup: the parcel the user tapped on the nearby-
  // parcels layer. The click handler is registered once per map instance and
  // reads the latest closure through this ref.
  const [pickedParcel, setPickedParcel] = useState<ParcelPick | null>(null);
  const parcelClickRef = useRef<(e: mapboxgl.MapMouseEvent) => void>(() => {});

  const compMarkersRef = useRef<mapboxgl.Marker[]>([]);
  const dynamicLayerIdsRef = useRef<Set<string>>(new Set());
  // FIFO activation order of heavy raster overlays — drives mobile eviction.
  const rasterActivationOrderRef = useRef<HeavyRasterLayer[]>([]);

  const { isMobile } = useIsMobile();
  const { toast } = useToast();
  
  const {
    layersByCategory: dynamicLayersByCategory,
    enabledLayers: dynamicEnabledLayers,
    isLoading: dynamicLayersLoading,
    toggleLayer: toggleDynamicLayer,
    setLayerOpacity: setDynamicLayerOpacity,
    isLayerEnabled: isDynamicLayerEnabled,
    getLayerOpacity: getDynamicLayerOpacity,
  } = useDynamicMapLayers();
  
  const [dynamicLayersSectionOpen, setDynamicLayersSectionOpen] = useState(false);
  const [is3DExtrudeMode, setIs3DExtrudeMode] = useState(false);

  // Solar simulation
  const initHour = new Date().getHours() + new Date().getMinutes() / 60;
  const [sunHour, setSunHour] = useState<number>(initHour);
  const [showSunPanel, setShowSunPanel] = useState(false);
  const [isSunAnimating, setIsSunAnimating] = useState(false);
  const sunAnimRef = useRef<number | null>(null);

  // Compass bearing (updated from map events)
  const [mapBearing, setMapBearing] = useState(0);

  // Elevation profile (distance measurement mode)
  const [elevationPoints, setElevationPoints] = useState<ElevationPoint[]>([]);
  const [showElevationProfile, setShowElevationProfile] = useState(false);

  const updateLayerState = useCallback((updates: Partial<LayerState>) => {
    setLayerState(prev => {
      const newState = { ...prev, ...updates };

      // Mobile overlay perf budget (Krieger #6): cap concurrently-active heavy
      // raster overlays. When a toggle-ON would exceed the cap, evict the
      // oldest-enabled raster (FIFO) so the newest stays, and toast the hint.
      // Keep the activation-order ref in sync on every toggle (both devices) so
      // eviction is correct the moment a session crosses the budget on mobile.
      const order = rasterActivationOrderRef.current;
      for (const key of Object.keys(updates) as (keyof LayerState)[]) {
        if (!isHeavyRaster(key)) continue;
        const turningOn = newState[key] === true;
        const idx = order.indexOf(key);
        if (turningOn && idx === -1) order.push(key);
        else if (!turningOn && idx !== -1) order.splice(idx, 1);
      }

      if (isMobile) {
        let active = HEAVY_RASTER_LAYERS.filter((k) => newState[k]);
        if (active.length > MOBILE_MAX_ACTIVE_RASTERS) {
          const evicted: HeavyRasterLayer[] = [];
          // Evict oldest-first until within budget. Don't evict a layer we just
          // turned on in THIS update — evict the older ones instead.
          const justTurnedOn = new Set(
            (Object.keys(updates) as (keyof LayerState)[]).filter(
              (k) => isHeavyRaster(k) && newState[k] === true,
            ) as HeavyRasterLayer[],
          );
          for (const key of [...order]) {
            if (active.length <= MOBILE_MAX_ACTIVE_RASTERS) break;
            if (justTurnedOn.has(key)) continue;
            if (!newState[key]) continue;
            (newState as Record<string, unknown>)[key] = false;
            evicted.push(key);
            const oi = order.indexOf(key);
            if (oi !== -1) order.splice(oi, 1);
            active = HEAVY_RASTER_LAYERS.filter((k) => newState[k]);
          }
          if (evicted.length > 0) {
            toast({
              title: `Showing ${MOBILE_MAX_ACTIVE_RASTERS} of ${HEAVY_RASTER_LAYERS.length} data layers`,
              description:
                "To keep the map fast on mobile, we turned off the oldest layer. Toggle layers off to add more.",
            });
          }
        }
      }

      saveLayerState(newState);
      return newState;
    });
  }, [isMobile, toast]);

  // ── Sky / Solar update ──────────────────────────────────────────────────────
  const updateSkyForTime = useCallback((hour: number) => {
    if (!map.current || !mapLoaded) return;
    const center = map.current.getCenter();
    const solar = calculateSolarPosition(center.lat, center.lng, hour);

    // MapLibre's style-level sky follows the sun's altitude.
    if (enable3DTerrain) applySolarSky(map.current, solar);
  }, [mapLoaded, enable3DTerrain]);

  // ── Hypsometric hillshade layer ─────────────────────────────────────────────
  const addHypsometricLayer = useCallback(() => {
    if (!map.current) return;
    const demSource = ensureDemSource(map.current);
    if (!map.current.getLayer("hypsometric-hillshade")) {
      map.current.addLayer(
        {
          id: "hypsometric-hillshade",
          type: "hillshade",
          source: demSource,
          paint: {
            "hillshade-exaggeration": 0.75,
            "hillshade-shadow-color": "#2d3a2e",
            "hillshade-highlight-color": "#f7f3e9",
            "hillshade-accent-color": "#8aad8a",
            "hillshade-illumination-direction": 315,
            "hillshade-illumination-anchor": "map",
          },
        },
        safeBeforeId(map.current, "waterway-label")
      );
    }
  }, []);

  const removeHypsometricLayer = useCallback(() => {
    if (!map.current) return;
    if (map.current.getLayer("hypsometric-hillshade"))
      map.current.removeLayer("hypsometric-hillshade");
  }, []);

  // ── Slope gradient layer ────────────────────────────────────────────────────
  const addSlopeGradientLayer = useCallback(() => {
    if (!map.current) return;
    // Use a steep-slope-accentuated hillshade as a slope proxy
    const demSource = ensureDemSource(map.current);
    if (!map.current.getLayer("slope-gradient")) {
      map.current.addLayer(
        {
          id: "slope-gradient",
          type: "hillshade",
          source: demSource,
          paint: {
            "hillshade-exaggeration": 1.2,
            "hillshade-shadow-color": "#7f1d1d",  // steep = dark red
            "hillshade-highlight-color": "#f0fdf4", // flat = white-green
            "hillshade-accent-color": "#d97706",    // mid-slope = amber
            "hillshade-illumination-direction": 270, // east-west gradient
            "hillshade-illumination-anchor": "viewport",
          },
        },
        safeBeforeId(map.current, "waterway-label")
      );
    }
  }, []);

  const removeSlopeGradientLayer = useCallback(() => {
    if (!map.current) return;
    if (map.current.getLayer("slope-gradient"))
      map.current.removeLayer("slope-gradient");
  }, []);

  // Honest per-layer status. Setting "loading" here is truthful (we just asked
  // for tiles); the map's sourcedata/error events (wired in the init effect)
  // flip it to "ready" or "error" based on what actually happened — no fake
  // fixed-duration spinner.
  const markLayerStatus = useCallback((sourceId: string, status: LayerLoadStatus) => {
    setLayerStatus((prev) => (prev[sourceId] === status ? prev : { ...prev, [sourceId]: status }));
  }, []);

  const addFemaFloodLayer = useCallback(() => {
    if (!map.current) return;

    markLayerStatus("fema-flood", "loading");

    if (!map.current.getSource("fema-flood")) {
      map.current.addSource("fema-flood", {
        type: "raster",
        tiles: [
          `${FEMA_NFHL_URL}/export?bbox={bbox-epsg-3857}&bboxSR=3857&imageSR=3857&size=256,256&format=png32&transparent=true&layers=show:${FEMA_NFHL_FLOOD_LAYER}&f=image`
        ],
        tileSize: 256,
        attribution: "FEMA NFHL"
      });
    }

    if (!map.current.getLayer("fema-flood-layer")) {
      const firstSymbolId = map.current.getStyle()?.layers?.find(l => l.type === "symbol")?.id;

      map.current.addLayer({
        id: "fema-flood-layer",
        type: "raster",
        source: "fema-flood",
        paint: {
          "raster-opacity": 0.7,
          "raster-fade-duration": 0
        }
      }, firstSymbolId);
    }

    map.current.setLayoutProperty("fema-flood-layer", "visibility", "visible");
  }, [markLayerStatus]);

  const removeFemaFloodLayer = useCallback(() => {
    if (!map.current) return;
    
    if (map.current.getLayer("fema-flood-layer")) {
      map.current.setLayoutProperty("fema-flood-layer", "visibility", "none");
    }
  }, []);

  const updateHeatmapOpacity = useCallback((opacity: number) => {
    if (!map.current) return;
    
    if (map.current.getLayer("property-fill")) {
      map.current.setPaintProperty("property-fill", "fill-opacity", opacity);
    }
  }, []);

  const togglePropertyHeatmap = useCallback((visible: boolean) => {
    if (!map.current) return;
    
    if (map.current.getLayer("property-fill")) {
      map.current.setLayoutProperty("property-fill", "visibility", visible ? "visible" : "none");
    }
    if (map.current.getLayer("property-outline")) {
      map.current.setLayoutProperty("property-outline", "visibility", visible ? "visible" : "none");
    }
    if (map.current.getLayer("property-outline-approximate")) {
      map.current.setLayoutProperty("property-outline-approximate", "visibility", visible ? "visible" : "none");
    }
  }, []);

  const addZoningLayer = useCallback(() => {
    if (!map.current) return;

    markLayerStatus("zoning-land-use", "loading");

    if (!map.current.getSource("zoning-land-use")) {
      map.current.addSource("zoning-land-use", {
        type: "raster",
        tiles: [
          `${USGS_LAND_USE_URL}/export?bbox={bbox-epsg-3857}&bboxSR=3857&imageSR=3857&size=256,256&format=png32&transparent=true&f=image`
        ],
        tileSize: 256,
        attribution: "USGS NLCD",
      });
    }

    if (!map.current.getLayer("zoning-land-use-layer")) {
      const firstSymbolId = map.current.getStyle()?.layers?.find(l => l.type === "symbol")?.id;
      map.current.addLayer({
        id: "zoning-land-use-layer",
        type: "raster",
        source: "zoning-land-use",
        paint: { "raster-opacity": 0.6, "raster-fade-duration": 0 },
      }, firstSymbolId);
    }

    map.current.setLayoutProperty("zoning-land-use-layer", "visibility", "visible");
  }, [markLayerStatus]);

  const removeZoningLayer = useCallback(() => {
    if (!map.current) return;
    if (map.current.getLayer("zoning-land-use-layer")) {
      map.current.setLayoutProperty("zoning-land-use-layer", "visibility", "none");
    }
  }, []);

  const handleZoningToggle = useCallback((checked: boolean) => {
    updateLayerState({ zoningDistricts: checked });
    if (checked) {
      addZoningLayer();
    } else {
      removeZoningLayer();
    }
  }, [updateLayerState, addZoningLayer, removeZoningLayer]);

  const addOsmBuildingsLayer = useCallback(() => {
    if (!map.current) return;
    if (map.current.getLayer("osm-3d-buildings")) return;
    const firstSymbolId = map.current.getStyle()?.layers?.find(l => l.type === "symbol")?.id;
    // OpenMapTiles buildings (vector basemaps). The imagery style has no
    // building source — the toggle is a no-op there rather than an error.
    if (!buildingsSourceAvailable(map.current)) return;
    map.current.addLayer({
      id: "osm-3d-buildings",
      source: "openmaptiles",
      "source-layer": "building",
      type: "fill-extrusion",
      minzoom: 14,
      paint: {
        "fill-extrusion-color": ["case", ["boolean", ["feature-state", "hover"], false], "#ddd", "#aaa"],
        "fill-extrusion-height": ["interpolate", ["linear"], ["zoom"], 14, 0, 14.05, ["coalesce", ["get", "render_height"], 0]],
        "fill-extrusion-base": ["interpolate", ["linear"], ["zoom"], 14, 0, 14.05, ["coalesce", ["get", "render_min_height"], 0]],
        "fill-extrusion-opacity": 0.65,
      },
    }, firstSymbolId);
  }, []);

  const removeOsmBuildingsLayer = useCallback(() => {
    if (!map.current) return;
    if (map.current.getLayer("osm-3d-buildings")) map.current.removeLayer("osm-3d-buildings");
  }, []);

  const addTerrainContoursLayer = useCallback(async () => {
    if (!map.current) return;
    if (map.current.getSource("terrain-contours")) return;
    // Contours generated in the browser from the shared DEM (maplibre-contour)
    // — the same tiles that drive 3D terrain, no contour tileset needed.
    const url = await contourTileUrl();
    if (!map.current || map.current.getSource("terrain-contours")) return;
    map.current.addSource("terrain-contours", {
      type: "vector",
      tiles: [url],
      maxzoom: 15,
    });
    map.current.addLayer({
      id: "terrain-contour-lines",
      type: "line",
      source: "terrain-contours",
      "source-layer": "contour",
      layout: { "line-join": "round", "line-cap": "round" },
      paint: {
        "line-color": "#c6a35e",
        "line-width": ["match", ["get", "level"], 1, 1.0, 0.6],
        "line-opacity": 0.7,
      },
    });
    map.current.addLayer({
      id: "terrain-contour-labels",
      type: "symbol",
      source: "terrain-contours",
      "source-layer": "contour",
      filter: [">", ["get", "level"], 0],
      layout: {
        "symbol-placement": "line",
        "text-field": ["concat", ["number-format", ["get", "ele"], {}], "m"],
        "text-font": LABEL_FONT_ITALIC,
        "text-size": 10,
      },
      paint: {
        "text-color": "#c6a35e",
        "text-halo-color": "rgba(0,0,0,0.6)",
        "text-halo-width": 1,
      },
    });
  }, []);

  const removeTerrainContoursLayer = useCallback(() => {
    if (!map.current) return;
    if (map.current.getLayer("terrain-contour-labels")) map.current.removeLayer("terrain-contour-labels");
    if (map.current.getLayer("terrain-contour-lines")) map.current.removeLayer("terrain-contour-lines");
    if (map.current.getSource("terrain-contours")) map.current.removeSource("terrain-contours");
  }, []);

  const addArcGISOverlayLayer = useCallback((id: string, url: string) => {
    if (!map.current) return;
    markLayerStatus(id, "loading");
    // Re-enabling a layer we previously hid: just make it visible again.
    if (map.current.getLayer(`${id}-layer`)) {
      map.current.setLayoutProperty(`${id}-layer`, "visibility", "visible");
      return;
    }
    if (!map.current.getSource(id)) {
      map.current.addSource(id, {
        type: "raster",
        tiles: [`${url}/export?bbox={bbox-epsg-3857}&bboxSR=3857&imageSR=3857&size=256,256&format=png32&transparent=true&f=image`],
        tileSize: 256,
      });
    }
    const firstSymbolId = map.current.getStyle()?.layers?.find(l => l.type === "symbol")?.id;
    map.current.addLayer({
      id: `${id}-layer`,
      type: "raster",
      source: id,
      paint: { "raster-opacity": 0.7, "raster-fade-duration": 0 },
    }, firstSymbolId);
  }, [markLayerStatus]);

  const removeArcGISOverlayLayer = useCallback((id: string) => {
    if (!map.current) return;
    if (map.current.getLayer(`${id}-layer`)) map.current.setLayoutProperty(`${id}-layer`, "visibility", "none");
  }, []);

  // Same lifecycle as addArcGISOverlayLayer but for WMS endpoints, which take
  // a complete GetMap tile template instead of an ArcGIS /export suffix.
  const addWmsOverlayLayer = useCallback((id: string, tileTemplate: string, attribution: string) => {
    if (!map.current) return;
    markLayerStatus(id, "loading");
    if (map.current.getLayer(`${id}-layer`)) {
      map.current.setLayoutProperty(`${id}-layer`, "visibility", "visible");
      return;
    }
    if (!map.current.getSource(id)) {
      map.current.addSource(id, {
        type: "raster",
        tiles: [tileTemplate],
        tileSize: 256,
        attribution,
      });
    }
    const firstSymbolId = map.current.getStyle()?.layers?.find(l => l.type === "symbol")?.id;
    map.current.addLayer({
      id: `${id}-layer`,
      type: "raster",
      source: id,
      paint: { "raster-opacity": 0.6, "raster-fade-duration": 0 },
    }, firstSymbolId);
  }, [markLayerStatus]);

  // Retry a failed overlay: drop the source/layer so the next add re-fetches
  // tiles from scratch, clear the one-toast guard, then re-add.
  const retryLayer = useCallback((sourceId: string) => {
    if (!map.current) return;
    erroredLayersRef.current.delete(sourceId);
    const layerId = `${sourceId}-layer`;
    if (map.current.getLayer(layerId)) map.current.removeLayer(layerId);
    if (map.current.getSource(sourceId)) map.current.removeSource(sourceId);
    markLayerStatus(sourceId, "loading");
    if (sourceId === "fema-flood") {
      addFemaFloodLayer();
    } else if (sourceId === "zoning-land-use") {
      addZoningLayer();
    } else if (sourceId === "usda-cdl") {
      addArcGISOverlayLayer("usda-cdl", USDA_CDL_URL);
    } else if (sourceId === "usda-clu") {
      addArcGISOverlayLayer("usda-clu", USDA_CLU_URL);
    } else if (sourceId === "usgs-hillshade") {
      addArcGISOverlayLayer("usgs-hillshade", USGS_HILLSHADE_URL);
    } else if (sourceId === "nwi-wetlands") {
      addArcGISOverlayLayer("nwi-wetlands", USFWS_NWI_URL);
    } else if (sourceId === "ssurgo-soils") {
      addWmsOverlayLayer("ssurgo-soils", USDA_SSURGO_WMS_TILES, "USDA NRCS SSURGO");
    }
  }, [markLayerStatus, addFemaFloodLayer, addZoningLayer, addArcGISOverlayLayer, addWmsOverlayLayer]);

  /** Honest per-layer status chip: spinner while loading, check when ready,
   *  a retry button on error. Color from tokens; aria text never color-only. */
  const renderLayerStatusChip = useCallback((sourceId: string) => {
    const status = layerStatus[sourceId];
    if (!status) return null;
    if (status === "loading") {
      return (
        <span className="inline-flex items-center gap-1 text-micro text-muted-foreground" role="status">
          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
          <span className="sr-only">Loading {OVERLAY_SOURCE_LABELS[sourceId]}</span>
        </span>
      );
    }
    if (status === "ready") {
      return (
        <span className="inline-flex items-center gap-1 text-micro text-acr-pos">
          <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
          <span className="sr-only">{OVERLAY_SOURCE_LABELS[sourceId]} ready</span>
        </span>
      );
    }
    return (
      <button
        type="button"
        onClick={(ev) => { ev.preventDefault(); ev.stopPropagation(); retryLayer(sourceId); }}
        className="inline-flex items-center gap-1 text-micro text-acr-neg hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary rounded px-0.5"
        aria-label={`${OVERLAY_SOURCE_LABELS[sourceId]} failed to load. Retry.`}
      >
        <AlertTriangle className="h-3 w-3" aria-hidden="true" />
        {Verbs.RETRY}
      </button>
    );
  }, [layerStatus, retryLayer]);

  const toggle3DExtrude = useCallback(() => {
    if (!map.current || !mapLoaded) return;
    const entering = !is3DExtrudeMode;
    setIs3DExtrudeMode(entering);

    if (entering) {
      // Extrude parcels as 3D fill-extrusion columns
      if (map.current.getLayer("property-fill")) map.current.setLayoutProperty("property-fill", "visibility", "none");
      if (map.current.getLayer("property-outline")) {
        map.current.setPaintProperty("property-outline", "line-width", 2);
      }
      if (map.current.getLayer("property-outline-approximate")) {
        map.current.setPaintProperty("property-outline-approximate", "line-width", 2);
      }
      if (!map.current.getLayer("property-extrusion")) {
        map.current.addLayer({
          id: "property-extrusion",
          type: "fill-extrusion",
          source: "properties",
          paint: {
            "fill-extrusion-color": ["get", "color"],
            "fill-extrusion-height": 120,
            "fill-extrusion-base": 0,
            "fill-extrusion-opacity": 0.75,
          },
        });
      } else {
        map.current.setLayoutProperty("property-extrusion", "visibility", "visible");
      }
      map.current.easeTo({ pitch: 55, bearing: -20, duration: 800 });
      // Boost terrain exaggeration
      map.current.setTerrain({ source: ensureDemSource(map.current), exaggeration: 2.5 });
    } else {
      if (map.current.getLayer("property-extrusion")) {
        map.current.setLayoutProperty("property-extrusion", "visibility", "none");
      }
      if (map.current.getLayer("property-fill")) map.current.setLayoutProperty("property-fill", "visibility", "visible");
      map.current.easeTo({ pitch: 0, bearing: 0, duration: 800 });
      map.current.setTerrain({ source: ensureDemSource(map.current), exaggeration: 1.5 });
    }
  }, [is3DExtrudeMode, mapLoaded]);

  const fetchNearbyParcels = useCallback(async () => {
    if (!selectedPropertyId) {
      toast({
        title: "No property selected",
        description: "Please select a property to find nearby parcels.",
        variant: "destructive",
      });
      return;
    }
    
    setNearbyLoading(true);
    try {
      const response = await fetch(`/api/properties/${selectedPropertyId}/nearby?radius=${nearbyRadius}`);
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.message || "Failed to fetch nearby parcels");
      }
      const data = await response.json();
      setNearbyParcels(data.parcels || []);
      setShowNearbyParcels(true);
      setNearbyPanelOpen(true);
      toast({
        title: "Nearby parcels found",
        description: `Found ${data.parcels?.length || 0} parcels within ${nearbyRadius} mile${nearbyRadius !== "1" ? "s" : ""}.`,
      });
    } catch (err) {
      toast({
        title: "Couldn't fetch nearby parcels",
        description: err instanceof Error ? `${err.message} — try a wider radius or try again later.` : "Try a wider radius or try again later.",
        variant: "destructive",
      });
    } finally {
      setNearbyLoading(false);
    }
  }, [selectedPropertyId, nearbyRadius, toast]);

  const fetchComps = useCallback(async () => {
    if (!selectedPropertyId) {
      toast({
        title: "No property selected",
        description: "Please select a property to view comparables.",
        variant: "destructive",
      });
      return;
    }
    
    setCompsLoading(true);
    try {
      const response = await fetch(`/api/properties/${selectedPropertyId}/comps`);
      if (!response.ok) {
        const data = await response.json();
        throw new Error(data.message || "Failed to fetch comparable properties");
      }
      const data = await response.json();
      const compsList = (data.comps || []).map((c: any, idx: number) => ({
        id: c.id || `comp-${idx}`,
        apn: c.apn,
        address: c.address || c.siteAddress,
        salePrice: c.salePrice || c.lastSalePrice,
        saleDate: c.saleDate || c.lastSaleDate,
        acres: c.acres || c.lotSizeAcres,
        pricePerAcre: c.pricePerAcre,
        lat: c.centroid?.lat || c.lat,
        lng: c.centroid?.lng || c.lng,
        distance: c.distanceMiles,
        adjustedValue: c.adjustedValue,
        desirabilityScore: c.desirabilityScore,
      }));
      setComps(compsList);
      setShowComps(true);
      setCompsPanelOpen(true);
      toast({
        title: "Comparables found",
        description: `Found ${compsList.length} comparable properties.`,
      });
    } catch (err) {
      toast({
        title: "Couldn't fetch comparables",
        description: err instanceof Error ? `${err.message} — try again or check the system status.` : "Try again or check the system status.",
        variant: "destructive",
      });
    } finally {
      setCompsLoading(false);
    }
  }, [selectedPropertyId, toast]);

  const addNearbyParcelsLayer = useCallback(() => {
    if (!map.current || nearbyParcels.length === 0) return;
    
    if (map.current.getLayer("nearby-parcels-fill")) {
      map.current.removeLayer("nearby-parcels-fill");
    }
    if (map.current.getLayer("nearby-parcels-outline")) {
      map.current.removeLayer("nearby-parcels-outline");
    }
    if (map.current.getSource("nearby-parcels")) {
      map.current.removeSource("nearby-parcels");
    }
    
    const geojsonData: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: nearbyParcels.map(p => ({
        type: "Feature" as const,
        properties: { apn: p.apn, distance: p.distance, acres: p.acres },
        geometry: p.boundary,
      })),
    };
    
    map.current.addSource("nearby-parcels", {
      type: "geojson",
      data: geojsonData,
    });
    
    map.current.addLayer({
      id: "nearby-parcels-fill",
      type: "fill",
      source: "nearby-parcels",
      paint: {
        "fill-color": "#64748b",
        "fill-opacity": 0.25,
      },
    });
    
    map.current.addLayer({
      id: "nearby-parcels-outline",
      type: "line",
      source: "nearby-parcels",
      paint: {
        "line-color": "#3b82f6",
        "line-width": 2,
        "line-opacity": 0.8,
      },
    });
  }, [nearbyParcels]);

  const removeNearbyParcelsLayer = useCallback(() => {
    if (!map.current) return;
    if (map.current.getLayer("nearby-parcels-fill")) {
      map.current.removeLayer("nearby-parcels-fill");
    }
    if (map.current.getLayer("nearby-parcels-outline")) {
      map.current.removeLayer("nearby-parcels-outline");
    }
    if (map.current.getSource("nearby-parcels")) {
      map.current.removeSource("nearby-parcels");
    }
  }, []);

  const addCompMarkers = useCallback(() => {
    if (!map.current) return;
    
    compMarkersRef.current.forEach(m => m.remove());
    compMarkersRef.current = [];
    
    comps.forEach(comp => {
      if (!comp.lat || !comp.lng) return;
      
      const color = getCompRecencyColor(comp.saleDate);
      const opacity = getCompRecencyOpacity(comp.saleDate);
      
      const el = document.createElement("div");
      el.className = "comp-marker";
      el.style.cssText = `
        width: 24px;
        height: 24px;
        background-color: ${color};
        border: 2px solid white;
        border-radius: 50%;
        cursor: pointer;
        opacity: ${opacity};
        box-shadow: 0 2px 4px rgba(0,0,0,0.3);
        display: flex;
        align-items: center;
        justify-content: center;
      `;
      el.innerHTML = `<svg width="12" height="12" viewBox="0 0 24 24" fill="white"><path d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5"></path></svg>`;
      
      const pricePerAcre = comp.pricePerAcre 
        ? `$${comp.pricePerAcre.toLocaleString()}/ac`
        : comp.salePrice && comp.acres 
          ? `$${Math.round(comp.salePrice / comp.acres).toLocaleString()}/ac`
          : "N/A";
      
      // Built as DOM text, never as an HTML string. The address and APN come
      // from outside parcel data; interpolated into setHTML they were an XSS
      // sink — setHTML does not sanitize. textContent cannot carry markup,
      // whatever the data holds.
      const popupBody = document.createElement("div");
      popupBody.style.minWidth = "180px";
      popupBody.style.fontFamily = "system-ui";
      const line = (text: string, style: Partial<CSSStyleDeclaration>) => {
        const div = document.createElement("div");
        div.textContent = text;
        Object.assign(div.style, style);
        popupBody.appendChild(div);
      };
      const muted = { fontSize: "12px", color: "var(--acr-ink-3)" };
      line(String(comp.address || comp.apn || "Comp Property"), { fontWeight: "600", marginBottom: "4px" });
      if (comp.salePrice) line(`$${comp.salePrice.toLocaleString()}`, { color: "var(--acr-pos)", fontWeight: "500" });
      if (comp.saleDate) line(`Sold: ${formatDate(comp.saleDate)}`, muted);
      if (comp.acres) line(`Size: ${comp.acres.toFixed(2)} acres`, muted);
      line(`$/Acre: ${pricePerAcre}`, muted);
      if (comp.distance) line(`Distance: ${comp.distance.toFixed(2)} mi`, muted);

      const popup = new mapboxgl.Popup({ offset: 25, closeButton: true }).setDOMContent(popupBody);
      
      const marker = new mapboxgl.Marker({ element: el })
        .setLngLat([comp.lng, comp.lat])
        .setPopup(popup)
        .addTo(map.current!);
      
      compMarkersRef.current.push(marker);
    });
  }, [comps]);

  const removeCompMarkers = useCallback(() => {
    compMarkersRef.current.forEach(m => m.remove());
    compMarkersRef.current = [];
  }, []);

  const addDynamicLayer = useCallback((layer: MapLayer, opacity: number) => {
    if (!map.current || !layer.apiUrl) return;
    
    const sourceId = `dynamic-layer-${layer.id}`;
    const layerId = `dynamic-layer-${layer.id}-raster`;
    
    if (map.current.getLayer(layerId)) {
      map.current.setPaintProperty(layerId, "raster-opacity", opacity);
      return;
    }
    
    if (map.current.getSource(sourceId)) {
      map.current.removeSource(sourceId);
    }
    
    if (isArcGISMapServerUrl(layer.apiUrl)) {
      const tileUrl = buildArcGISRasterTileUrl(layer.apiUrl);
      
      map.current.addSource(sourceId, {
        type: "raster",
        tiles: [tileUrl],
        tileSize: 256,
        attribution: layer.title,
      });
      
      const firstSymbolId = map.current.getStyle()?.layers?.find(l => l.type === "symbol")?.id;
      
      map.current.addLayer({
        id: layerId,
        type: "raster",
        source: sourceId,
        paint: {
          "raster-opacity": opacity,
          "raster-fade-duration": 0,
        },
      }, firstSymbolId);
      
      dynamicLayerIdsRef.current.add(layerId);
    }
  }, []);

  const removeDynamicLayer = useCallback((layerId: number) => {
    if (!map.current) return;
    
    const sourceId = `dynamic-layer-${layerId}`;
    const rasterLayerId = `dynamic-layer-${layerId}-raster`;
    
    if (map.current.getLayer(rasterLayerId)) {
      map.current.removeLayer(rasterLayerId);
      dynamicLayerIdsRef.current.delete(rasterLayerId);
    }
    
    if (map.current.getSource(sourceId)) {
      map.current.removeSource(sourceId);
    }
  }, []);

  const updateDynamicLayerOpacity = useCallback((layerId: number, opacity: number) => {
    if (!map.current) return;
    
    const rasterLayerId = `dynamic-layer-${layerId}-raster`;
    
    if (map.current.getLayer(rasterLayerId)) {
      map.current.setPaintProperty(rasterLayerId, "raster-opacity", opacity);
    }
  }, []);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    
    dynamicEnabledLayers.forEach(layer => {
      const opacity = getDynamicLayerOpacity(layer.id);
      addDynamicLayer(layer, opacity);
    });
    
    dynamicLayerIdsRef.current.forEach(layerId => {
      const match = layerId.match(/^dynamic-layer-(\d+)-raster$/);
      if (match) {
        const id = parseInt(match[1], 10);
        if (!dynamicEnabledLayers.some(l => l.id === id)) {
          removeDynamicLayer(id);
        }
      }
    });
  }, [mapLoaded, dynamicEnabledLayers, addDynamicLayer, removeDynamicLayer, getDynamicLayerOpacity]);

  useEffect(() => {
    if (showNearbyParcels && nearbyParcels.length > 0 && mapLoaded) {
      addNearbyParcelsLayer();
    } else {
      removeNearbyParcelsLayer();
    }
  }, [showNearbyParcels, nearbyParcels, mapLoaded, addNearbyParcelsLayer, removeNearbyParcelsLayer]);

  useEffect(() => {
    if (showComps && comps.length > 0 && mapLoaded) {
      addCompMarkers();
    } else {
      removeCompMarkers();
    }
  }, [showComps, comps, mapLoaded, addCompMarkers, removeCompMarkers]);

  const addPropertyLayers = useCallback(() => {
    if (!map.current) return;

    if (map.current.getSource("properties")) {
      if (map.current.getLayer("property-labels")) map.current.removeLayer("property-labels");
      if (map.current.getLayer("property-outline")) map.current.removeLayer("property-outline");
      if (map.current.getLayer("property-outline-approximate")) map.current.removeLayer("property-outline-approximate");
      if (map.current.getLayer("property-fill")) map.current.removeLayer("property-fill");
      if (map.current.getSource("labels")) map.current.removeSource("labels");
      map.current.removeSource("properties");
    }

    const geojsonData: GeoJSON.FeatureCollection = {
      type: "FeatureCollection",
      features: properties
        .filter(p => p.boundary)
        .map(p => ({
          type: "Feature",
          properties: {
            id: p.id,
            apn: p.apn,
            name: p.name,
            status: p.status || "default",
            color: STATUS_COLORS[p.status || "default"] || STATUS_COLORS.default,
            // Honesty signal: true => inferred footprint (dashed outline).
            approximate: isApproximateBoundary({
              approximate: p.approximate,
              boundarySource: p.boundarySource,
            }),
          },
          geometry: p.boundary as GeoJSON.Geometry,
        })),
    };

    map.current.addSource("properties", {
      type: "geojson",
      data: geojsonData,
    });

    map.current.addLayer({
      id: "property-fill",
      type: "fill",
      source: "properties",
      paint: {
        "fill-color": ["get", "color"],
        "fill-opacity": layerState.heatmapOpacity,
      },
      layout: {
        visibility: layerState.propertyHeatmap ? "visible" : "none"
      }
    });

    // Authoritative (surveyed/county-GIS) boundaries — solid outline.
    map.current.addLayer({
      id: "property-outline",
      type: "line",
      source: "properties",
      filter: ["!=", ["get", "approximate"], true],
      paint: {
        "line-color": ["get", "color"],
        "line-width": 3,
        "line-opacity": 0.9,
      },
      layout: {
        visibility: layerState.propertyHeatmap ? "visible" : "none"
      }
    });

    // Approximate (derived/inferred) extents — DASHED outline. Honesty signal so
    // an inferred footprint never reads as a surveyed one. See the legend caption.
    map.current.addLayer({
      id: "property-outline-approximate",
      type: "line",
      source: "properties",
      filter: ["==", ["get", "approximate"], true],
      paint: {
        "line-color": ["get", "color"],
        "line-width": 3,
        "line-opacity": 0.9,
        "line-dasharray": APPROXIMATE_DASH_ARRAY,
      },
      layout: {
        visibility: layerState.propertyHeatmap ? "visible" : "none"
      }
    });

    if (showLabels) {
      const labelPoints: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: properties
          .filter(p => p.centroid)
          .map(p => ({
            type: "Feature",
            properties: { id: p.id, apn: p.apn },
            geometry: {
              type: "Point",
              coordinates: [p.centroid.lng, p.centroid.lat],
            },
          })),
      };

      map.current.addSource("labels", {
        type: "geojson",
        data: labelPoints,
      });

      map.current.addLayer({
        id: "property-labels",
        type: "symbol",
        source: "labels",
        layout: {
          "text-field": ["get", "apn"],
          // The glyph server only has the engine's fonts; MapLibre's default
          // stack 404s there and the labels never draw.
          "text-font": LABEL_FONT,
          "text-size": 12,
          "text-anchor": "center",
          "text-allow-overlap": false,
        },
        paint: {
          "text-color": "#ffffff",
          "text-halo-color": "#000000",
          "text-halo-width": 1.5,
        },
      });
    }

    if (layerState.femaFloodZone) {
      addFemaFloodLayer();
    }
  }, [properties, showLabels, layerState.heatmapOpacity, layerState.propertyHeatmap, layerState.femaFloodZone, addFemaFloodLayer]);

  const setup3DTerrain = useCallback(() => {
    if (!map.current || !enable3DTerrain) return;

    map.current.setTerrain({ source: ensureDemSource(map.current), exaggeration: 1.5 });

    // Sky from the real-time solar position (MapLibre style-level sky).
    const center = map.current.getCenter();
    const now = new Date();
    const currentHour = now.getHours() + now.getMinutes() / 60;
    applySolarSky(map.current, calculateSolarPosition(center.lat, center.lng, currentHour));
  }, [enable3DTerrain]);

  const changeMapStyle = useCallback((style: MapStyle) => {
    if (!map.current) return;
    setCurrentStyle(style);
    map.current.setStyle(MAP_STYLES[style]);

    map.current.once("style.load", () => {
      setup3DTerrain();
      addPropertyLayers();
    });
  }, [setup3DTerrain, addPropertyLayers]);

  const startFlyover = useCallback(() => {
    if (!map.current || properties.length === 0) return;

    setIsFlyoverActive(true);

    // Build cinematic waypoints: visit each property in sequence
    const waypoints = properties.slice(0, 8); // cap at 8 properties per tour
    let wpIndex = 0;
    let orbitBearing = 0;
    let orbitFrames = 0;
    const ORBIT_FRAMES_PER_PROPERTY = 240; // ~8 seconds at 30fps

    const visitNext = () => {
      if (!map.current || !flyoverAnimationRef.current && wpIndex > 0) return;
      const wp = waypoints[wpIndex % waypoints.length];

      // Fly to this property with cinematic pitch + varying bearing
      const approachBearing = (wpIndex * 137.5) % 360; // golden angle rotation
      map.current.flyTo({
        center: [wp.centroid.lng, wp.centroid.lat],
        zoom: 15.5 + Math.random() * 0.8,
        pitch: 55 + Math.random() * 15,
        bearing: approachBearing,
        duration: 3500,
        curve: 1.4,
        essential: true,
      });

      orbitBearing = approachBearing;
      orbitFrames = 0;
    };

    visitNext();

    const animate = () => {
      if (!map.current) return;
      orbitFrames++;

      // Slow orbit around current property
      orbitBearing = (orbitBearing + 0.18) % 360;
      map.current.setBearing(orbitBearing);

      // Subtle pitch oscillation for cinematic effect
      const pitchWave = 60 + Math.sin((orbitFrames / ORBIT_FRAMES_PER_PROPERTY) * Math.PI * 2) * 8;
      map.current.setPitch(pitchWave);

      // Move to next property after orbit completes
      if (orbitFrames >= ORBIT_FRAMES_PER_PROPERTY) {
        wpIndex = (wpIndex + 1) % waypoints.length;
        visitNext();
      }

      flyoverAnimationRef.current = requestAnimationFrame(animate);
    };

    // Start orbit after fly-in completes
    const startOrbit = () => {
      flyoverAnimationRef.current = requestAnimationFrame(animate);
    };
    setTimeout(startOrbit, 3600);
  }, [properties]);

  const stopFlyover = useCallback(() => {
    if (flyoverAnimationRef.current) {
      cancelAnimationFrame(flyoverAnimationRef.current);
      flyoverAnimationRef.current = null;
    }
    setIsFlyoverActive(false);
  }, []);

  const toggleFullscreen = useCallback(() => {
    setIsFullscreen(prev => !prev);
    setTimeout(() => {
      map.current?.resize();
    }, 100);
  }, []);

  const clearMeasurement = useCallback(() => {
    measurementPoints.forEach(p => p.marker?.remove());
    setMeasurementPoints([]);
    
    if (map.current) {
      if (map.current.getLayer("measurement-line")) {
        map.current.removeLayer("measurement-line");
      }
      if (map.current.getLayer("measurement-fill")) {
        map.current.removeLayer("measurement-fill");
      }
      if (map.current.getSource("measurement")) {
        map.current.removeSource("measurement");
      }
    }
  }, [measurementPoints]);

  const exitMeasurementMode = useCallback(() => {
    if (measurementClickHandlerRef.current && map.current) {
      map.current.off("click", measurementClickHandlerRef.current);
      measurementClickHandlerRef.current = null;
    }
    clearMeasurement();
    setMeasurementMode("none");
    if (map.current) {
      map.current.getCanvas().style.cursor = "";
    }
  }, [clearMeasurement]);

  const updateMeasurementLayer = useCallback((points: MeasurementPoint[], mode: MeasurementMode) => {
    if (!map.current || points.length < 2) return;
    
    const coordinates = points.map(p => [p.lng, p.lat]);
    
    if (map.current.getSource("measurement")) {
      const source = map.current.getSource("measurement") as mapboxgl.GeoJSONSource;
      if (mode === "area" && points.length >= 3) {
        source.setData({
          type: "Feature",
          properties: {},
          geometry: {
            type: "Polygon",
            coordinates: [[...coordinates, coordinates[0]]]
          }
        });
      } else {
        source.setData({
          type: "Feature",
          properties: {},
          geometry: {
            type: "LineString",
            coordinates
          }
        });
      }
    } else {
      const geojsonData: GeoJSON.Feature = mode === "area" && points.length >= 3
        ? {
            type: "Feature",
            properties: {},
            geometry: {
              type: "Polygon",
              coordinates: [[...coordinates, coordinates[0]]]
            }
          }
        : {
            type: "Feature",
            properties: {},
            geometry: {
              type: "LineString",
              coordinates
            }
          };
      
      map.current.addSource("measurement", {
        type: "geojson",
        data: geojsonData
      });
      
      if (mode === "area") {
        map.current.addLayer({
          id: "measurement-fill",
          type: "fill",
          source: "measurement",
          paint: {
            "fill-color": "#3b82f6",
            "fill-opacity": 0.3
          }
        });
      }
      
      map.current.addLayer({
        id: "measurement-line",
        type: "line",
        source: "measurement",
        paint: {
          "line-color": "#3b82f6",
          "line-width": 3,
          "line-dasharray": [2, 1]
        }
      });
    }
  }, []);

  const startMeasurement = useCallback((mode: MeasurementMode) => {
    if (!map.current) return;
    
    if (measurementClickHandlerRef.current) {
      map.current.off("click", measurementClickHandlerRef.current);
    }
    clearMeasurement();
    setMeasurementMode(mode);
    map.current.getCanvas().style.cursor = "crosshair";
    
    const handleClick = (e: mapboxgl.MapMouseEvent) => {
      const { lng, lat } = e.lngLat;
      
      const marker = new mapboxgl.Marker({
        color: MEASUREMENT_MARKER_COLOR,
        scale: 0.7
      })
        .setLngLat([lng, lat])
        .addTo(map.current!);
      
      setMeasurementPoints(prev => {
        const newPoints = [...prev, { lng, lat, marker }];
        updateMeasurementLayer(newPoints, mode);
        return newPoints;
      });
    };
    
    measurementClickHandlerRef.current = handleClick;
    map.current.on("click", handleClick);
  }, [clearMeasurement, updateMeasurementLayer]);

  const toggleMeasurementUnits = useCallback(() => {
    setMeasurementUnits(prev => {
      const newUnits = prev === "imperial" ? "metric" : "imperial";
      saveMeasurementUnits(newUnits);
      return newUnits;
    });
  }, []);

  const exportMapAsPng = useCallback(async () => {
    if (!map.current) return;
    
    setIsExporting(true);
    try {
      await new Promise(resolve => setTimeout(resolve, 100));
      const canvas = map.current.getCanvas();
      const dataUrl = canvas.toDataURL("image/png");
      
      const link = document.createElement("a");
      link.download = `map-export-${todayForInput()}.png`;
      link.href = dataUrl;
      link.click();
      
      toast({
        title: "Map exported",
        description: "Image downloaded successfully.",
      });
    } catch (error) {
      toast({
        title: "Couldn't export map",
        description: "Image export failed. Try again in a moment.",
        variant: "destructive",
      });
    } finally {
      setIsExporting(false);
    }
  }, [toast]);

  const copyMapToClipboard = useCallback(async () => {
    if (!map.current) return;
    
    setIsExporting(true);
    try {
      await new Promise(resolve => setTimeout(resolve, 100));
      const canvas = map.current.getCanvas();
      
      canvas.toBlob(async (blob) => {
        if (!blob) {
          throw new Error("Failed to create blob");
        }
        
        try {
          await navigator.clipboard.write([
            new ClipboardItem({ "image/png": blob })
          ]);
          
          toast({
            title: "Copied to clipboard",
            description: "Map image copied successfully.",
          });
        } catch (err) {
          toast({
            title: "Couldn't copy to clipboard",
            description: "Try downloading instead.",
            variant: "destructive",
          });
        } finally {
          setIsExporting(false);
        }
      }, "image/png");
    } catch (error) {
      toast({
        title: "Couldn't export map",
        description: "Image export failed. Try again in a moment.",
        variant: "destructive",
      });
      setIsExporting(false);
    }
  }, [toast]);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && measurementMode !== "none") {
        exitMeasurementMode();
      }
    };
    
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [measurementMode, exitMeasurementMode]);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    if (layerState.femaFloodZone) addFemaFloodLayer(); else removeFemaFloodLayer();
  }, [layerState.femaFloodZone, mapLoaded, addFemaFloodLayer, removeFemaFloodLayer]);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    if (layerState.osmBuildings) addOsmBuildingsLayer(); else removeOsmBuildingsLayer();
  }, [layerState.osmBuildings, mapLoaded, addOsmBuildingsLayer, removeOsmBuildingsLayer]);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    if (layerState.terrainContours) addTerrainContoursLayer(); else removeTerrainContoursLayer();
  }, [layerState.terrainContours, mapLoaded, addTerrainContoursLayer, removeTerrainContoursLayer]);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    if (layerState.usdaCropland) addArcGISOverlayLayer("usda-cdl", USDA_CDL_URL);
    else removeArcGISOverlayLayer("usda-cdl");
  }, [layerState.usdaCropland, mapLoaded, addArcGISOverlayLayer, removeArcGISOverlayLayer]);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    if (layerState.usdaClu) addArcGISOverlayLayer("usda-clu", USDA_CLU_URL);
    else removeArcGISOverlayLayer("usda-clu");
  }, [layerState.usdaClu, mapLoaded, addArcGISOverlayLayer, removeArcGISOverlayLayer]);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    if (layerState.usgsHillshade) addArcGISOverlayLayer("usgs-hillshade", USGS_HILLSHADE_URL);
    else removeArcGISOverlayLayer("usgs-hillshade");
  }, [layerState.usgsHillshade, mapLoaded, addArcGISOverlayLayer, removeArcGISOverlayLayer]);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    if (layerState.nwiWetlands) addArcGISOverlayLayer("nwi-wetlands", USFWS_NWI_URL);
    else removeArcGISOverlayLayer("nwi-wetlands");
  }, [layerState.nwiWetlands, mapLoaded, addArcGISOverlayLayer, removeArcGISOverlayLayer]);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    if (layerState.ssurgoSoils) addWmsOverlayLayer("ssurgo-soils", USDA_SSURGO_WMS_TILES, "USDA NRCS SSURGO");
    else removeArcGISOverlayLayer("ssurgo-soils");
  }, [layerState.ssurgoSoils, mapLoaded, addWmsOverlayLayer, removeArcGISOverlayLayer]);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    togglePropertyHeatmap(layerState.propertyHeatmap);
  }, [layerState.propertyHeatmap, mapLoaded, togglePropertyHeatmap]);

  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    updateHeatmapOpacity(layerState.heatmapOpacity);
  }, [layerState.heatmapOpacity, mapLoaded, updateHeatmapOpacity]);

  // Hypsometric hillshade layer toggle
  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    if (layerState.hypsometricHillshade) addHypsometricLayer();
    else removeHypsometricLayer();
  }, [layerState.hypsometricHillshade, mapLoaded, addHypsometricLayer, removeHypsometricLayer]);

  // Slope gradient layer toggle
  useEffect(() => {
    if (!mapLoaded || !map.current) return;
    if (layerState.slopeGradient) addSlopeGradientLayer();
    else removeSlopeGradientLayer();
  }, [layerState.slopeGradient, mapLoaded, addSlopeGradientLayer, removeSlopeGradientLayer]);

  // Solar time → sky update
  useEffect(() => {
    updateSkyForTime(sunHour);
  }, [sunHour, mapLoaded, updateSkyForTime]);

  // Sun animation loop
  useEffect(() => {
    if (!isSunAnimating) {
      if (sunAnimRef.current) {
        cancelAnimationFrame(sunAnimRef.current);
        sunAnimRef.current = null;
      }
      return;
    }
    const step = () => {
      setSunHour((prev) => {
        const next = (prev + 0.05) % 24; // ~24 seconds per simulated day
        return next;
      });
      sunAnimRef.current = requestAnimationFrame(step);
    };
    sunAnimRef.current = requestAnimationFrame(step);
    return () => {
      if (sunAnimRef.current) cancelAnimationFrame(sunAnimRef.current);
    };
  }, [isSunAnimating]);

  // Track map bearing for compass rose
  useEffect(() => {
    if (!map.current || !mapLoaded) return;
    const onRotate = () => {
      if (map.current) setMapBearing(map.current.getBearing());
    };
    map.current.on("rotate", onRotate);
    return () => {
      map.current?.off("rotate", onRotate);
    };
  }, [mapLoaded]);

  // Elevation profile: sample terrain when measurement points change
  useEffect(() => {
    if (
      measurementMode === "distance" &&
      measurementPoints.length >= 2 &&
      map.current &&
      mapLoaded
    ) {
      const pts = sampleElevationAlongLine(map.current, measurementPoints, 60);
      if (pts.some((p) => p.elevation !== 0)) {
        setElevationPoints(pts);
        setShowElevationProfile(true);
      }
    } else {
      setElevationPoints([]);
      setShowElevationProfile(false);
    }
  }, [measurementPoints, measurementMode, mapLoaded]);

  useEffect(() => {
    // r6 Tasha: allow the map to render with zero properties — that's
    // the state a fresh org / driving-for-dollars user lands in, and
    // they still need geographic context + basemap tiles.
    if (!mapContainer.current || !isMapEngineConfigured()) return;

    const viewState = initialViewState || (() => {
      if (properties.length === 0) {
        // Centered on the US lower 48, low zoom, flat view so the
        // user can orient. The user can zoom / pan from there.
        return { longitude: -98.5795, latitude: 39.8283, zoom: 4, pitch: 0 };
      }
      const avgLng = properties.reduce((sum, p) => sum + p.centroid.lng, 0) / properties.length;
      const avgLat = properties.reduce((sum, p) => sum + p.centroid.lat, 0) / properties.length;
      return {
        longitude: avgLng,
        latitude: avgLat,
        zoom: properties.length === 1 ? 16 : 10,
        pitch: 60,
      };
    })();

    map.current = new mapboxgl.Map({
      container: mapContainer.current,
      style: MAP_STYLES[currentStyle],
      center: [viewState.longitude, viewState.latitude],
      zoom: viewState.zoom,
      pitch: viewState.pitch || 60,
      bearing: 0,
      interactive,
    });

    map.current.on("load", () => {
      if (!map.current) return;
      setMapLoaded(true);

      setup3DTerrain();
      addPropertyLayers();

      if (interactive) {
        map.current.addControl(new mapboxgl.NavigationControl(), "top-right");
      }
    });

    // Click-a-parcel → owner lookup (nearby-parcels layer only).
    map.current.on("click", (e: mapboxgl.MapMouseEvent) => parcelClickRef.current(e));

    // Honest per-layer lifecycle. A source we track flips to "ready" once its
    // tiles actually arrive (not after a fake 1s timer), and to "error" the
    // moment the free GIS endpoint fails — with a single debounced toast so a
    // flapping federal server can't spam a carrier-NAT-shared session.
    map.current.on("sourcedata", (e: any) => {
      const id = e?.sourceId;
      if (!id || !(id in OVERLAY_SOURCE_LABELS)) return;
      if (e.isSourceLoaded) {
        markLayerStatus(id, "ready");
        erroredLayersRef.current.delete(id);
      }
    });

    map.current.on("error", (e: any) => {
      const id = e?.sourceId;
      if (id && id in OVERLAY_SOURCE_LABELS) {
        markLayerStatus(id, "error");
        if (!erroredLayersRef.current.has(id)) {
          erroredLayersRef.current.add(id);
          toast({
            title: `${OVERLAY_SOURCE_LABELS[id]} unavailable`,
            description: "The public data source didn't respond. Tap retry to try again.",
            variant: "destructive",
          });
        }
      }
      // Log the real cause; never surface raw GL errors to the customer.
      clientLogger.warn("[PropertyMap] map error", { sourceId: id, message: e?.error?.message });
    });

    return () => {
      stopFlyover();
      map.current?.remove();
    };
  }, [properties, initialViewState, interactive, currentStyle, setup3DTerrain, addPropertyLayers, stopFlyover, markLayerStatus, toast]);

  parcelClickRef.current = (e: mapboxgl.MapMouseEvent) => {
    const m = map.current;
    // Measuring owns the click; and only a drawn nearby-parcels layer is a
    // parcel surface here — a click elsewhere is not a parcel pick.
    if (!m || measurementMode !== "none" || !m.getLayer("nearby-parcels-fill")) return;
    const hit = m.queryRenderedFeatures(e.point, { layers: ["nearby-parcels-fill"] })[0];
    if (!hit) return;
    const apn = hit.properties?.apn;
    setPickedParcel({
      apn: typeof apn === "string" && apn ? apn : undefined,
      lat: e.lngLat.lat,
      lng: e.lngLat.lng,
    });
  };

  if (!isMapEngineConfigured()) {
    // Customer-safe: never render env-var names or engine internals on a
    // customer surface (a customer seeing an env-var name concludes
    // the product is half-built). The real cause is logged, never shown.
    return (
      <Card className="flex items-center justify-center" style={{ height }}>
        <CardContent className="text-center text-muted-foreground p-6">
          <MapPin className="h-8 w-8 mx-auto mb-2 opacity-50" aria-hidden="true" />
          <p>Map temporarily unavailable</p>
          <Button
            variant="outline"
            size="sm"
            className="mt-3"
            onClick={() => window.location.reload()}
          >
            <RefreshCw className="h-3.5 w-3.5 mr-1.5" aria-hidden="true" />
            {Verbs.RETRY}
          </Button>
        </CardContent>
      </Card>
    );
  }

  if (properties.length === 0) {
    return (
      <Card className="flex items-center justify-center" style={{ height }}>
        <CardContent className="text-center text-muted-foreground p-6">
          <MapPin className="h-8 w-8 mx-auto mb-2 opacity-50" />
          <p>No properties with map data</p>
        </CardContent>
      </Card>
    );
  }

  // Whether any rendered parcel has an inferred (non-authoritative) footprint.
  // Drives the "approximate extent" honesty caption so the dashed outline is
  // never left unexplained.
  const hasApproximateBoundary = properties.some(
    (p) => p.boundary && isApproximateBoundary({ approximate: p.approximate, boundarySource: p.boundarySource }),
  );

  return (
    <div 
      className={cn(
        "relative rounded-md overflow-hidden",
        isFullscreen && "fixed inset-0 z-floating rounded-none"
      )}
      style={isFullscreen ? undefined : { height, width: "100%" }}
      data-testid="property-map-container"
    >
      <div 
        ref={mapContainer} 
        className="w-full h-full"
        style={isFullscreen ? { height: "100vh" } : { height }}
        data-testid="property-map"
      />

      {showControls && (
        <>
          <div className="absolute top-3 left-3 flex flex-col gap-2 z-docked">
            <div className="flex gap-1 bg-surface-veil backdrop-blur-sm rounded-md p-1 shadow-lg">
              <Button
                size="icon"
                variant={currentStyle === "satellite" ? "default" : "ghost"}
                onClick={() => changeMapStyle("satellite")}
                title="Satellite View"
                aria-label="Satellite view"
                data-testid="button-map-satellite"
              >
                <Satellite className="h-4 w-4" />
              </Button>
              <Button
                size="icon"
                variant={currentStyle === "terrain" ? "default" : "ghost"}
                onClick={() => changeMapStyle("terrain")}
                title="Terrain View"
                aria-label="Terrain view"
                data-testid="button-map-terrain"
              >
                <Mountain className="h-4 w-4" />
              </Button>
              <Button
                size="icon"
                variant={currentStyle === "streets" ? "default" : "ghost"}
                onClick={() => changeMapStyle("streets")}
                title="Street View"
                aria-label="Street view"
                data-testid="button-map-streets"
              >
                <MapIcon className="h-4 w-4" />
              </Button>
            </div>

            <div className="flex gap-1 bg-surface-veil backdrop-blur-sm rounded-md p-1 shadow-lg">
              <Button
                size="icon"
                variant={is3DExtrudeMode ? "default" : "ghost"}
                onClick={toggle3DExtrude}
                title={is3DExtrudeMode ? "Exit 3D View" : "3D Parcel View"}
                aria-label={is3DExtrudeMode ? "Exit 3D view" : "3D parcel view"}
                data-testid="button-3d-extrude"
              >
                <Box className="h-4 w-4" />
              </Button>
              <Button
                size="icon"
                variant={isFlyoverActive ? "default" : "ghost"}
                onClick={isFlyoverActive ? stopFlyover : startFlyover}
                title={isFlyoverActive ? "Stop Cinematic Flyover" : "Cinematic Property Tour"}
                aria-label={isFlyoverActive ? "Stop flyover" : "Start flyover"}
                data-testid="button-map-flyover"
              >
                {isFlyoverActive ? <Pause className="h-4 w-4" /> : <Play className="h-4 w-4" />}
              </Button>
              <Button
                size="icon"
                variant={showSunPanel ? "default" : "ghost"}
                onClick={() => setShowSunPanel((v) => !v)}
                title="Solar Simulation"
                aria-label="Solar simulation"
                data-testid="button-sun-panel"
              >
                <Sun className="h-4 w-4" />
              </Button>
              <Button
                size="icon"
                variant="ghost"
                onClick={toggleFullscreen}
                title={isFullscreen ? "Exit Fullscreen" : "Fullscreen"}
                aria-label={isFullscreen ? "Exit fullscreen" : "Fullscreen"}
                data-testid="button-map-fullscreen"
              >
                {isFullscreen ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
              </Button>
            </div>

            <div className="flex gap-1 bg-surface-veil backdrop-blur-sm rounded-md p-1 shadow-lg">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon"
                    variant={measurementMode !== "none" ? "default" : "ghost"}
                    title="Measure"
                    aria-label="Measure"
                    data-testid="button-measure"
                  >
                    <Ruler className="h-4 w-4" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem
                    onClick={() => startMeasurement("distance")}
                    data-testid="menu-item-measure-distance"
                  >
                    <Ruler className="h-4 w-4 mr-2" />
                    Measure Distance
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={() => startMeasurement("area")}
                    data-testid="menu-item-measure-area"
                  >
                    <Square className="h-4 w-4 mr-2" />
                    Measure Area
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>

              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    size="icon"
                    variant="ghost"
                    title="Export Map"
                    aria-label="Export map"
                    disabled={isExporting}
                    data-testid="button-export"
                  >
                    {isExporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Camera className="h-4 w-4" />}
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem
                    onClick={exportMapAsPng}
                    disabled={isExporting}
                    data-testid="menu-item-download-png"
                  >
                    <Download className="h-4 w-4 mr-2" />
                    Download as PNG
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    onClick={copyMapToClipboard}
                    disabled={isExporting}
                    data-testid="menu-item-copy-clipboard"
                  >
                    <Clipboard className="h-4 w-4 mr-2" />
                    Copy to Clipboard
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            {selectedPropertyId && (
              <div className="flex gap-1 bg-surface-veil backdrop-blur-sm rounded-md p-1 shadow-lg">
                <Button
                  size="icon"
                  variant={showNearbyParcels ? "default" : "ghost"}
                  onClick={fetchNearbyParcels}
                  disabled={nearbyLoading}
                  title="Find Nearby Parcels"
                  aria-label="Find nearby parcels"
                  data-testid="button-find-nearby"
                >
                  {nearbyLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <MapPinned className="h-4 w-4" />}
                </Button>
                <Button
                  size="icon"
                  variant={showComps ? "default" : "ghost"}
                  onClick={fetchComps}
                  disabled={compsLoading}
                  title="Show Comparables"
                  aria-label="Show comparables"
                  data-testid="button-show-comps"
                >
                  {compsLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <BarChart3 className="h-4 w-4" />}
                </Button>
              </div>
            )}
          </div>

          {showNearbyParcels && nearbyParcels.length > 0 && (
            <div className="absolute top-3 right-14 z-docked w-64">
              <Collapsible open={nearbyPanelOpen} onOpenChange={setNearbyPanelOpen}>
                <div className="bg-surface-haze backdrop-blur-sm rounded-md shadow-lg">
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      className="w-full justify-between gap-2 rounded-b-none"
                      data-testid="button-toggle-nearby-panel"
                    >
                      <div className="flex items-center gap-2">
                        <MapPinned className="h-4 w-4 text-acr-accent" />
                        <span className="text-sm font-medium">Nearby Parcels ({nearbyParcels.length})</span>
                      </div>
                      {nearbyPanelOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div className="p-3 space-y-3 border-t">
                      <div className="flex items-center gap-2">
                        <Label className="text-xs text-muted-foreground">Radius:</Label>
                        <Select value={nearbyRadius} onValueChange={(v) => setNearbyRadius(v as NearbyRadius)}>
                          <SelectTrigger className="h-7 text-xs" data-testid="select-nearby-radius">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="0.5">0.5 mi</SelectItem>
                            <SelectItem value="1">1 mi</SelectItem>
                            <SelectItem value="2">2 mi</SelectItem>
                            <SelectItem value="5">5 mi</SelectItem>
                          </SelectContent>
                        </Select>
                        <Button 
                          size="sm" 
                          variant="outline" 
                          onClick={fetchNearbyParcels}
                          disabled={nearbyLoading}
                          className="h-7 text-xs"
                          data-testid="button-refresh-nearby"
                        >
                          {nearbyLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : "Refresh"}
                        </Button>
                      </div>
                      <ScrollArea className="h-[150px]">
                        <div className="space-y-2">
                          {nearbyParcels.slice(0, 10).map((parcel, idx) => (
                            <div 
                              key={parcel.apn || idx} 
                              className="p-2 rounded-md bg-muted/50 text-xs"
                              data-testid={`nearby-parcel-${idx}`}
                            >
                              <div className="font-medium">{parcel.apn}</div>
                              <div className="text-muted-foreground">
                                {parcel.distance?.toFixed(2)} mi away
                                {parcel.acres ? ` | ${parcel.acres.toFixed(2)} ac` : ""}
                              </div>
                            </div>
                          ))}
                          {nearbyParcels.length > 10 && (
                            <div className="text-xs text-muted-foreground text-center">
                              +{nearbyParcels.length - 10} more parcels
                            </div>
                          )}
                        </div>
                      </ScrollArea>
                      <div className="flex items-center gap-2 pt-2 border-t">
                        <Checkbox
                          id="show-nearby"
                          checked={showNearbyParcels}
                          onCheckedChange={(c) => setShowNearbyParcels(!!c)}
                          data-testid="checkbox-show-nearby"
                        />
                        <Label htmlFor="show-nearby" className="text-xs cursor-pointer">Show on map</Label>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="ml-auto h-6 text-xs"
                          onClick={() => { setNearbyParcels([]); setShowNearbyParcels(false); }}
                          data-testid="button-clear-nearby"
                        >
                          Clear
                        </Button>
                      </div>
                    </div>
                  </CollapsibleContent>
                </div>
              </Collapsible>
            </div>
          )}

          {showNearbyParcels && pickedParcel && (
            <div className="absolute bottom-3 left-3 z-docked w-72 max-w-[calc(100%-1.5rem)]" data-testid="map-parcel-owner">
              <ParcelOwnerCard pick={pickedParcel} onClose={() => setPickedParcel(null)} />
            </div>
          )}

          {showComps && comps.length > 0 && (
            <div className="absolute bottom-3 right-3 z-docked w-72">
              <Collapsible open={compsPanelOpen} onOpenChange={setCompsPanelOpen}>
                <div className="bg-surface-haze backdrop-blur-sm rounded-md shadow-lg">
                  <CollapsibleTrigger asChild>
                    <Button
                      variant="ghost"
                      className="w-full justify-between gap-2 rounded-b-none"
                      data-testid="button-toggle-comps-panel"
                    >
                      <div className="flex items-center gap-2">
                        <BarChart3 className="h-4 w-4 text-acr-pos" />
                        <span className="text-sm font-medium">Comparables ({comps.length})</span>
                      </div>
                      {compsPanelOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                    </Button>
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <div className="p-3 space-y-3 border-t">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs text-muted-foreground">Recency:</span>
                        <div className="flex items-center gap-1">
                          <CircleDot className="h-3 w-3" style={{ color: COMP_RECENCY_COLORS.recent }} />
                          <span className="text-micro">0-6mo</span>
                        </div>
                        <div className="flex items-center gap-1">
                          <CircleDot className="h-3 w-3" style={{ color: COMP_RECENCY_COLORS.moderate }} />
                          <span className="text-micro">6-12mo</span>
                        </div>
                        <div className="flex items-center gap-1">
                          <CircleDot className="h-3 w-3" style={{ color: COMP_RECENCY_COLORS.older }} />
                          <span className="text-micro">12-24mo</span>
                        </div>
                        <div className="flex items-center gap-1">
                          <CircleDot className="h-3 w-3" style={{ color: COMP_RECENCY_COLORS.old }} />
                          <span className="text-micro">24mo+</span>
                        </div>
                      </div>
                      <ScrollArea className="h-[180px]">
                        <div className="space-y-2">
                          {comps.map((comp, idx) => (
                            <div 
                              key={comp.id || idx} 
                              className="p-2 rounded-md bg-muted/50 text-xs"
                              data-testid={`comp-item-${idx}`}
                            >
                              <div className="font-medium truncate">{comp.address || comp.apn || "Comp Property"}</div>
                              {comp.salePrice && (
                                <div className="text-acr-pos font-semibold">${comp.salePrice.toLocaleString()}</div>
                              )}
                              <div className="text-muted-foreground flex flex-wrap gap-2">
                                {comp.saleDate && <span>{formatDate(comp.saleDate)}</span>}
                                {comp.acres && <span>{comp.acres.toFixed(2)} ac</span>}
                                {comp.pricePerAcre && <span>${comp.pricePerAcre.toLocaleString()}/ac</span>}
                              </div>
                              {comp.distance && (
                                <div className="text-muted-foreground">{comp.distance.toFixed(2)} mi away</div>
                              )}
                            </div>
                          ))}
                        </div>
                      </ScrollArea>
                      <div className="flex items-center gap-2 pt-2 border-t">
                        <Checkbox
                          id="show-comps"
                          checked={showComps}
                          onCheckedChange={(c) => setShowComps(!!c)}
                          data-testid="checkbox-show-comps"
                        />
                        <Label htmlFor="show-comps" className="text-xs cursor-pointer">Show on map</Label>
                        <Button
                          size="sm"
                          variant="ghost"
                          className="ml-auto h-6 text-xs"
                          onClick={() => { setComps([]); setShowComps(false); }}
                          data-testid="button-clear-comps"
                        >
                          Clear
                        </Button>
                      </div>
                    </div>
                  </CollapsibleContent>
                </div>
              </Collapsible>
            </div>
          )}

          {/* Overlay legend — only for layers that successfully loaded. Floats
              above the layer-panel toggle, bottom-left. */}
          <div className="absolute bottom-16 left-3 z-docked max-w-[calc(100%-1.5rem)] space-y-1.5">
            {/* Approximate-extent honesty caption — explains the dashed outline so
                an inferred footprint is never mistaken for a surveyed boundary. */}
            {hasApproximateBoundary && layerState.propertyHeatmap && (
              <div
                className="flex items-center gap-2 bg-surface-haze backdrop-blur-sm rounded-md px-2.5 py-1.5 shadow-lg"
                data-testid="legend-approximate-extent"
              >
                <svg
                  width="20"
                  height="6"
                  viewBox="0 0 20 6"
                  className="shrink-0 text-muted-foreground"
                  aria-hidden="true"
                >
                  <line
                    x1="0"
                    y1="3"
                    x2="20"
                    y2="3"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeDasharray="4 3"
                  />
                </svg>
                <span className="text-micro text-muted-foreground">Approximate extent</span>
              </div>
            )}
            <OverlayLegend
              active={{
                femaFloodZone: layerState.femaFloodZone && layerStatus["fema-flood"] === "ready",
                zoningDistricts: layerState.zoningDistricts && layerStatus["zoning-land-use"] === "ready",
                slopeGradient: layerState.slopeGradient,
                nwiWetlands: layerState.nwiWetlands && layerStatus["nwi-wetlands"] === "ready",
              }}
            />
          </div>

          <div className="absolute bottom-3 left-3 z-docked">
            <Collapsible open={isLayerPanelOpen} onOpenChange={setIsLayerPanelOpen}>
              <div className="bg-surface-haze backdrop-blur-sm rounded-md shadow-lg overflow-visible">
                <CollapsibleTrigger asChild>
                  <Button
                    variant="ghost"
                    className="w-full flex items-center justify-between gap-2 px-3"
                    data-testid="button-layer-panel-toggle"
                  >
                    <div className="flex items-center gap-2">
                      <Layers className="h-4 w-4" />
                      <span className="text-sm font-medium">Data Layers</span>
                    </div>
                    {isLayerPanelOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />}
                  </Button>
                </CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="p-3 pt-0 space-y-4 min-w-[220px]">
                    <div className="space-y-3">
                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="fema-flood"
                          checked={layerState.femaFloodZone}
                          onCheckedChange={(checked) => updateLayerState({ femaFloodZone: !!checked })}
                          data-testid="checkbox-fema-flood"
                        />
                        <Label htmlFor="fema-flood" className="text-sm flex items-center gap-2 cursor-pointer flex-1">
                          FEMA Flood Zones
                        </Label>
                        {layerState.femaFloodZone && renderLayerStatusChip("fema-flood")}
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="nwi-wetlands"
                          checked={layerState.nwiWetlands}
                          onCheckedChange={(checked) => updateLayerState({ nwiWetlands: !!checked })}
                          data-testid="checkbox-nwi-wetlands"
                        />
                        <Label htmlFor="nwi-wetlands" className="text-sm flex items-center gap-2 cursor-pointer flex-1">
                          USFWS Wetlands
                        </Label>
                        {layerState.nwiWetlands && renderLayerStatusChip("nwi-wetlands")}
                      </div>

                      <div className="space-y-2">
                        <div className="flex items-center gap-2">
                          <Checkbox
                            id="property-heatmap"
                            checked={layerState.propertyHeatmap}
                            onCheckedChange={(checked) => updateLayerState({ propertyHeatmap: !!checked })}
                            data-testid="checkbox-property-heatmap"
                          />
                          <Label htmlFor="property-heatmap" className="text-sm cursor-pointer">
                            Property Status
                          </Label>
                        </div>
                        {layerState.propertyHeatmap && (
                          <div className="pl-6 space-y-1">
                            <div className="flex items-center justify-between">
                              <span className="text-xs text-muted-foreground">Opacity</span>
                              <span className="text-xs text-muted-foreground" data-testid="text-opacity-value">{Math.round(layerState.heatmapOpacity * 100)}%</span>
                            </div>
                            <Slider
                              value={[layerState.heatmapOpacity]}
                              onValueChange={([value]) => updateLayerState({ heatmapOpacity: value })}
                              min={0.1}
                              max={1}
                              step={0.05}
                              className="w-full"
                              data-testid="slider-heatmap-opacity"
                            />
                            <div className="flex flex-wrap gap-1 mt-2">
                              {Object.entries(STATUS_COLORS).filter(([key]) => key !== "default").map(([status, color]) => (
                                <div key={status} className="flex items-center gap-1" data-testid={`legend-status-${status}`}>
                                  <div 
                                    className="w-2 h-2 rounded-full" 
                                    style={{ backgroundColor: color }}
                                  />
                                  <span className="text-micro text-muted-foreground capitalize">{status.replace(/_/g, " ")}</span>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="land-cover-nlcd"
                          checked={layerState.zoningDistricts}
                          onCheckedChange={(checked) => handleZoningToggle(!!checked)}
                          data-testid="checkbox-land-cover-nlcd"
                        />
                        <Label htmlFor="land-cover-nlcd" className="text-sm cursor-pointer text-muted-foreground flex-1">
                          {OVERLAY_SOURCE_LABELS["zoning-land-use"]}
                        </Label>
                        {layerState.zoningDistricts && renderLayerStatusChip("zoning-land-use")}
                      </div>

                      <Separator />
                      <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide pt-1">3D &amp; Terrain</div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="osm-buildings"
                          checked={layerState.osmBuildings}
                          onCheckedChange={(checked) => updateLayerState({ osmBuildings: !!checked })}
                          data-testid="checkbox-osm-buildings"
                        />
                        <Label htmlFor="osm-buildings" className="text-sm cursor-pointer flex items-center gap-1">
                          <Box className="h-3 w-3 text-muted-foreground" />
                          OSM 3D Buildings
                        </Label>
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="terrain-contours"
                          checked={layerState.terrainContours}
                          onCheckedChange={(checked) => updateLayerState({ terrainContours: !!checked })}
                          data-testid="checkbox-terrain-contours"
                        />
                        <Label htmlFor="terrain-contours" className="text-sm cursor-pointer flex items-center gap-1">
                          <Mountain className="h-3 w-3 text-muted-foreground" />
                          Terrain Contours
                        </Label>
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="usgs-hillshade"
                          checked={layerState.usgsHillshade}
                          onCheckedChange={(checked) => updateLayerState({ usgsHillshade: !!checked })}
                          data-testid="checkbox-usgs-hillshade"
                        />
                        <Label htmlFor="usgs-hillshade" className="text-sm cursor-pointer flex items-center gap-1 flex-1">
                          <Sun className="h-3 w-3 text-muted-foreground" />
                          USGS Hillshade
                        </Label>
                        {layerState.usgsHillshade && renderLayerStatusChip("usgs-hillshade")}
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="hypsometric-hillshade"
                          checked={layerState.hypsometricHillshade}
                          onCheckedChange={(checked) => updateLayerState({ hypsometricHillshade: !!checked })}
                          data-testid="checkbox-hypsometric-hillshade"
                        />
                        <Label htmlFor="hypsometric-hillshade" className="text-sm cursor-pointer flex items-center gap-1">
                          <Mountain className="h-3 w-3 text-acr-pos" />
                          Hypsometric Relief
                        </Label>
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="slope-gradient"
                          checked={layerState.slopeGradient}
                          onCheckedChange={(checked) => updateLayerState({ slopeGradient: !!checked })}
                          data-testid="checkbox-slope-gradient"
                        />
                        <Label htmlFor="slope-gradient" className="text-sm cursor-pointer flex items-center gap-1">
                          <TrendingUp className="h-3 w-3 text-acr-warn" />
                          Slope Gradient
                        </Label>
                      </div>

                      <Separator />
                      <div className="text-xs font-semibold text-muted-foreground uppercase tracking-wide pt-1">Agriculture (USDA Free)</div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="usda-cropland"
                          checked={layerState.usdaCropland}
                          onCheckedChange={(checked) => updateLayerState({ usdaCropland: !!checked })}
                          data-testid="checkbox-usda-cropland"
                        />
                        <Label htmlFor="usda-cropland" className="text-sm cursor-pointer flex items-center gap-1 flex-1">
                          <Tractor className="h-3 w-3 text-muted-foreground" />
                          Cropland Data Layer
                        </Label>
                        {layerState.usdaCropland && renderLayerStatusChip("usda-cdl")}
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="usda-clu"
                          checked={layerState.usdaClu}
                          onCheckedChange={(checked) => updateLayerState({ usdaClu: !!checked })}
                          data-testid="checkbox-usda-clu"
                        />
                        <Label htmlFor="usda-clu" className="text-sm cursor-pointer flex items-center gap-1 flex-1">
                          <TreePine className="h-3 w-3 text-muted-foreground" />
                          Common Land Units
                        </Label>
                        {layerState.usdaClu && renderLayerStatusChip("usda-clu")}
                      </div>

                      <div className="flex items-center gap-2">
                        <Checkbox
                          id="ssurgo-soils"
                          checked={layerState.ssurgoSoils}
                          onCheckedChange={(checked) => updateLayerState({ ssurgoSoils: !!checked })}
                          data-testid="checkbox-ssurgo-soils"
                        />
                        <Label htmlFor="ssurgo-soils" className="text-sm cursor-pointer flex items-center gap-1 flex-1">
                          <Tractor className="h-3 w-3 text-muted-foreground" />
                          Soil Survey (SSURGO)
                        </Label>
                        {layerState.ssurgoSoils && renderLayerStatusChip("ssurgo-soils")}
                      </div>

                      <Separator className="my-3" />

                      <Collapsible open={dynamicLayersSectionOpen} onOpenChange={setDynamicLayersSectionOpen}>
                        <CollapsibleTrigger asChild>
                          <Button
                            variant="ghost"
                            size="sm"
                            className="w-full justify-between gap-2 px-0 h-8"
                            data-testid="button-toggle-dynamic-layers"
                          >
                            <div className="flex items-center gap-2">
                              <Database className="h-4 w-4" />
                              <span className="text-sm font-medium">GIS Data Layers</span>
                              {dynamicLayersLoading && <Loader2 className="h-3 w-3 animate-spin" data-testid="loader-dynamic-layers" />}
                              {dynamicEnabledLayers.length > 0 && (
                                <Badge variant="secondary" className="h-5 px-[6px] text-xs" data-testid="badge-enabled-layers-count">
                                  {dynamicEnabledLayers.length}
                                </Badge>
                              )}
                            </div>
                            {dynamicLayersSectionOpen ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                          </Button>
                        </CollapsibleTrigger>
                        <CollapsibleContent>
                          <ScrollArea className="h-[200px] mt-2" data-testid="dynamic-layers-scroll-area">
                            <div className="space-y-3 pr-3">
                              {Object.keys(dynamicLayersByCategory).length === 0 && !dynamicLayersLoading && (
                                <div className="text-xs text-muted-foreground text-center py-2" data-testid="text-no-dynamic-layers">
                                  No GIS layers available
                                </div>
                              )}
                              {Object.entries(dynamicLayersByCategory).map(([category, layers]) => (
                                <div key={category} className="space-y-2" data-testid={`dynamic-layer-category-${category.toLowerCase().replace(/\s+/g, "-")}`}>
                                  <div className="text-xs font-medium text-muted-foreground uppercase tracking-wide">
                                    {category}
                                  </div>
                                  {layers.slice(0, 10).map((layer) => (
                                    <div key={layer.id} className="space-y-1" data-testid={`dynamic-layer-item-${layer.id}`}>
                                      <div className="flex items-center gap-2">
                                        <Checkbox
                                          id={`dynamic-layer-${layer.id}`}
                                          checked={isDynamicLayerEnabled(layer.id)}
                                          onCheckedChange={() => toggleDynamicLayer(layer.id)}
                                          disabled={!isArcGISMapServerUrl(layer.apiUrl)}
                                          data-testid={`checkbox-dynamic-layer-${layer.id}`}
                                        />
                                        <Tooltip>
                                          <TooltipTrigger asChild>
                                            <Label
                                              htmlFor={`dynamic-layer-${layer.id}`}
                                              className={cn(
                                                "text-xs cursor-pointer truncate max-w-[150px]",
                                                !isArcGISMapServerUrl(layer.apiUrl) && "text-muted-foreground"
                                              )}
                                              data-testid={`label-dynamic-layer-${layer.id}`}
                                            >
                                              {layer.title}
                                            </Label>
                                          </TooltipTrigger>
                                          <TooltipContent side="right" className="max-w-[250px]">
                                            <div className="space-y-1">
                                              <p className="font-medium">{layer.title}</p>
                                              {layer.description && <p className="text-xs text-muted-foreground">{layer.description}</p>}
                                              {layer.coverage && <p className="text-xs text-muted-foreground">Coverage: {layer.coverage}</p>}
                                              {!isArcGISMapServerUrl(layer.apiUrl) && (
                                                <p className="text-xs text-acr-warn">Not a compatible MapServer layer</p>
                                              )}
                                            </div>
                                          </TooltipContent>
                                        </Tooltip>
                                      </div>
                                      {isDynamicLayerEnabled(layer.id) && (
                                        <div className="pl-6 space-y-1">
                                          <div className="flex items-center justify-between">
                                            <span className="text-micro text-muted-foreground">Opacity</span>
                                            <span className="text-micro text-muted-foreground" data-testid={`text-dynamic-layer-opacity-${layer.id}`}>
                                              {Math.round(getDynamicLayerOpacity(layer.id) * 100)}%
                                            </span>
                                          </div>
                                          <Slider
                                            value={[getDynamicLayerOpacity(layer.id)]}
                                            onValueChange={([value]) => {
                                              setDynamicLayerOpacity(layer.id, value);
                                              updateDynamicLayerOpacity(layer.id, value);
                                            }}
                                            min={0.1}
                                            max={1}
                                            step={0.05}
                                            className="w-full"
                                            data-testid={`slider-dynamic-layer-opacity-${layer.id}`}
                                          />
                                        </div>
                                      )}
                                    </div>
                                  ))}
                                  {layers.length > 10 && (
                                    <div className="text-micro text-muted-foreground pl-6">
                                      +{layers.length - 10} more layers
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          </ScrollArea>
                        </CollapsibleContent>
                      </Collapsible>
                    </div>
                  </div>
                </CollapsibleContent>
              </div>
            </Collapsible>
          </div>
        </>
      )}

      {isFullscreen && (
        <Button
          size="icon"
          variant="outline"
          onClick={toggleFullscreen}
          className="absolute top-3 right-3 z-docked bg-surface-veil backdrop-blur-sm"
          aria-label="Exit fullscreen"
          data-testid="button-exit-fullscreen"
        >
          <Minimize2 className="h-4 w-4" />
        </Button>
      )}

      {measurementMode !== "none" && (
        <div 
          className="absolute top-3 left-1/2 transform -translate-x-1/2 z-docked bg-surface-haze backdrop-blur-sm rounded-md shadow-lg p-3 min-w-[200px]"
          data-testid="measurement-overlay"
        >
          <div className="flex items-center justify-between gap-3 mb-2">
            <div className="flex items-center gap-2">
              {measurementMode === "distance" ? (
                <Ruler className="h-4 w-4 text-acr-accent" />
              ) : (
                <Square className="h-4 w-4 text-acr-accent" />
              )}
              <span className="text-sm font-medium">
                {measurementMode === "distance" ? "Distance" : "Area"}
              </span>
            </div>
            <Button
              size="icon"
              variant="ghost"
              onClick={exitMeasurementMode}
              className="h-6 w-6"
              title="Close (Esc)"
              aria-label="Close measurement"
              data-testid="button-close-measurement"
            >
              <X className="h-3 w-3" />
            </Button>
          </div>
          
          <div className="text-center py-2" data-testid="measurement-result">
            {measurementMode === "distance" ? (
              <span className="text-lg font-semibold">
                {measurementPoints.length >= 2 
                  ? formatDistance(calculateDistance(measurementPoints), measurementUnits)
                  : "Click to add points"}
              </span>
            ) : (
              <span className="text-lg font-semibold">
                {measurementPoints.length >= 3 
                  ? formatArea(calculatePolygonArea(measurementPoints), measurementUnits)
                  : measurementPoints.length < 3 
                    ? `Click to add ${3 - measurementPoints.length} more point${3 - measurementPoints.length > 1 ? "s" : ""}`
                    : "Click to add points"}
              </span>
            )}
          </div>
          
          <div className="flex items-center justify-between gap-2 mt-2 pt-2 border-t">
            <Button
              size="sm"
              variant="ghost"
              onClick={toggleMeasurementUnits}
              className="text-xs"
              data-testid="button-toggle-units"
            >
              {measurementUnits === "imperial" ? "Switch to Metric" : "Switch to Imperial"}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={clearMeasurement}
              disabled={measurementPoints.length === 0}
              data-testid="button-clear-measurement"
            >
              Clear
            </Button>
          </div>
          
          <div className="text-xs text-muted-foreground text-center mt-2">
            Press Esc to exit
          </div>
        </div>
      )}

      {/* Compass Rose */}
      {showControls && <CompassRose bearing={mapBearing} />}

      {/* Solar Simulation Panel */}
      {showControls && showSunPanel && properties.length > 0 && (
        <SunControlPanel
          lat={properties[0].centroid.lat}
          lng={properties[0].centroid.lng}
          sunHour={sunHour}
          onSunHourChange={(h) => {
            setSunHour(h);
            updateSkyForTime(h);
          }}
          isAnimating={isSunAnimating}
          onToggleAnimation={() => setIsSunAnimating((v) => !v)}
          onClose={() => {
            setShowSunPanel(false);
            setIsSunAnimating(false);
          }}
        />
      )}

      {/* Elevation Profile Overlay (distance measurement mode) */}
      {showControls && showElevationProfile && elevationPoints.length >= 2 && (
        <ElevationProfileOverlay
          points={elevationPoints}
          totalDistance={calculateDistance(measurementPoints)}
          units={measurementUnits}
          onClose={() => setShowElevationProfile(false)}
        />
      )}
    </div>
  );
}

interface SinglePropertyMapProps {
  boundary?: {
    type: "Polygon" | "MultiPolygon";
    coordinates: number[][][] | number[][][][];
  } | null;
  centroid?: {
    lat: number;
    lng: number;
  } | null;
  apn?: string;
  height?: string;
  enable3DTerrain?: boolean;
  state?: string;
  county?: string;
  /**
   * Draw the nearby-parcels overlay AND enable tap-a-parcel owner lookup
   * (a tap on a parcel, or on the map where no parcel is drawn, looks up the
   * owner through /api/parcels/lookup).
   */
  showNearbyParcels?: boolean;
  /** Called with the county/state a successful owner lookup resolved. */
  onParcelResolved?: (region: { state?: string; county?: string }) => void;
  /** Mobile surface: tighter owner card. */
  compactOwnerCard?: boolean;
  /** Upstream parcel resolver provenance — drives the dashed "approximate" outline. */
  boundarySource?: BoundarySource;
  /** Explicit override of the approximate-extent honesty signal. */
  approximate?: boolean;
}

interface NearbyParcel {
  apn: string;
  boundary: GeoJSON.Geometry;
  centroid: { lat: number; lng: number };
}

export function SinglePropertyMap({
  boundary,
  centroid,
  apn,
  height = "300px",
  enable3DTerrain = true,
  state,
  county,
  showNearbyParcels = true,
  onParcelResolved,
  compactOwnerCard,
  boundarySource,
  approximate,
}: SinglePropertyMapProps) {
  const mapContainer = useRef<HTMLDivElement>(null);
  const map = useRef<mapboxgl.Map | null>(null);
  const [pickedParcel, setPickedParcel] = useState<ParcelPick | null>(null);
  const parcelClickRef = useRef<(e: mapboxgl.MapMouseEvent) => void>(() => {});
  parcelClickRef.current = (e: mapboxgl.MapMouseEvent) => {
    const m = map.current;
    if (!m || !showNearbyParcels) return;
    const layers = ["nearby-parcels-fill", "property-fill"].filter((id) => m.getLayer(id));
    const hit = layers.length ? m.queryRenderedFeatures(e.point, { layers })[0] : undefined;
    const hitApn = hit?.properties?.apn;
    // A parcel feature carries its APN; with none under the tap, the tapped
    // coordinate is the identifier. Either way it is a lookup, never a guess.
    setPickedParcel({
      apn: typeof hitApn === "string" && hitApn ? hitApn : undefined,
      lat: e.lngLat.lat,
      lng: e.lngLat.lng,
      state,
      county,
    });
  };
  // Honesty signal: is this single parcel's footprint inferred (dashed) vs.
  // authoritative (solid)? Defaults to approximate when provenance is unknown.
  const isApproximate = isApproximateBoundary({ approximate, boundarySource });

  useEffect(() => {
    if (!mapContainer.current || !isMapEngineConfigured() || !boundary || !centroid) return;

    // Helper to compute bounds from polygon coordinates
    const computeBounds = (coords: number[][][]): [[number, number], [number, number]] => {
      let minLng = Infinity, maxLng = -Infinity;
      let minLat = Infinity, maxLat = -Infinity;
      for (const ring of coords) {
        for (const [lng, lat] of ring) {
          minLng = Math.min(minLng, lng);
          maxLng = Math.max(maxLng, lng);
          minLat = Math.min(minLat, lat);
          maxLat = Math.max(maxLat, lat);
        }
      }
      return [[minLng, minLat], [maxLng, maxLat]];
    };

    // Compute bounds from boundary coordinates
    const coords = boundary.coordinates as number[][][];
    const bounds = computeBounds(coords);
    
    // Build satellite 3D map with terrain
    const mapInstance = new mapboxgl.Map({
      container: mapContainer.current,
      style: STYLE_URLS.satellite,
      center: [centroid.lng, centroid.lat],
      zoom: 15.5,
      pitch: enable3DTerrain ? 50 : 0,
      bearing: -15,
      interactive: true,
    });
    map.current = mapInstance;

    // Don't render raw GL errors to the customer, but don't swallow them
    // silently either — log the real cause so failures are diagnosable.
    mapInstance.on("error", (e: any) => {
      clientLogger.warn("[PropertyMap] static map error", {
        sourceId: e?.sourceId,
        message: e?.error?.message,
      });
    });

    mapInstance.on("click", (e: mapboxgl.MapMouseEvent) => parcelClickRef.current(e));

    let layersAdded = false;

    const addLayers = () => {
      if (layersAdded || mapInstance.getSource("property")) {
        layersAdded = true;
        return;
      }
      layersAdded = true;

      // 3D Terrain + Sky
      if (enable3DTerrain) {
        mapInstance.setTerrain({ source: ensureDemSource(mapInstance), exaggeration: 1.4 });
        const now = new Date();
        const currentHour = now.getHours() + now.getMinutes() / 60;
        applySolarSky(mapInstance, calculateSolarPosition(centroid.lat, centroid.lng, currentHour));
      }

      const geojsonData: GeoJSON.FeatureCollection = {
        type: "FeatureCollection",
        features: [{
          type: "Feature",
          properties: { apn },
          geometry: boundary as GeoJSON.Geometry,
        }],
      };

      mapInstance.addSource("property", {
        type: "geojson",
        data: geojsonData,
      });

      // Elegant parcel fill — semi-transparent primary color
      mapInstance.addLayer({
        id: "property-fill",
        type: "fill",
        source: "property",
        paint: {
          "fill-color": "#22c55e",
          "fill-opacity": 0.18,
        },
      });

      // Sharp outline — solid for authoritative boundaries, DASHED for inferred
      // ("approximate extent") so the two never read the same. See caption below.
      mapInstance.addLayer({
        id: "property-outline",
        type: "line",
        source: "property",
        paint: {
          "line-color": "#22c55e",
          "line-width": [
            "interpolate", ["linear"], ["zoom"],
            10, 1.5,
            16, 3,
            20, 5,
          ],
          "line-opacity": 0.9,
          ...(isApproximate ? { "line-dasharray": APPROXIMATE_DASH_ARRAY } : {}),
        },
      });

      // Inner glow for depth
      mapInstance.addLayer({
        id: "property-fill-glow",
        type: "line",
        source: "property",
        paint: {
          "line-color": "#4ade80",
          "line-width": [
            "interpolate", ["linear"], ["zoom"],
            10, 3,
            16, 8,
          ],
          "line-opacity": 0.15,
          "line-blur": 4,
        },
      });

      // Smooth fly-in to fit parcel
      try {
        mapInstance.fitBounds(bounds as mapboxgl.LngLatBoundsLike, {
          padding: { top: 60, bottom: 60, left: 60, right: 60 },
          pitch: enable3DTerrain ? 50 : 0,
          bearing: -15,
          duration: 1200,
          maxZoom: 18,
        });
      } catch { /* bounds may be degenerate */ }

      mapInstance.addControl(new mapboxgl.NavigationControl(), "top-right");

      // Fetch and display nearby parcels
      if (showNearbyParcels && state && county) {
        fetch(`/api/parcels/nearby?lat=${centroid.lat}&lng=${centroid.lng}&state=${state}&county=${encodeURIComponent(county)}&radius=0.25`)
          .then(okOrThrow)
          .then(res => res.json())
          .then(data => {
            if (!data?.parcels || !mapInstance) return;
            const filtered = data.parcels.filter((p: NearbyParcel) => p.apn !== apn);
            if (filtered.length === 0) return;

            const nearbyGeojson: GeoJSON.FeatureCollection = {
              type: "FeatureCollection",
              features: filtered.map((p: NearbyParcel) => ({
                type: "Feature" as const,
                properties: { apn: p.apn },
                geometry: p.boundary,
              })),
            };

            if (!mapInstance.getSource("nearby-parcels")) {
              mapInstance.addSource("nearby-parcels", {
                type: "geojson",
                data: nearbyGeojson,
              });

              // Faint fill: gives the tap a surface to hit-test (a line alone
              // is nearly untappable on a phone) and marks parcels as tappable.
              mapInstance.addLayer({
                id: "nearby-parcels-fill",
                type: "fill",
                source: "nearby-parcels",
                paint: {
                  "fill-color": "#fbbf24",
                  "fill-opacity": 0.08,
                },
              }, "property-fill");

              mapInstance.addLayer({
                id: "nearby-parcels-outline",
                type: "line",
                source: "nearby-parcels",
                paint: {
                  "line-color": "#fbbf24",
                  "line-width": 2,
                  "line-opacity": 0.8,
                },
              }, "property-fill");
            }
          })
          .catch((err) => clientLogger.warn("[property-map] nearby parcels unavailable; overlay not drawn", err));
      }
    };

    mapInstance.once("load", () => { addLayers(); });
    mapInstance.once("idle", () => { if (!layersAdded) addLayers(); });

    const timeoutId = setTimeout(() => {
      if (!layersAdded && mapInstance) addLayers();
    }, 2000);

    return () => {
      clearTimeout(timeoutId);
      map.current?.remove();
    };
  }, [boundary, centroid, apn, enable3DTerrain, state, county, showNearbyParcels, isApproximate]);

  if (!isMapEngineConfigured()) {
    return (
      <div className="flex items-center justify-center bg-muted/30 rounded-md" style={{ height }}>
        <div className="text-center text-muted-foreground p-4">
          <MapPin className="h-6 w-6 mx-auto mb-2 opacity-50" aria-hidden="true" />
          <p className="text-xs">Map temporarily unavailable</p>
        </div>
      </div>
    );
  }

  if (!boundary || !centroid) {
    return (
      <div className="flex items-center justify-center bg-muted/30 rounded-md" style={{ height }}>
        <div className="text-center text-muted-foreground p-4">
          <MapPin className="h-6 w-6 mx-auto mb-2 opacity-50" />
          <p className="text-xs">No map data</p>
        </div>
      </div>
    );
  }

  return (
    <div className="relative w-full h-full" style={{ height }}>
      <div
        ref={mapContainer}
        className="w-full h-full rounded-md overflow-hidden"
        style={{ height }}
        data-testid="single-property-map"
      />
      {showNearbyParcels && pickedParcel && (
        <div
          className="absolute bottom-2 left-2 right-2 z-docked max-h-[90%] overflow-y-auto sm:right-auto sm:w-72"
          data-testid="single-map-parcel-owner"
        >
          <ParcelOwnerCard
            pick={pickedParcel}
            compact={compactOwnerCard}
            onResolved={onParcelResolved}
            onClose={() => setPickedParcel(null)}
          />
        </div>
      )}
      {/* Approximate-extent honesty caption — explains the dashed outline so an
          inferred footprint is never mistaken for a surveyed boundary. */}
      {isApproximate && (
        <div
          className="absolute bottom-2 left-2 z-docked flex items-center gap-2 bg-surface-haze backdrop-blur-sm rounded-md px-2.5 py-1.5 shadow-lg pointer-events-none"
          data-testid="legend-approximate-extent"
        >
          <svg width="20" height="6" viewBox="0 0 20 6" className="shrink-0 text-muted-foreground" aria-hidden="true">
            <line x1="0" y1="3" x2="20" y2="3" stroke="currentColor" strokeWidth="2" strokeDasharray="4 3" />
          </svg>
          <span className="text-micro text-muted-foreground">Approximate extent</span>
        </div>
      )}
    </div>
  );
}

interface StaticPropertyMapProps {
  boundary: {
    type: string;
    coordinates: number[][][];
  };
  centroid: { lat: number; lng: number };
  height?: string;
  width?: number;
  className?: string;
  onClick?: () => void;
  /** Upstream parcel resolver provenance — drives the "approximate" honesty badge. */
  boundarySource?: BoundarySource;
  /** Explicit override of the approximate-extent honesty signal. */
  approximate?: boolean;
}

export function StaticPropertyMap({
  boundary,
  centroid,
  height = "200px",
  width = 400,
  className = "",
  onClick,
  boundarySource,
  approximate,
}: StaticPropertyMapProps) {
  // Honesty signal. The Mapbox Static Images API can't render a dashed stroke,
  // so for the static fallback we surface the same truth as an explicit badge.
  const isApproximate = isApproximateBoundary({ approximate, boundarySource });
  const [imageError, setImageError] = useState(false);
  const [isLoading, setIsLoading] = useState(true);

  if (!isMapEngineConfigured()) {
    return (
      <div className={cn("flex items-center justify-center bg-muted/30 rounded-md", className)} style={{ height }}>
        <div className="text-center text-muted-foreground p-4">
          <MapPin className="h-6 w-6 mx-auto mb-2 opacity-50" aria-hidden="true" />
          <p className="text-xs">Map temporarily unavailable</p>
        </div>
      </div>
    );
  }

  if (!boundary || !centroid) {
    return (
      <div className={cn("flex items-center justify-center bg-muted/30 rounded-md", className)} style={{ height }}>
        <div className="text-center text-muted-foreground p-4">
          <MapPin className="h-6 w-6 mx-auto mb-2 opacity-50" />
          <p className="text-xs">No map data</p>
        </div>
      </div>
    );
  }

  // Static aerial: a NAIP image for the parcel's padded extent (USGS The
  // National Map image service, public domain), with the boundary drawn on
  // top as SVG in the same Web Mercator frame — no Static Images API, no token.
  const ring = (boundary.coordinates[0] || []) as number[][];
  const pixelHeight = parseInt(height) || 200;
  const pixelWidth = Math.min(width, 1280);
  const safeHeight = Math.min(pixelHeight, 1280);
  const merc = ring.map(([lng, lat]) => lngLatToMercator(lng, lat));
  const fitExtent = (pts: Array<[number, number]>, padRatio: number, minSpanM: number) => {
    const xs = pts.map((p) => p[0]);
    const ys = pts.map((p) => p[1]);
    let [minX, maxX, minY, maxY] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
    const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    let w = Math.max(minSpanM, (maxX - minX) * (1 + padRatio));
    let h = Math.max(minSpanM, (maxY - minY) * (1 + padRatio));
    const aspect = pixelWidth / safeHeight;
    if (w / h < aspect) w = h * aspect; else h = w / aspect;
    [minX, maxX, minY, maxY] = [cx - w / 2, cx + w / 2, cy - h / 2, cy + h / 2];
    return [minX, minY, maxX, maxY] as [number, number, number, number];
  };
  const centroidMerc = lngLatToMercator(centroid.lng, centroid.lat);
  const extent = merc.length >= 3 ? fitExtent(merc, 0.6, 120) : fitExtent([centroidMerc], 0, 800);
  const imgW = Math.min(2048, pixelWidth * 2);
  const imgH = Math.min(2048, safeHeight * 2);
  const staticMapUrl = naipStaticImageUrl(extent, imgW, imgH);
  const fallbackUrl = naipStaticImageUrl(fitExtent([centroidMerc], 0, 800), imgW, imgH);
  const svgPoints = merc.map(([x, y]) => `${x.toFixed(1)},${(-y).toFixed(1)}`).join(" ");
  const viewBox = `${extent[0]} ${-extent[3]} ${extent[2] - extent[0]} ${extent[3] - extent[1]}`;
  const strokeM = (extent[2] - extent[0]) / 250;

  if (imageError) {
    return (
      <div 
        className={cn("relative overflow-hidden rounded-md cursor-pointer", className)} 
        style={{ height }}
        onClick={onClick}
        data-testid="static-property-map-fallback"
      >
        <img 
          src={fallbackUrl}
          alt="Property satellite view"
          className="w-full h-full object-cover"
          loading="lazy"
        />
        <div className="absolute inset-0 flex items-center justify-center bg-black/20">
          <Badge variant="secondary" className="text-xs">
            <MapPin className="h-3 w-3 mr-1" aria-hidden="true" />
            View details
          </Badge>
        </div>
      </div>
    );
  }

  return (
    <div 
      className={cn("relative overflow-hidden rounded-md", onClick ? "cursor-pointer hover:opacity-95 transition-opacity" : "", className)} 
      style={{ height }}
      onClick={onClick}
      data-testid="static-property-map"
    >
      {isLoading && (
        <div
          role="status"
          aria-busy="true"
          aria-label="Loading property map"
          className="absolute inset-0 flex items-center justify-center bg-muted/50"
        >
          <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" aria-hidden="true" />
          <span className="sr-only">Loading…</span>
        </div>
      )}
      <img
        src={staticMapUrl}
        alt={isApproximate ? "Property approximate-extent map" : "Property boundary map"}
        className="w-full h-full object-cover"
        loading="lazy"
        onLoad={() => setIsLoading(false)}
        onError={() => {
          clientLogger.warn("[StaticPropertyMap] Failed to load static map with overlay, using fallback");
          setImageError(true);
          setIsLoading(false);
        }}
      />
      {merc.length >= 3 && (
        <svg
          className="absolute inset-0 w-full h-full pointer-events-none"
          viewBox={viewBox}
          preserveAspectRatio="xMidYMid slice"
          aria-hidden="true"
        >
          <polygon
            points={svgPoints}
            className="fill-primary/30 stroke-destructive"
            strokeWidth={strokeM}
            strokeDasharray={isApproximate ? `${strokeM * 3} ${strokeM * 2}` : undefined}
          />
        </svg>
      )}
      <span className="absolute bottom-1 right-1 rounded bg-surface-sheer px-1 text-micro text-muted-foreground">
        {NAIP_ATTRIBUTION}
      </span>
      {/* Approximate-extent honesty badge — the static image can't draw a dashed
          stroke, so we say it plainly: this footprint is inferred, not surveyed. */}
      {isApproximate && !isLoading && (
        <Badge
          variant="secondary"
          className="absolute bottom-2 left-2 text-micro gap-1"
          data-testid="legend-approximate-extent"
        >
          <AlertTriangle className="h-3 w-3" aria-hidden="true" />
          Approximate extent
        </Badge>
      )}
    </div>
  );
}

export default PropertyMap;
