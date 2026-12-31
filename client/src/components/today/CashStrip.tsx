import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { DollarSign, TrendingUp, Banknote, ArrowRight, type LucideIcon } from "lucide-react";
import { usd, dollarsCompact, plural } from "@/lib/format";
import { KpiSparkline } from "./KpiSparkline";

interface CashStripProps {
  isLoading: boolean;
  /**
   * The server withheld the money: it could not tell the real book from the
   * sample one. Every figure is unknown, so none is drawn — no "—", no "0
   * active", which would read as a measured nothing.
   */
  unavailable?: boolean;
  cashOnHand: number; // dollars due on the notes they originated, next 90 days (not cash held)
  openDealsValue: number; // dollars (pipeline value)
  openDealsCount: number;
  pendingPayments30: number; // dollars projected next 30d
  lateCount: number;
  /** The notes they bought: a second book, shown under its own name. null = it could not be read. */
  acquired?: AcquiredBookToday | null;
  /**
   * 90-day weekly history for the three sparklines, handed down from the ONE
   * Today read. An empty or missing series means "no honest history to plot"
   * and the sparkline draws nothing.
   */
  history?: CashStripHistory;
}

export interface AcquiredBookToday {
  activeNotes: number;
  lateCount: number;
  /** Notes with no due date to judge by. */
  undeterminableCount: number;
  pendingPayments30: number; // dollars
  pendingPayments90: number; // dollars
}

interface CashStripHistory {
  cashHistory?: number[];
  openDealsValueHistory?: number[];
  pendingPayments30History?: number[];
}

// The history used to be fetched here by a query of this component's own on
// the bare ["/api/today"] key, commented "shares cache with today.tsx — no
// extra request". It did not: the page reads ["/api/today", "?since=…&tz=…"],
// a different key, so this was a second full Today request on every visit,
// spent against the same 10-a-minute cap as the first (staging walk,
// 2026-12-05). The page now hands the series down from the one read it made.
// One-row financial summary, drawn as a ledger band rather than a card
// (Fieldstone redesign): hairline rules above and below, three columns split
// by thin dividers, the figure in large tabular Inter so the numbers scan.
// The metrics and their labels are exactly what /api/today computes: the first
// is every note payment due in the next 90 days, on the notes they originated.
// It read "Cash position" until 2026-12-30, which is money already held.
/**
 * The strip's title row. Shared by the loading and loaded states so the two
 * are byte-identical above the card — a header that only appears once the
 * data lands is itself a layout shift.
 */
function CashStripHeader() {
  return (
    <div className="flex items-center justify-between mb-4">
      <h2 className="acr-section-h2 text-section-h2">Cash</h2>
      <Button asChild variant="ghost" size="sm" className="gap-1 text-xs">
        <Link href="/finance">
          View finance <ArrowRight className="w-3 h-3" aria-hidden="true" />
        </Link>
      </Button>
    </div>
  );
}

export function CashStrip({
  isLoading,
  unavailable,
  cashOnHand,
  openDealsValue,
  openDealsCount,
  pendingPayments30,
  lateCount,
  acquired,
  history,
}: CashStripProps) {
  const cashHistory = history?.cashHistory ?? [];
  const openDealsHistory = history?.openDealsValueHistory ?? [];
  const pendingHistory = history?.pendingPayments30History ?? [];

  if (isLoading) {
    // Shaped like the loaded band — label, figure, caption per column — from
    // the same grid, so the strip does not grow when the data lands.
    return (
      <div data-testid="section-cash-strip">
        <CashStripHeader />
        <div className={BAND} aria-hidden="true">
          {[0, 1, 2].map((i) => (
            <div key={i} className={cellClass(i)}>
              <Skeleton className="h-3 w-24" />
              <Skeleton className="h-7 w-28 mt-2" />
              <Skeleton className="h-3 w-20 mt-2" />
            </div>
          ))}
        </div>
      </div>
    );
  }

  if (unavailable) {
    return (
      <div data-testid="section-cash-strip">
        <CashStripHeader />
        <p data-testid="cash-strip-unavailable" role="status" className="border-y border-border py-4 text-sm text-muted-foreground">
          Money figures are unavailable right now: your own deals and notes could not be told apart from the sample data.
          Nothing here is a zero. Refresh in a moment.
        </p>
      </div>
    );
  }

  return (
    <div data-testid="section-cash-strip">
      <CashStripHeader />
      <dl className={BAND}>
        <Metric
          index={0}
          icon={Banknote}
          label="Note payments due"
          value={cashOnHand > 0 ? usd(cashOnHand, { noCents: true }) : "—"}
          caption="next 90 days"
          spark={<KpiSparkline data={cashHistory} label="Note payments received per week, last 90 days" />}
        />
        <Metric
          index={1}
          icon={DollarSign}
          label="Open deals"
          value={openDealsValue > 0 ? dollarsCompact(openDealsValue * 100) : "—"}
          caption={<span className="tabular-nums">{openDealsCount} active</span>}
          spark={<KpiSparkline data={openDealsHistory} label="Open deals value (90d weekly)" />}
        />
        <Metric
          index={2}
          icon={TrendingUp}
          label="Pending payments"
          value={pendingPayments30 > 0 ? usd(pendingPayments30, { noCents: true }) : "—"}
          caption={
            <span className="inline-flex items-center gap-1.5 tabular-nums">
              next 30 days
              {lateCount > 0 && (
                <Badge
                  variant="secondary"
                  className="bg-acr-neg-soft text-acr-neg-soft-ink text-micro py-0 px-1.5 tabular-nums"
                >
                  {lateCount} late
                </Badge>
              )}
            </span>
          }
          spark={<KpiSparkline data={pendingHistory} label="Pending payments next 30d (90d weekly)" />}
        />
      </dl>
      {acquired === null && (
        <p className="mt-2 text-caption text-muted-foreground" role="status" data-testid="cash-strip-acquired">
          The notes you bought couldn&apos;t be read just now, so they are not in these figures.
        </p>
      )}
      {acquired && acquired.activeNotes > 0 && (
        <p className="mt-2 text-caption text-muted-foreground tabular-nums" data-testid="cash-strip-acquired">
          Not included above: {plural(acquired.activeNotes, "note")} you bought,{" "}
          {usd(acquired.pendingPayments30, { noCents: true })} scheduled in the next 30 days and{" "}
          {usd(acquired.pendingPayments90, { noCents: true })} in 90 days
          {acquired.lateCount > 0 && <>, {acquired.lateCount} past due</>}.
        </p>
      )}
    </div>
  );
}

/** Hairline-ruled band; two columns on a phone (the third spans), three from sm. */
const BAND = "grid grid-cols-2 sm:grid-cols-3 border-y border-border";

function cellClass(index: number) {
  return [
    "min-w-0 py-4 sm:py-5",
    index === 0 ? "pr-4 sm:pr-6" : "",
    index === 1 ? "pl-4 sm:px-6 border-l border-border" : "",
    // Third metric: full width under the first two on a phone, its own
    // column from sm.
    index === 2 ? "col-span-2 sm:col-span-1 border-t sm:border-t-0 sm:border-l border-border sm:pl-6" : "",
  ].join(" ");
}

function Metric({
  index,
  icon: Icon,
  label,
  value,
  caption,
  spark,
}: {
  index: number;
  icon: LucideIcon;
  label: string;
  value: string;
  caption: React.ReactNode;
  spark: React.ReactNode;
}) {
  return (
    <div className={cellClass(index)}>
      <dt className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <Icon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
        {label}
      </dt>
      <dd className="mt-1.5 flex items-end justify-between gap-3">
        <span className="text-2xl md:text-[28px] leading-none font-semibold tracking-tight tabular-nums text-foreground">
          {value}
        </span>
        {spark}
      </dd>
      <dd className="mt-1.5 text-caption text-muted-foreground">{caption}</dd>
    </div>
  );
}
