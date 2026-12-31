/**
 * DriveMode — mobile driving-for-dollars curb capture.
 *
 * Lens 2 + 6 + 15 driver: DealMachine's killer mobile feature is the
 * one-tap "save the address I'm parked in front of" GPS capture. This
 * component is the customer-facing surface for that flow.
 *
 * Layout (top → bottom, full-screen):
 *   1. Map view (lazy-loaded) centered on the current GPS fix.
 *   2. Big "Save current location as lead" CTA (≥88pt touch target,
 *      haptic via navigator.vibrate(20) on tap).
 *   3. Camera capture button — opens the native phone camera via
 *      input[capture=environment] (iOS Safari + Android Chrome both
 *      respect it).
 *   4. Bottom: rolling list of the last 5 saves this session, so the
 *      investor sees their progress without leaving the screen.
 *
 * Route optimization, auto skip-trace, batch capture, etc. all live
 * later — this is the minimum that proves the loop on the phone.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, MapPin, Camera, ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { useToast } from "@/hooks/use-toast";
import { useIsMobile } from "@/hooks/use-mobile";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { isOfflineQueuedResponse } from "@/hooks/useOfflineSync";
import { useLocation } from "wouter";
import { SinglePropertyMap } from "@/components/property-map-lazy";

interface GpsFix {
  lat: number;
  lng: number;
  accuracy: number;
}

interface SavedLead {
  id: number;
  lat: number;
  lng: number;
  savedAt: number;
  geocoded: boolean;
}

/**
 * Tiny wrapper around navigator.geolocation.watchPosition. Returns the
 * latest fix + accuracy, with a sentinel for "permission denied" so the
 * UI can show a clear error state. We use watchPosition (not getCurrent)
 * so the map keeps recentering as the investor drives.
 */
function useGpsWatch() {
  const [fix, setFix] = useState<GpsFix | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(true);

  useEffect(() => {
    if (typeof navigator === "undefined" || !navigator.geolocation) {
      setError("This browser doesn't support GPS.");
      setPending(false);
      return;
    }
    const watchId = navigator.geolocation.watchPosition(
      (pos) => {
        setFix({
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          accuracy: pos.coords.accuracy,
        });
        setPending(false);
        setError(null);
      },
      (err) => {
        setError(
          err.code === err.PERMISSION_DENIED
            ? "Location permission denied. Allow location access for this site in your browser or device settings, then try again."
            : "Couldn't get a GPS fix — try moving to a clearer view of the sky.",
        );
        setPending(false);
      },
      { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 },
    );
    return () => navigator.geolocation.clearWatch(watchId);
  }, []);

  return { fix, error, pending };
}

/**
 * Try to vibrate the device for haptic feedback. Silent no-op on
 * unsupported browsers (desktop, iOS Safari without user gesture, etc.).
 */
function haptic(ms = 20) {
  try {
    if (typeof navigator !== "undefined" && typeof navigator.vibrate === "function") {
      navigator.vibrate(ms);
    }
  } catch {
    // ignore — vibration is best-effort
  }
}

/** Shared shell for the session-status cards under the action stack. */
function SessionCard({
  testId,
  className,
  children,
}: {
  testId?: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <Card className={className} data-testid={testId}>
      <CardContent className="py-4 text-sm text-muted-foreground">{children}</CardContent>
    </Card>
  );
}

const ringClass =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

// Shared tail of the two offline-queue messages (toast + notice).
const QUEUED_TAIL = "will be sent when this phone is back online with RangeMeridian open — check Leads afterwards to confirm.";

export function DriveMode() {
  const { isMobile } = useIsMobile();
  const [, setLocation] = useLocation();
  const { toast } = useToast();
  const { fix, error: gpsError, pending: gpsPending } = useGpsWatch();
  const [saving, setSaving] = useState(false);
  const [queuedCount, setQueuedCount] = useState(0);
  const [recent, setRecent] = useState<SavedLead[]>([]);
  const [pendingPhotoLeadId, setPendingPhotoLeadId] = useState<number | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // County/state learned from a tap-a-parcel owner lookup. The nearby-parcels
  // overlay needs both; we only learn them from a real lookup result (a tap),
  // never guess them from GPS, so the overlay appears after the first covered tap.
  const [region, setRegion] = useState<{ state?: string; county?: string }>({});
  const onParcelResolved = useCallback((r: { state?: string; county?: string }) => {
    setRegion((prev) =>
      prev.state === r.state && prev.county === r.county ? prev : { state: r.state, county: r.county },
    );
  }, []);

  // The save button is the centerpiece — disabled until we have a fix or
  // while the request is in flight. Tapping fires haptic + POSTs the
  // current point, then prepends the result to the recent list.
  const saveCurrentLocation = async () => {
    if (!fix || saving) return;
    haptic();
    setSaving(true);
    try {
      const res = await apiRequest("POST", "/api/field-scout/quick-add", {
        lat: fix.lat,
        lng: fix.lng,
        accuracy: fix.accuracy,
        // One key for this tap: if the server got it but the answer was lost,
        // the kept copy is recognised and doesn't make a second lead.
      }, { idempotent: true });
      const body = await res.json();
      // A11-03: offline, the service worker queues the POST and answers
      // 202 { offline: true, queued: true } — there is NO lead yet and
      // body.leadId is undefined. Treating that as a save fabricated a
      // "Lead saved" toast (and a photo target) for a lead that did not
      // exist. Surface it honestly as queued instead: no SavedLead, no
      // photo target, no navigation id.
      if (isOfflineQueuedResponse(res.status, body)) {
        setQueuedCount((n) => n + 1);
        toast({
          title: "Lead queued — not saved yet",
          description: `You're offline. This stop is queued on this phone and ${QUEUED_TAIL}`,
        });
        return;
      }
      const saved: SavedLead = {
        id: body.leadId,
        lat: fix.lat,
        lng: fix.lng,
        savedAt: Date.now(),
        geocoded: !!body.geocoded,
      };
      setRecent((prev) => [saved, ...prev].slice(0, 5));
      setPendingPhotoLeadId(saved.id);
      toast({
        title: "Lead saved",
        description: saved.geocoded
          ? "Address resolved from parcel data."
          : "GPS only — enrich on desktop.",
      });
    } catch (err: any) {
      toast({
        title: "Couldn't save lead",
        description: err?.message ?? "Network issue — try again.",
        variant: "destructive",
      });
    } finally {
      setSaving(false);
    }
  };

  // Camera capture goes to the most-recently saved lead. We don't auto-
  // open the camera on save because iOS Safari blocks file inputs without
  // a fresh user gesture — keep the camera button explicit.
  const openCamera = () => {
    if (!pendingPhotoLeadId) {
      toast({
        title: "Save a lead first",
        description: "Tap the big button to capture the GPS point, then attach a photo.",
        variant: "destructive",
      });
      return;
    }
    fileInputRef.current?.click();
  };

  const onPhotoSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = ""; // reset so picking the same file again still fires
    if (!file || !pendingPhotoLeadId) return;

    const form = new FormData();
    form.append("photos", file);
    if (fix) {
      form.append("metadata", JSON.stringify([{ latitude: fix.lat, longitude: fix.lng }]));
    }
    try {
      const res = await fetch(`/api/leads/${pendingPhotoLeadId}/photos`, {
        method: "POST",
        body: form,
        credentials: "include",
      });
      if (!res.ok) {
        // The server's message says WHY — e.g. photo storage isn't connected
        // yet and nothing was saved (DEFECT-0164).
        const body = await res.json().catch(() => null);
        throw new Error(body?.message ?? `Upload failed (${res.status})`);
      }
      void queryClient.invalidateQueries({ queryKey: ["/api/leads", String(pendingPhotoLeadId), "photos"] });
      toast({ title: "Photo attached", description: "Saved to the lead." });
    } catch (err: any) {
      toast({
        title: "Photo upload failed",
        description: err?.message ?? "Network issue — try again.",
        variant: "destructive",
      });
    }
  };

  // Single-centroid synth so the lazy SinglePropertyMap has something to
  // render. SinglePropertyMap requires a boundary; we hand it a tiny
  // bounding-box around the current point so the map renders the right
  // area at street level.
  // Memoised on the fix: the map rebuilds whenever its boundary identity
  // changes, and an owner-card update must not tear the map down.
  const fixLat = fix?.lat;
  const fixLng = fix?.lng;
  const mapCentroid = useMemo(
    () => (fixLat != null && fixLng != null ? { lat: fixLat, lng: fixLng } : null),
    [fixLat, fixLng],
  );
  // Tiny closed ring around the fix: SW, SE, NE, NW corners at
  // ±0.0005°, then back to SW to close the polygon.
  const mapBoundary = useMemo(
    () =>
      fixLat != null && fixLng != null
        ? {
            type: "Polygon" as const,
            coordinates: [
              [
                [-1, -1],
                [1, -1],
                [1, 1],
                [-1, 1],
                [-1, -1],
              ].map(([dx, dy]) => [fixLng + dx * 0.0005, fixLat + dy * 0.0005]),
            ],
          }
        : null,
    [fixLat, fixLng],
  );

  return (
    <div
      className="min-h-[100dvh] bg-background text-foreground flex flex-col"
      style={{
        paddingTop: "env(safe-area-inset-top, 0px)",
        paddingBottom: "env(safe-area-inset-bottom, 0px)",
      }}
      data-testid="drive-mode"
    >
      {/* Header — back button + title. Keep slim so the map dominates. */}
      <header className="flex items-center gap-2 px-4 h-12 border-b border-border bg-surface-chrome backdrop-blur-md">
        <button
          type="button"
          onClick={() => setLocation("/")}
          aria-label="Exit Drive Mode"
          className={`h-10 w-10 -ml-2 flex items-center justify-center rounded-full text-muted-foreground active:bg-muted/50 ${ringClass}`}
          data-testid="drive-mode-back"
        >
          <ArrowLeft className="h-5 w-5" aria-hidden />
        </button>
        <h1 className="font-semibold tracking-tight">Drive Mode</h1>
        {fix ? (
          <span
            className="ml-auto text-caption text-muted-foreground"
            aria-live="polite"
            data-testid="drive-mode-accuracy"
          >
            ±{fix.accuracy.toFixed(0)}m
          </span>
        ) : null}
      </header>

      {/* Map — fills the upper third. Suspense fallback inside lazy map. */}
      <div
        className="relative w-full h-[40dvh] bg-muted"
        data-testid="drive-mode-map"
      >
        {mapBoundary && mapCentroid ? (
          <SinglePropertyMap
            boundary={mapBoundary}
            centroid={mapCentroid}
            height="100%"
            enable3DTerrain={false}
            showNearbyParcels={true}
            state={region.state}
            county={region.county}
            onParcelResolved={onParcelResolved}
            compactOwnerCard
          />
        ) : (
          <div className="flex items-center justify-center h-full text-sm text-muted-foreground">
            {gpsPending ? (
              <span className="flex items-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden />
                Locking on GPS…
              </span>
            ) : (
              <span className="px-6 text-center">{gpsError ?? "No GPS fix yet."}</span>
            )}
          </div>
        )}
      </div>

      {/* Primary action stack. Save button is intentionally oversized
          (88pt+ on iOS at default rem) so a driver glancing at the
          screen can tap without looking. */}
      <div className="flex flex-col gap-3 px-4 pt-4 pb-2">
        <Button
          type="button"
          onClick={saveCurrentLocation}
          disabled={!fix || saving}
          aria-label="Save current location as lead"
          className="w-full h-24 text-lg font-semibold rounded-2xl shadow-md gap-3"
          data-testid="drive-mode-save"
        >
          {saving ? (
            <Loader2 className="h-6 w-6 animate-spin" aria-hidden />
          ) : (
            <MapPin className="h-6 w-6" aria-hidden />
          )}
          {saving ? "Saving…" : "Save current location as lead"}
        </Button>

        <Button
          type="button"
          variant="outline"
          onClick={openCamera}
          aria-label="Capture photo of the property"
          className="w-full h-14 rounded-2xl gap-2"
          data-testid="drive-mode-camera"
        >
          <Camera className="h-5 w-5" aria-hidden />
          {pendingPhotoLeadId ? "Attach photo to last save" : "Save a lead, then add photo"}
        </Button>

        {/* Native camera launcher. capture="environment" tells iOS Safari +
            Android Chrome to open the rear camera directly instead of the
            photo library picker. */}
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          capture="environment"
          onChange={onPhotoSelected}
          className="hidden"
          aria-hidden="true"
          tabIndex={-1}
          data-testid="drive-mode-camera-input"
        />
      </div>

      {/* Recent saves — last 5 in this session. Empty state explains the
          loop so the surface isn't blank on first land. */}
      <section
        className="flex-1 overflow-y-auto px-4 pt-2 pb-6"
        aria-label="Recent saves this session"
      >
        <h2 className="text-caption font-medium text-muted-foreground mb-2">
          Recent saves
        </h2>
        {queuedCount > 0 ? (
          <SessionCard testId="drive-mode-queued-notice" className="mb-2">
            {queuedCount} {queuedCount === 1 ? "stop is" : "stops are"} queued
            on this phone — not saved yet. {queuedCount === 1 ? "It" : "They"}{" "}
            {QUEUED_TAIL}
          </SessionCard>
        ) : null}
        {recent.length === 0 ? (
          <SessionCard>
            Saves from this session show up here. Tap the big button to
            capture the address you're parked in front of.
          </SessionCard>
        ) : (
          <ul className="space-y-2" data-testid="drive-mode-recent-list">
            {recent.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => setLocation(`/leads/${r.id}`)}
                  className={`w-full text-left rounded-xl border border-border bg-card px-4 py-3 active:bg-muted/40 ${ringClass}`}
                  aria-label={`Open lead ${r.id}`}
                >
                  <div className="text-sm font-medium">
                    Lead #{r.id}
                  </div>
                  <div className="text-caption text-muted-foreground">
                    {r.lat.toFixed(5)}, {r.lng.toFixed(5)}
                    {r.geocoded ? " — address resolved" : " — GPS only"}
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      {!isMobile ? (
        <div className="px-4 py-2 text-caption text-muted-foreground border-t border-border">
          Drive Mode is optimized for phones. Open this page on your mobile
          browser for the full experience.
        </div>
      ) : null}
    </div>
  );
}
