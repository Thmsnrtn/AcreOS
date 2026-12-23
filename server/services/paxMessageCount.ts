/**
 * What counts as one of the customer's monthly Pax messages — founder ruling
 * 24 (2026-12-22, #1043): a failed answer does not consume a message.
 *
 * The message is counted BEFORE the AI call and taken back afterwards if
 * nothing was delivered, the way reservePaxTurn / settlePaxTurn treat the
 * credit charge. Counting only at the end would let every turn sent at the
 * same moment pass the plan's cap together. Every writer of an `ai_request`
 * usage event goes through here (paxFailedAnswersAreFree.realdb.test.ts
 * enumerates them).
 *
 * Delivered, and so counted, is decided from what the customer got:
 *   - answer text reached them, or a result card did (a lost connection or a
 *     press of Stop after that changes nothing), or
 *   - a tool really changed something, or filed something for their approval.
 * Everything else is taken back: an error, an empty answer, Stop before any of
 * the answer, and a refusal that never reached the model (safety screen,
 * credits, cost ceiling). Words Pax wrote before running a tool ("Let me look
 * that up") are not the answer.
 *
 * Taking back sets the quantity of the row THIS turn wrote to 0, by its id.
 * Repeating it changes nothing, and the row stays as a record of the failure.
 * If the process dies mid-turn the row stays counted: nothing sweeps it.
 */
import { and, eq, sql } from "drizzle-orm";
import { usageEvents } from "@shared/schema";
import { db } from "../db";
import { storage } from "../storage";
import { logger } from "../utils/logger";
import { checkUsageLimit, getMonthlyAiRequestCount, type UsageLimitResult } from "./usageLimits";
import { paxTurnDelivered } from "./paxTurnContext";

const EVENT = "ai_request";

export class PaxMessage {
  private answered = false;
  private card = false;
  private settled: Promise<void> | null = null;

  /** `eventId` null: this turn wrote no row (test traffic, or the write failed). */
  constructor(
    private readonly organizationId: number,
    private readonly eventId: number | null,
  ) {}

  /** Text of the answer the customer received. Blank text is not an answer. */
  received(text: unknown): void {
    if (typeof text === "string" && text.trim()) this.answered = true;
  }

  /** One chat stream event, after it was written to the customer. */
  sent(event: { type: string; content?: unknown; data?: unknown }): void {
    if (event.type === "content" || event.type === "correction") this.received(event.content);
    // What came before a tool call was Pax thinking aloud, not the answer.
    if (event.type === "tool_start") this.answered = false;
    if (event.type === "artifact" && (event.data as { success?: unknown } | null)?.success !== false) this.card = true;
  }

  get delivered(): boolean {
    return this.answered || this.card || paxTurnDelivered();
  }

  /**
   * Keep the message if the turn was delivered, take it back if it was not.
   * Call it before the response ends, so the count the page re-reads is right.
   * Only the first call decides. Never throws.
   */
  settle(reason: string, delivered = this.delivered): Promise<void> {
    this.settled ??= delivered || this.eventId === null ? Promise.resolve() : this.takeBack(this.eventId, reason);
    return this.settled;
  }

  private async takeBack(eventId: number, reason: string): Promise<void> {
    try {
      await db
        .update(usageEvents)
        .set({ quantity: 0, metadata: { notDelivered: reason } })
        .where(
          and(
            eq(usageEvents.id, eventId),
            eq(usageEvents.organizationId, this.organizationId),
            eq(usageEvents.eventType, EVENT),
          ),
        );
    } catch (err) {
      logger.error("[pax-message] a failed answer stayed counted against the plan", err instanceof Error ? err : undefined, {
        metadata: { organizationId: this.organizationId, eventId, reason },
      });
    }
  }
}

/** Count under a per-organization lock, so simultaneous turns see each other. Null: the cap is already reached. */
function countWithinCap(organizationId: number, cap: number): Promise<number | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`pax_messages:${organizationId}`}))`);
    if ((await getMonthlyAiRequestCount(organizationId, tx)) >= cap) return null;
    return storage.trackUsage(organizationId, EVENT, 1, undefined, tx);
  });
}

/**
 * Count one message before its AI call, or say the plan's messages are used
 * up. `usage` is the caller's own cap check when it has made one. `exempt`
 * (E2E test traffic) writes nothing. A turn is never failed because the
 * count could not be written: it runs uncounted, and that is logged.
 */
export async function countPaxMessage(
  organizationId: number,
  opts: { usage?: UsageLimitResult; exempt?: boolean; isFounder?: boolean } = {},
): Promise<{ ok: true; message: PaxMessage } | { ok: false; usage: UsageLimitResult }> {
  const counted = (eventId: number | null) => ({ ok: true as const, message: new PaxMessage(organizationId, eventId) });
  if (opts.exempt) return counted(null);
  try {
    const check = () => checkUsageLimit(organizationId, "ai_requests", { isFounder: opts.isFounder });
    const usage = opts.usage ?? (await check());
    if (!usage.allowed) return { ok: false, usage };

    // Allowed with the cap already passed means the cap does not apply to
    // this organization (its own AI key, a founder).
    const capped = (u: UsageLimitResult): u is UsageLimitResult & { limit: number } => u.limit !== null && u.current < u.limit;
    if (capped(usage)) {
      const eventId = await countWithinCap(organizationId, usage.limit);
      if (eventId !== null) return counted(eventId);
      const now = await check();
      if (!now.allowed || capped(now)) return { ok: false, usage: { ...usage, allowed: false, current: usage.limit } };
    }
    return counted(await storage.trackUsage(organizationId, EVENT));
  } catch (err) {
    logger.warn("[pax-message] count failed (continuing)", err instanceof Error ? err : undefined);
    return counted(null);
  }
}
