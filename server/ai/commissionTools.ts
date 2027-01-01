/**
 * Pax commission read (agent_investor criterion (c), AI-DEF-3).
 *
 * The agent's money moment — what the org's close seam recorded as owed, what
 * has been paid, and the agent's net after the org's OWN saved split — lives in
 * commissionService and was reachable only through the admin-gated
 * /api/commissions/* routes, so Pax answered a commission question in
 * wholesale vocabulary and never mentioned the real figures.
 *
 * This is a READ of the same service the summaries route uses. It records
 * nothing, pays nothing and moves no money. The organization comes from the
 * session, never from a model-supplied argument. Every figure is a stored
 * record: with no saved rates and no records it says so rather than quoting a
 * default, and a net is reported only for agents whose records carried a split.
 */
import type { RefusalParts } from "@shared/refusal/plainRefusal";
import { recordedDay } from "@shared/dates/periods";

export type CommissionToolOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; refusal: RefusalParts };

const RECORD_CAP = 50;
const NOT_COVERED =
  "It does not include any other account's deals or commissions, own-investment deals (which never earn a commission), or an agent who is no longer active on the team.";

/** Exact dollars-and-cents from stored cents: $5,821.80, never rounded to a whole dollar. */
const usd = (cents: number) =>
  `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export async function paxGetCommissionSummary(orgId: number, args: { year?: unknown }): Promise<CommissionToolOutcome> {
  const { zoneToday } = await import("../utils/orgToday");
  const { resolveOrgTimeZone } = await import("../utils/orgTimeZone");
  // The year it is where the account is, not where the server is.
  const timeZone = await resolveOrgTimeZone(orgId);
  const currentYear = zoneToday(timeZone).getUTCFullYear();
  let year = currentYear;
  if (args.year !== undefined && args.year !== null && args.year !== "") {
    const y = Number(args.year);
    if (!Number.isInteger(y) || y < 2000 || y > currentYear + 1) {
      return {
        ok: false,
        refusal: {
          what: "That year is not one I can read commissions for.",
          why: "A commission year has to be a whole calendar year, such as the current one.",
          unlock: "Ask again with a four-digit year, or leave the year out for this year.",
        },
      };
    }
    year = y;
  }

  const { hasCommissionConfig, hasSplitConfig, getAgentCommissionSummaries } = await import("../services/commissionService");
  const [ratesSaved, splitSaved, summaries] = await Promise.all([
    hasCommissionConfig(orgId),
    hasSplitConfig(orgId),
    getAgentCommissionSummaries(orgId, year),
  ]);

  const agents = summaries.filter((s) => s.records.length > 0);
  const flat = agents.flatMap((a) => a.records.map((r) => ({ agent: a.displayName, r })));
  flat.sort((x, y) => y.r.dealClosedAt.getTime() - x.r.dealClosedAt.getTime());
  const shown = flat.slice(0, RECORD_CAP);

  const coverage =
    `Coverage: this answer reads the commissions THIS account's close seam recorded for ${year}. ` +
    "A commission is a RECORD of what is owed under the rates this account saved — RangeMeridian holds and moves no money, and a payment here is only what the account recorded as paid. " +
    NOT_COVERED;

  const statement =
    agents.length > 0
      ? undefined
      : ratesSaved
        ? `No commission is recorded for ${year}. A commission is recorded when a client-book deal with an assigned agent closes.`
        : "No commission rates are saved in this account and no commission is recorded, so there are no commission figures to report. RangeMeridian has no screen for setting commission rates yet.";

  return {
    ok: true,
    data: {
      coverage,
      year,
      ratesConfigured: ratesSaved,
      splitConfigured: splitSaved,
      ...(statement ? { statement } : {}),
      agents: agents.map((a) => ({
        teamMemberId: a.teamMemberId,
        name: a.displayName,
        dealsClosed: a.ytdDeals,
        saleVolume: usd(a.ytdSaleVolumeCents),
        owedCents: a.ytdOwedCents,
        owed: usd(a.ytdOwedCents),
        paidCents: a.ytdPaidCents,
        paid: usd(a.ytdPaidCents),
        outstandingCents: a.ytdOutstandingCents,
        outstanding: usd(a.ytdOutstandingCents),
        // Net only when records carried the org's split; otherwise null — never a guess.
        agentNetCents: a.ytdSplitApplied ? a.ytdAgentNetCents : null,
        agentNet: a.ytdSplitApplied ? usd(a.ytdAgentNetCents) : null,
      })),
      records: shown.map(({ agent, r }) => ({
        dealId: r.dealId,
        agent,
        closedAt: recordedDay(r.dealClosedAt, timeZone),
        salePrice: usd(r.salePrice),
        ratePercent: r.commissionRatePercent,
        totalOwed: usd(r.totalOwedCents),
        paid: usd(r.paidCents),
        status: r.status,
        agentNet: r.splitApplied && r.splitAgentNetCents != null ? usd(r.splitAgentNetCents) : null,
      })),
      ...(flat.length > shown.length ? { truncated: true, totalRecords: flat.length } : {}),
    },
  };
}
