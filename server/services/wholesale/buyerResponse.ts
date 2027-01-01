/**
 * Record a buyer's reply to a blast — the operator's own log of what a buyer
 * said by reply email or phone. ONE implementation for both doors (REST
 * PATCH /api/buyer-blasts/recipients/:id and the Pax `record_buyer_blast_response`
 * tool). A record only: it changes no delivery state, sends nothing, and
 * offers nothing to anyone.
 */
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "../../db";
import { buyerBlastRecipients, buyerBlasts } from "@shared/schema";
import { clock } from "../../utils/clock";
import { assertWritablePatch } from "../../utils/patch";

const REPLIES = ["replied_interested", "replied_not_interested"] as const;

/**
 * "sent" takes back a reply logged on the wrong buyer. The other delivery
 * states are the mail system's to write, so nobody can type one in.
 */
export const recipientResponseSchema = z.object({
  status: z.enum([...REPLIES, "sent"]).optional(),
  responseNotes: z.string().max(4_000).optional(),
});

type RecipientResponseInput = z.infer<typeof recipientResponseSchema>;

/**
 * Apply a validated response to one recipient of THIS org's blast. Returns the
 * updated row, or null when no such recipient exists in this org (or there is
 * no reply on it to take back).
 */
export async function recordBlastRecipientResponse(organizationId: number, recipientId: string, input: RecipientResponseInput) {
  const update: Partial<typeof buyerBlastRecipients.$inferInsert> = { ...input };
  const takesBack = input.status === "sent";
  if (input.status) update.respondedAt = takesBack ? null : clock.now();
  const [row] = await db
    .update(buyerBlastRecipients)
    .set(assertWritablePatch(update, "buyerBlastRecipients.recordResponse"))
    .where(and(eq(buyerBlastRecipients.id, recipientId), eq(buyerBlastRecipients.organizationId, organizationId), takesBack ? inArray(buyerBlastRecipients.status, [...REPLIES]) : undefined))
    .returning();
  if (!row) return null;

  // Counted, not added to: a reply that is corrected is still one reply.
  if (input.status) {
    const replied = sql<number>`(SELECT count(*)::int FROM ${buyerBlastRecipients} WHERE ${eq(buyerBlastRecipients.blastId, row.blastId)} AND ${eq(buyerBlastRecipients.organizationId, organizationId)} AND ${inArray(buyerBlastRecipients.status, [...REPLIES])})`;
    await db
      .update(buyerBlasts)
      .set({ repliedCount: replied, ...(takesBack ? {} : { status: "completed" as const }) })
      .where(and(eq(buyerBlasts.id, row.blastId), eq(buyerBlasts.organizationId, organizationId)));
  }
  return row;
}

/** One person can be on file twice, so a reply is theirs by buyer record or by email address. */
const emailKey = (email: string | null) => (email ? email.trim().toLowerCase() : null);

/**
 * Who has turned THIS property down. Their latest reply decides: a buyer who
 * later said they were interested is asked again, and a reply that was taken
 * back never counted.
 */
export async function buyersWhoDeclined(
  organizationId: number,
  propertyId: number,
): Promise<(buyer: { buyerId: number; buyerEmail: string | null }) => boolean> {
  const replies = await db
    .select({
      buyerId: buyerBlastRecipients.buyerProfileId,
      email: buyerBlastRecipients.email,
      status: buyerBlastRecipients.status,
      at: buyerBlastRecipients.respondedAt,
    })
    .from(buyerBlastRecipients)
    .innerJoin(buyerBlasts, and(eq(buyerBlasts.id, buyerBlastRecipients.blastId), eq(buyerBlasts.organizationId, organizationId)))
    .where(and(
      eq(buyerBlastRecipients.organizationId, organizationId),
      eq(buyerBlasts.propertyId, propertyId),
      inArray(buyerBlastRecipients.status, [...REPLIES]),
    ))
    .orderBy(sql`${buyerBlastRecipients.respondedAt} asc nulls first`, asc(buyerBlastRecipients.id));
  const latest = new Map<string | number, { order: number; declined: boolean }>();
  replies.forEach((r, order) => {
    const reply = { order, declined: r.status === "replied_not_interested" };
    latest.set(r.buyerId, reply);
    const email = emailKey(r.email);
    if (email) latest.set(email, reply);
  });
  return ({ buyerId, buyerEmail }) => {
    const byBuyer = latest.get(buyerId);
    const byEmail = latest.get(emailKey(buyerEmail) ?? "");
    const last = (byBuyer?.order ?? -1) >= (byEmail?.order ?? -1) ? byBuyer : byEmail;
    return last?.declined ?? false;
  };
}
