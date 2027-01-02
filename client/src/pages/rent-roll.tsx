/**
 * /rent-roll — org-wide rent ledger (BH-3).
 *
 * Imelda §3 portfolio: "Aging buckets are right shape, wrong source. Wire
 * them to rent-roll late-pay data and they're useful."
 *
 * ── Wave D client surface (2026-07-30) ──────────────────────────────────
 * The page used to be aging buckets and a read-only late-fee rule table. Four
 * things an operator cannot run a rental book without are now on it:
 *
 *   1. PAYMENT ALLOCATION, EXPLAINED. `POST /api/leases/:id/payments` credits
 *      the single OLDEST open charge. So a tenant two months behind who pays
 *      both months got one month marked paid and the other still showing a
 *      full balance. This page allocates the payment with the shared rule
 *      (`@shared/rental/paymentAllocation`: oldest charge first, rent before
 *      late fees, remainder held as an explicit credit), shows the operator
 *      the split to the cent BEFORE anything is written, and then records ONE
 *      ledger line per charge so each month's balance is exactly right and the
 *      ledger can answer "why is this month's balance what it is".
 *   2. THE SECURITY-DEPOSIT STATUTORY CLOCK, from
 *      `@shared/regulatory/depositReturnRules`. A jurisdiction with no encoded
 *      deadline renders the registry's own unknown-reason sentence — never a
 *      guessed 30 days. Deposit mishandling is the most common landlord/tenant
 *      claim and the sanction is usually forfeiture of the right to withhold
 *      anything, so an invented date is the worst possible lie here.
 *   3. A LATE-FEE PROPOSAL, NOT A CHARGE (`@shared/rental/lateFeeProposal`).
 *      The statutory cap, grace period and citation are computed and shown;
 *      the operator must confirm the exact proposed figure before anything is
 *      posted. Nothing auto-charges a tenant, ever. Since W2-RENT the figure
 *      is the server's (unit-count aware, net of fees already charged) and the
 *      confirmation echoes it back, so what is shown is what is charged.
 *   4. Every figure is integer cents formatted by `centsExact` — no
 *      float-rounded money on a surface that is read out in court.
 *
 * W2-RENT (2026-11-06) lit up three endpoints that had no caller: RENT DUE
 * (scheduled charges, posted one lease at a time after a preview), the
 * org-wide PROPOSED FEE column, and the per-charge LEGAL POSTURE.
 *
 * MONEY POSTURE (founder ruling #15 — be the rail, not the provider): this is
 * a LEDGER. RangeMeridian does not collect rent, does not hold deposits, and touches
 * no payment processor here. Every action reads "record what you received" and
 * every refund or fee is moved by the landlord on their own rails. Do not add
 * a tenant payment button to this page.
 */

import { useMemo, useState } from "react";
import { motion } from "@/lib/motion-features";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Wallet, AlertTriangle, FileText, ShieldAlert, Clock, ScrollText } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { Separator } from "@/components/ui/separator";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorFor, QueryErrorState } from "@/components/query-error-state";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useOrganization, useUserPermissions } from "@/hooks/use-organization";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { useOperationKey } from "@/hooks/use-operation-key";
import { staggerContainer, staggerItem } from "@/lib/animations";
import { Verbs } from "@/lib/labels";
import { DepositReturnDialog, DepositReturnFacts, depositAnsweredLabel } from "@/components/rentals/deposit-return";
import { AddDepositButton, CorrectDepositAmount } from "@/components/rentals/add-deposit";
import { ChargeCorrectionActions, ChargeCorrectionNote, type CorrectedChargeFacts } from "@/components/rentals/charge-corrections";
import { PostPartMonth, UnchargedPartMonths, type LedgerPartMonth } from "@/components/rentals/part-month";
import { LeasePastEndNotice, LeaseSoldNotice } from "@/components/rentals/lease-past-end";
import { RENT_LEDGER_KEYS } from "@/lib/rent-ledger-keys";
import { LeaseActionDialog, type LeaseAction } from "@/components/rentals/lease-row-actions";

import {
  allocatePayment,
  splitChargeOutstanding,
  type OpenChargeForAllocation,
} from "@shared/rental/paymentAllocation";
import type { LateFeeProposal } from "@shared/rental/lateFeeProposal";
import { depositAmountLocked, depositIsAnswered, type DepositReturnRecord } from "@shared/rental/depositReturn";
import type { ChargeablePartMonth } from "@shared/rental/rentSchedule";
import { LEASE_NAME_MISSING } from "@shared/rental/leaseLabel";
import type { LeaseOnSoldProperty, LeasePastEnd } from "@shared/rental/leasePastEnd";
import {
  computeDepositDeadlineFrom,
  depositDeadlineCountdown,
  type DepositDeadlineResult,
} from "@shared/regulatory/depositReturnRules";
import {
  useDepositReturnRules,
  type DepositReturnRulesData,
} from "@/lib/deposit-return-rules";
import { todayForInput } from "@/lib/calendar-date";
import { parseDollarsInput } from "@/lib/dollars-input";

// ---------------------------------------------------------------------------
// Wire types
// ---------------------------------------------------------------------------

interface AgingResponse {
  asOf: string;
  totalsByBucket: Record<string, { count: number; totalCents: number }>;
  charges: Array<{
    id: string;
    lease_id: string;
    /** Property, unit and tenants, named by the server. */
    lease_label?: string;
    charged_for_month: string;
    due_date: string;
    amount_cents: number;
    balance_cents: number;
    late_fee_cents: number;
    legal_posture: string;
    days_overdue: number;
  }>;
}

interface LateFeeRuleRow {
  state: string;
  capPctSmallProperty: string | null;
  capPctLargeProperty: string | null;
  capFlatCents: number | null;
  graceDays: number;
  initialFeeCents: number | null;
  perDayCents: number | null;
  citation: string | null;
  summary: string | null;
}

interface Lease {
  id: string;
  propertyId: number;
  unitLabel: string | null;
  status: string;
  startDate: string;
  endDate: string | null;
  /** The rent now, scheduled increases included. */
  currentRentCents: number;
  rentDueDayOfMonth: number;
  securityDepositCents: number;
  isSection8: boolean;
  state: string;
  /** Property, unit and tenants, named by the server. */
  label?: string;
  /** Set while the lease is active past its end date. */
  pastEnd?: LeasePastEnd | null;
  /** Set while the lease is still running on a property marked sold. */
  soldProperty?: LeaseOnSoldProperty | null;
  /** Security plus pet deposit, and what was done with it. */
  deposit?: { totalCents: number; securityCents?: number; record: DepositReturnRecord; securityMissing?: boolean; fromInspection?: boolean };
  /** The day the deposit clock runs from, and which record it came from. */
  moveOut?: { moveOutDate: string | null; basis: string };
}

/** A lease the operator chose to end or renew from this page. */
interface ChosenLease {
  action: LeaseAction;
  lease: { id: string; status: string; endDate: string | null };
  name: string;
}

interface LedgerCharge extends CorrectedChargeFacts {
  id: string;
  leaseId: string;
  chargedForMonth: string;
  dueDate: string;
  amountCents: number;
  lateFeeCents: number;
  paidCents: number;
  balanceCents: number;
  legalPosture: string;
  payments: Array<{
    id: string;
    amountCents: number;
    receivedAt: string;
    method: string | null;
    payorType: string;
    isPartial: boolean;
    notes: string | null;
    stripePaymentIntentId?: string | null;
    /** This payment was voided (M9); its reversal sits beside it. */
    voided?: boolean;
    /** This row IS a void — the negative reversal of another payment. */
    isVoidReversal?: boolean;
    /** Either half of a payment whose money went back to the tenant (a refund or a lost dispute). */
    moneyWentBack?: boolean;
    /** The part of the payment on this charge today. Null on a row from before payments could be split. */
    appliedToThisChargeCents?: number | null;
    /** The line on this charge; `releasedCents` came back off it (a void or a fee waiver). */
    allocation?: { id?: string; releasedCents?: number } | null;
  }>;
}

interface LedgerResponse {
  lease: Lease;
  /** Part first and last months: the ones nothing is charged for, and charges for one the lease now covers whole. */
  partMonths?: { open: LedgerPartMonth[]; nowWholeChargeIds: string[] };
  charges: LedgerCharge[];
  unappliedPayments: Array<{
    id: string;
    amountCents: number;
    /** The part of it no charge could take. */
    unappliedCents?: number;
    receivedAt: string;
    payorType: string;
    notes: string | null;
    stripePaymentIntentId?: string | null;
  }>;
  /** Whose the balance is, on a lease a housing authority pays part of. Null on any other lease. */
  tenantShare?: { tenantCents: number; housingAuthorityCents: number; unassignedCents: number } | null;
  totals: {
    totalDueCents: number;
    totalPaidCents: number;
    totalBalanceCents: number;
    totalLateFeesCents: number;
  };
}

/** GET /api/rent/late-fee-proposals — the server's proposal for every open charge. */
interface LateFeeProposalsResponse {
  proposals: Array<{ rentChargeId: string; proposal: LateFeeProposal }>;
}

/** GET /api/rent-charges/scheduled-preview — what posting WOULD write, per lease. */
interface ScheduledPreviewResponse {
  throughDate: string;
  leases: Array<{
    leaseId: string;
    label?: string;
    unitLabel: string | null;
    create: Array<{ chargedForMonth: string; amountCents: number }>;
    /** Months before the first one on the ledger: offered, never posted unasked. */
    earlier?: Array<{ chargedForMonth: string; amountCents: number }>;
    skipped: Array<{ chargedForMonth: string; code: string; part?: ChargeablePartMonth }>;
    totalToPostCents: number;
  }>;
  /** Active leases past their end date: nothing more is posted on these. */
  pastEnd?: Array<LeasePastEnd & { leaseId: string; label?: string }>;
  /** Active leases still charging on a property marked sold. */
  soldProperty?: Array<LeaseOnSoldProperty & { leaseId: string; label?: string }>;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Integer cents → "$1,234.56", formatted from the integer so no cent is ever
 * lost to a float. Every money figure on this page goes through this.
 */
function centsExact(cents: number | null | undefined): string {
  if (cents === null || cents === undefined) return "—";
  const sign = cents < 0 ? "−" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100).toLocaleString("en-US");
  return `${sign}$${whole}.${String(abs % 100).padStart(2, "0")}`;
}

function csrfHeaders(): Record<string, string> {
  const csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "";
  return {
    "Content-Type": "application/json",
    "x-csrf-token": decodeURIComponent(csrfToken),
  };
}

async function apiPost<T>(url: string, body: unknown, extraHeaders?: Record<string, string>): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    credentials: "include",
    headers: { ...csrfHeaders(), ...extraHeaders },
    body: JSON.stringify(body),
  });
  const parsed = await res.json().catch(() => null);
  if (!res.ok) {
    const msg =
      (parsed && typeof parsed.message === "string" && parsed.message) ||
      (parsed && typeof parsed.error === "string" && parsed.error) ||
      `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return parsed as T;
}

function postureTone(p: string): "default" | "secondary" | "outline" | "destructive" {
  if (p === "eviction_filed") return "destructive";
  if (p === "notice_served") return "destructive";
  if (p === "late") return "default";
  return "outline";
}

/** The charge shape the shared allocator needs. */
function toAllocationCharge(c: LedgerCharge): OpenChargeForAllocation {
  return {
    id: c.id,
    chargedForMonth: String(c.chargedForMonth).slice(0, 10),
    dueDate: String(c.dueDate).slice(0, 10),
    amountCents: c.amountCents,
    lateFeeCents: c.lateFeeCents,
    paidCents: c.paidCents,
    balanceCents: c.balanceCents,
  };
}

// ---------------------------------------------------------------------------
// Page
// ---------------------------------------------------------------------------

/**
 * Empty open-balances copy. Must hold whether the ledger is empty or every
 * charge is paid — never "paid in full" (the aging read cannot see paid rows).
 */
export const RENT_ROLL_EMPTY_COPY = {
  headline: "No unpaid rent charges",
  subtitle:
    "No rent charge on the ledger has an open balance — also what you see when no charges have been posted yet. This is not confirmation that rent was paid. Open a lease ledger to record a payment, or check a deposit clock.",
} as const;

export default function RentRollPage() {
  useDocumentTitle("Rent roll — RangeMeridian");
  const [selectedLeaseId, setSelectedLeaseId] = useState<string | null>(null);
  const [feeChargeId, setFeeChargeId] = useState<string | null>(null);
  const [chosenLease, setChosenLease] = useState<ChosenLease | null>(null);

  // Commercial orgs run the SAME rent ledger, but the state statutory late-fee
  // surface is residential-only: a commercial late fee is contractual (set by
  // the lease), not statutory. Showing residential caps + citations as the
  // binding rule for a commercial lease is wrong-domain data presented as real,
  // so the whole late-fee surface (the rules table, the per-charge actions, and
  // the proposal dialog) is hidden for commercial and replaced with an honest
  // note. The backend refuses the residential late-fee endpoints for these orgs
  // too (server/routes-rent-ledger.ts). (Wave 2 pass B.)
  const { data: org } = useOrganization();
  // businessType is stored on onboardingData (same read the sidebar uses), not a
  // top-level org column.
  const isCommercial = (org?.onboardingData as { businessType?: string } | null)?.businessType === "commercial";

  const aging = useQuery<AgingResponse>({
    queryKey: ["/api/rent/aging"],
    queryFn: async () => {
      const res = await fetch("/api/rent/aging", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const leasesQuery = useQuery<{ leases: Lease[] }>({
    queryKey: ["/api/leases"],
    queryFn: async () => {
      const res = await fetch("/api/leases", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const rules = useQuery<{ rules: LateFeeRuleRow[] }>({
    queryKey: ["/api/late-fee-rules"],
    // Not fetched for commercial orgs — the endpoint refuses them (409), and the
    // residential statute table is not shown to them at all.
    enabled: !isCommercial,
    queryFn: async () => {
      const res = await fetch("/api/late-fee-rules", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  // The server's fee proposal for every open charge (unit-count aware, net of
  // fees already charged) — the same figure the late-fee dialog confirms.
  // Residential only, like the rest of the statutory late-fee surface.
  const proposals = useQuery<LateFeeProposalsResponse>({
    queryKey: ["/api/rent/late-fee-proposals"],
    // Wait for the org: before it loads, a commercial org reads as residential.
    enabled: org !== undefined && !isCommercial,
    queryFn: async () => {
      const res = await fetch("/api/rent/late-fee-proposals", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });
  const proposalByCharge = useMemo(
    () => new Map((proposals.data?.proposals ?? []).map((p) => [p.rentChargeId, p.proposal])),
    [proposals.data],
  );

  const leases = leasesQuery.data?.leases ?? [];

  const charges = aging.data?.charges ?? [];
  const feeCharge = charges.find((c) => c.id === feeChargeId) ?? null;

  /** The proposed-fee cell: the server's figure, or its reason for none. */
  const proposedFee = (chargeId: string) => {
    if (proposals.isLoading) return <Skeleton className="h-4 w-14 inline-block" announce={false} />;
    const p = proposalByCharge.get(chargeId);
    if (!p) return "—";
    return p.status === "proposed" ? centsExact(p.proposedFeeCents) : feeStatusWords(p.status);
  };

  return (
    <PageShell label="Rent roll">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
          <Wallet className="w-6 h-6 text-primary" aria-hidden="true" />
          Rent roll
        </h1>
        <p className="text-sm text-muted-foreground mt-1 max-w-3xl">
          Aging across every lease, the ledger behind each balance, and the statutory clocks
          against you. Late fees are <strong>proposed</strong> from the state rule; charged
          only when you confirm.
        </p>
        <p className="text-xs text-muted-foreground mt-2 max-w-3xl">
          RangeMeridian does not collect rent or hold a tenant deposit — you receive money on your
          own rails and record it here. Nothing here moves funds.
        </p>
      </div>

      {aging.isLoading ? (
        <div className="space-y-3 mb-6">
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
            {Array.from({ length: 5 }).map((_, i) => (
              <Skeleton key={i} className="h-20" />
            ))}
          </div>
          <Skeleton className="h-40" />
        </div>
      ) : aging.isError ? (
        <QueryErrorState
          error={aging.error instanceof Error ? aging.error : null}
          onRetry={() => aging.refetch()}
          isRetrying={aging.isRefetching}
          compact
          title="Couldn't load aging buckets"
          description="We hit a snag loading your rent aging data. Your data is safe — try again."
          testId="rent-roll-query-error"
          className="mb-6"
        />
      ) : aging.data ? (
        <>
          <div className="grid grid-cols-2 md:grid-cols-5 gap-3 mb-6">
            {(["current", "d1_30", "d31_60", "d61_90", "d90_plus"] as const).map((k) => {
              const tot = aging.data!.totalsByBucket[k] ?? { count: 0, totalCents: 0 };
              const labels: Record<string, string> = {
                current: "Current",
                d1_30: "1-30 days",
                d31_60: "31-60 days",
                d61_90: "61-90 days",
                d90_plus: "90+ days",
              };
              const tones: Record<string, string> = {
                current: "",
                d1_30: "text-acr-warning",
                d31_60: "text-acr-warning",
                d61_90: "text-acr-neg",
                d90_plus: "text-acr-neg",
              };
              return (
                <Card key={k} className="p-3">
                  <div className="text-xs text-muted-foreground">{labels[k]}</div>
                  <div className={`text-xl font-semibold tabular-nums ${tones[k]}`}>
                    {centsExact(tot.totalCents)}
                  </div>
                  <div className="text-xs text-muted-foreground">{tot.count} charges</div>
                </Card>
              );
            })}
          </div>

          <Card className="mb-6">
            <CardHeader>
              <CardTitle className="text-base flex items-center gap-2">
                <AlertTriangle className="w-4 h-4 text-acr-warning" aria-hidden="true" /> Open balances
              </CardTitle>
              <CardDescription>
                Sorted by due date, oldest first. Open a ledger to see how payments were applied.
                {!isCommercial &&
                  " The proposed fee is what the state rule allows today, net of any late fee already charged — nothing charged until you confirm."}
              </CardDescription>
            </CardHeader>
            <CardContent className="p-0">
              {!isCommercial && proposals.isError && (
                <div className="p-4">
                  <QueryErrorState
                    error={proposals.error instanceof Error ? proposals.error : null}
                    onRetry={() => proposals.refetch()}
                    isRetrying={proposals.isRefetching}
                    compact
                    title="Couldn't load the late-fee proposals"
                    description="No fee is shown rather than a guessed one. Nothing was charged."
                    testId="late-fee-proposals-query-error"
                  />
                </div>
              )}
              {charges.length === 0 ? (
                <div className="p-4">
                  {/* This said "Every recorded charge is paid in full" in a
                      celebratory tone — rendered over an EMPTY ledger, since
                      nothing posts rent charges on its own. /api/rent/aging
                      returns only charges with an open balance, so this page
                      cannot tell "all paid" from "nothing posted"; it says
                      only what it knows. */}
                  <EmptyState
                    icon={Wallet}
                    headline={RENT_ROLL_EMPTY_COPY.headline}
                    subtitle={RENT_ROLL_EMPTY_COPY.subtitle}
                    tone="default"
                    framed
                    cta={{
                      label: leases.length > 0 ? "Open a lease ledger" : "Set up a lease",
                      onClick:
                        leases.length > 0
                          ? () => setSelectedLeaseId(leases[0].id)
                          : () => {
                              window.location.assign("/leases");
                            },
                      "data-testid": "rent-roll-empty-cta",
                    }}
                    testId="rent-roll-empty"
                  />
                </div>
              ) : (
                <>
                  {/* Mobile: stacked charge cards — the aging table
                      side-scrolls at phone widths. md+ renders the table below. */}
                  <motion.ul
                    variants={staggerContainer}
                    initial="hidden"
                    animate="visible"
                    className="md:hidden divide-y divide-border/40"
                    data-testid="list-rent-aging-mobile"
                  >
                    {charges.map((c) => (
                      <motion.li
                        key={c.id}
                        variants={staggerItem}
                        className="px-4 py-3"
                        data-testid={`card-rent-charge-${c.id}`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0">
                            <div className="text-sm">{c.lease_label ?? LEASE_NAME_MISSING}</div>
                            <div className="text-xs text-muted-foreground mt-0.5">
                              {String(c.charged_for_month).slice(0, 10)} · due{" "}
                              {String(c.due_date).slice(0, 10)}
                            </div>
                          </div>
                          <div className="text-right shrink-0">
                            <div className="font-semibold tabular-nums">
                              {centsExact(c.balance_cents)}
                            </div>
                            {c.late_fee_cents > 0 && (
                              <div className="text-xs text-muted-foreground tabular-nums">
                                +{centsExact(c.late_fee_cents)} late fee
                              </div>
                            )}
                            {!isCommercial && (
                              <div className="text-xs text-muted-foreground tabular-nums">
                                proposed fee: {proposedFee(c.id)}
                              </div>
                            )}
                          </div>
                        </div>
                        <div className="flex items-center justify-between gap-3 mt-2">
                          <Badge variant={postureTone(c.legal_posture)} className="text-xs">
                            {c.legal_posture.replace(/_/g, " ")}
                          </Badge>
                          <span
                            className={`text-xs tabular-nums ${
                              c.days_overdue > 0 ? "text-acr-warning" : "text-muted-foreground"
                            }`}
                          >
                            {c.days_overdue > 0 ? `${c.days_overdue} days late` : "current"}
                          </span>
                        </div>
                        <div className="flex gap-2 mt-2">
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 text-xs"
                            onClick={() => setSelectedLeaseId(c.lease_id)}
                          >
                            Open ledger
                          </Button>
                          {!isCommercial && (
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 text-xs"
                              onClick={() => setFeeChargeId(c.id)}
                            >
                              Late fee…
                            </Button>
                          )}
                        </div>
                      </motion.li>
                    ))}
                  </motion.ul>

                  {/* Desktop: full table. Hidden on mobile. */}
                  <div className="hidden md:block overflow-x-auto">
                    <table className="w-full text-sm">
                      <thead>
                        <tr className="text-xs text-muted-foreground border-b border-border bg-muted/30">
                          <th className="px-3 py-2 text-left font-medium">Lease</th>
                          <th className="px-3 py-2 text-left font-medium">Month</th>
                          <th className="px-3 py-2 text-left font-medium">Due</th>
                          <th className="px-3 py-2 text-right font-medium">Days late</th>
                          <th className="px-3 py-2 text-right font-medium">Balance</th>
                          <th className="px-3 py-2 text-right font-medium">Late fee</th>
                          {!isCommercial && (
                            <th className="px-3 py-2 text-right font-medium">Proposed fee</th>
                          )}
                          <th className="px-3 py-2 text-left font-medium">Posture</th>
                          <th className="px-3 py-2 text-right font-medium">Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {charges.map((c) => (
                          <tr key={c.id} className="border-b border-border/40">
                            <td className="px-3 py-2">{c.lease_label ?? LEASE_NAME_MISSING}</td>
                            <td className="px-3 py-2">{String(c.charged_for_month).slice(0, 10)}</td>
                            <td className="px-3 py-2">{String(c.due_date).slice(0, 10)}</td>
                            <td
                              className={`px-3 py-2 text-right tabular-nums ${
                                c.days_overdue > 0 ? "text-acr-warning" : ""
                              }`}
                            >
                              {c.days_overdue}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums">
                              {centsExact(c.balance_cents)}
                            </td>
                            <td className="px-3 py-2 text-right tabular-nums text-muted-foreground">
                              {c.late_fee_cents > 0 ? centsExact(c.late_fee_cents) : "—"}
                            </td>
                            {!isCommercial && (
                              <td
                                className="px-3 py-2 text-right tabular-nums"
                                data-testid={`proposed-fee-${c.id}`}
                              >
                                {proposedFee(c.id)}
                              </td>
                            )}
                            <td className="px-3 py-2">
                              <Badge variant={postureTone(c.legal_posture)} className="text-xs">
                                {c.legal_posture.replace(/_/g, " ")}
                              </Badge>
                            </td>
                            <td className="px-3 py-2 text-right whitespace-nowrap">
                              <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 text-xs"
                                onClick={() => setSelectedLeaseId(c.lease_id)}
                                data-testid={`button-open-ledger-${c.id}`}
                              >
                                Open ledger
                              </Button>
                              {!isCommercial && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  className="h-7 text-xs"
                                  onClick={() => setFeeChargeId(c.id)}
                                  data-testid={`button-propose-fee-${c.id}`}
                                >
                                  Late fee…
                                </Button>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </>
              )}
            </CardContent>
          </Card>
        </>
      ) : null}

      {/* Rent due — the leases' own schedules, posted only when you post them. */}
      <RentDueSection onLeaseAction={setChosenLease} />

      {/* Lease ledger — allocation, explained, and the record-payment path. */}
      <LeaseLedgerSection
        leases={leases}
        leasesQuery={leasesQuery}
        selectedLeaseId={selectedLeaseId}
        onSelectLease={setSelectedLeaseId}
        onLeaseAction={setChosenLease}
      />

      {/* Security-deposit statutory clock. */}
      <DepositClockSection leases={leases} leasesQuery={leasesQuery} />

      {/* Late-fee rule reference — residential ONLY. Commercial late fees are
          contractual (set by the lease), not statutory, so the residential
          statute table is replaced with an honest note rather than shown as if
          it bound a commercial lease. */}
      {isCommercial ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base flex items-center gap-2">
              <FileText className="w-4 h-4" aria-hidden="true" /> Late fees
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-sm text-muted-foreground max-w-3xl" data-testid="commercial-late-fee-note">
              Commercial late fees are set by the lease, not by state statute — residential
              statutory rules do not apply to a commercial tenancy, so RangeMeridian will not propose one
              from a statute here. Recording a lease late fee here is not available yet; charge
              your lease's figure on your own books.
            </p>
          </CardContent>
        </Card>
      ) : (
      <Card>
        <CardHeader>
          <CardTitle className="text-base flex items-center gap-2">
            <FileText className="w-4 h-4" aria-hidden="true" /> State late-fee rules
          </CardTitle>
          <CardDescription>
            The rules RangeMeridian proposes fees from. Preliminary — not attorney-reviewed. Confirm the cap
            and grace period with counsel for the jurisdiction before charging a tenant.
          </CardDescription>
        </CardHeader>
        <CardContent className="p-0">
          {rules.isLoading ? (
            <Skeleton className="h-20 m-4" />
          ) : rules.isError ? (
            <div className="p-4">
              <QueryErrorState
                error={rules.error instanceof Error ? rules.error : null}
                onRetry={() => rules.refetch()}
                isRetrying={rules.isRefetching}
                compact
                title="Couldn't load the late-fee rules"
                description="Without the rule table RangeMeridian proposes no fee — it will not guess a cap."
                testId="late-fee-rules-query-error"
              />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-xs text-muted-foreground border-b border-border bg-muted/30">
                    <th className="px-3 py-2 text-left font-medium">State</th>
                    <th className="px-3 py-2 text-right font-medium">Cap (small)</th>
                    <th className="px-3 py-2 text-right font-medium">Cap (4+ unit)</th>
                    <th className="px-3 py-2 text-right font-medium">Flat cap</th>
                    <th className="px-3 py-2 text-right font-medium">Grace</th>
                    <th className="px-3 py-2 text-left font-medium">Citation</th>
                  </tr>
                </thead>
                <tbody>
                  {(rules.data?.rules ?? []).map((r) => (
                    <tr key={r.state} className="border-b border-border/40">
                      <td className="px-3 py-2 font-medium">{r.state}</td>
                      <td className="px-3 py-2 text-right">
                        {r.capPctSmallProperty
                          ? `${(parseFloat(r.capPctSmallProperty) * 100).toFixed(0)}%`
                          : "Not encoded"}
                      </td>
                      <td className="px-3 py-2 text-right">
                        {r.capPctLargeProperty
                          ? `${(parseFloat(r.capPctLargeProperty) * 100).toFixed(0)}%`
                          : "Not encoded"}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">
                        {r.capFlatCents === null ? "—" : centsExact(r.capFlatCents)}
                      </td>
                      <td className="px-3 py-2 text-right tabular-nums">{r.graceDays}d</td>
                      <td className="px-3 py-2 text-xs text-muted-foreground">{r.citation ?? "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
      )}

      {/* Residential-only. Never mounted for a commercial org: its late-fee
          actions are hidden and feeChargeId can never be set there. */}
      {!isCommercial && feeCharge && (
        <LateFeeProposalDialog
          open={feeChargeId !== null}
          onOpenChange={(v) => setFeeChargeId(v ? feeChargeId : null)}
          charge={feeCharge}
        />
      )}

      {/* Above the lists, so its result stays after the lease leaves them. */}
      {chosenLease && (
        <LeaseActionDialog
          key={`${chosenLease.action}-${chosenLease.lease.id}`}
          action={chosenLease.action}
          lease={chosenLease.lease}
          name={chosenLease.name}
          isCommercial={isCommercial}
          onClose={() => setChosenLease(null)}
        />
      )}
    </PageShell>
  );
}

// ---------------------------------------------------------------------------
// Rent due — the lease schedule, posted only when the operator posts it
// ---------------------------------------------------------------------------

/**
 * Only a rent-roll import ever put rent on the ledger, so a lease set up by
 * hand had no charges and aging, late fees and the ledger all read nothing
 * owed. `GET /api/rent-charges/scheduled-preview` is what each lease's own
 * schedule WOULD post; `POST /api/rent-charges/generate-scheduled` posts one
 * lease's months at the preview's own horizon. Idempotent server-side, so a
 * retry posts only what is still missing.
 *
 * One lease per click, on purpose: the operator reads a lease's months before
 * they land on its ledger. Ledger only — posting records what a tenant owes;
 * it bills, charges and collects nothing.
 */
function RentDueSection({ onLeaseAction }: { onLeaseAction: (chosen: ChosenLease) => void }) {
  const { toast } = useToast();
  const canPostPart = useCanCorrectLedger();
  const preview = useQuery<ScheduledPreviewResponse>({
    queryKey: ["/api/rent-charges/scheduled-preview"],
    queryFn: async () => {
      const res = await fetch("/api/rent-charges/scheduled-preview", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });
  const post = useMutation({
    mutationFn: ({ leaseId, fromMonth }: { leaseId: string; fromMonth?: string }) =>
      apiPost<{ inserted: number; insertedTotalCents: number }>(
        "/api/rent-charges/generate-scheduled",
        { leaseId, throughDate: preview.data?.throughDate, fromMonth },
      ),
    onSuccess: (r, { leaseId }) => {
      setFromByLease((prev) => ({ ...prev, [leaseId]: "" }));
      for (const key of RENT_LEDGER_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
      toast({
        title: `Posted ${r.inserted} rent charge${r.inserted === 1 ? "" : "s"} (${centsExact(r.insertedTotalCents)}) to the ledger`,
      });
    },
    onError: (err: Error) => {
      for (const key of RENT_LEDGER_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
      toast({
        title: "Couldn't post the charges",
        description: `${err.message} Nothing is posted twice — trying again posts only what is missing.`,
        variant: "destructive",
      });
    },
  });
  // The first month to post, when the operator picks one. Blank: the plan's own.
  const [fromByLease, setFromByLease] = useState<Record<string, string>>({});
  const rows = preview.data?.leases ?? [];
  const pastEnd = preview.data?.pastEnd ?? [];
  const sold = preview.data?.soldProperty ?? [];

  return (
    <Card className="mb-6" data-testid="card-rent-due">
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <Wallet className="w-4 h-4 text-primary" aria-hidden="true" /> Rent due
        </CardTitle>
        <CardDescription>
          Months each active lease's own schedule says are due
          {preview.data ? ` through ${preview.data.throughDate}` : ""} that are not on its ledger
          yet. Posting records what the tenant owes — RangeMeridian does not bill, charge or collect it.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {preview.isLoading ? (
          <Skeleton className="h-20" />
        ) : preview.isError ? (
          <QueryErrorState
            error={preview.error instanceof Error ? preview.error : null}
            onRetry={() => preview.refetch()}
            isRetrying={preview.isRefetching}
            compact
            title="Couldn't load the rent due"
            description="Nothing was posted. Try again."
            testId="rent-due-query-error"
          />
        ) : rows.length === 0 && pastEnd.length === 0 && sold.length === 0 ? (
          <EmptyState
            icon={Wallet}
            headline="No rent to post"
            subtitle="No active lease has a month due that is missing from its ledger."
            framed
            cta={{ label: "View leases", href: "/leases", "data-testid": "rent-due-empty-cta" }}
            testId="rent-due-empty"
          />
        ) : (
          <div className="space-y-3">
            {pastEnd.map((p) => {
              const name = p.label ?? LEASE_NAME_MISSING;
              return (
                <LeasePastEndNotice
                  key={p.leaseId}
                  testId={`rent-due-past-end-${p.leaseId}`}
                  name={name}
                  showName
                  pastEnd={p}
                  onAction={(action) =>
                    onLeaseAction({ action, name, lease: { id: p.leaseId, status: "active", endDate: p.endDate } })}
                />
              );
            })}
            {sold.map((s) => {
              const name = s.label ?? LEASE_NAME_MISSING;
              return (
                <LeaseSoldNotice
                  key={s.leaseId}
                  testId={`rent-due-sold-${s.leaseId}`}
                  name={name}
                  showName
                  sold={s}
                  onEnd={() => onLeaseAction({ action: "end", name, lease: { id: s.leaseId, status: "active", endDate: s.endDate } })}
                />
              );
            })}
            {rows.length > 0 && (<>
            <ul className="space-y-2" data-testid="list-rent-due">
              {rows.map((l) => {
                const earlier = l.earlier ?? [];
                const months = [...earlier, ...l.create];
                const from = fromByLease[l.leaseId] || undefined;
                const chosen = from ? months.filter((m) => m.chargedForMonth >= from) : l.create;
                const n = chosen.length;
                return (
                  <li
                    key={l.leaseId}
                    className="rounded-md border border-border p-3 flex flex-wrap items-center justify-between gap-3"
                    data-testid={`rent-due-${l.leaseId}`}
                  >
                    <div className="text-xs space-y-0.5">
                      <div className="text-sm">{l.label ?? LEASE_NAME_MISSING}</div>
                      {n > 0 && (
                        <div className="text-muted-foreground">
                          {n} month{n === 1 ? "" : "s"} · {chosen[0].chargedForMonth.slice(0, 7)}
                          {n > 1 ? ` → ${chosen[n - 1].chargedForMonth.slice(0, 7)}` : ""} ·{" "}
                          <span className="font-mono">
                            {centsExact(from ? chosen.reduce((s, m) => s + m.amountCents, 0) : l.totalToPostCents)}
                          </span>
                        </div>
                      )}
                      {earlier.length > 0 && (
                        <div className="text-muted-foreground" data-testid={`rent-due-earlier-${l.leaseId}`}>
                          {earlier.length} earlier month{earlier.length === 1 ? "" : "s"} ({earlier[0].chargedForMonth.slice(0, 7)}
                          {earlier.length > 1 ? ` → ${earlier[earlier.length - 1].chargedForMonth.slice(0, 7)}` : ""}), from before
                          this lease's ledger begins, {earlier.length === 1 ? "is" : "are"} not posted. Post from a month below only
                          if the tenant still owes it.
                        </div>
                      )}
                      {months.length > 1 && (
                        <div className="flex items-center gap-2 pt-1">
                          <Label htmlFor={`rent-due-from-${l.leaseId}`} className="text-xs">Post from</Label>
                          <select
                            id={`rent-due-from-${l.leaseId}`}
                            value={from ?? l.create[0]?.chargedForMonth ?? ""}
                            onChange={(e) => {
                              const value = e.target.value;
                              setFromByLease((prev) => ({ ...prev, [l.leaseId]: value }));
                            }}
                            className="h-8 rounded-md border border-input bg-background px-2 text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            {l.create.length === 0 && <option value="">Choose a month</option>}
                            {months.map((m) => (
                              <option key={m.chargedForMonth} value={m.chargedForMonth}>{m.chargedForMonth.slice(0, 7)}</option>
                            ))}
                          </select>
                        </div>
                      )}
                      {l.skipped.map((s) => (
                        <div key={s.chargedForMonth} className="space-y-1 pt-1" data-testid={`rent-due-part-${l.leaseId}-${s.chargedForMonth.slice(0, 7)}`}>
                          <p className="text-acr-warning">
                            {s.chargedForMonth.slice(0, 7)} is a part month, so it is not posted by itself. Post the amount you and the
                            tenant agreed.
                          </p>
                          {s.part && (
                            <PostPartMonth
                              leaseId={l.leaseId} part={s.part} allowed={canPostPart}
                              testId={`button-rent-due-part-${l.leaseId}-${s.chargedForMonth.slice(0, 7)}`}
                            />
                          )}
                        </div>
                      ))}
                    </div>
                    {n > 0 && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => post.mutate({ leaseId: l.leaseId, fromMonth: from })}
                        disabled={post.isPending}
                        data-testid={`button-post-rent-${l.leaseId}`}
                      >
                        Post {n} charge{n === 1 ? "" : "s"}
                      </Button>
                    )}
                  </li>
                );
              })}
            </ul>
            <p className="text-xs text-muted-foreground">
              Months start at the lease's start date, or the first month already on its ledger —
              for an imported rent roll, the month you imported it. Each day RangeMeridian posts rent that
              has come due, but no month from before you added the lease. A month already paid for
              shows as owed until you record the payment.
            </p>
            </>)}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Lease ledger — the allocation surface
// ---------------------------------------------------------------------------

/** The lease list's own state: a failed read must not look like "no leases". */
type LeasesRead = { isLoading: boolean; isError: boolean; error: unknown; refetch: () => unknown; isRefetching: boolean };

function LeaseLedgerSection({
  leases,
  leasesQuery,
  selectedLeaseId,
  onSelectLease,
  onLeaseAction,
}: {
  leases: Lease[];
  leasesQuery: LeasesRead;
  selectedLeaseId: string | null;
  onSelectLease: (id: string | null) => void;
  onLeaseAction: (chosen: ChosenLease) => void;
}) {
  const selected = leases.find((l) => l.id === selectedLeaseId) ?? null;
  const canCorrect = useCanCorrectLedger();
  const ledger = useQuery<LedgerResponse>({
    queryKey: ["/api/leases", selectedLeaseId, "ledger"],
    enabled: selectedLeaseId !== null,
    queryFn: async () => {
      const res = await fetch(`/api/leases/${selectedLeaseId}/ledger`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <ScrollText className="w-4 h-4 text-primary" aria-hidden="true" /> Lease ledger
        </CardTitle>
        <CardDescription>
          Charges, payments, and exactly how each payment was applied — oldest charge first, rent
          before late fees.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-1 max-w-xl">
          <Label htmlFor="ledger-lease" className="text-xs">
            Lease
          </Label>
          {leasesQuery.isError ? (
            <QueryErrorFor q={leasesQuery} what="your leases" />
          ) : leasesQuery.isLoading ? (
            <Skeleton className="h-9" />
          ) : (
            <Select
              value={selectedLeaseId ?? "none"}
              onValueChange={(v) => onSelectLease(v === "none" ? null : v)}
            >
              <SelectTrigger id="ledger-lease" className="h-9" data-testid="select-ledger-lease">
                <SelectValue placeholder="Choose a lease" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="none">No lease selected</SelectItem>
                {leases.map((l) => (
                  <SelectItem key={l.id} value={l.id}>
                    {l.label ?? LEASE_NAME_MISSING} · {centsExact(l.currentRentCents)}/mo ·{" "}
                    {l.status.replace(/_/g, " ")} · from {l.startDate}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        </div>

        {selected?.pastEnd && (
          <LeasePastEndNotice
            testId={`ledger-past-end-${selected.id}`}
            name={selected.label ?? LEASE_NAME_MISSING}
            pastEnd={selected.pastEnd}
            onAction={(action) => onLeaseAction({ action, name: selected.label ?? LEASE_NAME_MISSING, lease: selected })}
          />
        )}

        {selected?.soldProperty && (
          <LeaseSoldNotice
            testId={`ledger-sold-${selected.id}`}
            name={selected.label ?? LEASE_NAME_MISSING}
            sold={selected.soldProperty}
            onEnd={() => onLeaseAction({ action: "end", name: selected.label ?? LEASE_NAME_MISSING, lease: selected })}
          />
        )}

        {selected?.deposit?.securityMissing && selected.status !== "renewed" && canCorrect && (
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm" data-testid="ledger-no-deposit">
            <p className="text-muted-foreground">No security deposit is recorded on this lease.</p>
            <AddDepositButton
              leaseId={selected.id}
              name={selected.label ?? LEASE_NAME_MISSING}
              over={selected.status === "ended" || selected.status === "terminated"}
            />
          </div>
        )}

        {(selected?.deposit?.securityCents ?? 0) > 0 && selected?.deposit && selected.status !== "renewed" && canCorrect && (
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm" data-testid="ledger-deposit">
            <p className="text-muted-foreground">Security deposit on record: {centsExact(selected.deposit.securityCents)}.</p>
            <CorrectDepositAmount
              leaseId={selected.id}
              name={selected.label ?? LEASE_NAME_MISSING}
              securityCents={selected.deposit.securityCents ?? 0}
              deposit={selected.deposit}
            />
          </div>
        )}

        {selectedLeaseId === null ? (
          <p className="text-sm text-muted-foreground">
            Pick a lease to see its ledger and record a payment.
          </p>
        ) : ledger.isLoading ? (
          <div className="space-y-2">
            <Skeleton className="h-24" />
            <Skeleton className="h-32" />
          </div>
        ) : ledger.isError ? (
          <QueryErrorState
            error={ledger.error instanceof Error ? ledger.error : null}
            onRetry={() => ledger.refetch()}
            isRetrying={ledger.isRefetching}
            compact
            title="Couldn't load this ledger"
            description="Nothing has changed on the ledger — try again."
            testId="ledger-query-error"
          />
        ) : ledger.data ? (
          // One form per lease: an amount typed for one must not be recorded on the next.
          <LedgerBody key={ledger.data.lease.id} ledger={ledger.data} />
        ) : null}
      </CardContent>
    </Card>
  );
}

/**
 * Owners and admins may correct the ledger: void a payment or a charge, waive a
 * fee, add a deposit. If the role could not be read, offer the action anyway:
 * the server checks the role every time and refuses a member, so a failed read
 * never hides a control from someone entitled to it.
 */
function useCanCorrectLedger(): boolean {
  const { data: me, isError: roleUnknown } = useUserPermissions();
  return roleUnknown || me?.role === "owner" || me?.role === "admin";
}

/** "of a $2,400.00 payment", when only part of the payment is on this line. */
function ofPayment(partCents: number | null | undefined, wholeCents: number): string {
  if (partCents == null || Math.abs(partCents) >= Math.abs(wholeCents)) return "";
  return `of a ${centsExact(Math.abs(wholeCents))} payment `;
}

function LedgerBody({ ledger }: { ledger: LedgerResponse }) {
  const charges = ledger.charges;
  const openCharges = charges.filter((c) => c.balanceCents > 0);
  const canVoid = useCanCorrectLedger();
  const partMonths = ledger.partMonths?.open ?? [];
  // A payment spread over several months is listed once per month; offer its
  // Void action on the first line only.
  const voidOffered = new Set<string>();

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Charged</div>
          <div className="tabular-nums">{centsExact(ledger.totals.totalDueCents)}</div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Received</div>
          <div className="tabular-nums">{centsExact(ledger.totals.totalPaidCents)}</div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Outstanding</div>
          <div className="tabular-nums font-semibold">
            {centsExact(ledger.totals.totalBalanceCents)}
          </div>
        </Card>
        <Card className="p-3">
          <div className="text-xs text-muted-foreground">Late fees charged</div>
          <div className="tabular-nums">{centsExact(ledger.totals.totalLateFeesCents)}</div>
        </Card>
      </div>

      <UnchargedPartMonths leaseId={ledger.lease.id} parts={partMonths} allowed={canVoid} />

      {/* Per-charge detail: the rent/fee split is DERIVED from paidCents under
          the same rent-first rule the allocator uses, so the two can never
          disagree about what a balance is made of. */}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-xs text-muted-foreground border-b border-border bg-muted/30">
              <th className="px-3 py-2 text-left font-medium">Month</th>
              <th className="px-3 py-2 text-left font-medium">Due</th>
              <th className="px-3 py-2 text-right font-medium">Rent</th>
              <th className="px-3 py-2 text-right font-medium">Late fees</th>
              <th className="px-3 py-2 text-right font-medium">Received</th>
              <th className="px-3 py-2 text-right font-medium">Rent left</th>
              <th className="px-3 py-2 text-right font-medium">Fees left</th>
              <th className="px-3 py-2 text-right font-medium">Balance</th>
              <th className="px-3 py-2 text-left font-medium">Legal posture</th>
            </tr>
          </thead>
          <tbody>
            {charges.map((c) => {
              const split = splitChargeOutstanding(toAllocationCharge(c));
              return (
                <tr
                  key={c.id}
                  className="border-b border-border/40"
                  data-testid={`ledger-charge-${c.id}`}
                >
                  <td className="px-3 py-2">
                    {String(c.chargedForMonth).slice(0, 7)}
                    <ChargeCorrectionNote charge={c} />
                    {ledger.partMonths?.nowWholeChargeIds.includes(c.id) && (
                      <p className="text-xs text-acr-warning" data-testid={`part-month-now-whole-${c.id}`}>
                        Posted as a part month, but the lease now covers all of it. To charge the whole month, void this charge, then use
                        Charge again.
                      </p>
                    )}
                    {canVoid && <ChargeCorrectionActions charge={c} />}
                  </td>
                  <td className="px-3 py-2">{String(c.dueDate).slice(0, 10)}</td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {centsExact(c.amountCents)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {c.lateFeeCents > 0 ? centsExact(c.lateFeeCents) : "—"}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {centsExact(c.paidCents)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {centsExact(split.rentOutstandingCents)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums">
                    {centsExact(split.lateFeeOutstandingCents)}
                  </td>
                  <td className="px-3 py-2 text-right tabular-nums font-semibold">
                    {centsExact(c.balanceCents)}
                  </td>
                  <td className="px-3 py-2">
                    {c.voidedAt ? "—" : <PostureSelect charge={c} />}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        Legal posture records what you did: RangeMeridian serves no notice, files nothing. Under a
        notice to vacate, confirm before recording a partial payment.
      </p>

      {/* Recorded payments, per charge — the persisted allocation lines. */}
      <div>
        <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-2">
          Payments received
        </h3>
        {charges.every((c) => c.payments.length === 0) && ledger.unappliedPayments.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No payments recorded on this lease yet.
          </p>
        ) : (
          <motion.ul
            variants={staggerContainer}
            initial="hidden"
            animate="visible"
            className="space-y-1.5"
            data-testid="list-ledger-payments"
          >
            {charges.flatMap((c) =>
              c.payments.map((p) => (
                <motion.li
                  key={p.allocation?.id ?? p.id}
                  variants={staggerItem}
                  className="text-xs flex flex-wrap items-start justify-between gap-x-3 gap-y-1 border-b border-border/40 pb-1.5"
                  data-testid={`payment-line-${p.id}`}
                >
                  <span className={p.voided ? "text-muted-foreground line-through" : "text-muted-foreground"}>
                    {String(p.receivedAt).slice(0, 10)} ·{" "}
                    <span className="text-foreground font-mono">{centsExact(p.appliedToThisChargeCents ?? p.amountCents)}</span>{" "}
                    {ofPayment(p.appliedToThisChargeCents, p.amountCents)}
                    {p.isVoidReversal ? (p.moneyWentBack ? "went back, taken off" : "void, reversed from") : "applied to"} {String(c.chargedForMonth).slice(0, 7)}
                    {p.payorType === "hap" ? " (housing authority)" : ""}
                    {p.isPartial ? " · partial" : ""}
                    {!p.voided && !p.isVoidReversal && (p.allocation?.releasedCents ?? 0) > 0
                      ? ` · ${centsExact(p.allocation?.releasedCents)} of it freed when ${c.voidedAt || c.voidedAmountCents != null ? "this charge was voided" : "the late fee was waived"}`
                      : ""}
                  </span>
                  {p.voided ? (
                    <Badge variant="outline" className="shrink-0 text-muted-foreground" data-testid={`badge-payment-voided-${p.id}`}>
                      {p.moneyWentBack ? "Money returned" : "Voided"}
                    </Badge>
                  ) : null}
                  {p.isVoidReversal && p.notes ? (
                    <span className="text-muted-foreground shrink-0 max-w-[40%] truncate" title={p.notes}>
                      {p.notes}
                    </span>
                  ) : null}
                  <span className="text-muted-foreground shrink-0">
                    {String(c.chargedForMonth).slice(0, 7)} balance now{" "}
                    <span className="font-mono">{centsExact(c.balanceCents)}</span>
                  </span>
                  {canVoid && !p.voided && !p.isVoidReversal && !voidOffered.has(p.id) && voidOffered.add(p.id) ? (
                    <VoidPaymentButton paymentId={p.id} amountCents={p.amountCents} receivedAt={String(p.receivedAt).slice(0, 10)} byCard={!!p.stripePaymentIntentId} />
                  ) : null}
                </motion.li>
              )),
            )}
            {ledger.unappliedPayments.map((p) => (
              <motion.li
                key={p.id}
                variants={staggerItem}
                className="text-xs text-acr-warning flex flex-wrap items-start justify-between gap-x-3 gap-y-1 border-b border-border/40 pb-1.5"
                data-testid={`payment-unapplied-${p.id}`}
              >
                <span>
                  {String(p.receivedAt).slice(0, 10)} ·{" "}
                  <span className="font-mono">{centsExact(p.unappliedCents || p.amountCents)}</span>{" "}
                  {ofPayment(p.unappliedCents || null, p.amountCents)}
                  received with no open charge to apply it to — held as an unapplied credit.
                </span>
                {canVoid && !voidOffered.has(p.id) && voidOffered.add(p.id) ? (
                  <VoidPaymentButton paymentId={p.id} amountCents={p.amountCents} receivedAt={String(p.receivedAt).slice(0, 10)} byCard={!!p.stripePaymentIntentId} />
                ) : null}
              </motion.li>
            ))}
          </motion.ul>
        )}
      </div>

      <Separator />

      <RecordPaymentForm
        leaseId={ledger.lease.id}
        openCharges={openCharges}
        monthlyRentCents={ledger.lease.currentRentCents}
        partMonths={partMonths}
        canPostPart={canVoid}
      />

      <CollectRentSection
        leaseId={ledger.lease.id}
        balanceCents={openCharges.reduce((sum, c) => sum + c.balanceCents, 0)}
        share={ledger.tenantShare ?? null}
      />
    </div>
  );
}

/**
 * Void a mis-recorded payment (risk-money audit M9). The server keeps the
 * payment and writes a reversal beside it, reopening what it had cleared; the
 * reason is required and kept on the ledger.
 */
function VoidPaymentButton({ paymentId, amountCents, receivedAt, byCard = false }: { paymentId: string; amountCents: number; receivedAt: string; byCard?: boolean }) {
  const { toast } = useToast();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const voidPayment = useMutation({
    mutationFn: () => apiPost<{ note: string }>(`/api/rent-payments/${paymentId}/void`, { reason }),
    onSuccess: (res) => {
      for (const key of RENT_LEDGER_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
      setOpen(false);
      setReason("");
      toast({ title: byCard ? "Rent record updated" : "Payment voided", description: res.note });
    },
    onError: (err: any) => {
      toast({ title: "Couldn't void the payment", description: err?.message || "Try again — the ledger is unchanged.", variant: "destructive" });
    },
  });
  const inputId = `void-reason-${paymentId}`;
  return (
    <>
      <Button
        variant="ghost"
        size="sm"
        className="h-6 px-2 text-xs shrink-0"
        onClick={() => setOpen(true)}
        data-testid={`button-void-payment-${paymentId}`}
      >
        Void
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Void the {centsExact(amountCents)} payment of {receivedAt}?</DialogTitle>
            <DialogDescription>
              {byCard
                ? "This payment came in by card, so the money really moved. We ask Stripe first and take off only what went back to the tenant: a refund you made there, or a dispute you lost. If nothing went back, refund it in Stripe and the ledger follows."
                : "Use this for a payment recorded by mistake. It stays on the ledger, marked void, with a reversal beside it, and every month it paid is open again."}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor={inputId}>Why is it being voided?</Label>
            <Input
              id={inputId}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder={byCard ? "e.g. refunded after a double payment" : "e.g. typed $14,000 instead of $1,400"}
              data-testid={`input-void-reason-${paymentId}`}
            />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setOpen(false)}>
              {Verbs.CANCEL}
            </Button>
            <Button
              variant="destructive"
              disabled={reason.trim().length < 3 || voidPayment.isPending}
              onClick={() => voidPayment.mutate()}
              data-testid={`button-confirm-void-${paymentId}`}
            >
              Void payment
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A proposal's status as a person reads it. */
function feeStatusWords(status: LateFeeProposal["status"]): string {
  if (status === "tenant_share_paid") return "none, the tenant's share is paid";
  if (status === "tenant_share_unknown") return "none, the tenant's share isn't recorded";
  return status.replace(/_/g, " ");
}

/** Who the balance belongs to, on a lease a housing authority pays part of. */
function whoOwes(balanceCents: number, share: NonNullable<LedgerResponse["tenantShare"]>): string {
  const authority =
    share.housingAuthorityCents <= 0
      ? share.unassignedCents > 0 ? "" : " None of it is the housing authority's."
      : share.housingAuthorityCents >= balanceCents
        ? " All of it is the housing authority's, and the tenant's own share is paid."
        : ` ${centsExact(share.housingAuthorityCents)} of it is the housing authority's.`;
  const tenant = share.tenantCents > 0 ? ` ${centsExact(share.tenantCents)} is the tenant's own share.` : "";
  const unknown = share.unassignedCents > 0 ? ` For ${centsExact(share.unassignedCents)}, whose share it is isn't recorded.` : "";
  return `${centsExact(balanceCents)} is owed.${authority}${tenant}${unknown} Payments count as the tenant's unless they were recorded as from the housing authority.`;
}

/**
 * P3-3 — collect rent by card through the landlord's OWN Stripe account.
 *
 * Creates a hosted Checkout for the lease's full outstanding balance, or, when
 * a housing authority pays part of the rent, for the tenant's own share of it
 * unless the landlord enters another amount
 * (POST /api/leases/:id/rent-checkout) and shows its URL for the operator to
 * share with the tenant on their own identity — RangeMeridian does not send it.
 * The charge lands on the landlord's connected account, never RangeMeridian's; an
 * org that hasn't connected Stripe gets the server's refusal verbatim.
 * When the tenant pays, the payment posts to this ledger by the same
 * allocation rule as a recorded payment (webhook or verify — one rule).
 */
function CollectRentSection({ leaseId, balanceCents, share }: { leaseId: string; balanceCents: number; share: LedgerResponse["tenantShare"] }) {
  const { toast } = useToast();
  // The balance is part of the link: once it changes, the server has turned
  // the link off or the next one replaces it, so it is no longer shown.
  const owed = `${leaseId}|${balanceCents}`;
  // What was typed over the suggested amount, for this balance only. Left
  // alone, no amount is sent and the server works out the tenant's share.
  const [typed, setTyped] = useState<{ owed: string; text: string } | null>(null);
  const edited = typed?.owed === owed ? typed.text : null;
  const asksAmount = !!share && balanceCents > 0;
  const text = edited ?? (share && share.tenantCents > 0 ? (share.tenantCents / 100).toFixed(2) : "");
  const amount = parseDollarsInput(text);
  const askCents = amount.kind === "amount" && amount.cents > 0 ? amount.cents : null;

  const collect = useMutation({
    mutationFn: async (_owed: string) => {
      return apiPost<{ url: string; amountCents: number; reused: boolean }>(`/api/leases/${leaseId}/rent-checkout`, asksAmount && edited !== null && askCents !== null ? { amountCents: askCents } : {});
    },
    onSuccess: (res) => {
      toast({ title: res.reused ? "This link is still open" : "Link created" });
    },
    onError: (err: any) => {
      toast({
        title: "Couldn't create link",
        description: err.message,
        variant: "destructive",
      });
    },
    // A refusal can mean a payment was found and recorded on the way.
    onSettled: () => {
      for (const key of RENT_LEDGER_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
    },
  });
  const link = collect.data && collect.variables === owed ? collect.data : null;

  return (
    <>
      {asksAmount && share && (
        <div className="space-y-1.5">
          <Label htmlFor="rent-link-amount">Amount to ask the tenant for</Label>
          <Input
            id="rent-link-amount"
            inputMode="decimal"
            className="max-w-[12rem]"
            value={text}
            onChange={(e) => setTyped({ owed, text: e.target.value })}
            aria-describedby="rent-link-share"
            data-testid="input-rent-link-amount"
          />
          <p id="rent-link-share" className="text-xs text-muted-foreground" data-testid="text-rent-link-share">
            {whoOwes(balanceCents, share)}
          </p>
          {askCents === null ? (
            <p className="text-xs text-acr-warning" role="status" data-testid="text-rent-link-amount-needed">
              {text.trim() === "" ? "Enter an amount to make a link." : "Enter the amount as dollars and cents, like 300 or 300.50."}
            </p>
          ) : askCents > share.tenantCents ? (
            <p className="text-xs text-acr-warning" role="status" data-testid="text-rent-link-over-share">
              That is {centsExact(askCents - share.tenantCents)} more than the tenant's recorded share.
            </p>
          ) : null}
        </div>
      )}
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          Rent by card via your Stripe. RangeMeridian never holds rent. Recording a payment turns the link off.
        </p>
        <Button
          size="sm"
          variant="outline"
          onClick={() => collect.mutate(owed)}
          disabled={collect.isPending || balanceCents <= 0 || (asksAmount && askCents === null)}
          data-testid="button-collect-rent"
        >
          {collect.isPending ? "Creating" : "Get link"}
        </Button>
      </div>
      {link && (
        <p className="mt-3 text-xs break-all" data-testid="text-rent-link">
          For {centsExact(link.amountCents)}, open for up to a day:{" "}
          <a className="underline" href={link.url} target="_blank" rel="noreferrer">
            {link.url}
          </a>
        </p>
      )}
    </>
  );
}

const POSTURES = [
  ["ok", "OK"],
  ["late", "Late"],
  ["notice_served", "Notice served"],
  ["eviction_filed", "Eviction filed"],
] as const;

/**
 * Record a charge's legal posture (`POST /api/rent-charges/:id/legal-posture`).
 * "notice served" is what arms the partial-payment guard: in several states
 * accepting partial rent after notice voids the notice, so recording one then
 * needs an explicit confirmation. Nothing else could ever set it.
 */
function PostureSelect({ charge }: { charge: LedgerCharge }) {
  const { toast } = useToast();
  const record = useMutation({
    mutationFn: (legalPosture: string) =>
      apiPost(`/api/rent-charges/${charge.id}/legal-posture`, { legalPosture }),
    onSuccess: () => {
      for (const key of RENT_LEDGER_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
    },
    onError: (err: Error) =>
      toast({ title: "Couldn't record the posture", description: err.message, variant: "destructive" }),
  });
  return (
    <Select
      value={charge.legalPosture}
      onValueChange={(v) => record.mutate(v)}
      disabled={record.isPending}
    >
      <SelectTrigger
        className="h-7 text-xs w-36"
        aria-label={`Legal posture for ${String(charge.chargedForMonth).slice(0, 7)}`}
        data-testid={`select-posture-${charge.id}`}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {POSTURES.map(([value, label]) => (
          <SelectItem key={value} value={value}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

/**
 * Record a payment the landlord ALREADY received, allocated across every open
 * charge before anything is written.
 *
 * One POST for the whole amount: `POST /api/leases/:id/payments` allocates a
 * payment across every open charge atomically, by the same rule as the
 * preview below (server/services/rental/paymentPosting.ts). This form used to
 * post one request per allocation line — written when the server credited
 * only the oldest charge — which made one payment several ledger rows and let
 * a failure half-way record half of it (quality directive 2026-09-29).
 */
function RecordPaymentForm({
  leaseId,
  openCharges,
  monthlyRentCents,
  partMonths,
  canPostPart,
}: {
  leaseId: string;
  openCharges: LedgerCharge[];
  monthlyRentCents: number;
  partMonths: LedgerPartMonth[];
  canPostPart: boolean;
}) {
  const { toast } = useToast();
  const [amount, setAmount] = useState("");
  const [receivedAt, setReceivedAt] = useState(todayForInput());
  const [method, setMethod] = useState("");
  const [payorType, setPayorType] = useState<"tenant" | "hap">("tenant");
  const [acceptPartial, setAcceptPartial] = useState(false);
  const [postedLines, setPostedLines] = useState<number | null>(null);
  // One key per payment the operator is recording, held across retries of
  // THAT payment and replaced when the payment changes or is recorded — so
  // the server records it exactly once (see useOperationKey).
  const operationKey = useOperationKey();

  const amountCents = useMemo(() => {
    const t = amount.trim();
    if (t === "") return null;
    if (!/^\d+(\.\d{0,2})?$/.test(t.replace(/[$,\s]/g, ""))) return null;
    const [whole, frac = ""] = t.replace(/[$,\s]/g, "").split(".");
    const cents = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
    return Number.isSafeInteger(cents) ? cents : null;
  }, [amount]);

  const allocation = useMemo(() => {
    if (amountCents === null || amountCents <= 0) return null;
    return allocatePayment(amountCents, openCharges.map(toAllocationCharge));
  }, [amountCents, openCharges]);

  const chargeById = useMemo(() => new Map(openCharges.map((c) => [c.id, c])), [openCharges]);

  /** Any line that leaves its charge short, on a charge under notice. */
  const partialUnderNotice = (allocation?.allocations ?? []).some(
    (a) =>
      a.balanceAfterCents > 0 && chargeById.get(a.chargeId)?.legalPosture === "notice_served",
  );

  const record = useMutation({
    mutationFn: async () => {
      if (allocation === null || amountCents === null) {
        throw new Error("Enter the amount received, in dollars and cents.");
      }
      if (partialUnderNotice && !acceptPartial) {
        throw new Error(
          "This payment leaves a charge under notice to vacate short. Confirm you accept a partial payment — in several states accepting it voids the notice.",
        );
      }
      // ONE request for the whole amount (quality directive 2026-09-29). The
      // server allocates it across every open charge atomically — the same
      // rule as the preview above. Posting one request per allocation line
      // made one payment several ledger rows, events and receipts, and a
      // failure half-way left half of it recorded.
      const paymentBody = {
        amountCents,
        receivedAt,
        method: method.trim() || undefined,
        payorType,
        acceptedDespitePartial: acceptPartial,
      };
      const result = await apiPost<{
        replayed?: boolean;
        allocation?: { lines: unknown[]; unappliedCents: number };
      }>(`/api/leases/${leaseId}/payments`, paymentBody, {
        "Idempotency-Key": operationKey.keyFor({ leaseId, ...paymentBody }),
      });
      const lines =
        (result.allocation?.lines.length ?? 0) + ((result.allocation?.unappliedCents ?? 0) > 0 ? 1 : 0);
      return { done: result.replayed ? null : lines, replayed: result.replayed === true };
    },
    onSuccess: (res) => {
      operationKey.settle();
      setPostedLines(res.done);
      setAmount("");
      setAcceptPartial(false);
      for (const key of RENT_LEDGER_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
      toast({
        title: res.replayed
          ? "This payment was already recorded"
          : `Payment recorded — applied across ${res.done} line${res.done === 1 ? "" : "s"}`,
      });
    },
    onError: (err: any) => {
      // One request: it either landed whole or not at all. Refresh anyway so
      // the ledger shows the server's truth; the key is kept, so trying again
      // cannot record it twice.
      for (const key of RENT_LEDGER_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
      toast({
        title: "Couldn't record the payment",
        description: `${err.message} Nothing was recorded twice — you can try again.`,
        variant: "destructive",
      });
    },
  });

  return (
    <div className="space-y-3">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        Record a payment you received
      </h3>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div className="space-y-1">
          <Label htmlFor="pay-amount" className="text-xs">
            Amount received ($)
          </Label>
          <Input
            id="pay-amount"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            placeholder={(monthlyRentCents / 100).toFixed(2)}
            className="h-8"
            data-testid="input-payment-amount"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="pay-date" className="text-xs">
            Received on
          </Label>
          <Input
            id="pay-date"
            type="date"
            value={receivedAt}
            onChange={(e) => setReceivedAt(e.target.value)}
            className="h-8"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="pay-method" className="text-xs">
            Method (optional)
          </Label>
          <Input
            id="pay-method"
            value={method}
            onChange={(e) => setMethod(e.target.value)}
            placeholder="check, ACH, cash"
            className="h-8"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor="pay-payor" className="text-xs">
            Paid by
          </Label>
          <Select value={payorType} onValueChange={(v) => setPayorType(v as "tenant" | "hap")}>
            <SelectTrigger id="pay-payor" className="h-8">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="tenant">Tenant</SelectItem>
              <SelectItem value="hap">Housing authority (HAP)</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      {amount.trim() !== "" && amountCents === null && (
        <p className="text-xs text-acr-neg" role="alert">
          Enter the amount as dollars and cents, e.g. 1400 or 1400.50. RangeMeridian will not round a
          payment.
        </p>
      )}

      {allocation && (
        <div
          className="rounded-md border border-border p-3 space-y-2"
          data-testid="allocation-preview"
        >
          <h4 className="text-xs font-semibold">
            How {centsExact(amountCents)} will be applied
          </h4>
          {/* Said before the money is kept as credit, or put on another month.
              One from before the lease was added is usually long paid, so it is
              raised only when some of this would be left over. */}
          {partMonths
            .filter((p) => !p.beforeTracking || allocation.unappliedCents > 0)
            .map((p) => {
              const month = p.chargedForMonth.slice(0, 7);
              return (
                <div key={month} className="space-y-1.5 text-xs" role="status" data-testid={`payment-part-month-${month}`}>
                  <p className="text-acr-warning">
                    No rent is charged yet for {month}, a part month. If this payment is for it, post the amount you agreed before you
                    record the payment. Otherwise it goes to other months' rent, now or when the next one is posted.
                  </p>
                  <PostPartMonth leaseId={leaseId} part={p} allowed={canPostPart} testId={`button-payment-part-month-${month}`} />
                </div>
              );
            })}
          {allocation.allocations.length === 0 ? (
            <p className="text-xs text-acr-warning">
              There is no open charge to apply this to. It will be recorded as an unapplied credit of{" "}
              {centsExact(allocation.unappliedCents)}.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-muted-foreground border-b border-border">
                    <th className="px-2 py-1 text-left font-medium">#</th>
                    <th className="px-2 py-1 text-left font-medium">Month</th>
                    <th className="px-2 py-1 text-right font-medium">To rent</th>
                    <th className="px-2 py-1 text-right font-medium">To late fees</th>
                    <th className="px-2 py-1 text-right font-medium">Applied</th>
                    <th className="px-2 py-1 text-right font-medium">Balance before</th>
                    <th className="px-2 py-1 text-right font-medium">Balance after</th>
                  </tr>
                </thead>
                <tbody>
                  {allocation.allocations.map((a) => (
                    <tr
                      key={a.chargeId}
                      className="border-b border-border/40"
                      data-testid={`allocation-line-${a.sequence}`}
                    >
                      <td className="px-2 py-1 tabular-nums">{a.sequence}</td>
                      <td className="px-2 py-1">{a.chargedForMonth.slice(0, 7)}</td>
                      <td className="px-2 py-1 text-right tabular-nums">
                        {centsExact(a.appliedToRentCents)}
                      </td>
                      <td className="px-2 py-1 text-right tabular-nums">
                        {a.appliedToLateFeeCents > 0 ? centsExact(a.appliedToLateFeeCents) : "—"}
                      </td>
                      <td className="px-2 py-1 text-right tabular-nums font-semibold">
                        {centsExact(a.appliedCents)}
                      </td>
                      <td className="px-2 py-1 text-right tabular-nums text-muted-foreground">
                        {centsExact(a.balanceBeforeCents)}
                      </td>
                      <td className="px-2 py-1 text-right tabular-nums">
                        {centsExact(a.balanceAfterCents)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-xs text-muted-foreground" data-testid="allocation-explanation">
            {allocation.explanation}
          </p>
          <p className="text-micro text-muted-foreground">
            One ledger line per charge (oldest first, rent before late fees) so each
            month's balance is exact. Rule: {allocation.orderRule.replace(/_/g, " ")}.
          </p>
        </div>
      )}

      {partialUnderNotice && (
        <label className="flex items-start gap-2 text-xs cursor-pointer">
          <Checkbox
            checked={acceptPartial}
            onCheckedChange={(v) => setAcceptPartial(v === true)}
            aria-label="Accept a partial payment on a charge under notice to vacate"
            data-testid="checkbox-accept-partial"
          />
          <span className="text-acr-warning">
            This leaves a charge under a notice to vacate short. In several states (Texas among
            them) accepting partial rent after serving notice can VOID the notice and force you to
            start over. Confirm you are accepting it anyway.
          </span>
        </label>
      )}

      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">
          Records money you received by hand.
        </p>
        <Button
          size="sm"
          onClick={() => record.mutate()}
          disabled={record.isPending || allocation === null}
          data-testid="button-record-payment"
        >
          {record.isPending ? "Recording…" : "Record payment"}
        </Button>
      </div>
      {postedLines !== null && !record.isPending && (
        <p className="text-xs text-acr-pos" role="status">
          Recorded one payment, applied across {postedLines} line{postedLines === 1 ? "" : "s"}.
        </p>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Security-deposit statutory clock
// ---------------------------------------------------------------------------

/**
 * The deposit clock, for leases that have ended.
 *
 * The day the clock runs from is the server's (`moveOutFrom` in
 * server/services/rental/depositClock.ts): the earlier of the move-out
 * inspection and the lease's end date. This page used to count from the end
 * date alone, so it could show a later deadline than the one stored. Two things
 * are deliberate:
 *
 *   - A jurisdiction with no encoded deadline renders the registry's
 *     unknown-reason sentence verbatim. There is no 30-day fallback.
 *   - Where a statute runs a different window depending on whether anything is
 *     withheld (FL, MT, IL), RangeMeridian does not know yet whether this operator is
 *     withholding, so the EARLIER of the two branches is shown as binding.
 *     Being early is never the violation.
 */
/** A lease's deposit as recorded, or its own amount when the server sent no record. */
const depositOf = (l: Lease): NonNullable<Lease["deposit"]> =>
  l.deposit ?? { totalCents: l.securityDepositCents, record: { returned: null, statement: null, kept: [] } };

function DepositClockSection({ leases, leasesQuery }: { leases: Lease[]; leasesQuery: LeasesRead }) {
  // The statutory rules table is served as data (/deposit-return-rules.json,
  // sourced from @shared/regulatory/depositReturnRules) instead of riding
  // inside this chunk as JS — see client/src/lib/deposit-return-rules.ts.
  // Shell first: while it is in flight the section shows its loading
  // skeleton; a failed or malformed asset renders a visible error line,
  // never a silently-empty clock (the static-data discipline).
  const { data: rules, error: rulesError } = useDepositReturnRules();
  const over = useMemo(
    () =>
      leases
        .filter((l) => l.status === "ended" || l.status === "terminated")
        .sort((a, b) => String(b.endDate ?? "").localeCompare(String(a.endDate ?? ""))),
    [leases],
  );
  // No deposit, nothing to return: a deadline on $0 is a warning about nothing.
  const ended = over.filter((l) => depositOf(l).totalCents > 0);
  const without = over.filter((l) => depositOf(l).totalCents === 0);
  const canAdd = useCanCorrectLedger();

  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle className="text-base flex items-center gap-2">
          <Clock className="w-4 h-4 text-primary" aria-hidden="true" /> Security-deposit clock
        </CardTitle>
        <CardDescription>
          Ended leases and the statutory window to deliver the itemized statement. Preliminary — not
          attorney-reviewed. RangeMeridian never holds a deposit; you refund it on your own rails.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {leasesQuery.isError ? (
          <QueryErrorFor q={leasesQuery} what="your ended leases" />
        ) : rulesError ? (
          <p role="alert" className="text-sm text-destructive" data-testid="deposit-rules-load-error">
            We couldn't load the security-deposit deadlines. Check your connection and refresh to try
            again.
          </p>
        ) : leasesQuery.isLoading || !rules ? (
          <Skeleton className="h-24" />
        ) : over.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No ended or terminated leases. The clock starts at move-out; nothing is running.
          </p>
        ) : (
          <motion.ul
            variants={staggerContainer}
            initial="hidden"
            animate="visible"
            className="space-y-3"
            data-testid="list-deposit-clocks"
          >
            {ended.map((l) => (
              <motion.li key={l.id} variants={staggerItem}>
                <DepositClockRow lease={l} rules={rules} />
              </motion.li>
            ))}
          </motion.ul>
        )}
        {!leasesQuery.isError && !rulesError && rules && without.length > 0 && (
          <div className="mt-3 space-y-2 text-xs text-muted-foreground">
            <p data-testid="deposit-clock-none-recorded">
              {without.length} ended lease{without.length === 1 ? " has" : "s have"} no deposit recorded, so no clock is shown for{" "}
              {without.length === 1 ? "it" : "them"}. If you hold one, your state's deadline still applies.
              {canAdd ? " Add it to see the date." : ""}
            </p>
            {canAdd && (
              <ul className="space-y-1.5" data-testid="list-deposit-missing">
                {without.map((l) => (
                  <li key={l.id} className="flex flex-wrap items-center justify-between gap-2">
                    <span>{l.label ?? LEASE_NAME_MISSING}{l.endDate ? `, ended ${String(l.endDate).slice(0, 10)}` : ""}</span>
                    <AddDepositButton leaseId={l.id} name={l.label ?? LEASE_NAME_MISSING} over />
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function DepositClockRow({ lease, rules }: { lease: Lease; rules: DepositReturnRulesData }) {
  const [recording, setRecording] = useState(false);
  const canCorrect = useCanCorrectLedger();
  const { totalCents, securityCents = 0, record, fromInspection = false } = depositOf(lease);
  const answered = depositIsAnswered(record);
  const moveOutDate = lease.moveOut?.moveOutDate ?? (lease.endDate ? String(lease.endDate).slice(0, 10) : null);
  const dayFromInspection = lease.moveOut?.basis === "move_out_inspection";

  // Both statutory branches. We do not know whether this operator is
  // withholding anything (no deposit-disposition read exists yet), so where
  // the branches differ the EARLIER date binds.
  const withDeductions = computeDepositDeadlineFrom(rules, {
    moveOutDate,
    state: lease.state,
    hasDeductions: true,
  });
  const withoutDeductions = computeDepositDeadlineFrom(rules, {
    moveOutDate,
    state: lease.state,
    hasDeductions: false,
  });

  const binding: DepositDeadlineResult =
    withDeductions.known && withoutDeductions.known
      ? (withDeductions.deadlineDate ?? "") <= (withoutDeductions.deadlineDate ?? "")
        ? withDeductions
        : withoutDeductions
      : withDeductions;

  const branchesDiffer =
    withDeductions.known &&
    withoutDeductions.known &&
    withDeductions.deadlineDate !== withoutDeductions.deadlineDate;

  const countdown = depositDeadlineCountdown(binding.deadlineDate);

  return (
    <div
      className="rounded-md border border-border p-3 space-y-2"
      data-testid={`deposit-clock-${lease.id}`}
    >
      <div className="flex items-start justify-between gap-3 flex-wrap">
        <div className="text-xs">
          <div className="text-sm">{lease.label ?? LEASE_NAME_MISSING}</div>
          <div className="text-muted-foreground mt-0.5">
            {lease.state} · {lease.status} · deposit{" "}
            <span className="font-mono">{centsExact(totalCents)}</span>
          </div>
        </div>
        <div className="text-right">
          {answered ? (
            <div className="text-sm font-semibold tabular-nums" data-testid={`deposit-answered-${lease.id}`}>
              {depositAnsweredLabel(record)}
            </div>
          ) : binding.known ? (
            <>
              <div
                className={`text-sm font-semibold tabular-nums ${
                  countdown.overdue
                    ? "text-acr-neg"
                    : countdown.urgent
                      ? "text-acr-warning"
                      : "text-foreground"
                }`}
                data-testid={`deposit-deadline-${lease.id}`}
              >
                {binding.deadlineDate}
              </div>
              <div className="text-xs text-muted-foreground">
                {countdown.daysRemaining === null
                  ? ""
                  : countdown.overdue
                    ? `${Math.abs(countdown.daysRemaining)} days OVERDUE`
                    : `${countdown.daysRemaining} days left`}
              </div>
            </>
          ) : (
            <div className="text-sm font-semibold text-acr-warning" data-testid={`deposit-unknown-${lease.id}`}>
              Unknown
            </div>
          )}
        </div>
      </div>

      {answered ? (
        <DepositReturnFacts record={record} totalCents={totalCents} />
      ) : binding.known ? (
        <div className="text-xs text-muted-foreground space-y-1">
          <p>
            <span className="text-foreground font-medium">Basis: </span>
            move-out {moveOutDate} + {binding.deadlineDays}{" "}
            {binding.businessDays ? "business" : "calendar"} days
            {binding.citation ? ` (${binding.citation})` : ""}.{" "}
            {dayFromInspection
              ? "Move-out is the day of your move-out inspection."
              : "Move-out is the lease's recorded end date."}{" "}
            If the tenant handed over the keys on an earlier day, that day governs.
            <strong className="text-acr-warning"> Preliminary, not attorney-reviewed.</strong>
          </p>
          {branchesDiffer && (
            <p>
              {lease.state} runs a different window depending on whether you withhold anything (
              {withDeductions.deadlineDays}d with deductions ·{" "}
              {withoutDeductions.deadlineDays}d without). RangeMeridian does not know which applies, so
              the <strong>earlier</strong> date is shown — being early is never the violation.
            </p>
          )}
          {binding.itemizedStatementRequired && (
            <p className="flex items-start gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 text-acr-warning shrink-0 mt-0.5" aria-hidden="true" />
              <span>
                A <strong>written, itemized statement</strong> of every deduction must reach the
                tenant by this date, with any refund. Missing it typically forfeits the right to
                withhold and adds statutory damages.
              </span>
            </p>
          )}
          {binding.note && <p className="italic">{binding.note}</p>}
          <p>
            Disposition letter: prepare and send it yourself — generating one here
            isn't available yet, and RangeMeridian will not imply one was sent. Itemize each
            deduction with a description and amount; a line with no description is what the
            itemization requirement exists to prevent.
          </p>
        </div>
      ) : (
        <p className="text-xs text-acr-warning" data-testid={`deposit-unknown-reason-${lease.id}`}>
          {binding.unknownReason}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" onClick={() => setRecording(true)} data-testid={`button-deposit-return-${lease.id}`}>
          {answered ? "Correct this record" : "Record the return or statement"}
        </Button>
        {/* Said on the lease's ledger when it can't be corrected; here the button is just not offered. */}
        {canCorrect && securityCents > 0 && !depositAmountLocked({ record, fromInspection }) && (
          <CorrectDepositAmount
            leaseId={lease.id}
            name={lease.label ?? LEASE_NAME_MISSING}
            securityCents={securityCents}
            deposit={{ record, fromInspection }}
          />
        )}
      </div>
      {recording && (
        <DepositReturnDialog
          leaseId={lease.id}
          name={lease.label ?? LEASE_NAME_MISSING}
          totalCents={totalCents}
          record={record}
          answered={answered}
          fromInspection={fromInspection}
          onClose={() => setRecording(false)}
        />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Late-fee proposal
// ---------------------------------------------------------------------------

/**
 * Propose a late fee; charge nothing without an explicit confirmation of the
 * exact figure.
 *
 * The figure is the SERVER's (`GET /api/rent-charges/:id/late-fee-proposal`):
 * unit-count aware and net of any late fee already on the charge — the same
 * function the apply runs. This dialog used to compute its own figure with a
 * unit-count floor of 1 and post `{}`, so the server could charge a different
 * fee from the one the operator confirmed. It now echoes the figure it showed
 * as `confirmFeeCents`; if the server's figure moved, it refuses (409) and
 * charges nothing.
 */
function LateFeeProposalDialog({
  open,
  onOpenChange,
  charge,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  charge: AgingResponse["charges"][number];
}) {
  const { toast } = useToast();
  const [confirmed, setConfirmed] = useState(false);
  const [applied, setApplied] = useState<{ feeCents: number; explanation: string } | null>(null);

  const read = useQuery<{ proposal: LateFeeProposal }>({
    queryKey: ["/api/rent-charges", charge.id, "late-fee-proposal"],
    enabled: open,
    queryFn: async () => {
      const res = await fetch(`/api/rent-charges/${charge.id}/late-fee-proposal`, {
        credentials: "include",
      });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });
  const proposal = read.data?.proposal ?? null;

  const apply = useMutation({
    mutationFn: async () => {
      if (!proposal || proposal.status !== "proposed" || proposal.proposedFeeCents <= 0) {
        throw new Error("There is no chargeable fee to confirm.");
      }
      if (!confirmed) {
        throw new Error(`Confirm the ${centsExact(proposal.proposedFeeCents)} fee first.`);
      }
      return apiPost<{ feeCents: number; charged: boolean; explanation: string }>(
        `/api/rent-charges/${charge.id}/apply-late-fee`,
        { confirmFeeCents: proposal.proposedFeeCents },
      );
    },
    onSuccess: (res) => {
      for (const key of RENT_LEDGER_KEYS) queryClient.invalidateQueries({ queryKey: [key] });
      if (!res.charged) {
        setConfirmed(false);
        toast({ title: "Nothing was charged", description: res.explanation });
        return;
      }
      setApplied({ feeCents: res.feeCents, explanation: res.explanation });
      toast({ title: `Late fee of ${centsExact(res.feeCents)} charged to the ledger` });
    },
    onError: (err: Error) => {
      // A 409 means the rule's figure moved after it was shown, and nothing was
      // charged: re-read it so the operator confirms the current figure.
      setConfirmed(false);
      read.refetch();
      toast({ title: "Couldn't charge the fee", description: err.message, variant: "destructive" });
    },
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Late fee — proposal</DialogTitle>
          <DialogDescription>
            {charge.lease_label ?? LEASE_NAME_MISSING} · {String(charge.charged_for_month).slice(0, 7)} · due{" "}
            {String(charge.due_date).slice(0, 10)} · {charge.days_overdue} days late. A proposal is
            not a charge; nothing is posted until you confirm the exact figure.
          </DialogDescription>
        </DialogHeader>

        {applied ? (
          <div className="space-y-2" data-testid="late-fee-applied">
            <p className="text-sm font-semibold">
              {centsExact(applied.feeCents)} charged to the {String(charge.charged_for_month).slice(0, 7)}{" "}
              charge.
            </p>
            <p className="text-xs text-muted-foreground">{applied.explanation}</p>
            <DialogFooter>
              <Button size="sm" onClick={() => onOpenChange(false)}>
                Done
              </Button>
            </DialogFooter>
          </div>
        ) : read.isError ? (
          <QueryErrorState
            error={read.error instanceof Error ? read.error : null}
            onRetry={() => read.refetch()}
            isRetrying={read.isRefetching}
            compact
            title="Couldn't load the proposal"
            description="Nothing was charged. No fee shown rather than a guessed one."
            testId="late-fee-proposal-query-error"
          />
        ) : proposal === null ? (
          <Skeleton className="h-20" />
        ) : (
          <div className="space-y-3">
            <div className="rounded-md border border-border p-3 space-y-1">
              <div className="flex items-baseline justify-between gap-3">
                <span className="text-xs text-muted-foreground">Proposed fee</span>
                <span
                  className="text-xl font-semibold tabular-nums"
                  data-testid="text-proposed-fee"
                >
                  {centsExact(proposal.proposedFeeCents)}
                </span>
              </div>
              <div className="text-xs text-muted-foreground">
                Status: {feeStatusWords(proposal.status)} · {proposal.state} ·{" "}
                {proposal.graceDays === null
                  ? "grace period not encoded"
                  : `${proposal.graceDays}-day grace`}
                {proposal.capCents !== null && <> · statutory cap {centsExact(proposal.capCents)}</>}
              </div>
            </div>

            <p className="text-xs text-muted-foreground" data-testid="text-fee-explanation">
              {proposal.explanation}
            </p>
            {proposal.citation && (
              <p className="text-xs text-muted-foreground">Rule: {proposal.citation}</p>
            )}
            <p className="text-xs text-acr-warning">
              Preliminary — not attorney-reviewed. Confirm the cap and grace period for{" "}
              {proposal.state} before charging a tenant.
            </p>

            {proposal.status === "proposed" && proposal.proposedFeeCents > 0 ? (
              <>
                <label className="flex items-start gap-2 text-xs cursor-pointer">
                  <Checkbox
                    checked={confirmed}
                    onCheckedChange={(v) => setConfirmed(v === true)}
                    aria-label={`Confirm charging ${centsExact(proposal.proposedFeeCents)} to this tenant's ledger`}
                    data-testid="checkbox-confirm-fee"
                  />
                  <span>
                    I confirm charging <strong>{centsExact(proposal.proposedFeeCents)}</strong> to
                    this tenant's ledger.
                  </span>
                </label>
                <DialogFooter>
                  <Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
                    {Verbs.CANCEL}
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => apply.mutate()}
                    disabled={!confirmed || apply.isPending}
                    data-testid="button-charge-fee"
                  >
                    {apply.isPending
                      ? "Charging…"
                      : `Charge ${centsExact(proposal.proposedFeeCents)}`}
                  </Button>
                </DialogFooter>
              </>
            ) : (
              <DialogFooter>
                <Button size="sm" variant="outline" onClick={() => onOpenChange(false)}>
                  Close — no fee proposed
                </Button>
              </DialogFooter>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
