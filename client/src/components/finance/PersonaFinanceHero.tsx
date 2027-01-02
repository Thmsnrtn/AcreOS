import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { motion } from "@/lib/motion-features";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import { usePersona, useTerm, useVocabulary } from "@/hooks/use-persona";
import { plural, usd } from "@/lib/format";
import { staggerContainer, staggerItem } from "@/lib/animations";
import { SmallMultipleTwelveMonth, type MonthBreakdown } from "./SmallMultipleTwelveMonth";
import {
  servicerMetricsFrom,
  type InvestorMetrics,
  type OriginatorMetrics,
  type ServicerBookMetrics,
} from "@shared/notes/personaFinanceMetrics";
import type { RentSnapshot } from "@shared/rental/rentSnapshot";
import type { ProjectPnl } from "@shared/outcomes/projectPnl";
import type { SaleBasis, SaleGroup } from "@shared/outcomes/saleProfit";
import { useFinanceBookFigures } from "@/hooks/use-finance-book-figures";
import { OriginationVolumeStrip } from "./OriginationVolumeStrip";
import { SampleExcludedNote, type SampleExcludedCounts } from "./SampleExcludedNote";
import {
  TrendingUp,
  AlertTriangle,
  CalendarClock,
  Clock,
  Handshake,
  Hammer,
  Home,
  Landmark,
  Lock,
  Wallet,
  Layers,
} from "lucide-react";

interface PortfolioSummary {
  totalNotes: number;
  activeNotes: number;
  totalPortfolioValue: number;
  totalMonthlyPayment: number;
  monthlyCashFlow: { month: string; amount: number }[];
  monthlyBreakdownByType?: MonthBreakdown[];
  delinquentCount?: number;
  delinquencyRate?: number;
  netInflowMtd?: number;
  /** The notes the org bought: their own book, never in the figures above. */
  byBook?: { acquired?: { totalNotes: number } };
  /**
   * Recorded assignment fees (contract_assignments), never a contract price.
   * null = the server could not read them (failed is not empty).
   * avgFeePerClose is null until a deal has closed (no average exists yet).
   */
  assignmentFees?: {
    mtdClosedFees: number;
    pendingCount: number;
    pendingFees: number;
    avgFeePerClose: number | null;
    closedCount: number;
  } | null;
  /**
   * null = unreadable. grossMarginPct is null until something has sold at a
   * known cost; netMtd is null when no sale this month has one. A page left
   * open over an update may hold a summary without the newer fields.
   */
  projects?: (Pick<ProjectPnl, "netMtd" | "grossMarginPct" | "top"> & Partial<ProjectPnl>) | null;
  /** The "Try with sample data" book, left out of every figure above. */
  sampleExcluded?: SampleExcludedCounts;
}

/**
 * Shape of GET /api/tax-certificates/dashboard/summary
 * (server/routes-tax-certificates.ts) — the same real org-scoped aggregate
 * the /redemption-clock header and the Today tax widget read.
 */
interface TaxCertificateSummary {
  asOf: string;
  activeCount: number;
  overdueCount: number;
  within30Count: number;
  within90Count: number;
  totalCapitalCents: number;
}

/**
 * Shape of GET /api/lots/economics-summary (server/routes-lot-basis.ts) —
 * plans on file, lots carrying a share of the parent's cost, and the sales
 * recorded on the lots themselves.
 */
interface LotEconomicsSummary {
  plansCount: number;
  lotsAllocated: number;
  basisAllocatedCents: number;
  /** What the land not in a lot costs; it is in no lot's basis. */
  keptLandCostCents?: number;
  lotsSold: number;
  lotsSoldWithoutPrice: number;
  /** Sold at a known price, with no share of the parent's cost. */
  lotsSoldWithoutCost: number;
  realizedSaleProceedsCents: number;
  /** The lots the gain covers: both a price and a cost are known. */
  lotsWithGain: number;
  realizedGainCents: number | null;
  sampleExcluded?: Partial<SampleExcludedCounts>;
}


/**
 * PersonaFinanceHero — the persona-shaped top-of-Finance tile.
 *
 * The Finance door reframes per investor persona instead of relabeling one
 * generic P&L. Dispatch table:
 *
 *   note_originator → Origination economics (capital deployed, weighted-avg
 *     rate/term, notes written, 12-month origination-volume strip). The lender
 *     building paper. Spread-vs-cost-of-funds is an honest "not tracked" tile.
 *   note_servicer  → Servicing economics (monthly fee income, escrow under
 *     management, serviced-book UPB, payments processed, delinquency). A SERVICE
 *     business — they do not own the notes. No portfolio framing.
 *   note_investor  → Portfolio economics (UPB, performing vs delinquent, book
 *     yield, forward monthly inflow, 12-month principal/interest/late small
 *     multiple). IRR is an honest "not tracked" tile (needs cost basis).
 *   wholesaler     → Assignment fees hero.
 *   tax_delinquent → Certificates book hero (wave V2, ruling #11): deployed
 *     capital, active/overdue counts, deadline buckets — the real org-scoped
 *     /api/tax-certificates/dashboard/summary aggregate. That endpoint is
 *     ownerOrAdmin-gated, so members get an honest access note, never zeros.
 *   subdivider     → Lot economics hero (wave V2, ruling #11): plans on file,
 *     lots allocated/sold, basis allocated vs recorded sale proceeds from
 *     /api/lots/economics-summary.
 *   landlord       → this month's rent from /api/landlord/dashboard, then the
 *     Project P&L hero once a property has sold or is for sale.
 *   fix_flipper    → Project P&L hero.
 *   land_investor / unknown → null (existing land hero stays).
 *
 * Each figure traces to a real stored column or shows an honest empty state —
 * never a fabricated number (money-surface honesty contract).
 */
export function PersonaFinanceHero() {
  const persona = usePersona();
  return (
    <>
      {persona === "landlord" && <RentHero />}
      <BookHero />
    </>
  );
}

function BookHero() {
  const persona = usePersona();
  const propertyPluralLabel = useTerm("entity.property.plural");
  const term = useVocabulary();

  const isOriginator = persona === "note_originator";
  const isServicer = persona === "note_servicer";
  const isInvestor = persona === "note_investor";
  const isNoteBook = isOriginator || isServicer || isInvestor;
  const isWholesaler = persona === "wholesaler";
  const isTaxDelinquent = persona === "tax_delinquent";
  const isSubdivider = persona === "subdivider";
  const isProjects =
    persona === "fix_flipper" ||
    persona === "landlord";

  const {
    data: summary,
    error: summaryError,
    refetch: refetchSummary,
    isRefetching: summaryRefetching,
  } = useQuery<PortfolioSummary>({
    queryKey: ["/api/finance/portfolio-summary"],
    enabled: isNoteBook || isWholesaler || isProjects,
  });
  // The note heroes' figures, computed server-side over the whole book — not
  // derived from the page's capped note list (DEFECT-0171).
  const {
    data: figures,
    error: figuresError,
    refetch: refetchFigures,
    isRefetching: figuresRefetching,
  } = useFinanceBookFigures(isNoteBook);

  // Wave-V2 heroes read their own endpoints (not portfolio-summary), so they
  // dispatch before the summary gate below.
  if (isTaxDelinquent) return <CertificatesBookHero />;
  if (isSubdivider) return <SubdividerLotEconomicsHero />;

  if (!isNoteBook && !isWholesaler && !isProjects) return null;
  // A failed read is an error, not an endless skeleton and not zeros.
  if (!summary && summaryError) {
    return (
      <QueryErrorState
        className="mb-6"
        error={summaryError as Error}
        onRetry={() => void refetchSummary()}
        isRetrying={summaryRefetching}
        title="Couldn't load your finance summary"
        testId="finance-summary-error"
      />
    );
  }
  if (isNoteBook && !figures && figuresError) {
    return (
      <QueryErrorState
        className="mb-6"
        error={figuresError as Error}
        onRetry={() => void refetchFigures()}
        isRetrying={figuresRefetching}
        title="Couldn't load your note book figures"
        testId="finance-figures-error"
      />
    );
  }
  if (!summary || (isNoteBook && !figures)) {
    return (
      <Card className="mb-6 glass-panel">
        <CardContent className="p-6">
          <div className="space-y-4" aria-busy="true" aria-label="Loading finance summary">
            <div className="flex items-center justify-between">
              <div className="space-y-2">
                <Skeleton className="h-3 w-24" announce announceText="Loading your finance summary" />
                <Skeleton className="h-4 w-56" announce={false} />
              </div>
              <Skeleton className="h-5 w-5 rounded" announce={false} />
            </div>
            <div className="grid grid-cols-3 gap-4">
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="space-y-2">
                  <Skeleton className="h-3 w-20" announce={false} />
                  <Skeleton className="h-7 w-24" announce={false} />
                </div>
              ))}
            </div>
          </div>
        </CardContent>
      </Card>
    );
  }

  if (isOriginator && figures) {
    return <OriginatorHero m={figures.originator} />;
  }
  if (isServicer && figures) {
    // Real trailing-12-month collected total from the per-month payment breakdown
    // the summary endpoint already returns (sum of completed-payment dollars).
    const collectedTrailing12 = (summary.monthlyBreakdownByType ?? []).reduce(
      (s, mo) => s + (mo.total || 0),
      0,
    );
    return (
      <ServicerHero
        book={figures.servicer}
        collectedTrailing12={collectedTrailing12}
        delinquencyRate={summary.delinquencyRate ?? null}
      />
    );
  }
  if (isInvestor && figures) {
    return (
      <InvestorHero
        m={figures.investor}
        summary={summary}
      />
    );
  }

  if (isWholesaler) {
    const fees = summary.assignmentFees;
    if (!fees) {
      return (
        <QueryErrorState
          className="mb-6"
          error={new Error("Assignment fees could not be read")}
          onRetry={() => void refetchSummary()}
          isRetrying={summaryRefetching}
          title="Couldn't load your assignment fees"
          testId="assignment-fees-error"
        />
      );
    }
    return (
      <Card className="mb-6 glass-panel">
        <CardContent className="p-6">
          <div className="flex items-center justify-between mb-4">
            <div>
              <p className="text-xs uppercase tracking-wide text-muted-foreground">Assignment fees</p>
              <p className="text-sm text-muted-foreground">Fees recorded on your {term("entity.deal.plural").toLowerCase()} — {term("pipeline.stage.closed").toLowerCase()} this month, pending, and the average per {term("entity.deal").toLowerCase()}.</p>
            </div>
            <Handshake className="w-5 h-5 text-acr-brand" aria-hidden="true" />
          </div>
          <div className="grid grid-cols-3 gap-4">
            <div>
              <p className="text-xs text-muted-foreground">{term("pipeline.stage.closed")} fees (MTD)</p>
              <p className="text-2xl font-bold tabular-nums text-acr-pos" data-testid="text-assignment-mtd">
                {usd(fees.mtdClosedFees, { noCents: true })}
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Fees pending</p>
              <p className="text-2xl font-bold tabular-nums" data-testid="text-assignment-pending">
                {usd(fees.pendingFees, { noCents: true })}
                <span className="text-sm font-normal text-muted-foreground ml-1">
                  ({fees.pendingCount})
                </span>
              </p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground">Avg fee / {term("entity.deal").toLowerCase()}</p>
              <p className="text-2xl font-bold tabular-nums" data-testid="text-assignment-avg">
                {fees.avgFeePerClose === null ? (
                  <>
                    <span aria-hidden="true">—</span>
                    <span className="sr-only">No {term("pipeline.stage.closed").toLowerCase()} {term("entity.deal").toLowerCase()} yet</span>
                  </>
                ) : (
                  usd(fees.avgFeePerClose, { noCents: true })
                )}
              </p>
              {fees.avgFeePerClose === null && (
                <p className="text-[11px] text-muted-foreground/80 mt-0.5" data-testid="text-assignment-avg-empty">
                  No {term("pipeline.stage.closed").toLowerCase()} {term("entity.deal").toLowerCase()} yet
                </p>
              )}
            </div>
          </div>
          <SampleExcludedNote sample={summary.sampleExcluded} />
        </CardContent>
      </Card>
    );
  }

  // Projects persona — flipper / landlord. (Subdivider graduated to its own
  // lot-economics hero above in wave V2.)
  const projects = summary.projects;
  if (!projects) {
    return (
      <QueryErrorState
        className="mb-6"
        error={new Error("Project P&L could not be read")}
        onRetry={() => void refetchSummary()}
        isRetrying={summaryRefetching}
        title="Couldn't load your project P&L"
        testId="projects-pnl-error"
      />
    );
  }
  const uncosted = projects.salesWithoutPurchasePrice ?? 0;
  const [monthMain, ...monthRest] = projects.monthSales ?? [];
  const marginSales = projects.marginSales ?? null;
  // A landlord who has sold nothing and lists nothing has no project to report.
  const nothingToSell = projects.grossMarginPct === null && uncosted === 0 && !monthMain && projects.top.length === 0;
  if (persona === "landlord" && nothingToSell) return null;
  const outsideMargin = projects.salesOutsideMargin ?? 0;
  return (
    <Card className="mb-6 glass-panel">
      <CardContent className="p-6">
        <div className="flex items-center justify-between mb-4">
          <div>
            <p className="text-xs uppercase tracking-wide text-muted-foreground">Project P&L</p>
            <p className="text-sm text-muted-foreground">What sold this month, the margin on it all, and your top {propertyPluralLabel.toLowerCase()}.</p>
          </div>
          <Hammer className="w-5 h-5 text-acr-brand" aria-hidden="true" />
        </div>
        <div className="grid grid-cols-2 gap-4 mb-4">
          <div>
            <p className="text-xs text-muted-foreground" data-testid="text-projects-net-label">
              {monthMain ? SALE_BASIS[monthMain.basis].title : "Net"} (MTD)
            </p>
            {projects.netMtd === null ? (
              <p className="text-2xl font-bold" data-testid="text-projects-net-mtd">
                <span aria-hidden="true">—</span>
                <span className="sr-only">Not known</span>
              </p>
            ) : (
              <p className={`text-2xl font-bold tabular-nums ${projects.netMtd < 0 ? "text-acr-neg" : "text-acr-pos"}`} data-testid="text-projects-net-mtd">
                {usd(projects.netMtd, { noCents: true })}
              </p>
            )}
            {monthMain && (
              <p className="text-[11px] text-muted-foreground/80 mt-0.5" data-testid="text-projects-net-basis">
                {SALE_BASIS[monthMain.basis].caption(monthMain)}
              </p>
            )}
          </div>
          <div>
            <p className="text-xs text-muted-foreground">Margin</p>
            <p className="text-2xl font-bold tabular-nums" data-testid="text-projects-margin">
              {projects.grossMarginPct === null ? (
                <>
                  <span aria-hidden="true">—</span>
                  <span className="sr-only">{uncosted > 0 ? "Not known" : "Nothing sold yet"}</span>
                </>
              ) : (
                `${projects.grossMarginPct.toFixed(1)}%`
              )}
            </p>
            {marginSales && projects.grossMarginPct !== null && (
              <p className="text-[11px] text-muted-foreground/80 mt-0.5" data-testid="text-projects-margin-basis">
                {SALE_BASIS[marginSales.basis].caption(marginSales)}
                {outsideMargin > 0 && ` ${outsideMargin} other ${outsideMargin === 1 ? "sale is" : "sales are"} not in it.`}
              </p>
            )}
            {projects.grossMarginPct === null && uncosted === 0 && (
              <p className="text-[11px] text-muted-foreground/80 mt-0.5" data-testid="text-projects-margin-empty">
                Nothing sold yet
              </p>
            )}
          </div>
        </div>
        {monthRest.map((g) => (
          <p key={g.basis} className="text-xs text-muted-foreground mb-4" data-testid={`text-projects-also-${g.basis}`}>
            Also sold this month: {usd(g.cents / 100, { noCents: true })}. {SALE_BASIS[g.basis].caption(g)}
          </p>
        ))}
        {uncosted > 0 && (
          <p className="text-xs text-muted-foreground mb-4" data-testid="text-projects-uncosted">
            {uncosted} {uncosted === 1 ? "sale has" : "sales have"} no purchase price recorded, so {uncosted === 1 ? "it is" : "they are"} left out of these figures. To add one, open it and edit it there.
          </p>
        )}
        {projects.top.length > 0 ? (
          <ul className="space-y-2" data-testid="list-top-projects">
            {projects.top.map((p) => (
              <li key={p.id} className="flex items-center justify-between gap-3 text-sm">
                <span className="flex items-center gap-2">
                  <span className="capitalize text-xs px-1.5 py-0.5 rounded bg-muted text-muted-foreground">
                    {p.status.replace(/_/g, " ")}
                  </span>
                  <span className="truncate">{p.label}</span>
                </span>
                <span className={`tabular-nums text-right ${p.net < 0 ? "text-acr-neg" : "text-acr-pos"}`}>
                  {usd(p.net, { noCents: true })}
                  <span className="ml-1 text-[11px] font-sans text-muted-foreground">
                    {p.projected ? "asking price" : "sale price"} less {p.basis === "some_costs" || p.basis === "all_costs" ? "costs recorded so far" : "purchase"}
                  </span>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
            No unsold {propertyPluralLabel.toLowerCase()} with a purchase price and an asking price yet.
          </div>
        )}
        <SampleExcludedNote sample={summary.sampleExcluded} />
      </CardContent>
    </Card>
  );
}

/** What each figure is, by how much is known about the sales in it. */
const SALE_BASIS: Record<SaleBasis, { title: string; caption: (g: SaleGroup) => string }> = {
  all_costs: {
    title: "Net",
    caption: (g) => `${plural(g.sales, "rehab sale")}, after every recorded cost.`,
  },
  some_costs: {
    title: "Before costs not recorded",
    caption: (g) => `${plural(g.sales, "rehab sale")}. Not recorded${g.sales === 1 ? "" : " on one or more of them"}, so not taken off: ${g.missing.join(", ")}.`,
  },
  price_only: {
    title: "Sale price less purchase",
    caption: (g) => `${plural(g.sales, "sale")} with no rehab project. Only the purchase price and any recorded closing costs are taken off.`,
  },
};

interface LandlordDashboard {
  hasData: boolean;
  rent?: RentSnapshot;
}

/** A landlord's month: rent in, rent charged, and what is late. */
function RentHero() {
  const q = useQuery<LandlordDashboard>({ queryKey: ["/api/landlord/dashboard"] });
  if (q.isLoadingError) {
    return (
      <QueryErrorState
        className="mb-6"
        error={q.error}
        onRetry={() => void q.refetch()}
        isRetrying={q.isRefetching}
        title="Couldn't load your rent"
        testId="finance-rent-error"
      />
    );
  }
  if (!q.data) {
    return (
      <HeroFrame eyebrow="Rent" blurb="This month's rent, across your leases." icon={Home}>
        <div className="grid grid-cols-3 gap-4" aria-busy="true">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-12 w-full" announce={i === 0} announceText="Loading your rent" />
          ))}
        </div>
      </HeroFrame>
    );
  }
  const { rent } = q.data;
  const stats = rent && [
    { id: "collected", label: "Collected this month", cents: rent.collectedCents, tone: "text-acr-pos", note: plural(rent.activeLeases, "active lease") },
    { id: "billed", label: "Charged this month", cents: rent.billedCents, tone: "", note: rent.billedCents > 0 ? null : "No charges posted for this month yet" },
    { id: "late", label: "Late", cents: rent.lateCents, tone: rent.lateCents > 0 ? "text-acr-neg" : "", note: rent.lateCents > 0 ? `On ${plural(rent.lateLeases, "lease")}, from any month` : "Nothing past its due date" },
  ];
  const held = rent && (rent.activeLeases > 0 || rent.lateCents > 0 || rent.collectedCents !== 0 || rent.billedCents !== 0);
  return (
    <HeroFrame eyebrow="Rent" blurb="This month's rent, across your leases." icon={Home}>
      {held && stats ? (
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          {stats.map((s) => (
            <div key={s.id}>
              <p className="text-xs text-muted-foreground">{s.label}</p>
              <p className={`text-2xl font-bold tabular-nums ${s.tone}`} data-testid={`text-rent-${s.id}`}>{usd(s.cents / 100, { noCents: s.cents % 100 === 0 })}</p>
              {s.note && <p className="text-[11px] text-muted-foreground/80 mt-0.5">{s.note}</p>}
            </div>
          ))}
        </div>
      ) : (
        <p className="text-sm text-muted-foreground" data-testid="text-rent-empty">
          No active lease on file yet. Add one and its rent shows here.
        </p>
      )}
      <SampleExcludedNote sample={{ leases: rent?.sampleLeases }} testId="text-rent-sample-excluded" />
      <Button asChild variant="outline" size="sm" className="mt-4">
        <Link href="/rent-roll" data-testid="link-finance-rent-roll">Open rent roll</Link>
      </Button>
    </HeroFrame>
  );
}

// ── Shared sub-pieces ────────────────────────────────────────────────────

/** A "not tracked yet" tile for figures RangeMeridian doesn't yet store. Honest empty. */
function NotTrackedStat({ label, why, testId }: { label: string; why: string; testId?: string }) {
  return (
    <div>
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-base font-medium text-muted-foreground" data-testid={testId}>
        Not tracked yet
      </p>
      <p className="text-[11px] text-muted-foreground/80 mt-0.5">{why}</p>
    </div>
  );
}

function HeroFrame({
  eyebrow,
  blurb,
  icon: Icon,
  children,
}: {
  eyebrow: string;
  blurb: string;
  icon: typeof Landmark;
  children: ReactNode;
}) {
  return (
    <Card className="mb-6 glass-panel">
      <CardContent className="p-6">
        <div className="flex items-center justify-between mb-4">
          <div>
            <p className="text-xs uppercase tracking-wide text-muted-foreground">{eyebrow}</p>
            <p className="text-sm text-muted-foreground">{blurb}</p>
          </div>
          <Icon className="w-5 h-5 text-acr-brand" aria-hidden="true" />
        </div>
        {children}
      </CardContent>
    </Card>
  );
}

/**
 * Loading skeleton for the self-fetching wave-V2 heroes (certificates book,
 * lot economics). Mirrors the note-book skeleton shape above: eyebrow +
 * blurb + icon row, then a stat-tile grid.
 */
function HeroLoadingSkeleton({ label }: { label: string }) {
  return (
    <Card className="mb-6 glass-panel">
      <CardContent className="p-6">
        <div className="space-y-4" aria-busy="true" aria-label={label}>
          <div className="flex items-center justify-between">
            <div className="space-y-2">
              <Skeleton className="h-3 w-24" announce announceText={label} />
              <Skeleton className="h-4 w-56" announce={false} />
            </div>
            <Skeleton className="h-5 w-5 rounded" announce={false} />
          </div>
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <div key={i} className="space-y-2">
                <Skeleton className="h-3 w-20" announce={false} />
                <Skeleton className="h-7 w-24" announce={false} />
              </div>
            ))}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}

// ── note_originator ──────────────────────────────────────────────────────
function OriginatorHero({ m }: { m: OriginatorMetrics }) {
  return (
    <HeroFrame
      eyebrow="Origination"
      blurb="Capital deployed into paper, the blended terms you're writing, and your volume over twelve months."
      icon={Landmark}
    >
      <motion.div
        className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4"
        variants={staggerContainer}
        initial="hidden"
        animate="visible"
      >
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Capital deployed</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-orig-capital">
            {usd(m.capitalDeployed, { noCents: true })}
          </p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Notes written</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-orig-count">
            {m.notesOriginated}
          </p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Wtd-avg rate</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-orig-rate">
            {m.wtdAvgRate != null ? `${m.wtdAvgRate.toFixed(2)}%` : "—"}
          </p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Wtd-avg term</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-orig-term">
            {m.wtdAvgTermMonths != null ? `${Math.round(m.wtdAvgTermMonths)} mo` : "—"}
          </p>
        </motion.div>
      </motion.div>

      {/* Spread vs cost of funds — honest "not tracked" tile. */}
      <div className="mb-4 rounded-card bg-muted/30 p-3">
        <NotTrackedStat
          label="Spread vs cost of funds"
          why="RangeMeridian doesn't store your cost of capital yet — add it to see origination spread."
          testId="text-orig-spread"
        />
      </div>

      {m.hasOriginationDates ? (
        <OriginationVolumeStrip data={m.volumeByMonth} />
      ) : (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
          No origination dates on file yet — write or import notes to chart monthly volume.
        </div>
      )}
    </HeroFrame>
  );
}

// ── note_servicer ────────────────────────────────────────────────────────
function ServicerHero({
  book,
  collectedTrailing12,
  delinquencyRate,
}: {
  book: ServicerBookMetrics;
  collectedTrailing12: number;
  delinquencyRate: number | null;
}) {
  const m = servicerMetricsFrom(book, collectedTrailing12, delinquencyRate);
  return (
    <HeroFrame
      eyebrow="Servicing book"
      blurb="A service business: fee income, escrow you hold, the book you service, and how it's paying."
      icon={Wallet}
    >
      <motion.div
        className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4"
        variants={staggerContainer}
        initial="hidden"
        animate="visible"
      >
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Fee income / mo</p>
          {m.hasFeeSchedule ? (
            <p className="text-2xl font-bold tabular-nums text-acr-pos" data-testid="text-svc-fee-income">
              {usd(m.monthlyFeeIncome, { noCents: true })}
            </p>
          ) : (
            <p className="text-base font-medium text-muted-foreground" data-testid="text-svc-fee-income">
              Not tracked yet
            </p>
          )}
          {!m.hasFeeSchedule && (
            <p className="text-[11px] text-muted-foreground/80 mt-0.5">
              Set a servicing fee on your notes to see recurring income.
            </p>
          )}
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Escrow under mgmt</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-svc-escrow">
            {usd(m.escrowUnderManagement, { noCents: true })}
          </p>
          <p className="text-[11px] text-muted-foreground/80 mt-0.5 tabular-nums">
            {m.escrowAccounts} {m.escrowAccounts === 1 ? "account" : "accounts"}
          </p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Serviced book</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-svc-book">
            {usd(m.servicedUpb, { noCents: true })}
          </p>
          <p className="text-[11px] text-muted-foreground/80 mt-0.5 tabular-nums">
            {m.servicedBookCount} {m.servicedBookCount === 1 ? "note" : "notes"}
          </p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Delinquency</p>
          {m.delinquencyRate != null ? (
            <p
              className={`text-2xl font-bold tabular-nums ${m.delinquencyRate > 0 ? "text-acr-neg" : "text-acr-pos"}`}
              data-testid="text-svc-delinquency"
            >
              {m.delinquencyRate.toFixed(1)}%
            </p>
          ) : (
            <p className="text-base font-medium text-muted-foreground" data-testid="text-svc-delinquency">
              No active book
            </p>
          )}
        </motion.div>
      </motion.div>

      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <Layers className="w-3.5 h-3.5" aria-hidden="true" />
        <span className="tabular-nums">{usd(m.collectedTrailing12, { noCents: true })}</span>
        {" "}collected through the book over the last twelve months.
      </div>
    </HeroFrame>
  );
}

// ── note_investor ────────────────────────────────────────────────────────
function InvestorHero({
  m,
  summary,
}: {
  m: InvestorMetrics;
  summary: PortfolioSummary;
}) {
  const breakdown = summary.monthlyBreakdownByType || [];
  // Flat per-month delinquency strip at the current rate — we don't keep a
  // month-by-month delinquency history, so the strip indicates "where it
  // stands today" alongside the bars rather than implying a trend we can't back.
  const rate = m.activeCount > 0 ? (m.delinquentCount / m.activeCount) * 100 : 0;
  const flatStrip = breakdown.length > 0 ? breakdown.map(() => rate) : undefined;
  return (
    <HeroFrame
      eyebrow="Note portfolio"
      blurb={
        (summary.byBook?.acquired?.totalNotes ?? 0) > 0
          ? "The loans you wrote yourself: outstanding principal, how they're performing, and what they pay you each month. Notes you acquired are counted below."
          : "The paper you hold: outstanding principal, how it's performing, and what it pays you each month."
      }
      icon={TrendingUp}
    >
      <motion.div
        className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4"
        variants={staggerContainer}
        initial="hidden"
        animate="visible"
      >
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Outstanding principal</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-inv-upb">
            {usd(m.principalOutstanding, { noCents: true })}
          </p>
          <p className="text-[11px] text-muted-foreground/80 mt-0.5" data-testid="text-inv-upb-scope">
            {m.activeCount} open {m.activeCount === 1 ? "note" : "notes"}
            {m.lateBalance > 0 ? ` · ${usd(m.lateBalance, { noCents: true })} of it late` : ""}
            {m.excludedText ? ` · excludes ${m.excludedText}` : ""}
          </p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Performing</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-inv-performing">
            <span className={m.delinquentCount > 0 ? "text-acr-pos" : ""}>{m.performingCount}</span>
            <span className="text-sm font-normal text-muted-foreground ml-1">/ {m.activeCount}</span>
          </p>
          {m.delinquentCount > 0 && (
            <p className="text-[11px] text-acr-neg mt-0.5 tabular-nums">
              {m.delinquentCount} late
            </p>
          )}
          {m.unknownCount > 0 && (
            <p className="text-[11px] text-muted-foreground mt-0.5 tabular-nums">
              {m.unknownCount} with no due date
            </p>
          )}
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Book yield</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-inv-yield">
            {m.bookYield != null ? `${m.bookYield.toFixed(2)}%` : "—"}
          </p>
          <p className="text-[11px] text-muted-foreground/80 mt-0.5">Coupon, UPB-weighted</p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Forecast inflow / mo</p>
          <p className="text-2xl font-bold tabular-nums text-acr-pos" data-testid="text-inv-inflow">
            {usd(m.forecastMonthlyInflow, { noCents: true })}
          </p>
        </motion.div>
      </motion.div>

      {/* IRR — honest "not tracked" tile (needs each note's acquisition cost basis). */}
      <div className="mb-4 rounded-card bg-muted/30 p-3">
        <NotTrackedStat
          label="IRR / yield-to-cost"
          why="Needs what you paid for each note — record acquisition cost to compute true IRR."
          testId="text-inv-irr"
        />
      </div>

      {breakdown.length > 0 ? (
        <SmallMultipleTwelveMonth data={breakdown} delinquencyRate={flatStrip} />
      ) : (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
          No payments collected yet — once cash starts flowing you'll see twelve months of principal, interest, and late fees here.
        </div>
      )}
    </HeroFrame>
  );
}

// ── tax_delinquent (wave V2, ruling #11) ─────────────────────────────────
function CertificatesBookHero() {
  const { data, isLoading, error, refetch, isRefetching } = useQuery<TaxCertificateSummary>({
    queryKey: ["/api/tax-certificates/dashboard/summary"],
  });

  if (isLoading) {
    return <HeroLoadingSkeleton label="Loading certificates book" />;
  }

  // The endpoint is ownerOrAdmin-gated (routes-tax-certificates.ts). A member
  // hitting 403 gets an honest suppressed state — never zeros presented as
  // the org's book (money-surface honesty contract).
  const errMessage = error instanceof Error ? error.message : "";
  if (error && (errMessage.includes("403") || errMessage.toLowerCase().includes("forbidden"))) {
    return (
      <HeroFrame
        eyebrow="Certificates book"
        blurb="Deployed capital and redemption exposure across your certificate book."
        icon={Clock}
      >
        <div className="flex items-center gap-2 text-sm text-muted-foreground" data-testid="text-certs-restricted">
          <Lock className="w-4 h-4" aria-hidden="true" />
          Certificate economics is visible to org owners and admins only — ask your org owner if you need access.
        </div>
      </HeroFrame>
    );
  }

  if (error || !data) {
    return (
      <div className="mb-6">
        <QueryErrorState
          compact
          error={error instanceof Error ? error : null}
          onRetry={() => refetch()}
          isRetrying={isRefetching}
          title="Couldn't load your certificates book"
          testId="certs-hero-error"
        />
      </div>
    );
  }

  if (data.activeCount === 0) {
    return (
      <div className="mb-6">
        <EmptyState
          icon={Clock}
          headline="No active certificates"
          subtitle="Track the tax certificates or deeds you hold and this hero shows deployed capital, what's overdue, and the redemption deadlines coming due."
          cta={{ label: "Open redemption clock", href: "/redemption-clock", "data-testid": "certs-hero-empty-clock" }}
          secondaryCta={{ label: "Auction worksheet", href: "/auction-worksheet", "data-testid": "certs-hero-empty-auction" }}
          actionIcon={null}
          framed
          testId="certs-hero-empty"
        />
      </div>
    );
  }

  return (
    <HeroFrame
      eyebrow="Certificates book"
      blurb="Capital deployed into certificates, what's overdue, and the redemption deadlines coming at you."
      icon={Clock}
    >
      <motion.div
        className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4"
        variants={staggerContainer}
        initial="hidden"
        animate="visible"
      >
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Capital deployed</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-certs-capital">
            {usd(data.totalCapitalCents / 100, { noCents: true })}
          </p>
          <p className="text-[11px] text-muted-foreground/80 mt-0.5">Active certificates at purchase</p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Active certificates</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-certs-active">
            {data.activeCount}
          </p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Overdue</p>
          <p
            className={`text-2xl font-bold tabular-nums ${data.overdueCount > 0 ? "text-acr-neg" : "text-acr-pos"}`}
            data-testid="text-certs-overdue"
          >
            {data.overdueCount}
          </p>
          <p className="text-[11px] text-muted-foreground/80 mt-0.5">
            {data.overdueCount > 0 ? "past redemption deadline" : "none past deadline"}
          </p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Due in 30 days</p>
          <p
            className={`text-2xl font-bold tabular-nums ${data.within30Count > 0 ? "text-acr-warn" : ""}`}
            data-testid="text-certs-due30"
          >
            {data.within30Count}
          </p>
          <p className="text-[11px] text-muted-foreground/80 mt-0.5">redemption deadlines</p>
        </motion.div>
      </motion.div>

      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <CalendarClock className="w-3.5 h-3.5" aria-hidden="true" />
        <span className="tabular-nums">{data.within90Count}</span>
        {data.within90Count === 1 ? " redemption deadline lands" : " redemption deadlines land"} inside the next ninety days.
      </div>
    </HeroFrame>
  );
}

// ── subdivider (wave V2, ruling #11) ─────────────────────────────────────
function SubdividerLotEconomicsHero() {
  const { data, isLoading, error, refetch, isRefetching } = useQuery<LotEconomicsSummary>({
    queryKey: ["/api/lots/economics-summary"],
  });

  if (isLoading) {
    return <HeroLoadingSkeleton label="Loading lot economics" />;
  }

  if (error || !data) {
    return (
      <div className="mb-6">
        <QueryErrorState
          compact
          error={error instanceof Error ? error : null}
          onRetry={() => refetch()}
          isRetrying={isRefetching}
          title="Couldn't load your lot economics"
          testId="lots-hero-error"
        />
      </div>
    );
  }

  if (data.plansCount === 0 && data.lotsAllocated === 0 && data.lotsSold === 0) {
    return (
      <div className="mb-6">
        <EmptyState
          icon={Layers}
          headline="No subdivision plans yet"
          subtitle="Sketch lot lines on a parent parcel's Subdivision tab and allocate its basis across child lots — plans, basis, and lot sales roll up here."
          cta={{ label: "Open your parcels", href: "/properties", "data-testid": "lots-hero-empty-parcels" }}
          secondaryCta={{ label: "Lot pricing rules", href: "/lot-pricing", "data-testid": "lots-hero-empty-pricing" }}
          actionIcon={null}
          framed
          testId="lots-hero-empty"
        />
        <SampleExcludedNote sample={data.sampleExcluded} />
      </div>
    );
  }

  const gain = data.realizedGainCents;
  const lots = (n: number) => `${n} lot${n === 1 ? "" : "s"}`;
  const unpriced = data.lotsSoldWithoutPrice > 0 ? `Sold price not recorded on ${lots(data.lotsSoldWithoutPrice)}` : null;
  const unknownGain = [
    unpriced && `${unpriced}.`,
    data.lotsSoldWithoutCost > 0 && `No basis allocated to ${lots(data.lotsSoldWithoutCost)} sold.`,
  ].filter(Boolean).join(" ");
  return (
    <HeroFrame
      eyebrow="Lot economics"
      blurb="Plans on file, parent basis spread across child lots, and what sold lots brought back."
      icon={Layers}
    >
      <motion.div
        className="grid grid-cols-2 md:grid-cols-4 gap-4 mb-4"
        variants={staggerContainer}
        initial="hidden"
        animate="visible"
      >
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Subdivision plans</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-lots-plans">
            {data.plansCount}
          </p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Lots allocated</p>
          <p className="text-2xl font-bold tabular-nums" data-testid="text-lots-allocated">
            {data.lotsAllocated}
          </p>
          <p className="text-[11px] text-muted-foreground/80 mt-0.5 tabular-nums">
            {data.lotsSold} sold
          </p>
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Basis allocated</p>
          {data.lotsAllocated > 0 ? (
            <p className="text-2xl font-bold tabular-nums" data-testid="text-lots-basis">
              {usd(data.basisAllocatedCents / 100, { noCents: true })}
            </p>
          ) : (
            <p className="text-base font-medium text-muted-foreground" data-testid="text-lots-basis">
              Not allocated yet
            </p>
          )}
          {data.lotsAllocated === 0 && (
            <p className="text-[11px] text-muted-foreground/80 mt-0.5">
              Allocate the parent's basis across child lots to see it here.
            </p>
          )}
          {(data.keptLandCostCents ?? 0) > 0 && (
            <p className="text-[11px] text-muted-foreground/80 mt-0.5 tabular-nums" data-testid="text-lots-kept-land">
              {usd((data.keptLandCostCents ?? 0) / 100, { noCents: true })} more is on land not in a lot.
            </p>
          )}
        </motion.div>
        <motion.div variants={staggerItem}>
          <p className="text-xs text-muted-foreground">Sale proceeds</p>
          {data.lotsSold > data.lotsSoldWithoutPrice ? (
            <p className="text-2xl font-bold tabular-nums text-acr-pos" data-testid="text-lots-proceeds">
              {usd(data.realizedSaleProceedsCents / 100, { noCents: true })}
            </p>
          ) : (
            <p className="text-base font-medium text-muted-foreground" data-testid="text-lots-proceeds">
              {data.lotsSold > 0 ? "Not recorded" : "No sales yet"}
            </p>
          )}
          {(data.lotsSold === 0 || unpriced) && (
            <p className="text-[11px] text-muted-foreground/80 mt-0.5">
              {unpriced ?? "Open a lot, edit it, set its status to Sold and enter the sold price."}
            </p>
          )}
        </motion.div>
      </motion.div>

      {data.lotsSold > 0 ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Layers className="w-3.5 h-3.5" aria-hidden="true" />
          <p data-testid="text-lots-gain">
            {gain === null ? (
              "Gain not known yet."
            ) : (
              <>
                <span className={`tabular-nums ${gain < 0 ? "text-acr-neg" : "text-acr-pos"}`}>
                  {usd(gain / 100, { noCents: true })}
                </span>
                {" "}realized over allocated basis across {data.lotsWithGain} sold {data.lotsWithGain === 1 ? "lot" : "lots"}.
              </>
            )}
            {unknownGain && ` ${unknownGain}`}
          </p>
        </div>
      ) : (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <AlertTriangle className="w-3.5 h-3.5" aria-hidden="true" />
          No lot sales recorded yet — the gain shows once a lot with allocated basis is marked sold.
        </div>
      )}
      <SampleExcludedNote sample={data.sampleExcluded} />
    </HeroFrame>
  );
}
