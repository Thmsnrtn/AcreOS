import { useState, useEffect, useCallback } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { apiRequest } from "@/lib/queryClient";
import { thisPushDevice } from "@/lib/push-device";
import { useToast } from "@/hooks/use-toast";
import { clientLogger } from "@/lib/clientLogger";

export interface PushNotificationState {
  isSupported: boolean;
  /** This device gets this company's alerts for this person, as the server has it. */
  isSubscribed: boolean;
  /** The server could not be asked, so `isSubscribed` is not known. */
  isLoadingError: boolean;
  isLoading: boolean;
  isConfigured: boolean;
  permission: NotificationPermission | "unsupported";
}

const DEVICES_KEY = ["/api/push/devices"];

export function usePushNotifications() {
  const [state, setState] = useState<Omit<PushNotificationState, "isSubscribed" | "isLoadingError">>({
    isSupported: false,
    isLoading: false,
    isConfigured: false,
    permission: "unsupported",
  });
  // Which registration this browser holds. Whether it is on for the company on
  // screen is the server's answer, asked again when the company changes.
  const [endpoint, setEndpoint] = useState<string | null>(null);
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const devices = useQuery<{ endpoints: string[] }>({ queryKey: DEVICES_KEY, enabled: endpoint !== null });
  const isSubscribed = endpoint !== null && !!devices.data?.endpoints.includes(endpoint);

  useEffect(() => {
    const checkSupport = async () => {
      const isSupported = "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;
      
      if (!isSupported) {
        setState(prev => ({ ...prev, isSupported: false, permission: "unsupported" }));
        return;
      }

      setState(prev => ({
        ...prev,
        isSupported: true,
        permission: Notification.permission,
      }));

      if (Notification.permission === "granted") {
        setEndpoint((await thisPushDevice())?.endpoint ?? null);
      }
    };

    checkSupport().catch((error) => clientLogger.error("Error checking this device's push registration:", error));
  }, []);

  const requestPermission = useCallback(async () => {
    if (!state.isSupported) {
      toast({
        title: "Not Supported",
        description: "Push notifications are not supported in this browser.",
        variant: "destructive",
      });
      return false;
    }

    setState(prev => ({ ...prev, isLoading: true }));

    try {
      const permission = await Notification.requestPermission();
      setState(prev => ({ ...prev, permission, isLoading: false }));

      if (permission === "granted") {
        toast({
          title: "Notifications Enabled",
          description: "You'll receive important updates about your leads and deals.",
        });
        return true;
      } else if (permission === "denied") {
        toast({
          title: "Notifications Blocked",
          description: "You can enable notifications in your browser settings.",
          variant: "destructive",
        });
      }
      return false;
    } catch (error) {
      clientLogger.error("Error requesting notification permission:", error);
      setState(prev => ({ ...prev, isLoading: false }));
      return false;
    }
  }, [state.isSupported, toast]);

  const subscribe = useCallback(async () => {
    if (!state.isSupported) {
      toast({
        title: "Not Available",
        description: "Push notifications are not supported in this browser.",
        variant: "destructive",
      });
      return false;
    }

    if (state.permission !== "granted") {
      const granted = await requestPermission();
      if (!granted) return false;
    }

    setState(prev => ({ ...prev, isLoading: true }));

    try {
      const response = await fetch("/api/push/vapid-public-key");
      if (!response.ok) {
        // 503 is the server's own answer that push is not configured (no
        // VAPID key). Any other status is a failed check, and saying "not
        // configured" for it states a fact the read never returned
        // (DEFECT-0281): leave `isConfigured` as it was and say so.
        const notConfigured = response.status === 503;
        setState(prev => ({ ...prev, isLoading: false, ...(notConfigured ? { isConfigured: false } : {}) }));
        toast(
          notConfigured
            ? { title: "Not Configured", description: "Push notifications are not configured on this server." }
            : {
                title: "Couldn't check push setup",
                description: "RangeMeridian could not reach the push service just now. Try again in a moment.",
                variant: "destructive",
              },
        );
        return false;
      }
      const { publicKey } = await response.json();
      
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey) as BufferSource,
      });

      // The route (POST /api/push/subscribe) validates `{ endpoint, keys: { p256dh, auth } }`
      // at the TOP level — exactly the shape of PushSubscription.toJSON(). Wrapping it
      // as `{ subscription }` made every subscribe a 422 and nothing was ever stored.
      await apiRequest("POST", "/api/push/subscribe", subscription.toJSON());

      setEndpoint(subscription.endpoint);
      await queryClient.invalidateQueries({ queryKey: DEVICES_KEY });
      setState(prev => ({ ...prev, isLoading: false, isConfigured: true }));
      toast({
        title: "Alerts are on",
        description: "This device gets this company's alerts.",
      });
      return true;
    } catch (error) {
      clientLogger.error("Error subscribing to push notifications:", error);
      setState(prev => ({ ...prev, isLoading: false }));
      toast({
        title: "Subscription Failed",
        description: "Could not enable push notifications. Try again later.",
        variant: "destructive",
      });
      return false;
    }
  }, [state.isSupported, state.permission, requestPermission, queryClient, toast]);

  const unsubscribe = useCallback(async () => {
    setState(prev => ({ ...prev, isLoading: true }));

    try {
      // Only this company's alerts stop. The browser's registration stays: the
      // person's other companies may be using it.
      await apiRequest("POST", "/api/push/unsubscribe", { endpoint });
      await queryClient.invalidateQueries({ queryKey: DEVICES_KEY });

      setState(prev => ({ ...prev, isLoading: false }));
      toast({
        title: "Alerts are off",
        description: "This device no longer gets this company's alerts.",
      });
      return true;
    } catch (error) {
      clientLogger.error("Error unsubscribing from push notifications:", error);
      setState(prev => ({ ...prev, isLoading: false }));
      toast({
        title: "Couldn't turn alerts off",
        description: "This device still gets this company's alerts. Try again in a moment.",
        variant: "destructive",
      });
      return false;
    }
  }, [endpoint, queryClient, toast]);

  return {
    ...state,
    isSubscribed,
    isLoadingError: endpoint !== null && devices.isLoadingError,
    isLoading: state.isLoading || devices.isLoading,
    requestPermission,
    subscribe,
    unsubscribe,
  };
}

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const outputArray = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}
