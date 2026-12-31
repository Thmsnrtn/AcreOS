/**
 * Where a bought note's hazard insurance stands today.
 *
 * `insurance_status` is what somebody last picked, and nothing changes it when
 * the policy runs out. So the expiry date decides: once it has passed, the
 * policy has lapsed whatever the status says, until a new date is entered. The
 * column also starts as "verified", so a note with no carrier, policy number or
 * date on file has not been checked by anyone.
 *
 * ONE rule, pure and browser-safe, read by the note's page and by the
 * Compliance watch (GET /api/notes/insurance-watch). `today` is the
 * organization's own day, never the server's or the viewer's.
 */
import { daysUntilDay } from "../dates/calendar";

/** How far ahead a policy's end is worth a warning. */
export const INSURANCE_WATCH_DAYS = 60;

export type InsuranceStatus = "verified" | "expiring_soon" | "lapsed" | "force_placed";
export type InsuranceState = InsuranceStatus | "not_checked";

export interface InsuranceFacts {
  insuranceStatus: string;
  insuranceCarrier: string | null;
  insurancePolicyNumber: string | null;
  insuranceExpiresAt: string | null;
}

export interface InsuranceStanding {
  state: InsuranceState;
  label: string;
  /** The label with how long ago or how soon: "Lapsed 3 days ago". */
  summary: string;
  /** Days from today to the expiry date, negative once passed; null with no date on file. */
  daysLeft: number | null;
  /** Lapsed, force-placed or ending soon: it belongs on the watch list. */
  needsAttention: boolean;
}

const LABEL: Record<InsuranceState, string> = {
  verified: "Verified",
  expiring_soon: "Expiring soon",
  lapsed: "Lapsed",
  force_placed: "Force-placed",
  not_checked: "Not checked",
};

export const countDays = (n: number): string => `${n} day${n === 1 ? "" : "s"}`;

function stateOf(facts: InsuranceFacts, daysLeft: number | null): InsuranceState {
  // Coverage the lender bought. The date on file may still be the borrower's
  // old policy, so a passed date is pointed out beside it, not called a lapse.
  if (facts.insuranceStatus === "force_placed") return "force_placed";
  // Picked by hand as lapsed (cancelled early, say), or run out.
  if (facts.insuranceStatus === "lapsed" || (daysLeft !== null && daysLeft < 0)) return "lapsed";
  if (daysLeft !== null) return daysLeft <= INSURANCE_WATCH_DAYS ? "expiring_soon" : "verified";
  if (facts.insuranceStatus === "expiring_soon") return "expiring_soon";
  return facts.insuranceCarrier?.trim() || facts.insurancePolicyNumber?.trim() ? "verified" : "not_checked";
}

function summaryOf(state: InsuranceState, daysLeft: number | null): string {
  const passed = daysLeft !== null && daysLeft < 0 ? `${countDays(-daysLeft)} ago` : null;
  if (state === "lapsed" && passed) return `Lapsed ${passed}`;
  if (state === "force_placed" && passed) return `Force-placed, expiry date passed ${passed}`;
  if (state === "expiring_soon" && daysLeft !== null) return daysLeft === 0 ? "Expires today" : `Expires in ${countDays(daysLeft)}`;
  return LABEL[state];
}

export function insuranceStanding(facts: InsuranceFacts, today: string): InsuranceStanding {
  const daysLeft = daysUntilDay(facts.insuranceExpiresAt, today);
  const state = stateOf(facts, daysLeft);
  return {
    state,
    label: LABEL[state],
    summary: summaryOf(state, daysLeft),
    daysLeft,
    needsAttention: state !== "verified" && state !== "not_checked",
  };
}
