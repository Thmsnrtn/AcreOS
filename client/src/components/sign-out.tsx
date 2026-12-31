/**
 * Signing out: the sidebar, the phone's More menu, and changing accounts for
 * an invitation.
 *
 * Saves made without signal wait on this device until they can be sent, and
 * signing out clears the device (use-auth.ts). So it asks first when any are
 * waiting: a day of leads from the road used to vanish without a word.
 */
import { useCallback, useState, type ReactNode } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import type { useAuth } from "@/hooks/use-auth";
import { countKeptSaves } from "@/hooks/useOfflineSync";

/** A browser that won't answer about its storage must not trap anyone signed in. */
const COUNT_ANSWER_MS = 1500;

function keptSaves(): Promise<number> {
  return Promise.race([
    Promise.resolve().then(countKeptSaves).catch(() => 0),
    new Promise<number>((resolve) => setTimeout(() => resolve(0), COUNT_ANSWER_MS)),
  ]);
}

/** Render `signOutDialog` where it stays mounted after the button is gone (outside a menu that closes). */
export function useSignOut(
  logout: ReturnType<typeof useAuth>["logout"],
  opts?: { inviteToken?: string },
): { signOut: () => Promise<void>; signOutDialog: ReactNode } {
  const [waiting, setWaiting] = useState(0);
  const inviteToken = opts?.inviteToken;

  const signOut = useCallback(async () => {
    const kept = await keptSaves();
    if (kept > 0) setWaiting(kept);
    else await logout({ inviteToken });
  }, [logout, inviteToken]);

  const one = waiting === 1;
  const signOutDialog = (
    <ConfirmDialog
      open={waiting > 0}
      onOpenChange={(open) => { if (!open) setWaiting(0); }}
      title={one ? "1 save hasn't been sent yet" : `${waiting} saves haven't been sent yet`}
      description={one
        ? "You made it without signal, and it's only on this device. Signing out deletes it. Stay signed in and it's sent once you have signal."
        : "You made them without signal, and they're only on this device. Signing out deletes them. Stay signed in and they're sent once you have signal."}
      confirmLabel={one ? "Sign out and delete it" : "Sign out and delete them"}
      cancelLabel="Stay signed in"
      onConfirm={() => { setWaiting(0); void logout({ inviteToken }); }}
    />
  );
  return { signOut, signOutDialog };
}
