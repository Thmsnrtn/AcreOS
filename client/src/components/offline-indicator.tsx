import { useState, useEffect } from "react";
import { WifiOff, RefreshCw, X, CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useOfflineSync } from "@/hooks/useOfflineSync";

/**
 * OfflineIndicator: one banner at the top of the window, in three states.
 *
 *  1. Offline, with the number of saves kept on this device.
 *  2. Back online, for a moment after the connection returns.
 *  3. Online with saves still kept (the server refused the sign-in, or had a
 *     fault). "Sync now" asks for them to be sent without waiting.
 *
 * Only four saves are kept offline (OFFLINE_QUEUEABLE in client/public/sw.js).
 * The offline sentence names them and says that nothing else is saved.
 */
export function OfflineIndicator() {
  const { isOnline, isSyncing, queuedCount, syncNow } = useOfflineSync();
  const [showReconnecting, setShowReconnecting] = useState(false);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    const handleOnline = () => {
      setShowReconnecting(true);
      setTimeout(() => {
        setShowReconnecting(false);
        setDismissed(false);
      }, 1500);
    };
    const handleOffline = () => {
      setDismissed(false);
    };

    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  // Body data attribute → sticky topbar shifts down by banner height.
  const bannerVisible =
    (!isOnline && !dismissed) ||
    showReconnecting ||
    (isOnline && queuedCount > 0 && !dismissed);
  useEffect(() => {
    if (bannerVisible) {
      document.body.dataset.offlineBanner = "true";
    } else {
      delete document.body.dataset.offlineBanner;
    }
    return () => {
      delete document.body.dataset.offlineBanner;
    };
  }, [bannerVisible]);

  if (!bannerVisible) return null;

  // One banner shell for all three states (bundle trim, EL-P1 fix
  // round): the states differ only in palette, icon, copy and whether
  // the force-sync / dismiss actions ride along.
  const bannerClass =
    "fixed top-0 left-0 right-0 z-toast px-4 py-2 text-center text-sm font-medium flex items-center justify-center";
  const warnClass = `${bannerClass} bg-acr-warn-soft text-acr-warn-soft-ink flex-wrap`;
  const changes = `${queuedCount} ${queuedCount === 1 ? "change is" : "changes are"}`;
  const dismissButton = (label: string, testId: string, className: string) => (
    <Button
      aria-label={label}
      size="sm"
      variant="ghost"
      className={className}
      onClick={() => setDismissed(true)}
      data-testid={testId}
    >
      <X className="w-4 h-4" aria-hidden="true" />
    </Button>
  );

  if (showReconnecting) {
    return (
      <div
        className={`${bannerClass} bg-acr-pos text-white gap-2`}
        data-testid="reconnecting-indicator"
      >
        <RefreshCw className="w-4 h-4 animate-spin" aria-hidden="true" />
        <span>Back online.{queuedCount > 0 && ` Sending ${queuedCount} kept ${queuedCount === 1 ? "change" : "changes"}…`}</span>
      </div>
    );
  }

  if (isOnline && queuedCount > 0) {
    return (
      <div className={`${warnClass} gap-3`} data-testid="queued-indicator">
        <CheckCircle2 className="w-4 h-4" aria-hidden="true" />
        <span>{changes} waiting to sync.</span>
        <Button
          size="sm"
          variant="outline"
          className="h-7 text-xs"
          onClick={syncNow}
          disabled={isSyncing}
          aria-label="Force sync queued changes now"
          data-testid="button-force-sync"
        >
          <RefreshCw
            className={`w-3 h-3 mr-1${isSyncing ? " animate-spin" : ""}`}
            aria-hidden="true"
          />
          {isSyncing ? "Syncing…" : "Sync now"}
        </Button>
        {dismissButton("Dismiss sync banner", "button-dismiss-queued", "h-7 px-1 text-acr-warn")}
      </div>
    );
  }

  // Offline.
  return (
    <div className={`${warnClass} gap-2`} data-testid="offline-indicator">
      <WifiOff className="w-4 h-4" aria-hidden="true" />
      <span>
        You're offline.{" "}
        {queuedCount > 0
          ? `${changes} kept on this device. Reconnect and open RangeMeridian to send them.`
          : "Drive stops, courthouse results and logged calls and texts are kept on this device until you reconnect. Other changes won't save."}
      </span>
      {dismissButton("Dismiss offline notice", "button-dismiss-offline", "ml-2 text-acr-warn")}
    </div>
  );
}
