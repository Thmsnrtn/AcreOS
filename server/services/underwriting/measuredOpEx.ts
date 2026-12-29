/**
 * Measured operating expense for the underwriting desks — the ONE derivation
 * every vertical decision route and desk preview runs (multifamily, mobile
 * home), so two desks cannot drift into two definitions of "measured".
 *
 * The engine's measured inputs (`measuredOpExRowCount`,
 * `measuredOpExMonthsCovered`, `measuredOpExMonthlyCents`) are facts about the
 * org's `property_expenses` ledger, never claims by the caller: any copies in
 * the request body are discarded and the ledger's values set in their place.
 * Everything else the operator typed passes through untouched.
 */
import { and, eq, gte } from "drizzle-orm";
import { db } from "../../db";
import { propertyExpenses } from "@shared/schema";
import { summarizeMeasuredOpEx } from "@shared/rental/noi";
import { orgToday } from "../../utils/orgToday";

export async function withMeasuredOpEx(
  organizationId: number,
  propertyId: number,
  rawInputs: Record<string, number | string>,
): Promise<Record<string, number | string>> {
  // ── Measured operating expense — property_expenses is the SOLE source ──
  // The trailing-12 window, declared the same way the analytics path
  // declares it: every expense row in the window, handed to the ONE
  // predicate that keeps only OPERATING rows and totals them.
  const twelveAgo = await orgToday(organizationId);
  twelveAgo.setUTCMonth(twelveAgo.getUTCMonth() - 12);
  const twelveAgoDate = twelveAgo.toISOString().slice(0, 10);
  const expenseRows = await db
    .select({
      category: propertyExpenses.category,
      amountCents: propertyExpenses.amountCents,
      isOperating: propertyExpenses.isOperating,
      incurredOn: propertyExpenses.incurredOn,
    })
    .from(propertyExpenses)
    .where(
      and(
        eq(propertyExpenses.organizationId, organizationId),
        eq(propertyExpenses.propertyId, propertyId),
        gte(propertyExpenses.incurredOn, twelveAgoDate),
      ),
    );
  const measured = summarizeMeasuredOpEx(expenseRows);

  // Discard any caller-supplied measured inputs first — they are a
  // claim, and the ledger's are the ones the scenario freezes.
  const {
    measuredOpExRowCount: _claimedRowCount,
    measuredOpExMonthsCovered: _claimedMonths,
    measuredOpExMonthlyCents: _claimedMonthly,
    ...operatorInputs
  } = rawInputs;
  return {
    ...operatorInputs,
    measuredOpExRowCount: measured.rowCount,
    measuredOpExMonthsCovered: measured.monthsCovered,
    // Present only when something was measured: with no operating rows
    // the engine declines from the row count, and a fabricated monthly
    // figure must not ride along in the frozen inputs.
    ...(measured.rowCount > 0
      ? { measuredOpExMonthlyCents: Math.round(measured.sumCents / 12) }
      : {}),
  };
}
