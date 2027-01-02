/**
 * Team Commission Tracking Service (T54)
 *
 * Tracks commissions owed per closed deal, supports tiered/graduated
 * commission structures by volume, and generates per-agent statements.
 *
 * Storage: organizationIntegrations with provider='commission_config' for
 * tier configs (JSON blob). (The old note here said commission records were
 * stored in trustLedger; they are not — the import was unused and the single-
 * entry trust ledger was retired 2026-09-06. Commission records live where the
 * functions below put them.)
 * Historic note:
 * entryType='commission_owed' / 'commission_paid'.
 */

import { db } from "../db";
import {
  organizationIntegrations,
  teamMembers,
  deals,
} from "@shared/schema";
import { and, desc, eq, gte, inArray, lte, notInArray, sql } from "drizzle-orm";
import { format } from "date-fns";
import { dayIn, recordedDay } from "@shared/dates/periods";
import { resolveOrgTimeZone } from "../utils/orgTimeZone";
import { logger } from "../utils/logger";
// Tiered-commission types + tier resolution live in the pure, browser-safe
// shared module now (so the forecast engine can use them without server code);
// re-exported here so existing consumers keep importing from commissionService.
import {
  type CommissionTier,
  type CommissionConfig,
  resolveCommissionTier,
} from "@shared/commission/tier-types";
import {
  computeCommissionSplit,
  type CommissionSplitConfig,
  type CommissionSplitResult,
} from "@shared/commission/split";
import { projectGci, type GciForecastResult, type PipelineDealInput } from "@shared/commission/forecast";

import { ADMINISTRATIVE_DEAL_STATUSES } from "@shared/lifecycle/pipeline-status";
import { clock } from "../utils/clock";
import { readSealedStore, sealIntegrationCredentials } from "./integrationCredentials";
export {
  type CommissionTier,
  type CommissionConfig,
  resolveCommissionTier,
  type CommissionSplitConfig,
  type CommissionSplitResult,
};

export interface CommissionRecord {
  id: string;
  organizationId: number;
  teamMemberId: number;
  dealId: number;
  dealClosedAt: Date;
  salePrice: number;        // cents
  commissionRatePercent: number;
  commissionAmountCents: number;
  flatBonusCents: number;
  totalOwedCents: number;
  paidCents: number;
  status: "owed" | "partial" | "paid";
  createdAt: Date;
  updatedAt: Date;
  // Net-of-split economics — present ONLY when the org has saved a split config
  // (hasSplitConfig) at record time. Absent on records booked before the split
  // config existed, so every field is optional and readers must treat absence
  // as "no split applied", never as zero.
  splitApplied?: boolean;
  /** The agent's net after split, cap and flat fees, in cents. */
  splitAgentNetCents?: number;
  /** Company dollar the broker retained on this deal (after the annual cap), in cents. */
  splitBrokerCents?: number;
  /** Franchise/royalty fee taken off the top, in cents. */
  splitFranchiseFeeCents?: number;
  /** Flat per-transaction fee, in cents. */
  splitTransactionFeeCents?: number;
  /** Whether the annual company-dollar cap reduced the broker's take on this deal. */
  splitCappedThisDeal?: boolean;
}

export interface AgentCommissionSummary {
  teamMemberId: number;
  displayName: string;
  email: string;
  ytdDeals: number;
  ytdSaleVolumeCents: number;
  ytdOwedCents: number;
  ytdPaidCents: number;
  ytdOutstandingCents: number;
  currentTier: CommissionTier | null;
  records: CommissionRecord[];
  // Net-of-split YTD roll-up. Derived from the split fields on records; when no
  // record carried a split (no split config was ever saved) ytdSplitApplied is
  // false and ytdAgentNetCents stays 0 — an honest "no split to report", never
  // a fabricated net.
  ytdAgentNetCents: number;
  ytdSplitApplied: boolean;
}

// ---------------------------------------------------------------------------
// Config storage (JSON blob in organizationIntegrations)
// ---------------------------------------------------------------------------

/**
 * The org's OWN saved commission tiers, or null when none are saved.
 *
 * There is deliberately NO default schedule. This used to fall back to a
 * built-in 3% / 4% / 5% / 6% "Standard…Platinum" ladder, and every read surface
 * rendered it as if the org had set it: the Tier config tab listed those rates,
 * each agent card wore a "Standard (3%)" badge and the statement printed it.
 * A commission rate is a term the org sets, never one AcreOS observes — so,
 * like getSplitConfig, an unconfigured org gets null and every caller refuses
 * or says "not configured". A saved config with no tier carries no rate either,
 * so it reads as unconfigured instead of crashing tier resolution.
 */
export async function getCommissionConfig(
  organizationId: number
): Promise<CommissionConfig | null> {
  const [row] = await db
    .select()
    .from(organizationIntegrations)
    .where(
      and(
        eq(organizationIntegrations.organizationId, organizationId),
        eq(organizationIntegrations.provider, "commission_config")
      )
    )
    .limit(1);

  if (!row?.credentials) return null;
  // Sealed at rest (readSealedStore also reads the pre-2026-10-10 plain shape).
  const store = readSealedStore<{ config?: CommissionConfig }>(row, organizationId, "commission config");
  const config = store?.config;
  return config && Array.isArray(config.tiers) && config.tiers.length > 0 ? config : null;
}

/**
 * Whether the org has EXPLICITLY configured commission tiers (i.e. an
 * organizationIntegrations row with provider='commission_config' exists).
 *
 * The deal-close auto-record path checks this before recording — with no
 * saved config there is no rate, and recording anyway would fabricate a
 * commission. (getCommissionConfig itself returns null in that case too.)
 */
export async function hasCommissionConfig(
  organizationId: number
): Promise<boolean> {
  const [row] = await db
    .select({ id: organizationIntegrations.id })
    .from(organizationIntegrations)
    .where(
      and(
        eq(organizationIntegrations.organizationId, organizationId),
        eq(organizationIntegrations.provider, "commission_config")
      )
    )
    .limit(1);
  return !!row;
}

export async function saveCommissionConfig(
  organizationId: number,
  config: CommissionConfig
): Promise<void> {
  const [existing] = await db
    .select()
    .from(organizationIntegrations)
    .where(
      and(
        eq(organizationIntegrations.organizationId, organizationId),
        eq(organizationIntegrations.provider, "commission_config")
      )
    )
    .limit(1);

  // Sealed at rest like any credential in this column.
  const credentials = sealIntegrationCredentials({ config }, organizationId);

  if (existing) {
    await db
      .update(organizationIntegrations)
      .set({ credentials, updatedAt: clock.now() })
      .where(and(eq(organizationIntegrations.id, existing.id), eq(organizationIntegrations.organizationId, organizationId)));
  } else {
    await db.insert(organizationIntegrations).values({
      organizationId,
      provider: "commission_config",
      isEnabled: true,
      credentials,
    });
  }
}

// ---------------------------------------------------------------------------
// Split config storage (JSON blob in organizationIntegrations)
// ---------------------------------------------------------------------------
//
// The operator's OWN saved split arrangement. Same organizationIntegrations
// blob pattern as commission_config, under a distinct provider key. There is NO
// default: getSplitConfig returns null when unconfigured so the pure engine can
// REFUSE — a split is never assumed. hasSplitConfig is the honest gate that the
// deal-close net-of-split path checks before applying any split.

/**
 * Read the org's saved split config, or null when none is saved. Deliberately
 * has NO default fallback (unlike getCommissionConfig): a split is a private,
 * negotiated term, and returning a made-up default would let a fabricated net
 * ship. Null ⇒ the split engine refuses.
 */
export async function getSplitConfig(
  organizationId: number
): Promise<CommissionSplitConfig | null> {
  const [row] = await db
    .select()
    .from(organizationIntegrations)
    .where(
      and(
        eq(organizationIntegrations.organizationId, organizationId),
        eq(organizationIntegrations.provider, "commission_split_config")
      )
    )
    .limit(1);

  if (!row?.credentials) return null;
  const store = readSealedStore<{ config?: CommissionSplitConfig }>(row, organizationId, "commission split config");
  return store?.config ?? null;
}

/**
 * Whether the org has EXPLICITLY saved a split config. The net-of-split paths
 * (deal-close record, the forecast) must NOT act without this — applying a
 * split the operator never configured would fabricate an agent net.
 */
export async function hasSplitConfig(organizationId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: organizationIntegrations.id })
    .from(organizationIntegrations)
    .where(
      and(
        eq(organizationIntegrations.organizationId, organizationId),
        eq(organizationIntegrations.provider, "commission_split_config")
      )
    )
    .limit(1);
  return !!row;
}

export async function saveSplitConfig(
  organizationId: number,
  config: CommissionSplitConfig
): Promise<void> {
  const [existing] = await db
    .select()
    .from(organizationIntegrations)
    .where(
      and(
        eq(organizationIntegrations.organizationId, organizationId),
        eq(organizationIntegrations.provider, "commission_split_config")
      )
    )
    .limit(1);

  const credentials = sealIntegrationCredentials({ config }, organizationId);

  if (existing) {
    await db
      .update(organizationIntegrations)
      .set({ credentials, updatedAt: clock.now() })
      .where(and(eq(organizationIntegrations.id, existing.id), eq(organizationIntegrations.organizationId, organizationId)));
  } else {
    await db.insert(organizationIntegrations).values({
      organizationId,
      provider: "commission_split_config",
      isEnabled: true,
      credentials,
    });
  }
}

// ---------------------------------------------------------------------------
// Commission records storage (also JSON blob — no dedicated table)
// ---------------------------------------------------------------------------

async function getCommissionRecordsStore(
  organizationId: number
): Promise<CommissionRecord[]> {
  const [row] = await db
    .select()
    .from(organizationIntegrations)
    .where(
      and(
        eq(organizationIntegrations.organizationId, organizationId),
        eq(organizationIntegrations.provider, "commission_records")
      )
    )
    .limit(1);

  if (!row?.credentials) return [];
  const store = readSealedStore<{ records?: CommissionRecord[] }>(row, organizationId, "commission records");
  const records: CommissionRecord[] = Array.isArray(store?.records) ? store.records : [];
  // Rehydrate dates
  return records.map((r) => ({
    ...r,
    dealClosedAt: new Date(r.dealClosedAt),
    createdAt: new Date(r.createdAt),
    updatedAt: new Date(r.updatedAt),
  }));
}

async function saveCommissionRecordsStore(
  organizationId: number,
  records: CommissionRecord[]
): Promise<void> {
  const [existing] = await db
    .select()
    .from(organizationIntegrations)
    .where(
      and(
        eq(organizationIntegrations.organizationId, organizationId),
        eq(organizationIntegrations.provider, "commission_records")
      )
    )
    .limit(1);

  const credentials = sealIntegrationCredentials({ records }, organizationId);

  if (existing) {
    await db
      .update(organizationIntegrations)
      .set({ credentials, updatedAt: clock.now() })
      .where(and(eq(organizationIntegrations.id, existing.id), eq(organizationIntegrations.organizationId, organizationId)));
  } else {
    await db.insert(organizationIntegrations).values({
      organizationId,
      provider: "commission_records",
      isEnabled: true,
      credentials,
    });
  }
}

// ---------------------------------------------------------------------------
// Core CRUD
// ---------------------------------------------------------------------------

function commissionStatus(paidCents: number, totalOwedCents: number): CommissionRecord["status"] {
  if (paidCents <= 0) return "owed";
  return paidCents >= totalOwedCents ? "paid" : "partial";
}

/**
 * Record a new commission when a deal closes.
 * Call this from the deal "closed" status transition handler.
 */
export async function recordDealCommission(
  organizationId: number,
  teamMemberId: number,
  dealId: number,
  salePriceCents: number,
  closedAt: Date = clock.now()
): Promise<CommissionRecord> {
  const config = await getCommissionConfig(organizationId);
  if (!config) {
    // Refuse rather than record at an assumed rate.
    throw new Error("No commission rates are saved for this workspace; no commission was recorded.");
  }
  const records = await getCommissionRecordsStore(organizationId);

  // Every deal recorded for this agent in the same tracking period counts
  // toward the tier, whatever order they were entered in: counting only the
  // ones dated earlier would pay less for a March closing entered after
  // April's. A deal closed on the evening of the 31st is that month's where the
  // office is, though UTC is already on the 1st.
  const timeZone = await resolveOrgTimeZone(organizationId);
  const period = periodOf(config.trackingPeriod, closedAt, timeZone);
  const priorDealsInPeriod = records.filter(
    (r) =>
      r.teamMemberId === teamMemberId &&
      periodOf(config.trackingPeriod, r.dealClosedAt, timeZone) === period &&
      r.dealId !== dealId
  ).length;

  const tier = resolveCommissionTier(config, priorDealsInPeriod);
  const commissionAmountCents = Math.round(
    (salePriceCents * tier.ratePercent) / 100
  );
  const flatBonusCents = config.baseFlatAmount ?? 0;
  const totalOwedCents = commissionAmountCents + flatBonusCents;

  // Net-of-split — ONLY when the org has explicitly saved a split config.
  // hasSplitConfig is the honest gate (same shape as hasCommissionConfig): with
  // no saved split we leave the record's split fields absent (unchanged
  // behaviour), because applying a split the operator never configured would
  // fabricate an agent net. The split is computed on the GROSS COMMISSION (the %
  // of sale price), not on totalOwedCents — the flat bonus is an internal
  // broker→agent bonus, not GCI to be split — so nothing is double-counted.
  let splitFields: Partial<CommissionRecord> = {};
  const splitConfig = (await hasSplitConfig(organizationId))
    ? await getSplitConfig(organizationId)
    : null;
  if (splitConfig) {
    // Company dollar the broker has already retained THIS YEAR for this agent —
    // the cap runs off it. Summed from prior records' persisted splitBrokerCents.
    const closedYear = yearOf(closedAt, timeZone);
    const agentYtdCompanyDollarCents = records
      .filter(
        (r) =>
          r.teamMemberId === teamMemberId &&
          r.dealId !== dealId &&
          yearOf(r.dealClosedAt, timeZone) === closedYear &&
          typeof r.splitBrokerCents === "number"
      )
      .reduce((sum, r) => sum + (r.splitBrokerCents ?? 0), 0);

    const split = computeCommissionSplit({
      grossCommissionCents: commissionAmountCents,
      config: splitConfig,
      agentYtdCompanyDollarCents,
    });
    if (split.applicable && split.agentNetCents != null) {
      splitFields = {
        splitApplied: true,
        splitAgentNetCents: split.agentNetCents,
        splitBrokerCents: split.brokerCents ?? 0,
        splitFranchiseFeeCents: split.franchiseFeeCents ?? 0,
        splitTransactionFeeCents: split.transactionFeeCents ?? 0,
        splitCappedThisDeal: split.cappedThisDeal,
      };
    }
  }

  // The deal may already have a record (closed, reopened, closed again). What
  // was already paid to this agent on it carries over; it used to reset to 0,
  // so a commission that had been paid read as owed in full.
  const alreadyPaidCents = records
    .filter((r) => r.dealId === dealId && r.teamMemberId === teamMemberId)
    .reduce((sum, r) => sum + r.paidCents, 0);

  const record: CommissionRecord = {
    id: `comm_${dealId}_${teamMemberId}_${clock.nowMs()}`,
    organizationId,
    teamMemberId,
    dealId,
    dealClosedAt: closedAt,
    salePrice: salePriceCents,
    commissionRatePercent: tier.ratePercent,
    commissionAmountCents,
    flatBonusCents,
    totalOwedCents,
    paidCents: alreadyPaidCents,
    status: commissionStatus(alreadyPaidCents, totalOwedCents),
    createdAt: clock.now(),
    updatedAt: clock.now(),
    ...splitFields,
  };

  // Remove any existing record for this deal (idempotent)
  const filtered = records.filter((r) => r.dealId !== dealId);
  filtered.push(record);
  await saveCommissionRecordsStore(organizationId, filtered);

  logger.info(`[Commission] Recorded $${(totalOwedCents / 100).toFixed(2)} commission for team member ${teamMemberId} on deal ${dealId} (${tier.label} tier @ ${tier.ratePercent}%)`);

  return record;
}

/**
 * Mark a commission payment (partial or full).
 */
export async function recordCommissionPayment(
  organizationId: number,
  commissionId: string,
  paidCents: number
): Promise<CommissionRecord> {
  const records = await getCommissionRecordsStore(organizationId);
  const idx = records.findIndex((r) => r.id === commissionId);
  if (idx < 0) throw new Error(`Commission record not found: ${commissionId}`);

  const rec = records[idx];
  const newPaid = rec.paidCents + paidCents;
  records[idx] = {
    ...rec,
    paidCents: newPaid,
    status: commissionStatus(newPaid, rec.totalOwedCents),
    updatedAt: clock.now(),
  };

  await saveCommissionRecordsStore(organizationId, records);
  return records[idx];
}

/**
 * Remove the commission records for a set of deals that have just been
 * deleted, returning how many records were removed.
 *
 * A commission record's only referent is its dealId — it has no existence
 * independent of the deal (contrast the config blobs, which are the org's
 * own terms and are NOT touched here). Left behind, an orphaned record
 * keeps counting in the YTD summaries, statements and forecast inputs and
 * stays payable via recordCommissionPayment against a deal that no longer
 * exists (AG5-3). The records store is a mutable working blob —
 * recordDealCommission itself replaces a deal's record wholesale — so
 * removal, not a void flag, is the honest shape: it stops the counting and
 * the payability at this one seam instead of teaching every reader a new
 * filter.
 *
 * The caller (the sample-data clear) derives the deal set from what it
 * actually deleted, so a record whose deal survives is never touched.
 * Saves only when something was removed.
 */
export async function removeCommissionsForDeals(
  organizationId: number,
  dealIds: readonly number[]
): Promise<number> {
  if (dealIds.length === 0) return 0;
  const records = await getCommissionRecordsStore(organizationId);
  if (records.length === 0) return 0;

  const doomed = new Set(dealIds);
  const kept = records.filter((r) => !doomed.has(r.dealId));
  const removed = records.length - kept.length;
  if (removed === 0) return 0;

  await saveCommissionRecordsStore(organizationId, kept);
  logger.info(
    `[Commission] Removed ${removed} commission record(s) for deleted deal(s) in org ${organizationId}`
  );
  return removed;
}

/** Remove a reopened deal's commission, unless something was paid on it. */
export async function removeUnpaidCommissionForDeal(organizationId: number, dealId: number): Promise<number> {
  const records = await getCommissionRecordsStore(organizationId);
  const kept = records.filter((r) => r.dealId !== dealId || r.paidCents > 0);
  const removed = records.length - kept.length;
  if (removed > 0) await saveCommissionRecordsStore(organizationId, kept);
  return removed;
}

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

async function getCommissionRecords(
  organizationId: number,
  options: {
    teamMemberId?: number;
    dealId?: number;
    status?: "owed" | "partial" | "paid";
    /** The calendar year the deal closed in, where the organization is. */
    year?: number;
  } = {}
): Promise<CommissionRecord[]> {
  let records = await getCommissionRecordsStore(organizationId);

  if (options.teamMemberId !== undefined) {
    records = records.filter((r) => r.teamMemberId === options.teamMemberId);
  }
  if (options.dealId !== undefined) {
    records = records.filter((r) => r.dealId === options.dealId);
  }
  if (options.status) {
    records = records.filter((r) => r.status === options.status);
  }
  if (options.year !== undefined) {
    const timeZone = await resolveOrgTimeZone(organizationId);
    records = records.filter((r) => yearOf(r.dealClosedAt, timeZone) === options.year);
  }

  return records.sort(
    (a, b) => b.dealClosedAt.getTime() - a.dealClosedAt.getTime()
  );
}

/**
 * Get YTD commission summary per active team member.
 */
export async function getAgentCommissionSummaries(
  organizationId: number,
  year: number
): Promise<AgentCommissionSummary[]> {
  const [members, records, config] = await Promise.all([
    db
      .select()
      .from(teamMembers)
      .where(
        and(
          eq(teamMembers.organizationId, organizationId),
          eq(teamMembers.isActive, true)
        )
      ),
    getCommissionRecords(organizationId, { year }),
    getCommissionConfig(organizationId),
  ]);

  return members.map((m) => {
    const agentRecords = records.filter((r) => r.teamMemberId === m.id);
    const ytdDeals = agentRecords.length;
    const ytdSaleVolumeCents = agentRecords.reduce(
      (sum, r) => sum + r.salePrice,
      0
    );
    const ytdOwedCents = agentRecords.reduce(
      (sum, r) => sum + r.totalOwedCents,
      0
    );
    const ytdPaidCents = agentRecords.reduce(
      (sum, r) => sum + r.paidCents,
      0
    );
    // No saved rates → no tier. Never a default tier shown as the agent's.
    const currentTier = config ? resolveCommissionTier(config, ytdDeals) : null;
    // Net-of-split YTD — derived from the persisted split fields. When no record
    // carried a split (no split config was ever saved) this stays 0 and
    // ytdSplitApplied is false: an honest "no split to report", never invented.
    const splitRecords = agentRecords.filter((r) => r.splitApplied);
    const ytdAgentNetCents = splitRecords.reduce(
      (sum, r) => sum + (r.splitAgentNetCents ?? 0),
      0
    );

    return {
      teamMemberId: m.id,
      displayName: m.displayName || m.email || `Member ${m.id}`,
      email: m.email || "",
      ytdDeals,
      ytdSaleVolumeCents,
      ytdOwedCents,
      ytdPaidCents,
      ytdOutstandingCents: ytdOwedCents - ytdPaidCents,
      currentTier,
      records: agentRecords,
      ytdAgentNetCents,
      ytdSplitApplied: splitRecords.length > 0,
    };
  });
}

// ---------------------------------------------------------------------------
// Statement generation (plain-text PDF-ready format)
// ---------------------------------------------------------------------------

export function generateCommissionStatement(
  summary: AgentCommissionSummary,
  orgName: string,
  year: number,
  timeZone?: string | null
): string {
  const lines: string[] = [];
  const fmt = (cents: number) => `$${(cents / 100).toFixed(2)}`;

  lines.push(`COMMISSION STATEMENT`);
  lines.push(`Organization: ${orgName}`);
  lines.push(`Agent: ${summary.displayName}${summary.email ? ` (${summary.email})` : ""}`);
  lines.push(`Year: ${year}`);
  lines.push(`Generated: ${printDay(dayIn(clock.now(), timeZone), "MMMM d, yyyy")}`);
  lines.push(``);
  lines.push(`─`.repeat(60));
  lines.push(`YEAR-TO-DATE SUMMARY`);
  lines.push(`─`.repeat(60));
  lines.push(`Deals Closed:         ${summary.ytdDeals}`);
  lines.push(`Total Sale Volume:    ${fmt(summary.ytdSaleVolumeCents)}`);
  lines.push(
    summary.currentTier
      ? `Current Tier:         ${summary.currentTier.label} @ ${summary.currentTier.ratePercent}%`
      : `Current Tier:         not configured (no commission rates saved)`
  );
  lines.push(`Total Owed:           ${fmt(summary.ytdOwedCents)}`);
  lines.push(`Total Paid:           ${fmt(summary.ytdPaidCents)}`);
  lines.push(`Outstanding:          ${fmt(summary.ytdOutstandingCents)}`);
  // Net-of-split line — only when a split was actually applied to these records.
  // Absent otherwise (no fabricated net when the org never configured a split).
  if (summary.ytdSplitApplied) {
    lines.push(`Agent Net (of split): ${fmt(summary.ytdAgentNetCents)}`);
  }
  lines.push(``);
  lines.push(`─`.repeat(60));
  lines.push(`DEAL DETAIL`);
  lines.push(`─`.repeat(60));

  if (summary.records.length === 0) {
    lines.push(`No commission records for ${year}.`);
  } else {
    for (const r of summary.records) {
      lines.push(``);
      lines.push(`Deal #${r.dealId} — Closed ${printDay(recordedDay(r.dealClosedAt, timeZone), "MMM d, yyyy")}`);
      lines.push(`  Sale Price:      ${fmt(r.salePrice)}`);
      lines.push(`  Rate:            ${r.commissionRatePercent}%`);
      lines.push(`  Commission:      ${fmt(r.commissionAmountCents)}`);
      if (r.flatBonusCents > 0) {
        lines.push(`  Flat Bonus:      ${fmt(r.flatBonusCents)}`);
      }
      lines.push(`  Total Owed:      ${fmt(r.totalOwedCents)}`);
      lines.push(`  Paid:            ${fmt(r.paidCents)}`);
      lines.push(`  Status:          ${r.status.toUpperCase()}`);
    }
  }

  lines.push(``);
  lines.push(`─`.repeat(60));
  lines.push(`This statement is for informational purposes only.`);

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** The year a deal closed in, where the organization is. */
const yearOf = (closedAt: Date, timeZone: string): number => Number(recordedDay(closedAt, timeZone).slice(0, 4));

/** The tracking period a closing falls in: `2026`, `2026-Q4` or `2026-12`. */
function periodOf(period: CommissionConfig["trackingPeriod"], closedAt: Date, timeZone: string): string {
  const day = recordedDay(closedAt, timeZone);
  switch (period) {
    case "monthly":
      return day.slice(0, 7);
    case "quarterly":
      return `${day.slice(0, 4)}-Q${Math.ceil(Number(day.slice(5, 7)) / 3)}`;
    case "annual":
    default:
      return day.slice(0, 4);
  }
}

/** Print a `YYYY-MM-DD` day as itself, whatever zone the server runs in. */
const printDay = (day: string, pattern: string): string => format(new Date(`${day}T12:00:00`), pattern);

// ---------------------------------------------------------------------------
// Net-of-split summary + pipeline GCI forecast (read surfaces)
// ---------------------------------------------------------------------------

export interface SplitConfigSummary {
  /** The org's saved split config, or null when unconfigured. */
  config: CommissionSplitConfig | null;
  /** True only when a real split config row exists (the honest gate). */
  configured: boolean;
  /** Per-agent YTD roll-up: GCI owed vs. agent net of split. */
  perAgent: Array<{
    teamMemberId: number;
    displayName: string;
    ytdOwedCents: number;
    ytdAgentNetCents: number;
    ytdSplitApplied: boolean;
  }>;
}

/**
 * The split config + a computed net-of-split YTD summary for the GET surface.
 * When no split config is saved, `config` is null and `configured` is false —
 * the caller renders an honest "not configured" state, never an assumed split.
 */
export async function getSplitConfigSummary(
  organizationId: number,
  year: number
): Promise<SplitConfigSummary> {
  const [config, summaries] = await Promise.all([
    getSplitConfig(organizationId),
    getAgentCommissionSummaries(organizationId, year),
  ]);
  return {
    config,
    configured: config != null,
    perAgent: summaries.map((s) => ({
      teamMemberId: s.teamMemberId,
      displayName: s.displayName,
      ytdOwedCents: s.ytdOwedCents,
      ytdAgentNetCents: s.ytdAgentNetCents,
      ytdSplitApplied: s.ytdSplitApplied,
    })),
  };
}

/**
 * Build a pipeline GCI forecast for the org from its OWN data:
 *   - under-contract (accepted / in_escrow), client-book deals only,
 *   - the tiered commission config (refuses when none saved),
 *   - the split config (projects agent net only when saved),
 *   - real YTD closed counts + company dollar per agent for honest tier + cap.
 *
 * All refusal/skip logic lives in the pure shared/commission/forecast.ts engine;
 * this only assembles the org's recorded facts and hands them over.
 */
export async function getGciForecast(
  organizationId: number,
  year: number
): Promise<GciForecastResult> {
  const [configured, commissionConfig, splitConfig] = await Promise.all([
    hasCommissionConfig(organizationId),
    getCommissionConfig(organizationId),
    getSplitConfig(organizationId),
  ]);

  // Under-contract pipeline deals (exclude soft-deleted). acceptedAmount is a
  // numeric dollar string; convert to cents. A missing/invalid amount stays
  // null so the engine SKIPS it rather than invent a price.
  const rows = await db
    .select({
      id: deals.id,
      assignedTo: deals.assignedTo,
      acceptedAmount: deals.acceptedAmount,
      status: deals.status,
      dealBook: deals.dealBook,
    })
    .from(deals)
    .where(
      and(
        eq(deals.organizationId, organizationId),
        inArray(deals.status, ["accepted", "in_escrow"]),
        // The soft-delete value, from the vocabulary rather than spelled
        // here — `deleted` is an ADMINISTRATIVE deal status, and the day a
        // second one exists this excludes it too.
        notInArray(deals.status, [...ADMINISTRATIVE_DEAL_STATUSES])
      )
    );

  const pipelineDeals: PipelineDealInput[] = rows.map((r) => {
    const amt = r.acceptedAmount != null ? parseFloat(String(r.acceptedAmount)) : NaN;
    const salePriceCents = Number.isFinite(amt) && amt > 0 ? Math.round(amt * 100) : null;
    return {
      dealId: r.id,
      teamMemberId: r.assignedTo ?? null,
      salePriceCents,
      status: r.status,
      dealBook: r.dealBook ?? null,
    };
  });

  // Real YTD closed counts + company dollar per agent, from recorded commissions.
  const ytdRecords = await getCommissionRecords(organizationId, { year });
  const ytdClosedByMember: Record<number, number> = {};
  const ytdCompanyDollarByMember: Record<number, number> = {};
  for (const r of ytdRecords) {
    ytdClosedByMember[r.teamMemberId] = (ytdClosedByMember[r.teamMemberId] ?? 0) + 1;
    if (typeof r.splitBrokerCents === "number") {
      ytdCompanyDollarByMember[r.teamMemberId] =
        (ytdCompanyDollarByMember[r.teamMemberId] ?? 0) + r.splitBrokerCents;
    }
  }

  return projectGci({
    pipelineDeals,
    config: {
      commissionConfig: configured ? commissionConfig : null,
      splitConfig,
      ytdClosedByMember,
      ytdCompanyDollarByMember,
    },
  });
}
