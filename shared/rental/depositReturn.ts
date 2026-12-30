// ============================================================================
// What the operator did with a tenant's deposit after move-out.
// ----------------------------------------------------------------------------
// The deposit clock counted from the statute alone and had nowhere to be told
// the deposit went back, so a deposit returned on day 15 read "23 days
// OVERDUE". This is the record that stops it: money returned, an itemized
// statement delivered, or both, and what was kept and why.
//
// A RECORD ONLY. AcreOS never holds, moves or refunds a deposit (founder ruling
// "be the rail, not the provider"), and nothing here says whether what was done
// was on time or enough. Pure and browser-safe.
// ============================================================================
import { formatCents } from "../finance/cents";

export const STATEMENT_DELIVERY_METHODS = ["mail", "hand", "email"] as const;
export type StatementDeliveryMethod = (typeof STATEMENT_DELIVERY_METHODS)[number];

export interface DepositKeptLine {
  description: string;
  amountCents: number;
  category?: string;
}

export interface DepositReturnRecord {
  /** Money that went back to the tenant, and the day it did. */
  returned: { on: string; amountCents: number } | null;
  /** The itemized statement, when the operator delivered one. */
  statement: { on: string; method: StatementDeliveryMethod | null } | null;
  kept: DepositKeptLine[];
}

const sum = (lines: readonly DepositKeptLine[]) => lines.reduce((s, l) => s + l.amountCents, 0);

/** True once either thing is recorded: the clock has been answered. */
export function depositIsAnswered(r: DepositReturnRecord | null | undefined): r is DepositReturnRecord {
  return !!r && (r.returned !== null || r.statement !== null);
}

/** Cents of the deposit recorded neither as returned nor as kept. Never negative. */
export function depositUnaccountedCents(depositCents: number, r: DepositReturnRecord): number {
  return Math.max(0, depositCents - (r.returned?.amountCents ?? 0) - sum(r.kept));
}

/**
 * Why the deposit's amount may no longer be corrected, or null while it may.
 * Once something was kept, returned, itemized or worked out against it, those
 * figures were worked out from the old amount.
 */
export function depositAmountLocked(d: { record: DepositReturnRecord; fromInspection?: boolean }): { code: string; reason: string } | null {
  const clearFirst = "Clear that record first, then correct the amount.";
  if (d.record.returned) {
    return { code: "DEPOSIT_ALREADY_RECORDED", reason: `This deposit is recorded as returned, so its amount can't be changed. ${clearFirst}` };
  }
  if (d.record.statement) {
    return { code: "DEPOSIT_ALREADY_RECORDED", reason: `An itemized statement of this deposit is recorded as delivered, so its amount can't be changed. ${clearFirst}` };
  }
  if (d.fromInspection) {
    return {
      code: "DEPOSIT_RECONCILED",
      reason: "The move-out inspection was already worked out against this deposit, so its amount can't be changed.",
    };
  }
  if (d.record.kept.length > 0) {
    return { code: "DEPOSIT_ALREADY_RECORDED", reason: `Amounts are recorded as kept from this deposit, so its amount can't be changed. ${clearFirst}` };
  }
  return null;
}

type DepositReturnRefusal =
  | "DEPOSIT_NONE_RECORDED"
  | "DEPOSIT_TENANCY_NOT_OVER"
  | "DEPOSIT_DATE_MISSING"
  | "DEPOSIT_DATE_IN_FUTURE"
  | "DEPOSIT_DATE_BEFORE_MOVE_OUT"
  | "DEPOSIT_MORE_THAN_HELD";

export function evaluateDepositReturn(args: {
  record: DepositReturnRecord;
  /** Security plus pet deposit recorded for this lease. */
  depositCents: number;
  /** YYYY-MM-DD, null while the tenancy has not ended on record. */
  moveOutDate: string | null;
  /** YYYY-MM-DD where the organization is. */
  today: string;
}): { ok: true } | { ok: false; code: DepositReturnRefusal; reason: string } {
  const { record, depositCents, moveOutDate, today } = args;
  const refuse = (code: DepositReturnRefusal, reason: string) => ({ ok: false as const, code, reason });

  // Everything blank takes back a record made by mistake.
  if (!record.returned && !record.statement && record.kept.length === 0) return { ok: true };
  if (depositCents <= 0) {
    return refuse("DEPOSIT_NONE_RECORDED", "No deposit is recorded on this lease, so there is nothing to record as returned.");
  }
  if (!record.returned && !record.statement) {
    return refuse("DEPOSIT_DATE_MISSING", "Add the day you returned money or the day you delivered the statement.");
  }
  if (moveOutDate === null) {
    return refuse("DEPOSIT_TENANCY_NOT_OVER", "This tenancy has not ended on record. End the lease first, then record the deposit.");
  }
  const dates: Array<[string, string | undefined]> = [
    ["The return date", record.returned?.on],
    ["The statement date", record.statement?.on],
  ];
  for (const [what, on] of dates) {
    if (!on) continue;
    if (on > today) return refuse("DEPOSIT_DATE_IN_FUTURE", `${what} ${on} has not come yet. Record it once it is done.`);
    if (on < moveOutDate) {
      return refuse("DEPOSIT_DATE_BEFORE_MOVE_OUT", `${what} ${on} is before the tenant moved out (${moveOutDate}). Check the date.`);
    }
  }
  // Itemized damage can come to more than the deposit, so what was kept is only
  // held to it when money also went back.
  if (record.returned && record.returned.amountCents + sum(record.kept) > depositCents) {
    return refuse("DEPOSIT_MORE_THAN_HELD", `That adds up to more than the deposit on record (${formatCents(depositCents)}). Check the amounts.`);
  }
  return { ok: true };
}
