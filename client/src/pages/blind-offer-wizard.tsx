import { useEffect, useId, useRef, useState } from "react";
import { useLocation, useSearch } from "wouter";
import { PageShell } from "@/components/page-shell";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { usd } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ReviewDateChoice, reviewDueAtFromDays } from "@/components/decisions/ReviewDateChoice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";
import { parseSnapshotPrefill, type SnapshotPrefill } from "@shared/blindOfferPrefill";
import { STATES } from "@shared/us-states";
import { findStateWarning } from "@/lib/upl-gating";
import { compExclusion, describeCompExclusion, type OfferTierKey } from "@shared/blindOfferComps";
import { StateUplBanner } from "@/components/upl-gating-banner";
import {
  ChevronRight, ChevronLeft, MapPin, BarChart2, Calculator, FileText,
  DollarSign, TrendingUp, AlertTriangle, CheckCircle, Star,
  Loader2, Download, Copy, Send, RefreshCw, Sparkles,
} from "lucide-react";

// ─── Helpers ─────────────────────────────────────────────────────────────────

// P1 money-precision: K/M compact bands intentionally kept for the wizard's hero
// numbers (offers, ROI, monthly payments — readability over cents). Sub-$1K
// fall-through swapped to canonical usd(noCents) so the precision policy at
// boundary remains usd(). SCREEN ONLY: the letter prints the exact figure, never
// this ("$3.1K" was printed on letters for a $3,125 offer until 2026-12-21).
function fmt(n: number | null) {
  // null = not measured. Render the absence, never "$0" (DEFECT-0107).
  if (n === null) return "—";
  if (!n || isNaN(n)) return "$0";
  if (n >= 1_000_000) return `$${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `$${(n / 1_000).toFixed(1)}K`;
  return usd(n, { noCents: true });
}

// ─── Land Snapshot → wizard prefill (Maren CPO #5) ────────────────────────────
//
// Close the "so what?": the Land Snapshot's confident, provenanced fields feed
// the blind-offer wizard so the highest-friction step (data entry) is gone and
// the operator goes parcel → offer in under a minute. The pure parse/build
// mapping lives in @shared/blindOfferPrefill (shared with parcel-detail's
// "Make an offer with these numbers" button + directly unit-tested). Honesty
// contract: only real fields prefill — see that module.

// ─── Types ───────────────────────────────────────────────────────────────────

interface Comp {
  pricePerAcre: number;
  acres: number;
  totalPrice: number;
  source: string;
  /** ISO date of the sale. Undated or older-than-18-month rows are not comps. */
  saleDate?: string;
  notes?: string;
}

interface OfferReport extends OfferExits {
  status: "ok";
  state: string;
  county: string;
  targetAcres: number;
  compAnalysis: {
    lowestSalePerAcre: number;
    medianSalePerAcre: number;
    compCount: number;
    dataQuality: "excellent" | "good" | "limited" | "insufficient";
    dataQualityNotes: string[];
    isCountyValidated: boolean;
  };
  baseOfferPerAcre: number;
  baseOfferTotal: number;
  offerTiers: {
    aggressive: { offerTotal: number; pctOfLowestComp: number; acceptanceRateForecast: string | null };
    standard: { offerTotal: number; pctOfLowestComp: number; acceptanceRateForecast: string | null };
    competitive: { offerTotal: number; pctOfLowestComp: number; acceptanceRateForecast: string | null };
  };
  recommendedTier: OfferTierKey;
  recommendedOfferTotal: number;
  recommendationReason: string;
  /** The exits and letter for each tier. The ones on the report itself are the recommended tier's. */
  exitsByTier: Record<OfferTierKey, OfferExits>;
  marketContext: {
    /** null unless NASS measured a county pasture value. */
    usdaLandValuePerAcre: number | null;
    /** null unless every trend year was measured by NASS (never the estimate). */
    usdaCagr5Year: number | null;
    marketCondition: string;
    ebayValidationNote: string;
  };
  warnings: string[];
}

/** What follows from the amount offered. */
interface OfferExits {
  cashFlipScenario: {
    salePrice: number;
    netProfit: number;
    /** null when there is no cost basis — a return on nothing, not a zero. */
    roi: number | null;
    holdingPeriodDays: number;
    annualizedROI: number | null;
    /** null when no sale price would cover the costs. */
    breakevenSale: number | null;
    /** Which cost rules this rests on, and whether the operator set them. */
    assumptions: Array<{
      key: string;
      label: string;
      display: string;
      source: "org_rule" | "platform_default";
    }>;
  };
  ownerFinanceScenario: {
    salePrice: number;
    downPayment: number;
    loanAmount: number;
    /** The terms the figures were worked out on: the org's saved ones, or 9% over 84 months. */
    interestRate: number;
    termMonths: number;
    /** The payments are interest only and the whole loan is due at the end. */
    balloon: boolean;
    /** The month the buyer's money has covered what the land cost. 0: at closing. */
    breakEvenMonth: number;
    monthlyPayment: number;
    totalCollected: number;
    netProfit: number;
    /** On total cost, like the cash flip's. null when there is no cost. */
    roi: number | null;
    passiveIncomeYears: number;
  };
  exitComparison: string;
  letterVariables: {
    offerAmount: number;
    offerAmountWords: string;
    countyName: string;
    stateName: string;
    urgencyLanguage: string;
    closingTimeline: string;
  };
}

/** The report as it stands at the tier the customer picked. */
interface PickedOffer extends OfferReport {
  tier: OfferTierKey;
}

const TIER_LABEL: Record<OfferTierKey, string> = {
  aggressive: "Low (20%)",
  standard: "Standard (25%)",
  competitive: "Hot market (33%)",
};

/**
 * The server's honest refusal (`BlindOfferRefusal`): there is no offer
 * without a real comparable sale, and this shape carries no offer fields at
 * all (DEFECT-0107). It used to arrive here typed as an OfferReport and
 * crash the calculate step on `offerTiers[key]`.
 */
interface OfferRefusal {
  status: "insufficient_data";
  state: string;
  county: string;
  targetAcres: number;
  compAnalysis: { compCount: number; dataQualityNotes: string[] };
  missing: string[];
  warnings: string[];
}

type OfferOutcome = OfferReport | OfferRefusal;

// ─── Step definitions ─────────────────────────────────────────────────────────

const STEPS = [
  { id: "county", label: "County selection", icon: MapPin },
  { id: "comps", label: "Comp research", icon: BarChart2 },
  { id: "calculate", label: "Offer calculation", icon: Calculator },
  { id: "exit", label: "Exit strategy", icon: TrendingUp },
  { id: "letter", label: "Offer letter", icon: FileText },
] as const;

type Step = typeof STEPS[number]["id"];

// ─── Carla Mendoza fix (2026-05-27): UPL / assignment-disclosure warnings ────
//
// The blind-offer wizard's letter-generator emits "I am a private investor … I
// would like to make you a firm offer" — language the broker-licensing and
// equitable-interest doctrines govern. The STATE_UPL_WARNINGS table, the
// findStateWarning lookup, and the StateUplBanner now live in the shared
// modules below so the IDENTICAL gate rides the inline blind-offer composer on
// the Map door too (T3-3B). The warning surfaces at STEP 1 (the moment the
// state is filled) — block-severity states disable Continue — instead of being
// stuffed into the final step after the operator has invested time.
//   - data + helpers: client/src/lib/upl-gating.ts (findStateWarning, above)
//   - banner UI:      client/src/components/upl-gating-banner.tsx (StateUplBanner)

// ─── Step Components ──────────────────────────────────────────────────────────
//
// Every step takes real typed props (T3 W1-7 — the `any`-typed step props are
// gone). The wizard owns state; steps are presentational + callbacks.

interface StepCountyProps {
  state: string;
  setState: (v: string) => void;
  county: string;
  setCounty: (v: string) => void;
  acres: number;
  setAcres: (v: number) => void;
  onNext: () => void;
}

function StepCounty({ state, setState, county, setCounty, acres, setAcres, onNext }: StepCountyProps) {
  const warning = findStateWarning(state);
  const isBlocked = warning?.severity === "block";
  const canProceed = state && county && acres > 0 && !isBlocked;
  const stateId = useId();
  const countyId = useId();
  const acresId = useId();
  return (
    <form
      className="space-y-6"
      onSubmit={(e) => { e.preventDefault(); if (canProceed) onNext(); }}
    >
      <div>
        <h2 className="text-xl font-bold mb-1">Step 1: County & property details</h2>
        <p className="text-sm text-muted-foreground">Select the county you're targeting. The system will pull USDA land-value benchmarks and demographic data.</p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div>
          <Label htmlFor={stateId}>State</Label>
          <Select value={state} onValueChange={setState}>
            <SelectTrigger id={stateId}>
              <SelectValue placeholder="Select state…" />
            </SelectTrigger>
            <SelectContent>
              {STATES.map(s => (
                <SelectItem key={s.code} value={s.code}>{s.name}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div>
          <Label htmlFor={countyId}>County</Label>
          <Input id={countyId} value={county} onChange={e => setCounty(e.target.value)} placeholder="e.g. Mohave, Pinal, San Juan…" autoCapitalize="words" />
        </div>
        <div>
          <Label htmlFor={acresId}>Parcel size (acres)</Label>
          <Input id={acresId} type="number" inputMode="decimal" className="tabular-nums" value={acres || ""} onChange={e => setAcres(parseFloat(e.target.value) || 0)} placeholder="e.g. 5" min="0.01" step="any" />
        </div>
      </div>

      {/* Carla Mendoza fix: surface state-specific UPL / assignment-
          disclosure warnings the MOMENT the operator picks a state.
          Block-severity states disable Continue. */}
      <StateUplBanner state={state} />

      <div className="rounded-xl border border-acr-accent bg-acr-accent/10 dark:border-acr-accent/50 dark:bg-acr-accent/10 p-4">
        <div className="flex gap-3">
          <Star className="w-4 h-4 text-acr-accent mt-0.5 flex-shrink-0" aria-hidden="true" />
          <div className="text-sm text-acr-accent dark:text-acr-accent">
            <p className="font-semibold mb-1">County selection wisdom</p>
            <p>Validate your county before mailing: search eBay's sold land listings for this county. As a rule of thumb, look for 10+ listings with more than one bidder. No bidders is a warning that buyers may be hard to find. A county within a few hours' drive of a large city is easier for buyers to visit.</p>
          </div>
        </div>
      </div>

      <Button type="submit" disabled={!canProceed} className="w-full">
        {isBlocked
          ? "Blocked by state — use double-close flow instead"
          : (<>Continue to comp research <ChevronRight className="w-4 h-4 ml-1" aria-hidden="true" /></>)}
      </Button>
    </form>
  );
}

interface StepCompsProps {
  state: string;
  county: string;
  acres: number;
  comps: Comp[];
  setComps: React.Dispatch<React.SetStateAction<Comp[]>>;
  onNext: () => void;
  onBack: () => void;
}

function StepComps({ state, county, acres, comps, setComps, onNext, onBack }: StepCompsProps) {
  const [newComp, setNewComp] = useState({ pricePerAcre: "", acres: "", saleDate: "", source: "county_records", notes: "" });
  const [autoLoadState, setAutoLoadState] = useState<"idle" | "loading" | "loaded" | "empty" | "error">("idle");
  const [autoLoadMeta, setAutoLoadMeta] = useState<{ count: number; found: number; source: string; fallback: string | null } | null>(null);
  const autoLoadAttempted = useRef(false);
  const ppaId = useId();
  const acreageId = useId();
  const sourceId = useId();
  const saleDateId = useId();

  // Tom Hsiao / Lens 36 fix — auto-pull comps for this county on mount so
  // the user doesn't have to keep PropStream open just to fill Step 2.
  // If the auto-pull fails or finds nothing, we leave the manual form
  // exposed and surface a calm "paste manually" fallback (no error pop).
  async function autoLoadComps(force = false) {
    if (!force && autoLoadAttempted.current) return;
    autoLoadAttempted.current = true;
    setAutoLoadState("loading");
    try {
      const params = new URLSearchParams({ state, county, acres: String(acres || 0) });
      // A tap (force) may spend credits on a paid lookup; the automatic
      // first load never does (the server refuses it without this).
      if (force) params.set("confirmCharge", "1");
      const resp = await fetch(`/api/data-intel/county-comps?${params.toString()}`, { credentials: "include" });
      if (!resp.ok) throw new Error(String(resp.status));
      const data = await resp.json();
      const pulled = Array.isArray(data?.comps) ? data.comps : [];
      setAutoLoadMeta({ count: pulled.length, found: Number(data?.salesFound) || pulled.length, source: data?.source || "unknown", fallback: data?.fallback ?? null });
      if (pulled.length === 0) {
        setAutoLoadState("empty");
        return;
      }
      // Don't blow away comps the user has already added by hand.
      setComps((prev: Comp[]) => {
        const seen = new Set(prev.map((c: Comp) => `${c.pricePerAcre}-${c.acres}-${c.source}`));
        const additions = pulled.filter((c: Comp) => !seen.has(`${c.pricePerAcre}-${c.acres}-${c.source}`));
        return [...prev, ...additions];
      });
      setAutoLoadState("loaded");
    } catch (err) {
      setAutoLoadState("error");
    }
  }

  useEffect(() => {
    if (state && county && comps.length === 0) {
      autoLoadComps();
    }
    // intentionally not re-running on every comps change
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, county]);

  function addComp() {
    const ppa = parseFloat(newComp.pricePerAcre);
    const ac = parseFloat(newComp.acres);
    // A comp is a DATED sale — the formula reads "lowest sale in the last
    // 12-18 months" (DEFECT-0122).
    if (!ppa || !ac || !newComp.saleDate) return;
    setComps((prev: Comp[]) => [...prev, {
      pricePerAcre: ppa,
      acres: ac,
      totalPrice: ppa * ac,
      source: newComp.source,
      saleDate: newComp.saleDate,
      notes: newComp.notes,
    }]);
    setNewComp({ pricePerAcre: "", acres: "", saleDate: "", source: "county_records", notes: "" });
  }

  function removeComp(idx: number) {
    setComps((prev: Comp[]) => prev.filter((_, i) => i !== idx));
  }

  const sortedComps = [...comps].sort((a, b) => a.pricePerAcre - b.pricePerAcre);
  // The preview uses the SAME rule the calculator does (@shared/blindOfferComps),
  // so the "lowest" shown here is the lowest the offer will be priced from.
  const now = new Date();
  const whyNot = (c: Comp) => compExclusion(c, now);
  const countedComps = sortedComps.filter((c) => whyNot(c) === null);
  const lowestComp = countedComps[0]?.pricePerAcre || 0;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold mb-1">Step 2: Comparable sales research</h2>
        <p className="text-sm text-muted-foreground">Enter recent sold comps for {county} County, {state}. The system also pulls USDA land-value benchmarks as context — they never set the price.</p>
      </div>

      {/* Tom Hsiao / Lens 36 — Auto-pull status banner */}
      <div className="rounded-xl border p-4 flex items-start gap-3" role="status" aria-live="polite">
        {autoLoadState === "loading" && (
          <>
            <Loader2 className="w-4 h-4 mt-0.5 animate-spin text-primary flex-shrink-0" aria-hidden="true" />
            <div className="text-sm flex-1">
              <p className="font-semibold">Pulling recent sales from {county} County, {state}…</p>
              <p className="text-muted-foreground">±50% acreage of your target. Last 18 months.</p>
            </div>
          </>
        )}
        {autoLoadState === "loaded" && autoLoadMeta && (
          <>
            <Sparkles className="w-4 h-4 mt-0.5 text-acr-pos flex-shrink-0" aria-hidden="true" />
            <div className="text-sm flex-1">
              <p className="font-semibold text-acr-pos">Loaded {autoLoadMeta.count} comps from {county} County</p>
              {autoLoadMeta.found > autoLoadMeta.count && (
                <p data-testid="blind-offer-comps-shown">
                  Showing {autoLoadMeta.count} of {autoLoadMeta.found} sales:{" "}
                  {acres > 0 ? `the closest in size to your ${acres} acres` : "the most recent"}, plus the lowest price per acre.
                </p>
              )}
              <p className="text-muted-foreground">Source: ATTOM Data recent sales (last 18 months, ±50% acreage). Add or remove any below.</p>
            </div>
            <Button variant="ghost" size="sm" className="min-h-11 pointer-fine:sm:min-h-9" onClick={() => autoLoadComps(true)} aria-label="Refresh comps from county">
              <RefreshCw className="w-3 h-3 mr-1" aria-hidden="true" /> Refresh
            </Button>
          </>
        )}
        {autoLoadState === "empty" && (
          <>
            <AlertTriangle className="w-4 h-4 mt-0.5 text-acr-warn flex-shrink-0" aria-hidden="true" />
            <div className="text-sm flex-1">
              <p className="font-semibold text-acr-warn">No recent comps auto-pulled for {county} County</p>
              <p className="text-muted-foreground">{autoLoadMeta?.fallback || "Add comps manually below — assessor records, LandWatch, or eBay sold listings."}</p>
            </div>
            <Button variant="ghost" size="sm" className="min-h-11 pointer-fine:sm:min-h-9" onClick={() => autoLoadComps(true)} aria-label="Retry comp auto-pull">
              <RefreshCw className="w-3 h-3 mr-1" aria-hidden="true" /> {Verbs.RETRY}
            </Button>
          </>
        )}
        {autoLoadState === "error" && (
          <>
            <AlertTriangle className="w-4 h-4 mt-0.5 text-acr-warn flex-shrink-0" aria-hidden="true" />
            <div className="text-sm flex-1">
              <p className="font-semibold text-acr-warn">Comps couldn't load — paste manually</p>
              <p className="text-muted-foreground">Network or ATTOM hiccup. The manual form below works as the fallback.</p>
            </div>
            <Button variant="ghost" size="sm" className="min-h-11 pointer-fine:sm:min-h-9" onClick={() => autoLoadComps(true)} aria-label="Retry comp auto-pull">
              <RefreshCw className="w-3 h-3 mr-1" aria-hidden="true" /> {Verbs.RETRY}
            </Button>
          </>
        )}
        {autoLoadState === "idle" && (
          <>
            <BarChart2 className="w-4 h-4 mt-0.5 text-muted-foreground flex-shrink-0" aria-hidden="true" />
            <div className="text-sm flex-1">
              <p className="font-semibold">Pull comps automatically</p>
              <p className="text-muted-foreground">Recent land sales for {county || "this county"}, {state || "your state"} — ATTOM Data.</p>
            </div>
            <Button variant="outline" size="sm" className="min-h-11 pointer-fine:sm:min-h-9" onClick={() => autoLoadComps(true)} disabled={!state || !county}>
              <Sparkles className="w-3 h-3 mr-1" aria-hidden="true" /> Auto-load
            </Button>
          </>
        )}
      </div>

      <div className="rounded-xl border border-acr-warn-soft bg-acr-warn-soft dark:border-acr-warn-soft/50 dark:bg-acr-warn-soft/10 p-4">
        <p className="text-sm font-semibold text-acr-warn dark:text-acr-warn mb-2">Where to find comps:</p>
        <ul className="text-sm text-acr-warn dark:text-acr-warn space-y-1 list-none p-0 m-0">
          <li>• <strong>County assessor records</strong> — real transaction data (best source)</li>
          <li>• <strong>LandWatch.com</strong> → Sold listings filter</li>
          <li>• <strong>Land and Farm / Lands of America</strong> → Sold section</li>
          <li>• <strong>eBay</strong> → Completed listings → Land → your county</li>
          <li>• Goal: 5-10 comps, last 12-18 months, similar acreage</li>
        </ul>
      </div>

      {/* Add comp form */}
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Add a comparable sale</CardTitle>
        </CardHeader>
        <CardContent>
          <form
            className="grid grid-cols-2 md:grid-cols-5 gap-3"
            onSubmit={(e) => { e.preventDefault(); addComp(); }}
          >
            <div>
              <Label htmlFor={ppaId} className="text-xs">Price per acre ($)</Label>
              <Input id={ppaId} type="number" step="any" inputMode="decimal" className="tabular-nums" value={newComp.pricePerAcre} onChange={e => setNewComp(p => ({ ...p, pricePerAcre: e.target.value }))} placeholder="e.g. 1200" />
            </div>
            <div>
              <Label htmlFor={acreageId} className="text-xs">Acreage</Label>
              <Input id={acreageId} type="number" step="any" inputMode="decimal" className="tabular-nums" value={newComp.acres} onChange={e => setNewComp(p => ({ ...p, acres: e.target.value }))} placeholder="e.g. 5" />
            </div>
            <div>
              <Label htmlFor={saleDateId} className="text-xs">Sale date</Label>
              <Input id={saleDateId} type="date" required value={newComp.saleDate} onChange={e => setNewComp(p => ({ ...p, saleDate: e.target.value }))} />
            </div>
            <div>
              <Label htmlFor={sourceId} className="text-xs">Source</Label>
              <Select value={newComp.source} onValueChange={v => setNewComp(p => ({ ...p, source: v }))}>
                <SelectTrigger id={sourceId}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="county_records">County records</SelectItem>
                  <SelectItem value="landwatch">LandWatch</SelectItem>
                  <SelectItem value="land_and_farm">Land and Farm</SelectItem>
                  <SelectItem value="ebay">eBay (sold)</SelectItem>
                  <SelectItem value="mls">MLS</SelectItem>
                  <SelectItem value="user_entered">Other</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="flex items-end">
              <Button type="submit" className="w-full">Add comp</Button>
            </div>
          </form>
        </CardContent>
      </Card>

      {/* Comp list */}
      {comps.length > 0 && (
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <h3 className="font-semibold text-sm">
              {comps.length} comp{comps.length === 1 ? "" : "s"} entered
              {countedComps.length !== comps.length && (
                <span className="font-normal text-muted-foreground"> · {countedComps.length} count toward the offer</span>
              )}
            </h3>
            {lowestComp > 0 && (
              <p className="text-sm text-muted-foreground">Lowest: <span className="font-bold tabular-nums">{fmt(lowestComp)}/acre</span> → Target offer: <span className="font-bold tabular-nums text-acr-pos">{fmt(lowestComp * 0.25)}/acre</span></p>
            )}
          </div>
          <ul className="space-y-2 list-none p-0 m-0" aria-label="Comparable sales">
            {sortedComps.map((comp, i) => {
              const sourceLabel = comp.source.replace(/_/g, " ");
              const excluded = whyNot(comp);
              const isLowest = excluded === null && comp === countedComps[0];
              return (
                <li key={i} className={`flex items-center gap-3 p-3 rounded-card border ${isLowest ? "border-acr-pos bg-acr-pos-soft dark:border-acr-pos-soft dark:bg-acr-pos-soft/10" : "border-border"} ${excluded ? "opacity-70" : ""}`}>
                  {isLowest && <Badge className="bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft/30 dark:text-acr-pos-soft-ink text-xs" aria-label="Lowest comp">Lowest</Badge>}
                  {excluded && (
                    <Badge variant="outline" className="text-xs" title={describeCompExclusion(excluded)}>
                      Not counted: {describeCompExclusion(excluded)}
                    </Badge>
                  )}
                  <div className="flex-1 grid grid-cols-4 gap-2 text-sm">
                    <span className="font-semibold tabular-nums">{fmt(comp.pricePerAcre)}/acre</span>
                    <span className="text-muted-foreground tabular-nums">{comp.acres} acres</span>
                    <span className="text-muted-foreground tabular-nums">{comp.saleDate ? `Sold ${comp.saleDate}` : "No sale date"}</span>
                    <span className="text-muted-foreground capitalize">{sourceLabel}</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => removeComp(comps.indexOf(comp))}
                    className="text-muted-foreground hover:text-destructive active:text-destructive text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive rounded px-2 py-2 -my-2 min-h-11 pointer-fine:sm:min-h-0"
                    aria-label={`Remove ${fmt(comp.pricePerAcre)} per acre comp from ${sourceLabel}`}
                  >
                    Remove
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      {comps.length === 0 && (
        <div className="p-4 rounded-card border border-dashed border-muted-foreground/30 text-center text-sm text-muted-foreground">
          No comps entered yet. Without at least one dated sale from the last 18 months the calculator will not price an offer — USDA benchmarks are context, not sales.
        </div>
      )}

      <div className="flex gap-3">
        <Button variant="outline" onClick={onBack}><ChevronLeft className="w-4 h-4 mr-1" aria-hidden="true" /> Back</Button>
        <Button onClick={onNext} className="flex-1">
          Calculate offer <ChevronRight className="w-4 h-4 ml-1" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

interface StepCalculateProps {
  report: PickedOffer | null;
  onPickTier: (tier: OfferTierKey) => void;
  refusal: OfferRefusal | null;
  isLoading: boolean;
  error: string | null;
  onRetry: () => void;
  onNext: () => void;
  onBack: () => void;
}

/** Report-shaped skeleton: mirrors the USDA context strip + three offer-tier
 *  cards so the user sees the offer taking shape while the formula runs. */
function CalculateSkeleton() {
  return (
    <div className="space-y-6" aria-busy="true">
      <div role="status" aria-live="polite" className="flex items-center gap-2">
        <Loader2 className="w-4 h-4 animate-spin text-primary" aria-hidden="true" />
        <div>
          <p className="font-semibold text-sm">Calculating your offer…</p>
          <p className="text-xs text-muted-foreground">Pulling USDA land values, analyzing comps, running the offer formula.</p>
        </div>
      </div>
      <Card>
        <CardContent className="p-4">
          <div className="grid grid-cols-3 gap-4">
            {Array.from({ length: 3 }).map((_, i) => (
              <div key={i} className="flex flex-col items-center gap-2">
                <Skeleton className="h-3 w-20" announce={false} />
                <Skeleton className="h-6 w-24" announce={false} />
                <Skeleton className="h-3 w-16" announce={false} />
              </div>
            ))}
          </div>
        </CardContent>
      </Card>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {Array.from({ length: 3 }).map((_, i) => (
          <div key={i} className="rounded-xl border p-4 space-y-3">
            <Skeleton className="h-4 w-32" announce={false} />
            <Skeleton className="h-8 w-24" announce={false} />
            <Skeleton className="h-3 w-28" announce={false} />
            <Skeleton className="h-3 w-full" announce={false} />
          </div>
        ))}
      </div>
      <Skeleton className="h-20 w-full rounded-xl" announce={false} />
    </div>
  );
}

function StepCalculate({ report, onPickTier, refusal, isLoading, error, onRetry, onNext, onBack }: StepCalculateProps) {
  const tiersId = useId();
  if (isLoading) {
    return <CalculateSkeleton />;
  }

  if (refusal) {
    return (
      <div className="space-y-4" data-testid="blind-offer-refusal">
        <div>
          <h2 className="text-xl font-bold mb-1">Step 3: Offer calculation</h2>
          <p className="text-sm text-muted-foreground">
            {refusal.county} County, {refusal.state}
          </p>
        </div>
        <Card className="border-acr-warn">
          <CardHeader>
            <CardTitle className="text-base">Not enough comparable sales to price an offer</CardTitle>
            <CardDescription>
              An offer is a quarter of the lowest real sale. USDA county averages are benchmarks, not
              sales, so they cannot set the price on a letter you mail.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm font-semibold">What is needed first</p>
            <ul className="list-disc pl-5 space-y-1 text-sm text-muted-foreground">
              {refusal.missing.map((m, i) => (
                <li key={i}>{m}</li>
              ))}
            </ul>
            {refusal.compAnalysis.dataQualityNotes.length > 0 && (
              <ul className="list-disc pl-5 space-y-1 text-xs text-muted-foreground">
                {refusal.compAnalysis.dataQualityNotes.map((n, i) => (
                  <li key={i}>{n}</li>
                ))}
              </ul>
            )}
            {refusal.warnings.length > 0 && (
              <ul className="list-disc pl-5 space-y-1 text-xs text-acr-warn">
                {refusal.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        <Button onClick={onBack} className="min-h-11 pointer-fine:sm:min-h-9">
          <ChevronLeft className="w-4 h-4 mr-1" aria-hidden="true" /> Add comparable sales
        </Button>
      </div>
    );
  }

  if (!report) {
    return (
      <div className="space-y-4">
        <QueryErrorState
          error={error ? new Error(error) : null}
          onRetry={onRetry}
          isRetrying={isLoading}
          title="Couldn't generate the offer report"
          description="Your county, acreage, and comps are all preserved. Most retries succeed — or go back and refine the comp set."
          testId="blind-offer-calculate-error"
        />
        <div className="flex justify-center">
          <Button variant="outline" onClick={onBack} className="min-h-11 pointer-fine:sm:min-h-9">
            <ChevronLeft className="w-4 h-4 mr-1" aria-hidden="true" /> Back to comp research
          </Button>
        </div>
      </div>
    );
  }

  const tiers = [
    { key: "aggressive", color: "border-acr-warn bg-acr-warn-soft dark:border-acr-warn-soft dark:bg-acr-warn-soft/10" },
    { key: "standard", color: "border-acr-accent bg-acr-accent/10 dark:border-acr-accent dark:bg-acr-accent/10" },
    { key: "competitive", color: "border-acr-brand bg-acr-brand-soft dark:border-acr-brand-soft dark:bg-acr-brand-soft/10" },
  ] as const;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold mb-1">Step 3: Offer calculation</h2>
        <p className="text-sm text-muted-foreground">Based on {report.compAnalysis.compCount} comparable sale{report.compAnalysis.compCount === 1 ? "" : "s"} in {report.county} County, {report.state}. USDA figures below are context only.</p>
      </div>

      {/* Warnings */}
      {report.warnings.length > 0 && (
        <ul className="space-y-2 list-none p-0 m-0" aria-label="Calculation warnings">
          {report.warnings.map((w: string, i: number) => (
            <li key={i} className="flex gap-2 p-3 rounded-card border border-acr-warn-soft bg-acr-warn-soft dark:border-acr-warn-soft/50 dark:bg-acr-warn-soft/10 text-sm text-acr-warn-soft-ink dark:text-acr-warn-soft-ink" role="alert">
              <AlertTriangle className="w-4 h-4 flex-shrink-0 mt-0.5" aria-hidden="true" />
              <span>{w}</span>
            </li>
          ))}
        </ul>
      )}

      {/* USDA Context */}
      <Card>
        <CardContent className="p-4">
          <dl className="grid grid-cols-3 gap-4 text-center m-0">
            <div>
              <dt className="text-xs text-muted-foreground">USDA land value</dt>
              <dd className="text-xl font-bold tabular-nums m-0">
                {report.marketContext.usdaLandValuePerAcre === null
                  ? "—"
                  : `${fmt(report.marketContext.usdaLandValuePerAcre)}/ac`}
              </dd>
              <p className="text-xs text-muted-foreground">
                {report.marketContext.usdaLandValuePerAcre === null
                  ? "No measured USDA pasture value for this county"
                  : "Pastureland benchmark, not a sale"}
              </p>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Lowest comp</dt>
              <dd className="text-xl font-bold tabular-nums m-0">{fmt(report.compAnalysis.lowestSalePerAcre)}/ac</dd>
              <p className="text-xs text-muted-foreground">Comp anchor</p>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">5-yr appreciation</dt>
              <dd className="text-xl font-bold tabular-nums m-0">
                {report.marketContext.usdaCagr5Year === null ? "—" : `${report.marketContext.usdaCagr5Year.toFixed(1)}%/yr`}
              </dd>
              <p className="text-xs text-muted-foreground">
                {report.marketContext.usdaCagr5Year === null ? "No measured USDA series" : "USDA CAGR"}
              </p>
            </div>
          </dl>
        </CardContent>
      </Card>

      {/* Three tiers */}
      <div>
        <h3 id={tiersId} className="font-semibold text-sm mb-1">Choose your offer</h3>
        <p className="text-sm text-muted-foreground mb-5">The exit figures and the letter use the one you pick.</p>
        <RadioGroup
          value={report.tier}
          onValueChange={(v) => onPickTier(v as OfferTierKey)}
          aria-labelledby={tiersId}
          className="grid-cols-1 md:grid-cols-3 gap-4"
          data-testid="blind-offer-tiers"
        >
          {tiers.map(({ key, color }) => {
            const tier = report.offerTiers[key];
            return (
              <Label
                key={key}
                htmlFor={`${tiersId}-${key}`}
                className={`block cursor-pointer font-normal leading-normal rounded-xl border p-4 relative ${color} ${report.tier === key ? "ring-2 ring-primary" : ""}`}
              >
                {report.recommendedTier === key && (
                  <Badge className="absolute -top-3 left-1/2 -translate-x-1/2 bg-primary text-primary-foreground">Recommended</Badge>
                )}
                <span className="flex items-center justify-between gap-2 font-semibold text-sm mb-3">
                  {TIER_LABEL[key]}
                  <RadioGroupItem
                    id={`${tiersId}-${key}`}
                    value={key}
                    aria-label={`${TIER_LABEL[key]}, offer ${usd(tier.offerTotal, { noCents: true })}${report.recommendedTier === key ? ", recommended" : ""}`}
                  />
                </span>
                <span className="block text-2xl font-black tabular-nums mb-1">{fmt(tier.offerTotal)}</span>
                <span className="block text-xs text-muted-foreground tabular-nums">{fmt(report.compAnalysis.lowestSalePerAcre * tier.pctOfLowestComp / 100)}/ac × {report.targetAcres} acres</span>
                {tier.acceptanceRateForecast !== null && (
                  <span className="block text-xs text-muted-foreground mt-2">{tier.acceptanceRateForecast}</span>
                )}
              </Label>
            );
          })}
        </RadioGroup>
      </div>

      {/* Recommendation reason */}
      <div className="p-4 rounded-xl border border-primary/20 bg-primary/5">
        <p className="text-sm font-semibold mb-1">Why we recommend {TIER_LABEL[report.recommendedTier]}</p>
        <p className="text-sm text-muted-foreground">{report.recommendationReason}</p>
      </div>

      {/* eBay note */}
      <div className="p-3 rounded-card border border-border text-sm text-muted-foreground">
        <span className="font-semibold text-foreground">eBay validation: </span>
        {report.marketContext.ebayValidationNote}
      </div>

      <div className="flex gap-3">
        <Button variant="outline" onClick={onBack}><ChevronLeft className="w-4 h-4 mr-1" aria-hidden="true" /> Back</Button>
        <Button onClick={onNext} className="flex-1">
          View exit strategies <ChevronRight className="w-4 h-4 ml-1" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

interface StepExitProps {
  report: PickedOffer | null;
  onNext: () => void;
  onBack: () => void;
  onGoToComps: () => void;
}

function StepExit({ report, onNext, onBack, onGoToComps }: StepExitProps) {
  if (!report) {
    return (
      <EmptyState
        icon={Calculator}
        headline="No offer report yet"
        subtitle="Exit strategies are built from your calculated offer. Run the comp research and offer calculation first — your county and acreage are saved."
        cta={{
          label: "Go to comp research",
          onClick: onGoToComps,
          "data-testid": "blind-offer-exit-no-report",
        }}
        actionIcon={null}
        testId="blind-offer-exit-empty"
      />
    );
  }
  const { cashFlipScenario: cf, ownerFinanceScenario: of_ } = report;

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold mb-1">Step 4: Exit strategy</h2>
        <p className="text-sm text-muted-foreground">Compare cash flip vs. owner financing. Most land investors start with cash flips, then build to a note portfolio.</p>
        <p className="text-sm mt-1" data-testid="blind-offer-exit-basis">
          Worked out on your {TIER_LABEL[report.tier]} offer of {usd(report.letterVariables.offerAmount, { noCents: true })}.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
        {/* Cash flip */}
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Cash flip</CardTitle>
            <CardDescription>Buy, list and sell, worked out on a {cf.holdingPeriodDays}-day hold.</CardDescription>
          </CardHeader>
          <CardContent>
            <dl className="space-y-3 m-0">
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">List price</dt>
                <dd className="font-semibold tabular-nums m-0">{fmt(cf.salePrice)}</dd>
              </div>
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Net profit</dt>
                <dd className="font-bold tabular-nums text-acr-pos m-0">{fmt(cf.netProfit)}</dd>
              </div>
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">ROI on total cost</dt>
                <dd className="font-bold tabular-nums m-0">
                  {cf.roi === null ? "Not applicable" : `${cf.roi}%`}
                </dd>
              </div>
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Hold period</dt>
                <dd className="font-semibold tabular-nums m-0">{cf.holdingPeriodDays} days</dd>
              </div>
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Annualized ROI</dt>
                <dd className="font-bold tabular-nums text-acr-accent m-0">
                  {cf.annualizedROI === null ? "Not applicable" : `${cf.annualizedROI}%`}
                </dd>
              </div>
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Breakeven sale</dt>
                <dd className="font-semibold tabular-nums m-0">{cf.breakevenSale === null ? "Not applicable" : fmt(cf.breakevenSale)}</dd>
              </div>
            </dl>

            {/* WHOSE NUMBERS THESE ARE.
                Every cost above rests on a rule that is either the operator's
                or ours, and until 2026-08-19 they were unattributed constants
                compiled into the calculator. Badging them is what stops a
                platform default from later reading as what the customer
                believed. */}
            {cf.assumptions?.length > 0 && (
              <div className="mt-4 border-t pt-3">
                <p className="text-xs font-medium text-muted-foreground mb-2">
                  Based on these assumptions
                </p>
                <ul className="space-y-1 m-0 list-none p-0">
                  {cf.assumptions.map((a) => (
                    <li key={a.key} className="flex justify-between text-xs gap-2">
                      <span className="text-muted-foreground">{a.label}</span>
                      <span className="flex items-center gap-1.5 tabular-nums">
                        {a.display}
                        <Badge
                          variant={a.source === "org_rule" ? "default" : "secondary"}
                          className="text-[10px] px-1.5 py-0"
                        >
                          {a.source === "org_rule" ? "Your rule" : "Our default"}
                        </Badge>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </CardContent>
        </Card>

        {/* Owner finance */}
        <Card className="border-acr-pos-soft dark:border-acr-pos-soft">
          <CardHeader>
            <div className="flex items-center justify-between">
              <CardTitle className="text-base">Owner financing</CardTitle>
              <Badge className="bg-acr-pos-soft text-acr-pos-soft-ink dark:bg-acr-pos-soft/30 dark:text-acr-pos-soft-ink">Monthly payments</Badge>
            </div>
            <CardDescription>{of_.interestRate}% interest, {of_.termMonths}-month note{of_.balloon ? ", interest-only payments, balloon at the end" : ""}. These figures assume the buyer makes every payment.</CardDescription>
            {/* A new tab: leaving this page would lose the comps typed in step 2. */}
            <p className="text-xs text-muted-foreground">
              <a
                href="/settings/underwriting"
                target="_blank"
                rel="noopener noreferrer"
                className="text-primary underline rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="blind-offer-change-terms"
              >
                Change these terms
              </a>
              {" "}(opens in a new tab). After you save, go back to step 2 and calculate again.
            </p>
          </CardHeader>
          <CardContent>
            <dl className="space-y-3 m-0">
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Sale price</dt>
                <dd className="font-semibold tabular-nums m-0">{fmt(of_.salePrice)}</dd>
              </div>
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Down payment</dt>
                <dd className="font-semibold tabular-nums text-acr-accent m-0">{fmt(of_.downPayment)}{of_.breakEvenMonth === 0 ? " (capital recovered)" : ""}</dd>
              </div>
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Monthly payment</dt>
                <dd className="font-bold tabular-nums text-acr-pos m-0">{fmt(of_.monthlyPayment)}/mo × {of_.termMonths} months</dd>
              </div>
              {of_.balloon && (
                <div className="flex justify-between text-sm">
                  <dt className="text-muted-foreground">Balloon at the end</dt>
                  <dd className="font-semibold tabular-nums m-0">{fmt(of_.loanAmount)}</dd>
                </div>
              )}
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Total collected</dt>
                <dd className="font-bold tabular-nums m-0">{fmt(of_.totalCollected)}</dd>
              </div>
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">Net profit</dt>
                <dd className="font-bold tabular-nums text-acr-pos m-0">{fmt(of_.netProfit)}</dd>
              </div>
              <div className="flex justify-between text-sm">
                <dt className="text-muted-foreground">ROI on total cost</dt>
                <dd className="font-bold tabular-nums m-0">{of_.roi === null ? "Not applicable" : `${of_.roi}%`}</dd>
              </div>
            </dl>
            <p className="mt-4 border-t pt-3 text-xs text-muted-foreground">
              Net profit takes off the same buying, holding and resale costs as the cash flip.
            </p>
          </CardContent>
        </Card>
      </div>

      {/* The two exits side by side */}
      <div className="p-4 rounded-xl border border-acr-warn-soft bg-acr-warn-soft dark:border-acr-warn-soft/50 dark:bg-acr-warn-soft/10">
        <div className="flex gap-3">
          <Star className="w-4 h-4 text-acr-warn mt-0.5 flex-shrink-0" aria-hidden="true" />
          <div className="text-sm">
            <p className="font-semibold text-acr-warn dark:text-acr-warn mb-1">How the two compare</p>
            <p className="text-acr-warn dark:text-acr-warn">{report.exitComparison}</p>
          </div>
        </div>
      </div>

      <div className="flex gap-3">
        <Button variant="outline" onClick={onBack}><ChevronLeft className="w-4 h-4 mr-1" aria-hidden="true" /> Back</Button>
        <Button onClick={onNext} className="flex-1">
          Generate offer letter <ChevronRight className="w-4 h-4 ml-1" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

interface StepLetterProps {
  report: PickedOffer | null;
  /**
   * The parcel this offer is about, when the operator arrived from one.
   * `maps.tsx` and `parcel-detail.tsx` have always linked in with it; until
   * 2026-08-20 the wizard dropped it on the floor. Null means the operator came
   * in cold (county-level exploration), which is a legitimate way to use this
   * wizard and simply cannot produce a decision — a decision is ABOUT a subject.
   */
  propertyId: number | null;
  onBack: () => void;
  onGoToComps: () => void;
}

function StepLetter({ report, propertyId, onBack, onGoToComps }: StepLetterProps) {
  const { toast } = useToast();
  const [, setLocation] = useLocation();
  const [committing, setCommitting] = useState(false);
  const [committed, setCommitted] = useState<{ decisionSnapshotId: number } | null>(null);
  /**
   * When the operator expects to know whether the offer landed. `undefined`
   * until answered — the decision cannot be recorded without an answer, and
   * "No set date" is one. Until 2026-10-04 this was hard-coded null, so no land
   * offer recorded here could ever be graded.
   */
  const [reviewInDays, setReviewInDays] = useState<number | null | undefined>(undefined);
  if (!report) {
    return (
      <EmptyState
        icon={FileText}
        headline="No offer letter yet"
        subtitle="The letter is generated from your calculated offer. Run the comp research and offer calculation first — your inputs are saved."
        cta={{
          label: "Go to comp research",
          onClick: onGoToComps,
          "data-testid": "blind-offer-letter-no-report",
        }}
        actionIcon={null}
        testId="blind-offer-letter-empty"
      />
    );
  }
  const lv = report.letterVariables;
  const recorded = `an offer of ${usd(lv.offerAmount, { noCents: true })}, ${TIER_LABEL[report.tier]}`;
  const warning = findStateWarning(report.state);

  // Carla Mendoza fix: in disclosure-required states (TX, NC, FL, CA) the
  // assignment-disclosure clause has to be in the OFFER LETTER itself —
  // not buried in the contract that follows. Texas Occ. Code § 1101.0045
  // requires the disclosure BEFORE the contract is signed; an offer
  // letter is "before." Without this paragraph, the wholesaler walks into
  // a TREC complaint the moment a seller forwards the letter to a
  // licensee.
  const assignmentDisclosure = warning && warning.severity === "warn"
    ? `\n\nIMPORTANT DISCLOSURE: I am a real-estate investor who buys land directly from sellers. I may, at my option, assign this contract to another buyer prior to closing, or I may close on the property myself. I am not a licensed real-estate broker or agent in ${lv.stateName}, and I am not representing you as your agent. I hold only an equitable interest in any contract we sign — I am the buyer, not your broker.\n`
    : "";

  const letterText = `[Owner's Name]
[Owner's Address]
[City, State ZIP]

Re: Property in ${lv.countyName} County, ${lv.stateName}

Dear Property Owner,

I am a private investor who purchases land in ${lv.countyName} County, and I would like to make you a firm offer to purchase your property.

${lv.urgencyLanguage}

I am prepared to offer you ${lv.offerAmountWords.toUpperCase()} (${usd(lv.offerAmount, { noCents: true })}) for your property. This is a CASH offer and I can close within ${lv.closingTimeline}.

There are NO real estate commissions, NO agent fees, and NO closing costs on your side. The process is simple:

1. You accept this offer
2. I send a simple purchase agreement
3. We close at a title company of your choice within ${lv.closingTimeline}
4. You receive your money
${assignmentDisclosure}
This offer is valid for 21 days from the date of this letter. If you need longer, or would like a lawyer or someone you trust to look it over first, just tell me. There is no obligation — simply call or email to accept or to ask any questions.

Please contact me at:
[Your Name]
[Your Phone]
[Your Email]

I look forward to hearing from you.

Sincerely,

[Your Name]
Private Real Estate Investor`;

  async function copyLetter() {
    try {
      await navigator.clipboard.writeText(letterText);
      toast({ title: "Letter copied to clipboard" });
    } catch {
      toast({ variant: "destructive", title: "Couldn't copy letter", description: "Your browser blocked clipboard access. Select the text and copy manually." });
    }
  }

  /**
   * Record the decision this letter represents.
   *
   * Land could compute an offer and never record one: the operator calculated,
   * the report evaporated, and nothing could grade the choice later. Every
   * other strategy in AcreOS writes into the canonical loop at the moment a
   * number becomes a document — this is that moment for land.
   *
   * The two tiers NOT taken are sent as alternatives, because they are: the
   * wizard offered three and the customer picked one in step 3.
   */
  async function commitDecision() {
    if (!report || !propertyId || reviewInDays === undefined) return;
    setCommitting(true);
    try {
      const tiers = ["aggressive", "standard", "competitive"] as const;
      const chosen = report.tier;
      const alternatives = tiers
        .filter((t) => t !== chosen)
        .map((t) => ({
          choice: `${TIER_LABEL[t]}: ${usd(report.offerTiers[t].offerTotal, { noCents: true })}`,
          reason: report.offerTiers[t].acceptanceRateForecast
            ? `Not taken. ${report.offerTiers[t].acceptanceRateForecast}`
            : "Not taken.",
        }));

      const resp = await apiRequest("POST", "/api/data-intel/blind-offer/commit", {
        propertyId,
        offerAmount: report.letterVariables.offerAmount,
        salePrice: report.cashFlipScenario.salePrice,
        tier: chosen,
        alternatives,
        // The operator's own answer (null = "no set date"), never a default.
        reviewDueAt: reviewDueAtFromDays(reviewInDays),
      });
      const data = await resp.json();
      if (!resp.ok) throw new Error(data?.message ?? "The decision was not recorded");
      setCommitted({ decisionSnapshotId: data.decisionSnapshotId });
      toast({
        title: "Decision recorded",
        description:
          `Saved to this parcel: ${recorded}, the exit you worked it out on, and the rules behind it.`,
      });
    } catch (err) {
      toast({
        variant: "destructive",
        title: "Couldn't record the decision",
        description:
          err instanceof Error
            ? err.message
            : "Nothing was recorded. Your letter is unaffected — try again.",
      });
    } finally {
      setCommitting(false);
    }
  }

  function downloadLetter() {
    const blob = new Blob([letterText], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `blind-offer-${report!.county.toLowerCase().replace(/\s+/g, "-")}-${report!.state.toLowerCase()}.txt`;
    a.click();
    URL.revokeObjectURL(url);
    toast({ title: "Letter downloaded", description: "Edit the bracketed fields before mailing." });
  }

  return (
    <div className="space-y-6">
      <div>
        <h2 className="text-xl font-bold mb-1">Step 5: Blind offer letter</h2>
        <p className="text-sm text-muted-foreground">Your personalized blind offer letter. Customize and mail to the property owner. Keep it simple — one page, specific price, clear call-to-action.</p>
      </div>

      {/* Carla Mendoza fix: re-show the state UPL banner on the letter
          step. Some operators skip step 1 by deep-linking. The
          assignment-disclosure paragraph in the letter is conditional on
          this warning's severity. */}
      <StateUplBanner state={report.state} />

      {/* Offer summary */}
      <dl className="grid grid-cols-3 gap-4 m-0">
        <Card>
          <CardContent className="p-4 text-center">
            <dt className="text-xs text-muted-foreground">Your offer</dt>
            <dd className="text-2xl font-black tabular-nums text-acr-pos m-0">{fmt(lv.offerAmount)}</dd>
            <p className="text-xs text-muted-foreground">{TIER_LABEL[report.tier]}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4 text-center">
            <dt className="text-xs text-muted-foreground">Cash flip target</dt>
            <dd className="text-2xl font-black tabular-nums m-0">{fmt(report.cashFlipScenario.salePrice)}</dd>
            {/* `roi` is null when the offer has no cost basis. Rendering
                "null% ROI" — or silently coercing it to 0 — would present an
                undefined return as a measured break-even. */}
            {report.cashFlipScenario.roi === null ? (
              <p className="text-xs text-muted-foreground">ROI not applicable — no cost basis</p>
            ) : (
              <p className="text-xs text-acr-pos tabular-nums">
                {report.cashFlipScenario.roi}% ROI
                <span className="sr-only"> on total cost in</span>
              </p>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4 text-center">
            <dt className="text-xs text-muted-foreground">Owner-finance monthly</dt>
            <dd className="text-2xl font-black tabular-nums text-acr-accent m-0">{fmt(report.ownerFinanceScenario.monthlyPayment)}</dd>
            <p className="text-xs text-muted-foreground">for {report.ownerFinanceScenario.termMonths} months{report.ownerFinanceScenario.balloon ? ", then a balloon" : ""}</p>
          </CardContent>
        </Card>
      </dl>

      {/* Letter */}
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <CardTitle className="text-sm">Offer letter template</CardTitle>
            <div className="flex gap-2">
              <Button variant="outline" size="sm" className="min-h-11 pointer-fine:sm:min-h-9" onClick={copyLetter} aria-label="Copy offer letter to clipboard">
                <Copy className="w-3 h-3 mr-1" aria-hidden="true" /> {Verbs.COPY}
              </Button>
              <Button variant="outline" size="sm" className="min-h-11 pointer-fine:sm:min-h-9" onClick={downloadLetter} aria-label="Download offer letter as a text file">
                <Download className="w-3 h-3 mr-1" aria-hidden="true" /> Download
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <pre className="text-xs whitespace-pre-wrap font-mono text-muted-foreground bg-muted/30 rounded-card p-4 leading-relaxed" aria-label="Offer letter draft">
            {letterText}
          </pre>
        </CardContent>
      </Card>

      {/* Campaign sizing */}
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Campaign sizing</CardTitle>
          <CardDescription>How many letters to send for consistent deal flow?</CardDescription>
        </CardHeader>
        <CardContent>
          <p className="text-sm text-muted-foreground" data-testid="blind-offer-sizing-unmeasured">
            Response and acceptance rates vary by county, list and price, and none has been measured for
            yours yet. Record each offer you send and each one accepted — your own rate is the only one
            worth sizing a campaign on.
          </p>
          <p className="text-xs text-muted-foreground mt-3 text-center">Mail on a steady schedule. An owner who does not answer the first letter may answer a later one.</p>
        </CardContent>
      </Card>

      {/* Close the loop: record WHY, not just what. */}
      <Card data-testid="blind-offer-commit-card">
        <CardContent className="p-4 space-y-3">
          <div>
            <h3 className="text-base font-semibold m-0">Record this decision</h3>
            <p className="text-sm text-muted-foreground mt-1">
              Freezes the offer, the exit you underwrote it to, and the rules behind it
              against this parcel — so when you find out whether it landed, the answer
              attaches to what you actually believed at the time.
            </p>
          </div>
          {committed ? (
            <p className="text-sm text-acr-pos m-0" data-testid="blind-offer-commit-done">
              Recorded: {recorded}. Decision #{committed.decisionSnapshotId}. If the letter you mail
              gives another amount, this record doesn't show it.
            </p>
          ) : propertyId ? (
            <>
              <p className="text-sm m-0" data-testid="blind-offer-commit-amount">
                This records {recorded}, the amount in the letter above. To record another amount,
                go back to step 3 and pick it. Changing the letter after you copy it doesn't change the record.
              </p>
              <ReviewDateChoice
                value={reviewInDays}
                onChange={setReviewInDays}
                testIdPrefix="blind-offer-review-in"
              />
              <Button
                onClick={commitDecision}
                disabled={committing || reviewInDays === undefined}
                className="w-full min-h-11 pointer-fine:sm:min-h-9"
                data-testid="blind-offer-commit"
              >
                {committing ? "Recording…" : "Record this decision"}
              </Button>
            </>
          ) : (
            <p
              className="text-sm text-muted-foreground m-0"
              data-testid="blind-offer-commit-no-parcel"
            >
              A decision is about a parcel, and this session started from a county rather
              than one. Open the parcel and choose “Make an offer with these numbers” to
              record it against that property.
            </p>
          )}
        </CardContent>
      </Card>

      <div className="flex gap-3">
        <Button variant="outline" onClick={onBack}><ChevronLeft className="w-4 h-4 mr-1" aria-hidden="true" /> Back</Button>
        <Button className="flex-1" onClick={() => setLocation("/direct-mail-campaigns")}>
          <Send className="w-4 h-4 mr-2" aria-hidden="true" /> Launch campaign
        </Button>
      </div>
    </div>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

export default function BlindOfferWizardPage() {
  useDocumentTitle("Blind offer wizard");
  const { toast } = useToast();
  // Land Snapshot → wizard prefill (Maren CPO #5): seed step 1 from the
  // confident, provenanced fields the parcel handed us via querystring. Parsed
  // once on mount — only real fields prefill; everything else stays blank.
  const search = useSearch();
  const [prefill] = useState<SnapshotPrefill>(() => parseSnapshotPrefill(search));
  const [currentStep, setCurrentStep] = useState<Step>("county");
  const [state, setState] = useState(prefill.state ?? "");
  const [county, setCounty] = useState(prefill.county ?? "");
  const [acres, setAcres] = useState(prefill.acres ?? 0);
  const [comps, setComps] = useState<Comp[]>([]);
  const [outcome, setOutcome] = useState<OfferOutcome | null>(null);
  /** The tier the customer picked; null: they haven't, so the recommended one. */
  const [pickedTier, setPickedTier] = useState<OfferTierKey | null>(null);
  /** The land last priced: a choice made for it isn't one for the next. */
  const pricedLand = useRef("");
  // Only an "ok" outcome is an offer. A refusal never reaches the exit or
  // letter steps as a report (DEFECT-0107).
  const tier = pickedTier ?? (outcome?.status === "ok" ? outcome.recommendedTier : "standard");
  const report: PickedOffer | null =
    outcome?.status === "ok" ? { ...outcome, ...outcome.exitsByTier[tier], tier } : null;
  const refusal = outcome?.status === "insufficient_data" ? outcome : null;
  const [isCalculating, setIsCalculating] = useState(false);
  const [calcError, setCalcError] = useState<string | null>(null);

  const stepIndex = STEPS.findIndex(s => s.id === currentStep);

  async function calculateOffer() {
    const land = [state, county, acres].join("|");
    if (land !== pricedLand.current) setPickedTier(null);
    pricedLand.current = land;
    setIsCalculating(true);
    setCalcError(null);
    try {
      const resp = await apiRequest("POST", "/api/data-intel/blind-offer", {
        state,
        county,
        targetAcres: acres,
        comps: comps.map(c => ({
          pricePerAcre: c.pricePerAcre,
          acres: c.acres,
          totalPrice: c.totalPrice,
          source: c.source,
          saleDate: c.saleDate,
          notes: c.notes,
        })),
      });
      const data = (await resp.json()) as OfferOutcome;
      setOutcome(data);
    } catch (err) {
      setOutcome(null);
      setCalcError(err instanceof Error ? err.message : "Network error while calculating the offer");
      toast({
        variant: "destructive",
        title: "Couldn't calculate the offer",
        description: "Your inputs are preserved. Try again, or go back and refine the comp set.",
      });
    } finally {
      setIsCalculating(false);
    }
  }

  function goToStep(step: Step) {
    if (step === "calculate" && currentStep === "comps") {
      calculateOffer();
    }
    setCurrentStep(step);
  }

  return (
    <PageShell label="Blind offer wizard">
      <div className="mb-6">
        <h1 className="text-2xl md:text-3xl font-bold">Blind offer wizard</h1>
        <p className="text-muted-foreground text-sm md:text-base">Price a blind offer from real comparable sales — a quarter of the lowest sale — then model the exit.</p>
      </div>

      {/* Land Snapshot → wizard prefill notice (Maren CPO #5). Honest: names
          exactly which provenanced fields were carried over from the parcel. */}
      {(prefill.state || prefill.county || prefill.acres) && (
        <div
          className="mb-6 rounded-card border border-acr-pos/40 bg-acr-pos-soft p-3 flex items-start gap-2.5"
          role="status"
          data-testid="blind-offer-prefill-notice"
        >
          <Sparkles className="w-4 h-4 text-acr-pos mt-0.5 flex-shrink-0" aria-hidden="true" />
          <p className="text-sm text-acr-pos">
            Pre-filled from this parcel's Land Snapshot:{" "}
            {[
              prefill.state ? `state ${prefill.state}` : null,
              prefill.county ? `${prefill.county} County` : null,
              prefill.acres ? `${prefill.acres} acres` : null,
            ].filter(Boolean).join(" · ")}. Comps still pull live — review before you mail.
          </p>
        </div>
      )}

      {/* Step progress */}
      <div className="mb-8">
        <ol className="flex items-center gap-2 overflow-x-auto pb-2 list-none p-0 m-0" aria-label="Wizard progress">
          {STEPS.map((step, i) => {
            const isActive = step.id === currentStep;
            const isPast = i < stepIndex;
            const Icon = step.icon;
            return (
              <li key={step.id} className="flex items-center gap-2 flex-shrink-0">
                <button
                  type="button"
                  onClick={() => isPast && setCurrentStep(step.id)}
                  disabled={!isPast && !isActive}
                  aria-current={isActive ? "step" : undefined}
                  aria-label={`Step ${i + 1} of ${STEPS.length}: ${step.label}${isActive ? " (current)" : isPast ? " (completed)" : " (locked)"}`}
                  className={`flex items-center gap-2 px-3 py-2 min-h-11 rounded-card text-sm font-medium transition-colors ${isActive ? "bg-primary text-primary-foreground" : isPast ? "bg-muted text-foreground cursor-pointer hover:bg-muted/70 active:bg-muted/60" : "bg-muted/40 text-muted-foreground cursor-default"}`}
                >
                  <Icon className="w-4 h-4" aria-hidden="true" />
                  <span className="hidden md:block">{step.label}</span>
                </button>
                {i < STEPS.length - 1 && <ChevronRight className="w-4 h-4 text-muted-foreground flex-shrink-0" aria-hidden="true" />}
              </li>
            );
          })}
        </ol>
        <div
          role="progressbar"
          aria-label={`Wizard progress: step ${stepIndex + 1} of ${STEPS.length}`}
          aria-valuenow={stepIndex + 1}
          aria-valuemin={1}
          aria-valuemax={STEPS.length}
        >
          <Progress value={((stepIndex + 1) / STEPS.length) * 100} className="h-1 mt-3" aria-hidden="true" />
        </div>
      </div>

      {/* Step content */}
      <div className="max-w-3xl">
        {currentStep === "county" && (
          <StepCounty
            state={state} setState={setState}
            county={county} setCounty={setCounty}
            acres={acres} setAcres={setAcres}
            onNext={() => goToStep("comps")}
          />
        )}
        {currentStep === "comps" && (
          <StepComps
            state={state} county={county} acres={acres}
            comps={comps} setComps={setComps}
            onNext={() => goToStep("calculate")}
            onBack={() => setCurrentStep("county")}
          />
        )}
        {currentStep === "calculate" && (
          <StepCalculate
            report={report}
            onPickTier={setPickedTier}
            refusal={refusal}
            isLoading={isCalculating}
            error={calcError}
            onRetry={calculateOffer}
            onNext={() => setCurrentStep("exit")}
            onBack={() => setCurrentStep("comps")}
          />
        )}
        {currentStep === "exit" && (
          <StepExit
            report={report}
            onNext={() => setCurrentStep("letter")}
            onBack={() => setCurrentStep("calculate")}
            onGoToComps={() => setCurrentStep("comps")}
          />
        )}
        {currentStep === "letter" && (
          <StepLetter
            report={report}
            propertyId={prefill.propertyId ?? null}
            onBack={() => setCurrentStep("exit")}
            onGoToComps={() => setCurrentStep("comps")}
          />
        )}
      </div>
    </PageShell>
  );
}
