/** This browser's own alert registration, when it has one. */
export async function thisPushDevice(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker?.getRegistration();
  return (await registration?.pushManager?.getSubscription()) ?? null;
}

/** Signing out waits this long for the device to be let go, and no longer. */
const SIGN_OUT_WAIT_MS = 2000;

/**
 * Signing out: this device stops getting the person's alerts. The server is
 * told and the browser's registration is ended, so one is enough if the other
 * can't be done. Never throws, and never holds the sign-out up for long.
 */
export async function forgetThisPushDevice(): Promise<void> {
  const letGo = async () => {
    const device = await thisPushDevice();
    if (!device) return;
    await Promise.allSettled([
      // unchecked-mutation: signing out goes ahead whatever the server says, and ending the browser's registration below stops the alerts too.
      fetch("/api/push/forget-device", {
        method: "POST",
        credentials: "include",
        keepalive: true,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ endpoint: device.endpoint }),
      }),
      device.unsubscribe(),
    ]);
  };
  await Promise.race([letGo().catch(() => undefined), new Promise((done) => setTimeout(done, SIGN_OUT_WAIT_MS))]);
}
