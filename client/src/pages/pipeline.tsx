import { useEffect, useState, lazy, Suspense } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchJsonArray } from "@/lib/queryClient";
import { PageShell } from "@/components/page-shell";
import { useTerm } from "@/hooks/use-persona";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import {
  GitBranch,
  Users,
  Map,
  Briefcase,
  Mail,
  TrendingUp,
  TrendingDown,
  Clock,
  DollarSign,
  ChevronRight,
  Flame,
  AlertTriangle,
} from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { QueryErrorState } from "@/components/query-error-state";
import { ConversionFunnel, type FunnelStage } from "@/components/ui/conversion-funnel";
import { dollarsCompact, plural } from "@/lib/format";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { openDealsValue } from "@shared/deals/dealValue";
import { funnelStageCounts, isActiveDeal, isClosedDeal, isHotDeal, isOpenLead } from "@/lib/pipelineFunnel";
import "./today.css";

// All embedded tab content is lazy. Opening /pipeline used to ship
// DealsPage (~2,234 LOC) + LeadsPage + PropertiesPage + CampaignsPage in
// the parent's chunk. Each tab now loads on click via Suspense fallback.
const DealsPage = lazy(() => import("@/pages/deals"));
const LeadsPage = lazy(() => import("@/pages/leads"));
const PropertiesPage = lazy(() => import("@/pages/properties"));
const CampaignsPage = lazy(() => import("@/pages/campaigns"));

type TabValue = "board" | "leads" | "properties" | "deals" | "outreach";

function getTabFromHash(): TabValue {
  const hash = window.location.hash.replace("#", "") as TabValue;
  if (["board", "leads", "properties", "deals", "outreach"].includes(hash)) {
    return hash;
  }
  return "board";
}

function TabFallback() {
  return (
    <div
      className="flex items-center justify-center py-20"
      role="status"
      aria-live="polite"
    >
      <div className="animate-pulse text-muted-foreground text-sm">Loading…</div>
    </div>
  );
}

// ─── Pipeline Intelligence Header ─────────────────────────────────────────────

interface Lead {
  id: number;
  status: string;
  score?: number | null;
  lastContactedAt?: string | null;
  updatedAt?: string | null;
}

interface Deal {
  id: number;
  status: string;
  // Postgres numerics arrive as text.
  acceptedAmount?: string | number | null;
  offerAmount?: string | number | null;
  offerDate?: string | null;
  updatedAt?: string | null;
}

// The stages, their theme-token colors and every status filter below live in
// @/lib/pipelineFunnel, keyed off the shared lifecycle vocabulary.
function PipelineIntelligenceHeader({ leads, deals }: { leads: Lead[]; deals: Deal[] }) {
  const stageCounts = funnelStageCounts(leads);
  const totalLeads = leads.filter(isOpenLead).length;

  const activeDeals = deals.filter(isActiveDeal);
  const openValue = openDealsValue(deals);
  const closedDeals = deals.filter(isClosedDeal);
  const closedValue = closedDeals.reduce((s, d) => s + Number(d.acceptedAmount || 0), 0);
  const closedWithoutPrice = closedDeals.filter((d) => !Number(d.acceptedAmount)).length;

  // Stalled deals: not updated in 14+ days
  const now = new Date();
  const stalledDeals = activeDeals.filter((d) => {
    if (!d.updatedAt) return false;
    const daysStale = (now.getTime() - new Date(d.updatedAt).getTime()) / (1000 * 60 * 60 * 24);
    return daysStale > 14;
  }).length;

  // Hot deals: accepted or in escrow
  const hotDeals = deals.filter(isHotDeal).length;

  // Average lead score
  const scoredLeads = leads.filter((l) => l.score != null);
  const avgScore = scoredLeads.length > 0
    ? Math.round(scoredLeads.reduce((s, l) => s + (l.score ?? 0), 0) / scoredLeads.length)
    : null;

  if (leads.length === 0 && deals.length === 0) return null;

  return (
    <div className="space-y-3" data-testid="pipeline-intelligence-header">
      {/* Funnel visualization */}
      <Card className="border-primary/10 bg-card">
        <CardContent className="p-4">
          <div className="flex items-center justify-between mb-3">
            <div className="flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-primary" aria-hidden="true" />
              <span className="font-semibold text-sm">Pipeline funnel</span>
            </div>
            <div className="flex items-center gap-3 text-xs text-muted-foreground">
              <span><span className="tabular-nums">{totalLeads}</span> active leads</span>
              {openValue.cents > 0 && (
                <span className="text-primary font-medium tabular-nums">
                  {dollarsCompact(openValue.cents)} pipeline
                </span>
              )}
            </div>
          </div>

          <ConversionFunnel
            stages={stageCounts.map<FunnelStage>((s) => ({
              key: s.key,
              label: s.label,
              count: s.count,
              color: s.color,
            }))}
          />
        </CardContent>
      </Card>

      {/* Velocity metrics — semantic --acr-* tones so all five themes
          re-skin automatically. brand=hot, warn=stalled, accent=value,
          pos=closed, brand-soft=quality */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2" role="group" aria-label="Pipeline velocity metrics">
        {hotDeals > 0 && (
          <div className="flex items-center gap-2 rounded-card border border-acr-brand/30 bg-acr-brand-soft px-3 py-2">
            <Flame className="w-4 h-4 text-acr-brand shrink-0" aria-hidden="true" />
            <div>
              <p className="text-xs font-semibold tabular-nums">{hotDeals} hot</p>
              <p className="text-micro text-muted-foreground">accepted / in escrow</p>
            </div>
          </div>
        )}
        {stalledDeals > 0 && (
          <div className="flex items-center gap-2 rounded-card border border-acr-warn/30 bg-acr-warn-soft px-3 py-2">
            <AlertTriangle className="w-4 h-4 text-acr-warn shrink-0" aria-hidden="true" />
            <div>
              <p className="text-xs font-semibold tabular-nums">{stalledDeals} stalled</p>
              <p className="text-micro text-muted-foreground">14+ days idle</p>
            </div>
          </div>
        )}
        {openValue.count > 0 && (
          <div className="flex items-center gap-2 rounded-card border border-acr-line bg-acr-surface-2 px-3 py-2">
            <DollarSign className="w-4 h-4 text-acr-accent shrink-0" aria-hidden="true" />
            <div>
              <p className="text-xs font-semibold tabular-nums">
                {openValue.cents > 0 ? dollarsCompact(openValue.cents) : "—"}
              </p>
              <p className="text-micro text-muted-foreground">
                in pipeline{openValue.withoutPrice > 0 && `, ${openValue.withoutPrice} with no price`}
              </p>
            </div>
          </div>
        )}
        {avgScore !== null && (
          <div className="flex items-center gap-2 rounded-card border border-acr-brand/20 bg-acr-brand-soft px-3 py-2">
            <TrendingUp className="w-4 h-4 text-acr-brand shrink-0" aria-hidden="true" />
            <div>
              <p className="text-xs font-semibold tabular-nums">Score {avgScore}</p>
              <p className="text-micro text-muted-foreground">avg lead quality</p>
            </div>
          </div>
        )}
        {closedDeals.length > 0 && (
          <div className="flex items-center gap-2 rounded-card border border-acr-pos/30 bg-acr-pos-soft px-3 py-2">
            <TrendingUp className="w-4 h-4 text-acr-pos shrink-0" aria-hidden="true" />
            <div>
              <p className="text-xs font-semibold tabular-nums">
                {closedWithoutPrice === closedDeals.length ? "—" : dollarsCompact(closedValue * 100)}
              </p>
              <p className="text-micro text-muted-foreground">
                <span className="tabular-nums">{closedDeals.length}</span> closed
                {closedWithoutPrice > 0 && `, ${closedWithoutPrice} with no price`}
              </p>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

// ─── Honest whole-set reads ───────────────────────────────────────────────────

// The intelligence header's funnel, totals, averages and tab badges are
// PORTFOLIO figures, so they must be computed over the whole set — the
// server's default first page is 25 records (pageSize cap 100), and
// computing "totals" over one page silently understates every number
// (EL-P1 A5-01). Page through at the cap until a short page arrives,
// which is the server's end-of-set signal.
const PIPELINE_PAGE_SIZE = 100;
// Safety bound: 200 pages × 100 = 20,000 records per collection, so a
// misbehaving endpoint can never loop this header forever. A walk that
// reaches it may have stopped short of the whole set, and the page says so
// (DEFECT-0169) rather than presenting the first 20,000 as the portfolio.
const PIPELINE_MAX_PAGES = 200;
export const PIPELINE_ROW_BOUND = PIPELINE_MAX_PAGES * PIPELINE_PAGE_SIZE;

/** True when a fetchAllPages walk reached its bound: more rows may exist. */
export function pipelineWalkMayBeShort(rows: readonly unknown[]): boolean {
  return rows.length >= PIPELINE_ROW_BOUND;
}

export async function fetchAllPages<T>(baseUrl: string): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= PIPELINE_MAX_PAGES; page++) {
    const batch = await fetchJsonArray<T>(
      `${baseUrl}?page=${page}&pageSize=${PIPELINE_PAGE_SIZE}`,
    );
    all.push(...batch);
    if (batch.length < PIPELINE_PAGE_SIZE) return all;
  }
  return all;
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export default function PipelinePage() {
  useDocumentTitle("Pipeline — RangeMeridian");
  // Persona-aware tab labels — switches to "Note sellers / Subject
  // properties / Note acquisitions / etc" when persona ≠ land_investor.
  const leadsLabel = useTerm("entity.lead.plural");
  const propertiesLabel = useTerm("entity.property.plural");
  const dealsLabel = useTerm("entity.deal.plural");
  const [activeTab, setActiveTab] = useState<TabValue>(getTabFromHash);

  const {
    data: leads = [],
    isError: leadsError,
    error: leadsErrorObj,
    refetch: refetchLeads,
    isRefetching: leadsRefetching,
  } = useQuery<Lead[]>({
    queryKey: ["/api/leads"],
    queryFn: () => fetchAllPages<Lead>("/api/leads"),
    staleTime: 2 * 60 * 1000,
  });

  const { data: deals = [], isLoadingError: dealsFailed, error: dealsErrorObj, refetch: refetchDeals, isRefetching: dealsRefetching } = useQuery<Deal[]>({
    queryKey: ["/api/deals"],
    queryFn: () => fetchAllPages<Deal>("/api/deals"),
    staleTime: 2 * 60 * 1000,
  });

  useEffect(() => {
    const handleHashChange = () => setActiveTab(getTabFromHash());
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  const handleTabChange = (value: string) => {
    const tab = value as TabValue;
    setActiveTab(tab);
    if (tab === "board") {
      window.history.replaceState(null, "", window.location.pathname);
    } else {
      window.history.replaceState(null, "", `#${tab}`);
    }
  };

  // Derive tab badge counts
  const activeLeads = leads.filter(isOpenLead).length;
  const activeDealsCount = deals.filter(isActiveDeal).length;

  // Homestead editorial pipeline summary (prototype: acreos/pages-tier1.jsx
  // Pipeline header — "{n} active deals · {value} in flight")
  const totalActiveDeals = activeDealsCount;

  // The board is built entirely from /api/leads (+ /api/deals). If the
  // primary leads fetch fails, the `= []` default would otherwise paint a
  // silent empty pipeline indistinguishable from "no leads yet" — surface
  // the failure with a retry instead.
  if (leadsError) {
    return (
      <PageShell>
        <div className="acr-cc-hero">
          <div>
            <div className="acr-eyebrow">Pipeline</div>
            <h1 className="acr-cc-greeting" data-testid="text-pipeline-title">
              Your deal machine.
            </h1>
          </div>
        </div>
        <QueryErrorState
          error={leadsErrorObj instanceof Error ? leadsErrorObj : null}
          onRetry={() => refetchLeads()}
          isRetrying={leadsRefetching}
          compact
          title="Couldn't load your pipeline"
          description="We hit a snag loading your leads and deals. Your data is safe — try again."
          testId="pipeline-query-error"
        />
      </PageShell>
    );
  }

  return (
    <PageShell>
      <div className="acr-cc-hero">
        <div>
          <div className="acr-eyebrow">Pipeline</div>
          <h1 className="acr-cc-greeting" data-testid="text-pipeline-title">
            {totalActiveDeals > 0 ? (
              <>
                {plural(totalActiveDeals, "active deal")}
                <span className="acr-cc-greeting-soft">
                  {" "}across leads, properties, and outreach.
                </span>
              </>
            ) : dealsFailed ? (
              <>Your deal machine.</>
            ) : (
              <>
                Your deal machine.
                <span className="acr-cc-greeting-soft">
                  {" "}Bring in your first lead to get going.
                </span>
              </>
            )}
          </h1>
        </div>
      </div>

      {(pipelineWalkMayBeShort(leads) || pipelineWalkMayBeShort(deals)) && (
        <p className="text-xs text-muted-foreground" role="status" data-testid="text-pipeline-walk-bound">
          These figures cover the first {PIPELINE_ROW_BOUND.toLocaleString()}{" "}
          {pipelineWalkMayBeShort(leads) && pipelineWalkMayBeShort(deals)
            ? "leads and the first " + PIPELINE_ROW_BOUND.toLocaleString() + " deals"
            : pipelineWalkMayBeShort(leads) ? "leads" : "deals"}
          ; you may have more, and they are not counted here.
        </p>
      )}

      {/* Pipeline intelligence header (funnel + velocity) */}
      {dealsFailed ? (
        <QueryErrorState
          error={dealsErrorObj}
          onRetry={() => void refetchDeals()}
          isRetrying={dealsRefetching}
          compact
          title="Couldn't load your deals"
          description="Deal counts and values are left out until this loads. Your data is safe. Try again."
          testId="pipeline-deals-error"
        />
      ) : (
        <PipelineIntelligenceHeader leads={leads} deals={deals} />
      )}

      <Tabs value={activeTab} onValueChange={handleTabChange} className="space-y-6" data-testid="tabs-pipeline">
        <TabsList className="w-full sm:w-auto overflow-x-auto flex-nowrap" data-testid="tabs-list-pipeline">
          <TabsTrigger value="board" className="flex items-center gap-2 min-w-max" data-testid="tab-board">
            <GitBranch className="h-4 w-4" aria-hidden="true" />
            <span>Board</span>
            {activeDealsCount > 0 && (
              <Badge variant="secondary" className="text-micro px-1.5 py-0 ml-0.5 tabular-nums">{activeDealsCount}</Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="leads" className="flex items-center gap-2 min-w-max" data-testid="tab-leads">
            <Users className="h-4 w-4" aria-hidden="true" />
            <span>{leadsLabel}</span>
            {activeLeads > 0 && (
              <Badge variant="secondary" className="text-micro px-1.5 py-0 ml-0.5 tabular-nums">{activeLeads}</Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="properties" className="flex items-center gap-2 min-w-max" data-testid="tab-properties">
            <Map className="h-4 w-4" aria-hidden="true" />
            <span>{propertiesLabel}</span>
          </TabsTrigger>
          <TabsTrigger value="deals" className="flex items-center gap-2 min-w-max" data-testid="tab-deals">
            <Briefcase className="h-4 w-4" aria-hidden="true" />
            <span>{dealsLabel}</span>
          </TabsTrigger>
          <TabsTrigger value="outreach" className="flex items-center gap-2 min-w-max" data-testid="tab-outreach">
            <Mail className="h-4 w-4" aria-hidden="true" />
            <span>Outreach</span>
          </TabsTrigger>
        </TabsList>

        <TabsContent value="board" data-testid="tab-content-board">
          <Suspense fallback={<TabFallback />}>
            {/* embedded — this PageShell already provides the app chrome;
                without it each tab page nested a second sidebar/topbar and a
                duplicate id="main-content" (T0-9). */}
            <DealsPage embedded />
          </Suspense>
        </TabsContent>

        <TabsContent value="leads" data-testid="tab-content-leads">
          <Suspense fallback={<TabFallback />}>
            <LeadsPage embedded />
          </Suspense>
        </TabsContent>

        <TabsContent value="properties" data-testid="tab-content-properties">
          <Suspense fallback={<TabFallback />}>
            <PropertiesPage embedded />
          </Suspense>
        </TabsContent>

        <TabsContent value="deals" data-testid="tab-content-deals">
          <Suspense fallback={<TabFallback />}>
            <DealsPage embedded />
          </Suspense>
        </TabsContent>

        <TabsContent value="outreach" data-testid="tab-content-outreach">
          <Suspense fallback={<TabFallback />}>
            <CampaignsPage />
          </Suspense>
        </TabsContent>
      </Tabs>
    </PageShell>
  );
}
