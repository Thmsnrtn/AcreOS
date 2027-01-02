/**
 * The return address printed on an organization's mail.
 *
 * Three rules live here so that no caller keeps its own copy:
 *   - which saved address a mailing goes out under (`returnAddressInUse`);
 *   - the only writer of an address CHECK's outcome (`recordReturnAddressCheck`).
 *     It writes nothing when the address was edited while the check ran, so a
 *     new address is never stamped with the old one's result. The other half,
 *     an edit that takes "verified" away, is `updateMailSenderIdentity` in
 *     storage/mailRepo.ts;
 *   - a mailing queued under one address does not go out under a different one
 *     nobody has checked (`returnAddressChangedSince`).
 */
import { and, eq, sql, type SQL } from "drizzle-orm";
import { mailSenderIdentities, type MailSenderIdentity } from "@shared/schema";
import { RETURN_ADDRESS_FIELDS, returnAddressOf, type ReturnAddress } from "@shared/outreach/returnAddress";
import { db } from "../../db";
import { clock } from "../../utils/clock";

export const NO_RETURN_ADDRESS = "No return address is set, so nothing was mailed. Add one in Settings, then send again.";

/** The saved address the mail providers print: the active default, else the newest. */
export async function returnAddressInUse(organizationId: number): Promise<MailSenderIdentity | null> {
  const { storage } = await import("../../storage");
  const identities = await storage.getMailSenderIdentities(organizationId);
  if (!Array.isArray(identities)) return null;
  return identities.find((i) => i.isDefault && i.isActive) ?? identities[0] ?? null;
}

/** SQL: this saved address was not deleted. Deleting one makes it inactive (`deleteMailSenderIdentity`, storage/mailRepo.ts). */
export function notDeletedReturnAddress(): SQL {
  return sql`${mailSenderIdentities.isActive} IS NOT FALSE`;
}

/** SQL: this row's printed address is NOT the one given (a blank second line equals none). */
export function returnAddressDiffersSql(address: Partial<ReturnAddress>): SQL {
  const parts = RETURN_ADDRESS_FIELDS.filter((f) => address[f] !== undefined).map(
    (f) => sql`coalesce(trim(${mailSenderIdentities[f]}), '') <> ${(address[f] ?? "").trim()}`,
  );
  return parts.length === 0 ? sql`false` : sql`(${sql.join(parts, sql` OR `)})`;
}

export type ReturnAddressCheck = Partial<
  Pick<MailSenderIdentity, "verifiedAt" | "lobAddressId" | "verificationDetails">
> & { status: "pending_verification" | "verified" | "failed" };

/**
 * Write what a check found about `checked`. Undefined when that is no longer
 * the saved address (it was edited or deleted meanwhile): nothing is written.
 */
export async function recordReturnAddressCheck(
  organizationId: number,
  checked: MailSenderIdentity,
  result: ReturnAddressCheck,
): Promise<MailSenderIdentity | undefined> {
  const [row] = await db
    .update(mailSenderIdentities)
    .set({ ...result, updatedAt: clock.now() })
    .where(
      and(
        eq(mailSenderIdentities.id, checked.id),
        eq(mailSenderIdentities.organizationId, organizationId),
        notDeletedReturnAddress(),
        sql`NOT ${returnAddressDiffersSql(returnAddressOf(checked))}`,
      ),
    )
    .returning();
  return row;
}

/**
 * Why a mailing queued under `queuedUnder` may not go out now, or null. A
 * change is fine once the new address is verified. A mailing queued before the
 * address was recorded with it is judged by the mail lane alone.
 */
export async function returnAddressChangedSince(
  organizationId: number,
  queuedUnder: ReturnAddress | null | undefined,
): Promise<string | null> {
  if (!queuedUnder) return null;
  const now = await returnAddressInUse(organizationId);
  if (!now) return "The return address this mailing was queued under has been removed, so nothing was mailed. Add one, then send again.";
  if (now.status === "verified") return null;
  const current = returnAddressOf(now);
  const changed = RETURN_ADDRESS_FIELDS.some((f) => current[f] !== queuedUnder[f]);
  return changed
    ? "The return address changed after this mailing was queued and the new one is not verified, so nothing was mailed. Verify it in Settings, then send again."
    : null;
}
