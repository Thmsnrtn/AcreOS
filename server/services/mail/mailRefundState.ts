/**
 * What came back of the credits a mailing was charged, read from the ledger
 * rows its refunds wrote (mailFlusher.ts and the cancel route). A refund that
 * could not be written is raised as owed and retried, so "refunded" is never
 * assumed from the code having tried.
 */
import { and, eq, inArray, ne } from "drizzle-orm";
import { financialLedger } from "@shared/schema";
import type { CreditsReturned } from "@shared/outreach/mailFailure";
import { db } from "../../db";
import { PRIOR_PERIOD_POOL_REFUND_FEATURE } from "../creditPool";

/** The refund rows one mailing's debit can have: failed or cancelled, opted out in the hold (and again after a restart), not billed. */
const refundKeysOf = (debitKey: string) => [
  `${debitKey}:refund`,
  `${debitKey}:suppressed:refund`,
  `${debitKey}:suppressed_later:refund`,
  `${debitKey}:unbilled:refund`,
];

/** By mailing id. A mailing charged nothing up front is not in the map. */
export async function creditsReturnedFor(
  organizationId: number,
  mailings: Array<{ id: number; debitEventKey?: string | null; debitedCents?: number | null }>,
): Promise<Map<number, CreditsReturned>> {
  const charged = mailings.flatMap((m) =>
    m.debitEventKey && m.debitedCents && m.debitedCents > 0 ? [{ id: m.id, key: m.debitEventKey, cents: m.debitedCents }] : [],
  );
  if (charged.length === 0) return new Map();
  const rows = await db
    .select({ key: financialLedger.externalEventId, cents: financialLedger.amountCents })
    .from(financialLedger)
    .where(
      and(
        eq(financialLedger.book, "platform"),
        eq(financialLedger.organizationId, organizationId),
        inArray(financialLedger.externalEventId, charged.flatMap((m) => refundKeysOf(m.key))),
        // Recorded for a month that has closed: nothing was given back to spend.
        ne(financialLedger.feature, PRIOR_PERIOD_POOL_REFUND_FEATURE),
      ),
    );
  const centsByKey = new Map(rows.map((r) => [r.key, Math.abs(Number(r.cents))]));
  return new Map(
    charged.map((m) => {
      const back = refundKeysOf(m.key).reduce((sum, key) => sum + (centsByKey.get(key) ?? 0), 0);
      return [m.id, back <= 0 ? "none" : back >= m.cents ? "all" : "some"];
    }),
  );
}
