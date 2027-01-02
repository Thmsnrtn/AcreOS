/**
 * The phones and browsers that get alerts. One row per device and company, and
 * a device belongs to one person at a time: the one who last turned alerts on
 * there. Sending lives in ./pushNotificationService.ts.
 */
import { and, eq, ne } from "drizzle-orm";
import { pushSubscriptions } from "@shared/schema";
import { db, withTransaction } from "../db";
import { unscopedForPlatformOps } from "../utils/orgScopedDb";

/** Turn alerts on for this device, for this person in this company. */
export async function savePushDevice(
  organizationId: number,
  userId: string,
  subscription: { endpoint: string; p256dh: string; auth: string },
): Promise<void> {
  await withTransaction(async (tx) => {
    // Saved first, so two people saving one device in one company take the row in turn.
    await tx
      .insert(pushSubscriptions)
      .values({ organizationId, userId, ...subscription })
      .onConflictDoUpdate({
        target: [pushSubscriptions.endpoint, pushSubscriptions.organizationId],
        set: { userId, p256dh: subscription.p256dh, auth: subscription.auth },
      });
    // The device now belongs to this person, in every company it was saved for.
    await tx
      .delete(pushSubscriptions)
      .where(and(eq(pushSubscriptions.endpoint, subscription.endpoint), ne(pushSubscriptions.userId, userId)));
  });
}

/** Turn alerts off for this device in this company; the person's other companies keep theirs. */
export async function removePushDevice(organizationId: number, userId: string, endpoint: string): Promise<void> {
  await db
    .delete(pushSubscriptions)
    .where(
      and(
        eq(pushSubscriptions.organizationId, organizationId),
        eq(pushSubscriptions.userId, userId),
        eq(pushSubscriptions.endpoint, endpoint),
      ),
    );
}

/** The devices this person gets this company's alerts on. */
export async function pushDevicesOf(organizationId: number, userId: string): Promise<string[]> {
  const rows = await db
    .select({ endpoint: pushSubscriptions.endpoint })
    .from(pushSubscriptions)
    .where(and(eq(pushSubscriptions.organizationId, organizationId), eq(pushSubscriptions.userId, userId)));
  return rows.map((r) => r.endpoint);
}

/** Signing out: this device stops getting this person's alerts, in every company. */
export async function forgetPushDevice(userId: string, endpoint: string): Promise<void> {
  await unscopedForPlatformOps("signing out lets one device go for its own person, in every company they set it up in")
    .delete(pushSubscriptions)
    .where(and(eq(pushSubscriptions.userId, userId), eq(pushSubscriptions.endpoint, endpoint)));
}

/** Leaving a company: none of this person's devices get its alerts any more. */
export async function removePushDevicesOfMember(organizationId: number, userId: string): Promise<void> {
  await db
    .delete(pushSubscriptions)
    .where(and(eq(pushSubscriptions.organizationId, organizationId), eq(pushSubscriptions.userId, userId)));
}
