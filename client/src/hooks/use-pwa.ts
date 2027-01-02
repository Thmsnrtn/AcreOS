import { useState, useEffect } from "react";
import { clientLogger } from "@/lib/clientLogger";
import { toast } from "@/hooks/use-toast";
import { toastNotSent } from "@/hooks/useOfflineSync";

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

export function usePWA() {
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);
  // iOS + real Safari specifically. "Add to Home Screen" only exists in
  // Safari's share sheet — Chrome (CriOS), Firefox (FxiOS), Edge (EdgiOS),
  // and in-app webviews (Instagram/Gmail/etc., which omit the Safari token)
  // can't do it, so showing them the steps would be a dead end.
  const [isIOSSafari, setIsIOSSafari] = useState(false);
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [syncedCount, setSyncedCount] = useState(0);

  useEffect(() => {
    const ua = navigator.userAgent;
    // iPadOS 13+ reports a desktop UA but is still a touch iPad — detect via
    // maxTouchPoints so an iPad in "request desktop site" mode still counts.
    const isIOSDevice =
      (/iPad|iPhone|iPod/.test(ua) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)) &&
      !(window as any).MSStream;
    setIsIOS(isIOSDevice);

    // Real Safari only — exclude other iOS browser engines and in-app
    // webviews, none of which expose "Add to Home Screen".
    const isSafari = /Safari/.test(ua) && !/CriOS|FxiOS|EdgiOS|OPiOS|GSA|Instagram|FBAN|FBAV|Line\//.test(ua);
    setIsIOSSafari(isIOSDevice && isSafari);

    const isStandalone =
      window.matchMedia("(display-mode: standalone)").matches ||
      (window.navigator as any).standalone === true;
    setIsInstalled(isStandalone);

    const handleBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setInstallPrompt(e as BeforeInstallPromptEvent);
    };
    const handleAppInstalled = () => {
      setIsInstalled(true);
      setInstallPrompt(null);
    };
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleAppInstalled);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);

    // Listen for SW sync-complete and sync-failed messages.
    // OFFLINE_SYNC_COMPLETE: one or more queued requests replayed OK.
    //   count = how many succeeded this drain cycle.
    // OFFLINE_SYNC_FAILED: a queued request got a permanent 4xx and was
    //   dropped. Notify the user so they know the item didn't save.
    const handleSwMessage = (event: MessageEvent) => {
      if (event.data?.type === "OFFLINE_SYNC_COMPLETE") {
        const count = typeof event.data.count === "number" ? event.data.count : 1;
        setSyncedCount((c) => c + count);
      }
      if (event.data?.type === "OFFLINE_SYNC_AUTH_BLOCKED") {
        // The service worker kept the change on this device but the replay
        // was refused on auth (OFF-DEF auth-block). It is NOT lost and NOT
        // sent — it sends once the user signs in again (memo E §4B item 7).
        toast({
          title: "Sign in again to finish syncing your saved changes",
          description: "Your saved changes are kept on this device until you do.",
          duration: 8000,
        });
      }
      if (event.data?.type === "OFFLINE_SYNC_OTHER_COMPANY") {
        toast({
          title: "A saved change is waiting",
          description: "You made it in another company. It is kept on this device and sent when you open that company again.",
          duration: 8000,
        });
      }
      if (event.data?.type === "OFFLINE_NOT_SENT") {
        toastNotSent({ texts: Number(event.data.texts) || 0, changes: Number(event.data.changes) || 0 });
      }
      if (event.data?.type === "OFFLINE_SYNC_FAILED") {
        clientLogger.warn("[PWA] Offline request permanently failed:", event.data.url);
        toast({
          title: "Couldn't sync a saved change",
          description: "One offline action was rejected by the server and couldn't be retried. Check your data and try again.",
          duration: 8000,
        });
      }
    };
    navigator.serviceWorker?.addEventListener("message", handleSwMessage);

    // Register service worker
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw.js", { scope: "/" })
        .then((reg) => {
          clientLogger.info("[PWA] Service worker registered:", reg.scope);
        })
        .catch((err) => clientLogger.error("[PWA] SW registration failed:", err));
    }

    return () => {
      window.removeEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
      window.removeEventListener("appinstalled", handleAppInstalled);
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
      navigator.serviceWorker?.removeEventListener("message", handleSwMessage);
    };
  }, []);

  const promptInstall = async () => {
    if (!installPrompt) return false;
    await installPrompt.prompt();
    const { outcome } = await installPrompt.userChoice;
    if (outcome === "accepted") {
      setInstallPrompt(null);
      return true;
    }
    return false;
  };

  return {
    canInstall: !!installPrompt,
    isInstalled,
    isIOS,
    isIOSSafari,
    isOnline,
    syncedCount,
    promptInstall,
  };
}
