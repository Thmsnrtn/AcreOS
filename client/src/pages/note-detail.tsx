/**
 * /notes/:id — Acquired note detail surface (Phase 5 §5).
 *
 * Renders payer, balance, acquisition price + date, interest, term, status,
 * original lender, and computed amortization snapshot. Surfaces the
 * acquisition-vs-face-value distinction explicitly — that's the IRS basis
 * line per the Linnea persona walkthrough.
 *
 * Payment ledger + amortization-schedule rendering use the existing
 * /api/notes/:id/payments and /api/notes/:id/amortization endpoints.
 * Loss-mit case files, BPO order, and Pax default-risk score ride
 * follow-up PRs (see docs/archive/exhaustive-completion/note-investor-followups.md).
 */

import { useState } from "react";
import { Redirect, useRoute, Link } from "wouter";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, FileText, AlertCircle, HelpCircle, MapPin, Plus, CheckCircle2, ChevronDown, ChevronUp } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { StatusBadge, type StatusKind } from "@/components/StatusBadge";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useOrganization } from "@/hooks/use-organization";
import { getTerm, personaForInvestorType } from "@/lib/personaVocabulary-runtime";
import { NoteRecordPaymentModal } from "@/components/note-record-payment-modal";
import { NotePayoffCalculator } from "@/components/note-payoff-calculator";
import { NoteYieldPanel } from "@/components/note-yield-panel";
import { NoteBasisSchedule } from "@/components/note-basis-schedule";
import { NoteTinEditor } from "@/components/note-tin-editor";
import { NoteAssignmentsCard } from "@/components/note-assignments-card";
import { NoteSplitsCard } from "@/components/note-splits-card";
import { NoteComplianceCard } from "@/components/note-compliance-card";
import { NoteLossMitCard } from "@/components/note-loss-mit-card";
import { DocumentsPanel } from "@/components/documents-panel";
import { DataProvenanceChip } from "@/components/data-provenance-chip";
import { NoteRecordPanels } from "@/components/notes/NoteRecordPanels";
import { NoteWorkoutAnalysisPanel } from "@/components/notes/NoteWorkoutAnalysisPanel";
import { NoteServicingArrangementCard } from "@/components/notes/NoteServicingArrangementCard";
import { NoteScopeCard } from "@/components/notes/NoteScopeCard";
import { NoteStatements } from "@/components/notes/NoteStatements";
import { PaymentEscrowEditor, paymentEscrowLine } from "@/components/notes/PaymentEscrowDialog";
import { CORRECT_PAID_THROUGH, NoteLifecycleCard } from "@/components/notes/NoteLifecycleCard";
import { NoteDelinquencyLadderPanel } from "@/components/notes/NoteDelinquencyLadderPanel";
import { formatDate, formatDateTime } from "@/lib/format";
import { delinquencyIsDeterminable } from "@shared/notes/delinquency";
import { escrowInPaymentsCents } from "@shared/notes/paymentEscrow";
import { isEndedNoteStatus, noteStatusLabel, type NoteEnding, type NoteStatus } from "@shared/notes/acquiredNoteStatus";

export interface AcquiredNote {
  id: string;
  organizationId: number;
  propertyId: number | null;
  borrowerId: number | null;
  noteNumber: string;
  originalPrincipalCents: number;
  currentBalanceCents: number;
  unappliedBalanceCents: number;
  interestRateBps: number;
  termMonths: number;
  paymentAmountCents: number;
  /** How much of the payment is escrow; null = not stated. */
  paymentEscrowCents: number | null;
  paymentDueDay: number;
  originationDate: string;
  maturityDate: string;
  acquisitionDate: string;
  acquisitionPriceCents: number;
  // ── Server-derived aging (migration 0218 + services/notes/acquiredNoteSchedule) ──
  /**
   * 'YYYY-MM-DD'. SERVER TRUTH, and it may be in the PAST — that is the
   * signal. This page used to print the bare integer `Due day 14`, which is
   * not a date and cannot be late.
   */
  nextPaymentDate: string | null;
  /** 'YYYY-MM-DD' — last period FULLY satisfied (not "date of last payment"). */
  paidThroughDate: string | null;
  /** 0 when current. Counted from the due date PLUS the note's grace period. */
  daysDelinquent: number;
  delinquencyStatus: NoteDelinquencyStatus;
  /** Contractual grace before a payment is late. NOT NULL, defaults to 10. */
  gracePeriodDays: number;
  /** Why there is no next payment date; absent when the server doesn't say. */
  nextPaymentDateReason?: NextDueReason | string | null;
  /**
   * ADVISORY ONLY. Says a late fee WOULD be assessable under the note's own
   * terms; RangeMeridian assesses, invoices and collects nothing (founder ruling
   * #15, "be the rail, not the provider").
   */
  lateFeeAdvisory?: { assessable: boolean; reason: string } | null;
  status: NoteStatus;
  firstPaymentDate: string | null;
  /** The organization's day, 'YYYY-MM-DD'. */
  today: string;
  /** How an ended note ended, from its history; null while it is open. */
  ending: NoteEnding | null;
  payerName: string;
  payerAddress?: { line1?: string; city?: string; state?: string; zip?: string } | null;
  payerTinType: string | null;
  originalLender: string | null;
  assignmentDocS3Key: string | null;
  // Compliance (PR-11)
  insuranceStatus: "verified" | "expiring_soon" | "lapsed" | "force_placed";
  insuranceCarrier: string | null;
  insurancePolicyNumber: string | null;
  insuranceExpiresAt: string | null;
  insuranceAnnualPremiumCents: number | null;
  taxEscrowEnabled: boolean;
  taxEscrowBalanceCents: number;
  /** The day the hand-typed balance was last changed; null when not recorded. */
  taxEscrowBalanceChangedOn: string | null;
  taxDisbursementDueDate: string | null;
  taxDisbursementAmountCents: number | null;
  taxAuthorityName: string | null;
  notes: string | null;
  /** The operator's declaration — self_serviced | sub_serviced | seller_retained | passive_holder. */
  servicingArrangement: string;
  /** The operator's Reg Z scope declarations (NFSTMT-DEF-1). */
  isConsumerPurpose: boolean;
  collateralIsDwelling: boolean;
  createdAt: string;
  updatedAt: string;
}

interface NoteDetailResponse {
  note: AcquiredNote;
}

/**
 * Delinquency bands. Mirrors `NoteDelinquencyStatus` in
 * server/services/notes/acquiredNoteSchedule.ts, which in turn mirrors
 * financeAgent's bands so the acquired book and the originated book use one
 * vocabulary for one borrower reality.
 */
type NoteDelinquencyStatus =
  | "current"
  | "early_delinquent"
  | "delinquent"
  | "seriously_delinquent"
  | "default_candidate";

/** Reason codes emitted when the server declines to state a due date. */
type NextDueReason =
  | "history_predates_acquisition"
  | "paid_through_maturity"
  | "incoherent_facts";

/**
 * One short human sentence for a null `nextPaymentDate`. Never a computed
 * substitute — an unexplained dash reads as a bug and gets worked around,
 * while a guessed date is the fabrication this whole change removes.
 * (Kept in sync with the same helper in client/src/pages/notes.tsx.)
 */
function nullDueCopy(reason: string | null | undefined): string {
  switch (reason) {
    case "history_predates_acquisition":
      return "No schedule on file — this note was acquired after origination and no payment history was imported.";
    case "paid_through_maturity":
      return "Paid through maturity — nothing further is due on the monthly schedule.";
    case "incoherent_facts":
      return "The note's recorded dates don't line up, so no due date can be stated. Check origination, maturity and due day.";
    default:
      return "No next payment date could be derived from this note's recorded facts.";
  }
}

/** Severity encoded in form as well as number — all semantic acr-* tokens. */
const DELINQUENCY_CHIP: Record<NoteDelinquencyStatus, { label: string; tone: string }> = {
  current: { label: "Current", tone: "bg-muted text-muted-foreground border-transparent" },
  early_delinquent: { label: "Early", tone: "bg-acr-warn-soft text-acr-warn-soft-ink border-acr-warn/20" },
  delinquent: { label: "Delinquent", tone: "bg-acr-warn-soft text-acr-warn-soft-ink border-acr-warn/50 font-semibold" },
  seriously_delinquent: { label: "Serious", tone: "bg-acr-neg-soft text-acr-neg-soft-ink border-acr-neg/30 font-semibold" },
  default_candidate: { label: "Default risk", tone: "bg-acr-neg-soft text-acr-neg-soft-ink border-acr-neg/60 font-bold" },
};

const FALLBACK_CHIP = {
  label: "Unknown",
  tone: "bg-muted text-muted-foreground border-transparent",
};

/*
 * `delinquencyIsDeterminable` is imported from `@shared/notes/delinquency` at the
 * top of this file. It used to be restated here AND in client/src/pages/notes.tsx
 * under a comment reading "the client cannot import server code" — true of
 * `server/`, and it skipped `shared/`.
 *
 * `daysDelinquent === 0` does NOT answer this question: the server writes a
 * neutral 0 / "current" for a note whose due date it could not derive, because
 * the band union has no "unknown" member and the columns are NOT NULL. Branch
 * on the DATE, never on the number.
 */


/** The action that turns an undeterminable note into a readable one. */
const AGING_UNKNOWN_ACTION = `Use "${CORRECT_PAID_THROUGH}" on this page to set it.`;

function DelinquencyChip({
  status,
  days,
}: {
  status: NoteDelinquencyStatus | string;
  days: number;
}) {
  const chip = DELINQUENCY_CHIP[status as NoteDelinquencyStatus] ?? FALLBACK_CHIP;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-xs tabular-nums ${chip.tone}`}
      data-testid="note-detail-delinquency-chip"
    >
      <span>{days}d</span>
      <span aria-hidden="true">·</span>
      <span>{chip.label}</span>
    </span>
  );
}

/**
 * The neutral chip + sentence for a note with no due date, worded by REASON.
 *
 * A note paid through maturity has no due date either, but it is not a mystery
 * — telling that operator to "go find the paid-through date" would send them
 * after a fact they already supplied. So the two blanks get two readings.
 */
function agingUnknownCopy(reason: string | null | undefined): {
  label: string;
  detail: string;
} {
  if (reason === "paid_through_maturity") {
    return {
      label: "Schedule complete",
      detail:
        "This note is paid through maturity, so no monthly payment remains and there is no aging to measure. Any remaining balance is a payoff figure, not a past-due one.",
    };
  }
  return {
    label: "Aging unknown",
    detail: `This note has no due date on file, so how far behind it is — if at all — can't be determined. ${AGING_UNKNOWN_ACTION}`,
  };
}

/**
 * The UNKNOWN aging state — visibly neutral, and the reason the aging block is
 * no longer hidden on a `daysDelinquent === 0` note.
 *
 * Not "Current" (a claim the facts do not support), not a severity tone (we are
 * not asserting lateness either), and not a bare dash (which reads as a
 * rendering bug). The dashed border is the form-level tell that this row is
 * awaiting a fact rather than reporting one.
 */
function AgingUnknownChip({ label }: { label: string }) {
  return (
    <span
      className="inline-flex items-center gap-1.5 rounded-md border border-dashed border-border bg-muted/40 px-2 py-0.5 text-xs text-muted-foreground"
      data-testid="note-detail-aging-unknown-chip"
    >
      <HelpCircle className="h-3 w-3 shrink-0" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

export type NotePaymentType =
  | "regular"
  | "partial"
  | "extra_principal"
  | "payoff"
  | "nsf_reversal"
  | "unapplied_apply";

export interface NotePayment {
  id: string;
  noteId: string;
  paymentDate: string;
  principalCents: number;
  interestCents: number;
  escrowCents: number;
  lateFeeCents: number;
  unappliedCents: number;
  paymentType: NotePaymentType;
  originalPaymentId: string | null;
  paymentMethod: "ach" | "check" | "wire" | "cash" | "other";
  referenceNumber: string | null;
  notes: string | null;
  createdAt: string;
}

interface PaymentsResponse {
  payments: NotePayment[];
}

function fmtUsd(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 2,
  }).format(cents / 100);
}

function fmtUsdRound(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Math.round(cents / 100));
}

function fmtPct(bps: number): string {
  return `${(bps / 100).toFixed(3)}%`;
}

function statusKindFor(status: string): StatusKind {
  switch (status) {
    case "performing": return "active";
    case "late": return "warning";
    case "default": return "error";
    case "paid_off": return "success";
    default: return isEndedNoteStatus(status) ? "inactive" : "pending";
  }
}

// Discount = how much below face the note was bought for. Negative when
// purchased above face (rare on secondary market but possible — premium
// for high-quality re-performing paper).
function computeDiscount(note: AcquiredNote): { absCents: number; pct: number } {
  const abs = note.originalPrincipalCents - note.acquisitionPriceCents;
  const pct = note.originalPrincipalCents > 0
    ? (abs / note.originalPrincipalCents) * 100
    : 0;
  return { absCents: abs, pct };
}

// ---------------------------------------------------------------------------
// Reconciliation card — drift indicator.
//
// Renders the drift between the live ledger and the schedule-derived
// principal. Green check on zero (the clean book; what every note SHOULD
// look like). When non-zero, expands to show the four SUM buckets and
// the live balance so the operator can see exactly where the drift is.
// ---------------------------------------------------------------------------

interface ReconciliationResponse {
  openingPrincipalCents: number;
  sumOfPrincipalPostedCents: number;
  sumOfInterestPostedCents: number;
  sumOfLateFeesPostedCents: number;
  sumOfEscrowPostedCents: number;
  currentPrincipalCents: number;
  scheduleSaysPrincipalCents: number;
  drift: number;
  lastPostingId: string | null;
  asOf: string;
}

function ReconciliationCard({ noteId }: { noteId: string }) {
  const [expanded, setExpanded] = useState(false);
  const { data, isLoading } = useQuery<ReconciliationResponse>({
    queryKey: ["/api/notes", noteId, "reconciliation"],
    queryFn: async () => {
      const res = await fetch(`/api/notes/${noteId}/reconciliation`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load reconciliation (${res.status})`);
      return res.json();
    },
    enabled: !!noteId,
  });

  if (isLoading || !data) {
    return (
      <Card className="mb-6" aria-busy="true" aria-label="Loading reconciliation">
        <div className="p-5">
          <Skeleton className="h-5 w-40 mb-3" />
          <Skeleton className="h-8 w-64" />
        </div>
      </Card>
    );
  }

  const driftIsZero = data.drift === 0;
  // Auto-expand when there's drift — the operator needs the detail at a
  // glance, no second click.
  const shouldShowDetail = expanded || !driftIsZero;

  return (
    <Card className={`mb-6 ${driftIsZero ? "" : "border-acr-warn/40 bg-acr-warn-soft/30"}`}>
      <div className="p-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2">
            {driftIsZero ? (
              /* --acr-pos = semantic positive / clean state */
              <CheckCircle2 className="w-5 h-5 text-acr-pos" aria-hidden="true" />
            ) : (
              /* --acr-warn = semantic caution / drift state */
              <AlertCircle className="w-5 h-5 text-acr-warn" aria-hidden="true" />
            )}
            <h2 className="text-sm font-semibold">
              {driftIsZero ? "Payments reconciled" : "Payment drift detected"}
            </h2>
            <span
              className="text-xs text-muted-foreground tabular-nums"
              data-testid="reconciliation-drift"
            >
              drift = {fmtUsd(data.drift)}
            </span>
          </div>
          {driftIsZero && (
            <Button
              size="sm"
              variant="ghost"
              onClick={() => setExpanded((v) => !v)}
              aria-label={expanded ? "Hide reconciliation entries" : "Show reconciliation entries"}
            >
              {expanded ? (
                <>
                  <ChevronUp className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
                  Hide entries
                </>
              ) : (
                <>
                  <ChevronDown className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
                  Show entries
                </>
              )}
            </Button>
          )}
        </div>

        {shouldShowDetail && (
          <>
            <Separator className="my-3" />
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-sm">
              <KV label="Opening principal" value={fmtUsd(data.openingPrincipalCents)} />
              <KV label="Principal posted" value={fmtUsd(data.sumOfPrincipalPostedCents)} />
              <KV label="Interest posted" value={fmtUsd(data.sumOfInterestPostedCents)} />
              <KV label="Late fees posted" value={fmtUsd(data.sumOfLateFeesPostedCents)} />
              <KV label="Escrow posted" value={fmtUsd(data.sumOfEscrowPostedCents)} />
              <KV label="Live balance" value={fmtUsd(data.currentPrincipalCents)} />
              <KV label="Schedule says" value={fmtUsd(data.scheduleSaysPrincipalCents)} />
              <KV
                label="Drift"
                value={fmtUsd(data.drift)}
                sub={driftIsZero ? "Clean — no action needed" : "Investigate before posting more"}
              />
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-1 text-micro text-muted-foreground">
              {/* Pre-formatted datetime (not raw ISO): the reconciliation is a
                  live ledger snapshot, so minute-level freshness is the point —
                  the chip passes unparseable strings through verbatim instead
                  of reducing them to year granularity. */}
              <DataProvenanceChip
                source="Payment ledger"
                sourceAsOf={formatDateTime(data.asOf)}
                classification="authoritative"
              />
              {data.lastPostingId && (
                <span>· last posting {data.lastPostingId.slice(0, 8)}</span>
              )}
            </div>
          </>
        )}
      </div>
    </Card>
  );
}

/**
 * /notes/:id is a bought note's page. A loan the lender wrote has a whole
 * number for an id and opens on the Finance page; notices sent before
 * 2026-12-30 link one here, and this page would call it "not found".
 */
export default function NoteDetailPage() {
  const [, params] = useRoute<{ id: string }>("/notes/:id");
  const id = params?.id ?? null;
  if (id && /^\d+$/.test(id)) return <Redirect to={`/finance?note=${id}`} replace />;
  return <BoughtNotePage id={id} />;
}

function BoughtNotePage({ id }: { id: string | null }) {
  const [recordPaymentOpen, setRecordPaymentOpen] = useState(false);
  const queryClient = useQueryClient();

  const { data: organization } = useOrganization();
  // (organization is loaded for any future persona-keyed copy; the list-page
  // already drives the canonical title swap. Local copy is consistent.)
  void organization;
  void getTerm;
  void personaForInvestorType;
  useDocumentTitle(id ? `Note ${id.slice(0, 8)} — RangeMeridian` : "Note — RangeMeridian");

  const { data, isLoading, isError, refetch } = useQuery<NoteDetailResponse>({
    queryKey: ["/api/notes", id],
    queryFn: async () => {
      const res = await fetch(`/api/notes/${id}`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load note (${res.status})`);
      return res.json();
    },
    enabled: !!id,
  });

  const { data: paymentsData, isError: paymentsFailed } = useQuery<PaymentsResponse>({
    queryKey: ["/api/notes", id, "payments"],
    queryFn: async () => {
      const res = await fetch(`/api/notes/${id}/payments`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load payments (${res.status})`);
      return res.json();
    },
    enabled: !!id,
  });

  if (!id) {
    return (
      <PageShell>
        <BackButton />
        <EmptyState
          icon={FileText}
          headline="Note not found"
          subtitle="The URL is missing a valid note ID."
          cta={{
            label: "Back to notes",
            onClick: () => { window.location.href = "/notes"; },
            "data-testid": "note-detail-back",
          }}
          actionIcon={null}
        />
      </PageShell>
    );
  }

  if (isLoading) {
    return (
      <PageShell>
        <BackButton />
        <div className="space-y-6" aria-busy="true" aria-label="Loading note">
          <Skeleton className="h-10 w-72" />
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <Skeleton className="h-40" />
            <Skeleton className="h-40" />
          </div>
          <Skeleton className="h-64" />
        </div>
      </PageShell>
    );
  }

  if (isError) {
    return (
      <PageShell>
        <BackButton />
        <QueryErrorState
          error={null}
          onRetry={refetch}
          description="We couldn't load this note."
        />
      </PageShell>
    );
  }

  if (!data?.note) {
    return (
      <PageShell>
        <BackButton />
        <EmptyState
          icon={AlertCircle}
          headline="Note not found"
          subtitle="This note may have been deleted or you don't have access."
          cta={{
            label: "Back to notes",
            onClick: () => { window.location.href = "/notes"; },
            "data-testid": "note-detail-not-found-back",
          }}
          actionIcon={null}
        />
      </PageShell>
    );
  }

  const note = data.note;
  const discount = computeDiscount(note);
  const principalReduced = note.originalPrincipalCents - note.currentBalanceCents;
  const principalReducedPct = note.originalPrincipalCents > 0
    ? (principalReduced / note.originalPrincipalCents) * 100
    : 0;
  // Branch the aging block on the DATE, never on `daysDelinquent === 0` — the
  // server writes a neutral 0 for a note it could not read, and hiding the
  // block on that 0 made an unknown note look identical to a healthy one.
  const agingIsDeterminable = delinquencyIsDeterminable(note.nextPaymentDate);
  const agingUnknown = agingUnknownCopy(note.nextPaymentDateReason);
  const ended = isEndedNoteStatus(note.status);

  return (
    <PageShell>
      <BackButton />

      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-start md:justify-between gap-3 mb-6">
        <div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground mb-1">
            <span className="font-mono">{note.noteNumber}</span>
            <span>·</span>
            <StatusBadge
              status={statusKindFor(note.status)}
              label={noteStatusLabel(note.status)}
              size="sm"
            />
          </div>
          <h1 className="text-2xl font-semibold tracking-tight" data-testid="note-detail-payer">
            {note.payerName}
          </h1>
          {note.payerAddress?.line1 && (
            <div className="flex items-center gap-1 text-sm text-muted-foreground mt-1">
              <MapPin className="w-3.5 h-3.5" aria-hidden="true" />
              <span>
                {note.payerAddress.line1}
                {note.payerAddress.city && `, ${note.payerAddress.city}`}
                {note.payerAddress.state && `, ${note.payerAddress.state}`}
                {note.payerAddress.zip && ` ${note.payerAddress.zip}`}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* V-Notes-1 N2: terms and status first, each value with its provenance;
          the document set; then the collateral's data picture. */}
      <NoteRecordPanels noteId={note.id} />

      {/* Top stat cards — the line Linnea's CPA cares about goes first.
          Acquisition price separated from face value is the basis story. */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6">
        <StatCard
          label="Acquisition price"
          value={fmtUsdRound(note.acquisitionPriceCents)}
          sub={`Bought ${formatDate(note.acquisitionDate)}`}
          testid="note-detail-acquisition-price"
        />
        <StatCard
          label="Original face value"
          value={fmtUsdRound(note.originalPrincipalCents)}
          sub={`Originated ${formatDate(note.originationDate)}`}
          testid="note-detail-face-value"
        />
        <StatCard
          label={discount.absCents >= 0 ? "Discount at acquisition" : "Premium at acquisition"}
          value={`${fmtUsdRound(Math.abs(discount.absCents))}`}
          sub={`${discount.pct >= 0 ? "" : "-"}${Math.abs(discount.pct).toFixed(1)}% ${discount.absCents >= 0 ? "below" : "above"} face`}
          testid="note-detail-discount"
        />
      </div>

      {/* Yield panel — Linnea's "table stakes." Live IRR / YTM / current
          yield / effective-net computed from the actual ledger. */}
      <NoteYieldPanel noteId={note.id} />

      {/* Servicing snapshot */}
      <Card className="mb-6">
        <div className="p-5">
          <h2 className="text-sm font-semibold mb-1">Servicing snapshot</h2>
          {/* R1b reshape (home-base-reshape.md rule 2): make the posture
              explicit — RangeMeridian is the intelligent dashboard over the note;
              collection and servicing of record run through the holder's own
              licensed servicer, not RangeMeridian. */}
          <p className="text-xs text-muted-foreground mb-4">
            A read on your note's status. RangeMeridian dashboards the note — collection and
            servicing of record run through your own licensed servicer.
          </p>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <KV
              label="Current balance"
              value={fmtUsd(note.currentBalanceCents)}
              sub={ended && note.currentBalanceCents > 0 ? "Kept as history, not money coming in" : undefined}
            />
            <KV
              label="Principal reduced"
              value={fmtUsd(principalReduced)}
              sub={`${principalReducedPct.toFixed(1)}% of face`}
            />
            <KV label="Interest rate" value={fmtPct(note.interestRateBps)} />
            {/* The bare `Due day 14` sub-label is gone: an integer is not a
                date, cannot be late, and told the operator nothing the real
                dates below don't say better. */}
            <div>
              <KV label="Monthly payment" value={fmtUsd(note.paymentAmountCents)} sub={paymentEscrowLine(note)} testid="note-detail-monthly-payment" />
              <PaymentEscrowEditor note={note} />
            </div>
            {/* Server truth. A date in the past stays in the past — the old
                list-page derivation rolled it forward and hid delinquency. */}
            <KV
              label="Next payment due"
              value={
                ended ? "None" : note.nextPaymentDate ? formatDate(note.nextPaymentDate) : "Not on file"
              }
              sub={
                ended
                  ? "This note has ended"
                  : note.nextPaymentDate
                  ? undefined
                  : nullDueCopy(note.nextPaymentDateReason)
              }
              valueClassName={
                !ended && note.nextPaymentDate && note.daysDelinquent > 0
                  ? "text-acr-neg"
                  : note.nextPaymentDate
                    ? undefined
                    : "text-muted-foreground"
              }
              testid="note-detail-next-payment"
            />
            <KV
              label="Paid through"
              value={
                note.paidThroughDate ? formatDate(note.paidThroughDate) : "Not on file"
              }
              sub={
                note.paidThroughDate
                  ? "Last period fully satisfied"
                  : "No period recorded as fully paid"
              }
              valueClassName={note.paidThroughDate ? undefined : "text-muted-foreground"}
              testid="note-detail-paid-through"
            />
            <KV label="Term" value={`${note.termMonths} months`} />
            <KV label="Maturity" value={formatDate(note.maturityDate)} />
            <KV
              label="Original lender"
              value={note.originalLender || "—"}
              sub={note.originalLender ? "Prior holder" : undefined}
            />
            <div>
              <div className="text-xs text-muted-foreground">Tax ID type</div>
              <div className="text-sm font-medium mt-0.5">{note.payerTinType || "—"}</div>
              <div className="text-xs text-muted-foreground mt-0.5">
                {note.payerTinType ? "On file" : "Add a W-9 (needed for year-end tax forms)"}
              </div>
              <NoteTinEditor noteId={note.id} currentTinType={note.payerTinType as any} />
            </div>
          </div>

          {/* Aging + late-fee advisory.
              Rendered when there is something true to say — a "0 days late" row
              on a genuinely current note is noise. But "we cannot tell" is NOT
              the same as "current": hiding the block on `daysDelinquent === 0`
              made an UNDETERMINABLE note look identical to a healthy one, which
              is the same fabrication in a different shape. So the unknown case
              gets its own visible, neutral row. */}
          {!ended && (!agingIsDeterminable ||
            note.daysDelinquent > 0 ||
            note.lateFeeAdvisory?.assessable) && (
            <>
              <Separator className="my-4" />
              {!agingIsDeterminable && (
                <div
                  className="flex flex-wrap items-center gap-2"
                  data-testid="note-detail-aging-unknown"
                >
                  <AgingUnknownChip label={agingUnknown.label} />
                  <span className="text-xs text-muted-foreground">
                    {agingUnknown.detail}
                  </span>
                </div>
              )}
              {agingIsDeterminable && note.daysDelinquent > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <DelinquencyChip
                    status={note.delinquencyStatus}
                    days={note.daysDelinquent}
                  />
                  <span className="text-xs text-muted-foreground">
                    {note.daysDelinquent} day{note.daysDelinquent === 1 ? "" : "s"} past
                    due, counted from the due date. The note's{" "}
                    {note.gracePeriodDays ?? 0}-day grace period governs late fees, not
                    this count.
                  </span>
                </div>
              )}
              {note.lateFeeAdvisory?.assessable && (
                <p
                  className="text-xs text-muted-foreground mt-2"
                  data-testid="note-detail-late-fee-advisory"
                >
                  <span className="font-medium text-foreground">
                    Advisory: a late fee would be assessable under this note's terms.
                  </span>{" "}
                  RangeMeridian has not charged, invoiced or collected anything — it does not
                  handle your borrowers' money. Assessing this fee, if you choose to, is
                  done on your own servicer's rails.
                  {note.lateFeeAdvisory.reason ? ` ${note.lateFeeAdvisory.reason}` : ""}
                </p>
              )}
            </>
          )}
        </div>
      </Card>

      <NoteLifecycleCard note={note} />

      <div className="mb-6">
        <NoteStatements noteId={note.id} />
      </div>

      {/* Reconciliation — drift between live ledger and schedule-derived
          principal. Green check on zero; auto-expanded with the SUM
          breakdown when non-zero. Single biggest trust upgrade. */}
      <ReconciliationCard noteId={note.id} />

      {/* Unapplied funds banner — Linnea: "If a borrower sends $400 against
          an $812 payment, that money should sit in unapplied until either
          the next deposit makes it whole or it ages past a threshold." */}
      {note.unappliedBalanceCents > 0 && (
        <Card className="mb-6 border-acr-warn/30 bg-acr-warn-soft/30">
          <div className="p-4 flex items-start gap-3">
            <AlertCircle className="w-5 h-5 text-acr-warn shrink-0 mt-0.5" aria-hidden="true" />
            <div className="flex-1">
              <p className="text-sm font-semibold">
                <span className="tabular-nums">{fmtUsd(note.unappliedBalanceCents)}</span> held in unapplied funds
              </p>
              <p className="text-xs text-muted-foreground mt-0.5">
                Borrower has sent partial payments that haven't been applied to a period.
                Apply via "Record payment" → "Apply held funds" when the borrower tops up
                or you decide to apply per note terms.
              </p>
            </div>
          </div>
        </Card>
      )}

      {/* Payment ledger + payoff side-by-side on wide screens. */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-6">
        <Card className="lg:col-span-2">
          <div className="p-5">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-semibold">Payment ledger</h2>
              <Button size="sm" onClick={() => setRecordPaymentOpen(true)} data-testid="record-payment-button">
                <Plus className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
                Record payment
              </Button>
            </div>
            <Separator className="mb-3" />
            {paymentsData ? (
              <PaymentLedger payments={paymentsData.payments} />
            ) : paymentsFailed ? (
              // Never "No payments recorded yet": that invites entering one twice.
              <QueryErrorState
                compact
                error={null}
                onRetry={() => void queryClient.refetchQueries({ queryKey: ["/api/notes", id, "payments"] })}
                title="Couldn't load the payments"
                testId="error-state-note-payments"
              />
            ) : (
              <Skeleton className="h-24 w-full" />
            )}
          </div>
        </Card>

        {ended && note.status !== "paid_off" ? (
          <Card>
            <div className="p-5" data-testid="note-no-payoff">
              <h2 className="text-sm font-semibold mb-2">Payoff calculator</h2>
              <p className="text-sm text-muted-foreground">This note is {noteStatusLabel(note.status).toLowerCase()}, so there is no payoff to quote.</p>
            </div>
          </Card>
        ) : (
          <NotePayoffCalculator noteId={note.id} />
        )}
      </div>

      {/* Modal */}
      <NoteRecordPaymentModal
        open={recordPaymentOpen}
        onOpenChange={setRecordPaymentOpen}
        note={note}
      />

      {/* Basis schedule — Pub 1212 market-discount accretion. Renders empty
          state for face-value purchases / premium-paid notes. */}
      <NoteBasisSchedule noteId={note.id} />

      {/* Loss-mit case file — auto-prominent when status is late/default. */}
      {/* V-Notes-2 Leg 1: delinquency ladder — evidence and record only; contacts no one. */}
      <NoteDelinquencyLadderPanel noteId={note.id} />

      <NoteLossMitCard note={note} />

      {/* V-Notes-2 Leg 2: workout comparison — a record of stated scenarios, never a recommendation. */}
      <NoteWorkoutAnalysisPanel noteId={note.id} />

      <NoteServicingArrangementCard noteId={note.id} current={note.servicingArrangement} />

      <NoteScopeCard noteId={note.id} current={{ isConsumerPurpose: note.isConsumerPurpose, collateralIsDwelling: note.collateralIsDwelling }} />

      {/* Compliance — hazard insurance + property-tax escrow. */}
      <NoteComplianceCard
        noteId={note.id}
        today={note.today}
        insuranceStatus={note.insuranceStatus}
        insuranceCarrier={note.insuranceCarrier}
        insurancePolicyNumber={note.insurancePolicyNumber}
        insuranceExpiresAt={note.insuranceExpiresAt}
        taxEscrowEnabled={note.taxEscrowEnabled}
        taxEscrowBalanceCents={note.taxEscrowBalanceCents}
        taxEscrowBalanceChangedOn={note.taxEscrowBalanceChangedOn}
        escrowInPaymentsCents={paymentsFailed ? null : paymentsData && escrowInPaymentsCents(paymentsData.payments)}
        taxDisbursementDueDate={note.taxDisbursementDueDate}
        taxDisbursementAmountCents={note.taxDisbursementAmountCents}
        taxAuthorityName={note.taxAuthorityName}
      />

      {/* Pool / fractional ownership splits. */}
      <NoteSplitsCard noteId={note.id} currentBalanceCents={note.currentBalanceCents} />

      {/* Assignment paperwork — Allonge + Assignment of Mortgage. */}
      <NoteAssignmentsCard noteId={note.id} noteNumber={note.noteNumber} />

      {/* Slice 5 (docs/docstore-design-2026-11.md §9) — the collateral file:
          the note, the mortgage/DOT, the allonge and the assignment chain, as
          the PDFs the investor actually holds. Sits beside the assignment and
          compliance cards because it is the same paperwork story.
          No activity_events row is written for a note (§7): activity_events
          .entity_id is an integer and acquired_notes.id is a uuid, so this
          panel's own list IS the record. */}
      <DocumentsPanel objectType="note" objectId={note.id} className="mb-6" />

      {/* Internal notes */}
      {note.notes && (
        <Card className="mb-6">
          <div className="p-5">
            <h2 className="text-sm font-semibold mb-2">Internal notes</h2>
            <p className="text-sm text-muted-foreground whitespace-pre-wrap">{note.notes}</p>
          </div>
        </Card>
      )}

      {/* Provenance footer */}
      <p className="text-xs text-muted-foreground">
        Added {formatDate(note.createdAt)} · Last updated {formatDate(note.updatedAt)}
        {note.assignmentDocS3Key && (
          <> · Assignment paperwork on file</>
        )}
      </p>
    </PageShell>
  );
}

function BackButton() {
  return (
    <Link href="/notes">
      <Button variant="ghost" size="sm" className="mb-3 -ml-2">
        <ArrowLeft className="w-4 h-4 mr-1.5" aria-hidden="true" />
        Back to notes
      </Button>
    </Link>
  );
}

function StatCard({ label, value, sub, testid }: { label: string; value: string; sub?: string; testid?: string }) {
  return (
    <Card className="p-4">
      <div className="text-xs text-muted-foreground">{label}</div>
      {/* Fraunces (display font) for hero metric; tabular-nums for alignment. */}
      <div className="text-2xl font-semibold tracking-tight mt-1 tabular-nums" data-testid={testid}>{value}</div>
      {sub && <div className="text-xs text-muted-foreground mt-1">{sub}</div>}
    </Card>
  );
}

function KV({
  label,
  value,
  sub,
  valueClassName,
  testid,
}: {
  label: string;
  value: string;
  sub?: string;
  /** Semantic tone override (e.g. text-acr-neg on a past-due date). */
  valueClassName?: string;
  testid?: string;
}) {
  return (
    <div>
      <div className="text-xs text-muted-foreground">{label}</div>
      <div
        className={`text-sm font-medium mt-0.5 tabular-nums ${valueClassName ?? ""}`}
        data-testid={testid}
      >
        {value}
      </div>
      {sub && <div className="text-xs text-muted-foreground mt-0.5">{sub}</div>}
    </div>
  );
}

const PAYMENT_TYPE_LABEL: Record<NotePaymentType, string> = {
  regular: "Regular",
  partial: "Partial",
  extra_principal: "Extra principal",
  payoff: "Payoff",
  nsf_reversal: "Reversal",
  unapplied_apply: "Apply held funds",
};

const PAYMENT_TYPE_TONE: Record<NotePaymentType, string> = {
  regular: "bg-acr-pos/10 text-acr-pos",
  partial: "bg-acr-warn/10 text-acr-warn",
  extra_principal: "bg-acr-brand/10 text-acr-brand",
  payoff: "bg-primary/10 text-primary",
  nsf_reversal: "bg-acr-neg/10 text-acr-neg",
  unapplied_apply: "bg-muted text-muted-foreground",
};

function PaymentLedger({ payments }: { payments: NotePayment[] }) {
  if (payments.length === 0) {
    return (
      <p className="text-sm text-muted-foreground py-3">
        No payments recorded yet. Use "Record payment" above to log the first one.
      </p>
    );
  }

  // Footer totals — Linnea explicitly called out "I want a total row I can
  // reconcile against my bank deposits." We sum every bucket so the operator
  // can match against ACH batches without exporting to a spreadsheet.
  const totals = payments.reduce(
    (acc, p) => {
      acc.principal += p.principalCents;
      acc.interest += p.interestCents;
      acc.escrow += p.escrowCents;
      acc.lateFee += p.lateFeeCents;
      acc.unapplied += p.unappliedCents;
      return acc;
    },
    { principal: 0, interest: 0, escrow: 0, lateFee: 0, unapplied: 0 },
  );
  const grandTotal =
    totals.principal + totals.interest + totals.escrow + totals.lateFee + totals.unapplied;

  return (
    <>
      {/* Mobile: stacked ledger cards — the 9-column ledger side-scrolls at
          phone widths. md+ renders the full reconciliation table below. */}
      <div className="md:hidden" data-testid="list-payment-ledger-mobile">
        <ul className="divide-y divide-border/40">
          {payments.map((p) => {
            const total =
              p.principalCents + p.interestCents + p.escrowCents + p.lateFeeCents + p.unappliedCents;
            return (
              <li key={p.id} className="py-3" data-testid={`card-ledger-${p.id}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm whitespace-nowrap">{formatDate(p.paymentDate)}</div>
                    <span className={`inline-block rounded-md px-2 py-0.5 text-xs mt-1 ${PAYMENT_TYPE_TONE[p.paymentType]}`}>
                      {PAYMENT_TYPE_LABEL[p.paymentType]}
                    </span>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="font-semibold tabular-nums">{fmtCents(total)}</div>
                    <div className="text-xs uppercase text-muted-foreground mt-0.5">{p.paymentMethod}</div>
                  </div>
                </div>
                <dl className="grid grid-cols-2 gap-x-6 gap-y-0.5 mt-2 text-xs">
                  {([
                    ["Principal", p.principalCents],
                    ["Interest", p.interestCents],
                    ["Escrow", p.escrowCents],
                    ["Late fee", p.lateFeeCents],
                    ["Unapplied", p.unappliedCents],
                  ] as const)
                    .filter(([, cents]) => cents !== 0)
                    .map(([label, cents]) => (
                      <div key={label} className="flex items-center justify-between gap-2">
                        <dt className="text-muted-foreground">{label}</dt>
                        <dd className="tabular-nums">{fmtCents(cents)}</dd>
                      </div>
                    ))}
                </dl>
              </li>
            );
          })}
        </ul>
        {/* Totals — same reconciliation buckets as the desktop tfoot row. */}
        <div
          className="border-t-2 border-border bg-muted/30 rounded-b-md px-3 py-2 text-xs"
          data-testid="payment-ledger-totals-card"
        >
          <div className="flex items-center justify-between gap-2 font-semibold">
            <span>Totals · {payments.length} payment{payments.length === 1 ? "" : "s"}</span>
            <span className="tabular-nums">{fmtCents(grandTotal)}</span>
          </div>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-0.5 mt-1.5">
            {([
              ["Principal", totals.principal],
              ["Interest", totals.interest],
              ["Escrow", totals.escrow],
              ["Late fee", totals.lateFee],
              ["Unapplied", totals.unapplied],
            ] as const).map(([label, cents]) => (
              <div key={label} className="flex items-center justify-between gap-2">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="tabular-nums">{fmtCents(cents)}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>

      {/* Desktop: full 9-column ledger. Hidden on mobile. */}
      <div className="hidden md:block overflow-x-auto -mx-2">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-xs text-muted-foreground">
            <th className="px-2 py-2 text-left font-medium">Date</th>
            <th className="px-2 py-2 text-left font-medium">Type</th>
            <th className="px-2 py-2 text-right font-medium">Principal</th>
            <th className="px-2 py-2 text-right font-medium">Interest</th>
            <th className="px-2 py-2 text-right font-medium">Escrow</th>
            <th className="px-2 py-2 text-right font-medium">Late fee</th>
            <th className="px-2 py-2 text-right font-medium">Unapplied</th>
            <th className="px-2 py-2 text-right font-medium">Total</th>
            <th className="px-2 py-2 text-right font-medium">Method</th>
          </tr>
        </thead>
        <tbody>
          {payments.map((p) => {
            const total =
              p.principalCents + p.interestCents + p.escrowCents + p.lateFeeCents + p.unappliedCents;
            return (
              <tr key={p.id} className="border-t border-border/40">
                <td className="px-2 py-2 whitespace-nowrap">{formatDate(p.paymentDate)}</td>
                <td className="px-2 py-2">
                  <span className={`inline-block rounded-md px-2 py-0.5 text-xs ${PAYMENT_TYPE_TONE[p.paymentType]}`}>
                    {PAYMENT_TYPE_LABEL[p.paymentType]}
                  </span>
                </td>
                <td className="px-2 py-2 text-right text-xs tabular-nums">{fmtCents(p.principalCents)}</td>
                <td className="px-2 py-2 text-right text-xs tabular-nums">{fmtCents(p.interestCents)}</td>
                <td className="px-2 py-2 text-right text-xs tabular-nums">{fmtCents(p.escrowCents)}</td>
                <td className="px-2 py-2 text-right text-xs tabular-nums">{fmtCents(p.lateFeeCents)}</td>
                <td className="px-2 py-2 text-right text-xs tabular-nums">{fmtCents(p.unappliedCents)}</td>
                <td className="px-2 py-2 text-right text-xs font-semibold tabular-nums">{fmtCents(total)}</td>
                <td className="px-2 py-2 text-right text-xs uppercase">{p.paymentMethod}</td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr
            className="border-t-2 border-border bg-muted/30 text-xs"
            data-testid="payment-ledger-totals"
          >
            <td className="px-2 py-2 font-semibold" colSpan={2}>
              Totals · {payments.length} payment{payments.length === 1 ? "" : "s"}
            </td>
            <td className="px-2 py-2 text-right tabular-nums">{fmtCents(totals.principal)}</td>
            <td className="px-2 py-2 text-right tabular-nums">{fmtCents(totals.interest)}</td>
            <td className="px-2 py-2 text-right tabular-nums">{fmtCents(totals.escrow)}</td>
            <td className="px-2 py-2 text-right tabular-nums">{fmtCents(totals.lateFee)}</td>
            <td className="px-2 py-2 text-right tabular-nums">{fmtCents(totals.unapplied)}</td>
            <td className="px-2 py-2 text-right font-semibold tabular-nums">{fmtCents(grandTotal)}</td>
            <td className="px-2 py-2" />
          </tr>
        </tfoot>
      </table>
      </div>
    </>
  );
}

// Compact signed-cents formatter for ledger cells. Negative values render
// with a leading minus + parens (accounting style); zero suppressed to
// "—" to keep the ledger eye-readable.
function fmtCents(cents: number): string {
  if (cents === 0) return "—";
  const abs = Math.abs(cents);
  const dollars = (abs / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return cents < 0 ? `($${dollars})` : `$${dollars}`;
}
