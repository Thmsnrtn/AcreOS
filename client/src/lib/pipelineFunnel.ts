/**
 * The Pipeline page's header figures, as pure functions over the rows the page
 * already walked (every page — see fetchAllPages in pages/pipeline.tsx).
 *
 * The header used to spell its stages and status filters inline, and the
 * spelling had drifted from the vocabulary in shared/lifecycle:
 *   - the funnel had no stage for a lead in `contacted` or `under_contract`,
 *     so those leads counted nowhere — the funnel's stages summed to less
 *     than the book;
 *   - "active leads" in the header left out `dead` and `converted` (not a lead
 *     status), so closed leads counted as active, while the Leads tab badge on
 *     the same page left out `closed` and `dead` — two different numbers for
 *     one phrase;
 *   - deal figures excluded `dead` (not a deal status) and kept the legacy
 *     `closing` among active deals, so a closed deal's money sat in "pipeline"
 *     and out of "closed".
 *
 * Every figure here is keyed off the shared sets, and FUNNEL_STAGES is total
 * over LEAD_STATUSES: each status is in exactly one stage or is named in
 * FUNNEL_EXCLUDED_LEAD_STATUSES (tests/unit/pipelineFunnelCountsEveryLead.test.ts).
 */
import {
  ACTIVE_DEAL_STATUSES,
  CLOSED_DEAL_STATUSES,
  LEAD_STATUSES,
  TERMINAL_LEAD_STATUSES,
  type LeadStatus,
} from "@shared/lifecycle/pipeline-status";

export interface PipelineFunnelStage {
  key: string;
  label: string;
  color: string;
  statuses: readonly LeadStatus[];
}

// Semantic --acr-* tones so all five themes re-skin automatically.
export const FUNNEL_STAGES: readonly PipelineFunnelStage[] = [
  { key: "new", label: "New", color: "var(--muted-foreground)", statuses: ["new"] },
  {
    key: "contacted",
    label: "Contacted",
    color: "var(--acr-warn)",
    statuses: ["mailed", "contacted", "responded", "interested"],
  },
  { key: "qualifying", label: "Qualifying", color: "var(--acr-warn)", statuses: ["qualified", "negotiating"] },
  // A lead under contract has been accepted and has not closed; it belongs
  // with the accepted ones, not outside the funnel.
  { key: "accepted", label: "Accepted", color: "var(--acr-brand)", statuses: ["accepted", "under_contract"] },
  { key: "closed", label: "Closed", color: "var(--acr-pos)", statuses: ["closed"] },
];

/** Lead statuses the funnel deliberately leaves out: a dead lead left the funnel. */
export const FUNNEL_EXCLUDED_LEAD_STATUSES: readonly LeadStatus[] = ["dead"];

interface StatusRow {
  status?: string | null;
}

const has = (list: readonly string[], status: string | null | undefined) =>
  typeof status === "string" && list.includes(status);

/** Per-stage counts, in FUNNEL_STAGES order. */
export function funnelStageCounts(leads: readonly StatusRow[]): Array<PipelineFunnelStage & { count: number }> {
  return FUNNEL_STAGES.map((stage) => ({
    ...stage,
    count: leads.filter((l) => has(stage.statuses, l.status)).length,
  }));
}

/**
 * A lead still being worked: a funnel status that has not ended the funnel.
 * Membership in LEAD_STATUSES is what leaves out the values that sit in the
 * column but are not funnel states — archived and deleted
 * (ADMINISTRATIVE_LEAD_STATUSES) and the legacy `active` — and the terminal
 * check leaves out closed and dead (TERMINAL_LEAD_STATUSES).
 */
export function isOpenLead(lead: StatusRow): boolean {
  return has(LEAD_STATUSES, lead.status) && !has(TERMINAL_LEAD_STATUSES, lead.status);
}

/** A deal still in the pipeline (ACTIVE_DEAL_STATUSES). */
export function isActiveDeal(deal: StatusRow): boolean {
  return has(ACTIVE_DEAL_STATUSES, deal.status);
}

/** A deal that produced revenue, including the legacy `closing` rows (CLOSED_DEAL_STATUSES). */
export function isClosedDeal(deal: StatusRow): boolean {
  return has(CLOSED_DEAL_STATUSES, deal.status);
}

/** Accepted or in escrow: the deals the header calls hot. */
export function isHotDeal(deal: StatusRow): boolean {
  return deal.status === "accepted" || deal.status === "in_escrow";
}
