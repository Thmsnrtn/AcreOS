/**
 * /flip-analyzer — the comps → ARV → MAO → draft-offer chain, in the UI.
 *
 * WHY A PAGE OF ITS OWN (and not a rehabs.tsx tab)
 * ───────────────────────────────────────────────
 * `server/routes-flip-analyzer.ts` + `server/services/flipUnderwriting.ts`
 * shipped mounted and unreachable: a fix-and-flip operator could not compute a
 * Maximum Allowable Offer in-product while Pax's wholesaler persona prompt
 * discusses MAO as if it were available. /rehabs is the POST-acquisition
 * execution surface (project list, budget vs spend, draws) keyed on a rehab
 * row that only exists once you own the house. MAO is a PRE-acquisition
 * decision keyed on a candidate property with no rehab record at all, so it
 * gets its own surface and links back to /rehabs and /parcels/:id.
 *
 * NAV: no new top-level entry. This is a child surface behind the Deals door,
 * reached from the rehab list and from a deep link
 * (/flip-analyzer/:propertyId). The five customer doors are untouched.
 *
 * HONESTY (this is a valuation surface — every number is load-bearing)
 * ───────────────────────────────────────────────────────────────────
 *   - ARV is NEVER pre-filled with an invented number. It comes from the
 *     property's saved `arv_calculations` row (badged with its comp count,
 *     confidence and date), from the operator's own typing, or from an
 *     explicitly-labelled median-$/sqft derivation the operator opts into.
 *   - When comps are unavailable (no ATTOM connection, no coverage, subject not
 *     locatable) the server's own message is rendered VERBATIM and manual ARV
 *     entry stays open. No land comp, no cached number, no silent substitute.
 *   - Every rule that shapes a figure is badged "Your rule" or "RangeMeridian default
 *     — assumption". Unset holding cost is shown as excluded and named, never
 *     zero-filled, and net profit reads "not computed" rather than an
 *     optimistic number.
 *   - The MAO card is stamped with the inputs it was computed from; editing an
 *     input marks it stale instead of leaving a stale number looking live.
 *
 * MONEY DOCTRINE (founder ruling #15 — be the rail, not the provider)
 * ──────────────────────────────────────────────────────────────────
 * Calculation and a DRAFT offer record only. This page collects no payment,
 * quotes no escrow, and moves no funds.
 */

import { PropertyCombobox } from "@/components/property-combobox";
import { useProperty } from "@/hooks/use-properties";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Link, useParams } from "wouter";
import { useMutation, useQuery } from "@tanstack/react-query";
import { motion } from "@/lib/motion-features";
import {
  Calculator,
  FileText,
  Hammer,
  Home,
  Info,
  RefreshCw,
  Ruler,
  Search,
  SlidersHorizontal,
} from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { DataProvenanceChip, type DataClassification } from "@/components/data-provenance-chip";
import { EmptyState } from "@/components/empty-state";
import { QueryErrorState } from "@/components/query-error-state";
import { RequiredDisclaimer } from "@/components/required-disclaimer";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ReviewDateChoice, reviewDueAtFromDays } from "@/components/decisions/ReviewDateChoice";
import { FlipDecisionPanel } from "@/components/flip/FlipDecisionPanel";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { staggerContainer, staggerItem } from "@/lib/animations";
import { parseDollarsInput, type DollarsInput } from "@/lib/dollars-input";
import {
  RULE_FIELDS,
  planRuleSave,
  ruleFieldError,
  ruleFormFrom,
  type FlipRuleForm,
  type FlipRuleValues,
  type RuleSavePlan,
} from "@/lib/flip-rules";
import { dollars, formatDate, percent } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { apiRequest, fetchJsonArray, queryClient } from "@/lib/queryClient";
import type { Property } from "@shared/schema";

// ── server contracts (server/routes-flip-analyzer.ts) ──────────────────────

type RuleSource = "org_rule" | "platform_default";
type FigureSource =
  | RuleSource
  | "operator_input"
  | "saved_arv"
  | "rehab_budget"
  | "rehab_project"
  | "not_set";

interface DefaultsResponse {
  values: FlipRuleValues;
  sources: Record<keyof FlipRuleValues, RuleSource>;
  isCustomised: boolean;
  platformDefaults: FlipRuleValues;
}

interface SubjectResponse {
  property: {
    id: number;
    apn: string | null;
    address: string | null;
    city: string | null;
    state: string | null;
    zip: string | null;
    squareFeet: number | null;
    locatable: boolean;
  };
  arv: {
    arvCents: number;
    source: "saved_arv";
    confidence: string | null;
    compCount: number;
    calculatedAt: string;
  } | null;
  rehabEstimate: {
    cents: number;
    source: "rehab_lines" | "rehab_budget" | "property_field";
    rehabId: string | number | null;
  } | null;
  monthlyHoldingCostCents: number | null;
  rehabProjectId: string | null;
  priceCandidates: {
    purchasePriceCents: number | null;
    listPriceCents: number | null;
  };
}

interface CompRow {
  address: string | null;
  soldPriceCents: number;
  soldDate: string | null;
  sqft: number | null;
  distanceMiles: number | null;
  propertyType: string | null;
}

interface CompsResponse {
  status: "ok" | "unavailable" | "no_data";
  reason?: string;
  message?: string;
  comps: CompRow[];
  droppedNoPrice?: number;
  subjectSqft?: number | null;
  credentialSource?: "organization" | "platform";
  provenance?: string;
}

interface Assumption {
  key: string;
  label: string;
  display: string;
  source: FigureSource;
}

interface MaoResponse {
  arvCents: number;
  rehabEstimateCents: number;
  contingencyCents: number;
  rehabWithContingencyCents: number;
  feeCents: number;
  maoRulePct: number;
  maoCents: number;
  ruleProfitCents: number;
  ruleRoiPct: number;
  profitBasis: "operator_price" | "at_mao";
  priceUsedCents: number;
  purchaseClosingCents: number;
  sellingCostCents: number;
  holdingCostCents: number | null;
  totalCashInCents: number;
  netProfitCents: number | null;
  netProfitPctOfArv: number | null;
  netRoiPct: number | null;
  meetsTargetProfit: boolean | null;
  atOrBelowMao: boolean;
  assumptions: Assumption[];
  missing: string[];
  arvSource: "operator_input" | "saved_arv";
  arvBasis: { confidence: string | null; compCount: number; calculatedAt: string } | null;
  rulesAreCustomised: boolean;
}

interface RentalResponse {
  purchasePriceCents: number;
  monthlyRentCents: number;
  annualNoiCents: number;
  monthlyCashFlowCents: number;
  grossRentMultiplier: number;
  expenseBasis: "operator" | "assumed_40pct";
  /** Null when no rehab estimate was entered. */
  rehabWithContingencyCents: number | null;
  purchaseClosingCents: number;
  totalCostCents: number;
  returnOnTotalCostPct: number;
  missing: string[];
}

/** The exact request the displayed rental comparison was computed from. */
interface RentalRequest {
  purchasePriceCents: number;
  monthlyRentCents: number;
  monthlyExpensesCents: number | null;
  /** Before contingency; null when the field is blank. */
  rehabEstimateCents: number | null;
}

interface OfferResponse {
  offer: { id: number };
  carried: {
    arvCents: number;
    rehabWithContingencyCents: number;
    maoCents: number;
    offerCents: number;
    offerPctOfArv: number;
    netProfitCents: number | null;
  };
  /** The draft on the Offers page; null when the property has no seller linked. */
  letterId: number | null;
  note: string;
}

/** The exact request the displayed MAO was computed from. */
interface MaoRequest {
  propertyId: number | null;
  arvCents: number;
  rehabEstimateCents: number;
  purchasePriceCents: number | null;
  feeCents: number;
}

// ── money boundary (dollars typed by a human ⇄ integer cents on the wire) ──

/** Cents when an amount was typed. A blank or unreadable field is null, never $0. */
function centsOf(typed: DollarsInput): number | null {
  return typed.kind === "amount" ? typed.cents : null;
}

function centsToDollarField(cents: number): string {
  return (Math.round(cents) / 100).toFixed(2);
}

// ── provenance badges ──────────────────────────────────────────────────────

const SOURCE_LABEL: Record<FigureSource, string> = {
  org_rule: "Your rule",
  platform_default: "RangeMeridian default — assumption",
  operator_input: "You entered this",
  saved_arv: "From your saved ARV",
  rehab_budget: "From the rehab budget",
  rehab_project: "From this property's rehab project",
  not_set: "Not set — excluded",
};

/**
 * Canonical truth-state per figure source (shared/dataClassification.ts).
 * The org's own numbers — its rules, typed inputs, the rehab budget — are
 * user-entered, so they carry their source label with NO classification. A
 * saved ARV is a comp-backed derivation ("estimate"). An unset figure has no
 * value ("unknown") and stays excluded, never defaulted. The platform default
 * is a house heuristic, not a data-backed derivation, so its label carries
 * the word "assumption" rather than a classification it doesn't have. No
 * source here ever gets a percentage — none was measured.
 */
const SOURCE_CLASSIFICATION: Partial<Record<FigureSource, DataClassification>> = {
  saved_arv: "estimate",
  not_set: "unknown",
};

function SourceBadge({
  source,
  sourceAsOf,
}: {
  source: FigureSource;
  /** When the underlying record was last updated (e.g. a saved ARV's calculation date). */
  sourceAsOf?: string | null;
}) {
  return (
    <DataProvenanceChip
      source={SOURCE_LABEL[source]}
      sourceAsOf={sourceAsOf}
      classification={SOURCE_CLASSIFICATION[source] ?? null}
    />
  );
}

/** A figure row: label, value, and where the value came from. Never bare. */
function FigureRow({
  label,
  value,
  note,
  strong,
}: {
  label: string;
  value: string;
  note?: ReactNode;
  strong?: boolean;
}) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2 py-1.5 border-b border-border last:border-b-0">
      <dt className={strong ? "text-sm font-medium" : "text-sm text-muted-foreground"}>
        {label}
        {note ? <span className="block text-xs text-muted-foreground">{note}</span> : null}
      </dt>
      <dd className={`tabular-nums ${strong ? "text-base font-semibold" : "text-sm"}`}>
        {value}
      </dd>
    </div>
  );
}

/** The honest-gap surface. Renders the server's own words, verbatim. */
function GapNotice({
  title,
  message,
  testId,
}: {
  title: string;
  message: string;
  testId?: string;
}) {
  return (
    <div
      role="status"
      className="flex items-start gap-2 rounded-card border border-acr-warn/50 bg-acr-warn-soft p-3"
      data-testid={testId}
    >
      <Info className="mt-0.5 h-4 w-4 shrink-0 text-acr-warn" aria-hidden="true" />
      <div className="min-w-0 text-sm">
        <p className="font-medium">{title}</p>
        <p className="text-muted-foreground">{message}</p>
      </div>
    </div>
  );
}

/**
 * A dollar field that says when it can't read what was typed. An unreadable
 * amount used to count as $0, which made the MAO too high.
 */
function MoneyField({
  id,
  label,
  value,
  onChange,
  placeholder,
  testId,
  children,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  testId: string;
  children?: ReactNode;
}) {
  const invalid = parseDollarsInput(value).kind === "invalid";
  return (
    <div className="space-y-1">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        inputMode="decimal"
        className="tabular-nums"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        aria-invalid={invalid}
        aria-describedby={invalid ? `${id}-error` : undefined}
        data-testid={testId}
      />
      {invalid ? (
        <p id={`${id}-error`} role="alert" className="text-xs text-destructive" data-testid={`${testId}-error`}>
          We can't read this amount. Type it in full, like 45,000.
        </p>
      ) : null}
      {children}
    </div>
  );
}

export default function FlipAnalyzerPage() {
  useDocumentTitle("Flip analyzer — MAO");
  const { toast } = useToast();
  const params = useParams<{ propertyId?: string }>();

  const routePropertyId = params.propertyId ? Number(params.propertyId) : null;
  const [propertyId, setPropertyId] = useState<number | null>(
    routePropertyId !== null && Number.isFinite(routePropertyId) ? routePropertyId : null,
  );

  // Inputs the operator owns. Dollar-denominated text — converted at the wire.
  const [arvField, setArvField] = useState("");
  const [rehabField, setRehabField] = useState("");
  const [priceField, setPriceField] = useState("");
  /**
   * When the operator expects to know how the offer went.
   *
   * Starts UNSELECTED, and that is the whole point: the server refuses to
   * invent a review date, so a chip selected by default would manufacture one
   * on its behalf and every offer would start nagging. `null` is a real answer
   * ("no set date"), reachable by choosing it.
   */
  const [reviewInDays, setReviewInDays] = useState<number | null | undefined>(
    undefined,
  );
  const [feeField, setFeeField] = useState("");
  /** Set only when the operator opts into a derived ARV; carries its basis. */
  const [arvBasisNote, setArvBasisNote] = useState<string | null>(null);
  const [arvPrefilledFrom, setArvPrefilledFrom] = useState<FigureSource | null>(null);

  // Rules form (seeded from the server, saved back explicitly).
  const [ruleForm, setRuleForm] = useState<FlipRuleForm | null>(null);
  const [rulesOpen, setRulesOpen] = useState(false);

  // Explicit-action gates: comps cost a provider lookup, so they are pulled
  // only when asked; the MAO is only shown for inputs the operator committed.
  const [compsRequestedFor, setCompsRequestedFor] = useState<number | null>(null);
  const [maoRequest, setMaoRequest] = useState<MaoRequest | null>(null);
  /** The draft just saved, so its link stays on screen after the toast is gone. */
  const [savedOffer, setSavedOffer] = useState<{
    propertyId: number;
    offerCents: number;
    letterId: number | null;
    note: string;
  } | null>(null);

  // Buy-and-hold comparison (same subject, different exit).
  const [rentField, setRentField] = useState("");
  const [expensesField, setExpensesField] = useState("");
  const [rentalRequest, setRentalRequest] = useState<RentalRequest | null>(null);

  // The subject property, by id (DEFECT-0168). This read the bare list —
  // the newest 25 — so an older house could be neither picked nor found.
  const selectedPropertyQuery = useProperty(propertyId);

  const defaultsQuery = useQuery<DefaultsResponse>({
    queryKey: ["/api/flip-analyzer/defaults"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/flip-analyzer/defaults");
      return res.json() as Promise<DefaultsResponse>;
    },
  });

  const subjectQuery = useQuery<SubjectResponse>({
    queryKey: ["/api/flip-analyzer/subject", propertyId],
    queryFn: async () => {
      const res = await apiRequest("GET", `/api/flip-analyzer/subject/${propertyId}`);
      return res.json() as Promise<SubjectResponse>;
    },
    enabled: propertyId !== null,
  });

  const compsQuery = useQuery<CompsResponse>({
    queryKey: ["/api/flip-analyzer/comps", compsRequestedFor],
    queryFn: async () => {
      const res = await apiRequest("POST", "/api/flip-analyzer/comps", {
        propertyId: compsRequestedFor,
      });
      return res.json() as Promise<CompsResponse>;
    },
    enabled: compsRequestedFor !== null,
    staleTime: 5 * 60 * 1000,
  });

  const maoQuery = useQuery<MaoResponse>({
    queryKey: ["/api/flip-analyzer/mao", maoRequest],
    queryFn: async () => {
      const res = await apiRequest("POST", "/api/flip-analyzer/mao", {
        ...(maoRequest?.propertyId !== null && maoRequest?.propertyId !== undefined
          ? { propertyId: maoRequest.propertyId }
          : {}),
        arvCents: maoRequest?.arvCents,
        rehabEstimateCents: maoRequest?.rehabEstimateCents ?? 0,
        ...(maoRequest?.purchasePriceCents !== null && maoRequest?.purchasePriceCents !== undefined
          ? { purchasePriceCents: maoRequest.purchasePriceCents }
          : {}),
        feeCents: maoRequest?.feeCents ?? 0,
      });
      return res.json() as Promise<MaoResponse>;
    },
    enabled: maoRequest !== null,
  });

  const rentalQuery = useQuery<RentalResponse>({
    queryKey: ["/api/flip-analyzer/rental", rentalRequest],
    queryFn: async () => {
      const res = await apiRequest("POST", "/api/flip-analyzer/rental", rentalRequest);
      return res.json() as Promise<RentalResponse>;
    },
    enabled: rentalRequest !== null,
  });

  // Seed the rules form once the org's real rules arrive.
  useEffect(() => {
    if (!defaultsQuery.data || ruleForm !== null) return;
    setRuleForm(ruleFormFrom(defaultsQuery.data.values));
  }, [defaultsQuery.data, ruleForm]);

  // Pre-fill from the SUBJECT's real records — and badge where each came from.
  // Nothing is invented: a property with no saved ARV leaves the field empty.
  const subject = subjectQuery.data;
  useEffect(() => {
    if (!subject) return;
    if (subject.arv) {
      setArvField(centsToDollarField(subject.arv.arvCents));
      setArvPrefilledFrom("saved_arv");
      setArvBasisNote(null);
    } else {
      setArvField("");
      setArvPrefilledFrom(null);
      setArvBasisNote(null);
    }
    if (subject.rehabEstimate) {
      setRehabField(centsToDollarField(subject.rehabEstimate.cents));
    } else {
      setRehabField("");
    }
    const price =
      subject.priceCandidates.purchasePriceCents ?? subject.priceCandidates.listPriceCents;
    setPriceField(price !== null ? centsToDollarField(price) : "");
    setMaoRequest(null);
    setRentalRequest(null);
  }, [subject]);

  const saveRules = useMutation({
    mutationFn: async (patch: RuleSavePlan["patch"]) => {
      const res = await apiRequest("PATCH", "/api/flip-analyzer/defaults", patch);
      return res.json() as Promise<DefaultsResponse>;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/flip-analyzer/defaults"] });
      queryClient.invalidateQueries({ queryKey: ["/api/flip-analyzer/mao"] });
      queryClient.invalidateQueries({ queryKey: ["/api/flip-analyzer/rental"] });
      setRuleForm(ruleFormFrom(data.values));
      toast({
        title: "Rules saved.",
        description: "Every figure on this page now uses them.",
      });
    },
    onError: (error: Error) => {
      toast({
        title: "Couldn't save your rules",
        description: `${error.message} — your saved rules are unchanged.`,
        variant: "destructive",
      });
    },
  });

  const createDraftOffer = useMutation({
    mutationFn: async (input: {
      propertyId: number;
      offerCents: number;
      mao: MaoResponse;
      /** Answered: a day count, or null for "no set date". */
      reviewInDays: number | null;
    }) => {
      const res = await apiRequest("POST", "/api/flip-analyzer/offer", {
        propertyId: input.propertyId,
        arvCents: input.mao.arvCents,
        rehabEstimateCents: input.mao.rehabEstimateCents,
        feeCents: input.mao.feeCents,
        offerCents: input.offerCents,
        // When the operator expects to KNOW. Null when they said there is no
        // natural review date — an answer, not an omission. The server never
        // defaults this, so a decision with no date simply never prompts.
        reviewDueAt: reviewDueAtFromDays(input.reviewInDays),
      });
      return res.json() as Promise<OfferResponse>;
    },
    onSuccess: (data, input) => {
      setSavedOffer({
        propertyId: input.propertyId,
        offerCents: input.offerCents,
        letterId: data.letterId,
        note: data.note,
      });
      queryClient.invalidateQueries({ queryKey: ["/api/offer-letters"] });
      queryClient.invalidateQueries({ queryKey: ["/api/flip-analyzer/subject", propertyId] });
      toast({ title: "Draft offer saved.", description: data.note });
    },
    onError: (error: Error) => {
      toast({
        title: "Couldn't start the offer",
        description: `${error.message} — nothing was saved and nothing was sent.`,
        variant: "destructive",
      });
    },
  });

  const arvTyped = parseDollarsInput(arvField);
  const rehabTyped = parseDollarsInput(rehabField);
  const priceTyped = parseDollarsInput(priceField);
  const feeTyped = parseDollarsInput(feeField);
  const arvCents = centsOf(arvTyped);
  const rehabCents = centsOf(rehabTyped);
  const priceCents = centsOf(priceTyped);
  const feeCents = centsOf(feeTyped) ?? 0;
  /** An amount we can't read stops the calculation. It is never read as $0. */
  const inputsUnreadable = [arvTyped, rehabTyped, priceTyped, feeTyped].some(
    (t) => t.kind === "invalid",
  );

  const pendingRequest: MaoRequest | null =
    !inputsUnreadable && arvCents !== null && arvCents > 0
      ? {
          propertyId,
          arvCents,
          rehabEstimateCents: rehabCents ?? 0,
          purchasePriceCents: priceCents,
          feeCents,
        }
      : null;

  /**
   * True when the visible inputs no longer match the computed MAO. Inputs that
   * can't make a request at all (unreadable, or no ARV) don't match it either.
   */
  const maoIsStale =
    maoRequest !== null && JSON.stringify(maoRequest) !== JSON.stringify(pendingRequest);

  // The rental comparison: the price being tested, or the MAO when none is typed.
  const rentTyped = parseDollarsInput(rentField);
  const expensesTyped = parseDollarsInput(expensesField);
  const rentCents = centsOf(rentTyped);
  const rentalPriceCents =
    priceTyped.kind === "blank" && !maoIsStale ? (maoQuery.data?.maoCents ?? null) : priceCents;
  const pendingRental: RentalRequest | null =
    rentCents !== null &&
    expensesTyped.kind !== "invalid" &&
    rehabTyped.kind !== "invalid" &&
    rentalPriceCents !== null &&
    rentalPriceCents > 0
      ? {
          purchasePriceCents: rentalPriceCents,
          monthlyRentCents: rentCents,
          monthlyExpensesCents: centsOf(expensesTyped),
          rehabEstimateCents: rehabCents,
        }
      : null;
  const rentalIsStale =
    rentalRequest !== null && JSON.stringify(rentalRequest) !== JSON.stringify(pendingRental);

  const rulePlan: RuleSavePlan =
    ruleForm && defaultsQuery.data
      ? planRuleSave(ruleForm, defaultsQuery.data)
      : { patch: {}, invalid: [] };
  const rulesChanged = Object.keys(rulePlan.patch).length > 0;
  const projectHoldingCents = subject?.monthlyHoldingCostCents ?? 0;

  const compMedianPerSqftCents = useMemo(() => {
    const comps = compsQuery.data?.status === "ok" ? compsQuery.data.comps : [];
    const perSqft = comps
      .filter((c): c is CompRow & { sqft: number } => typeof c.sqft === "number" && c.sqft > 0)
      .map((c) => c.soldPriceCents / (c.sqft as number))
      .sort((a, b) => a - b);
    if (perSqft.length === 0) return null;
    const mid = Math.floor(perSqft.length / 2);
    const median =
      perSqft.length % 2 === 0 ? (perSqft[mid - 1] + perSqft[mid]) / 2 : perSqft[mid];
    return { medianCents: median, sampleSize: perSqft.length };
  }, [compsQuery.data]);

  const subjectSqft = subject?.property.squareFeet ?? compsQuery.data?.subjectSqft ?? null;

  const handleUseCompMedian = () => {
    if (!compMedianPerSqftCents || !subjectSqft) return;
    const derived = Math.round(compMedianPerSqftCents.medianCents * subjectSqft);
    setArvField(centsToDollarField(derived));
    setArvPrefilledFrom(null);
    setArvBasisNote(
      `Assumption, derived in this browser: median ${dollars(
        Math.round(compMedianPerSqftCents.medianCents),
      )}/sq ft across ${compMedianPerSqftCents.sampleSize} pulled comp${
        compMedianPerSqftCents.sampleSize === 1 ? "" : "s"
      } × ${subjectSqft.toLocaleString("en-US")} sq ft subject. NOT adjusted for condition — ` +
        `ATTOM does not report post-rehab condition. Replace it with a real ARV before you offer.`,
    );
    setMaoRequest(null);
  };

  const selectedProperty = selectedPropertyQuery.data ?? null;
  /** The draft on screen is the one already saved, so a second press adds nothing. */
  const offerIsSaved =
    savedOffer !== null &&
    savedOffer.propertyId === propertyId &&
    savedOffer.offerCents === maoQuery.data?.priceUsedCents;

  return (
    <PageShell label="Flip analyzer">
      <div className="acr-cc-hero" style={{ marginTop: 0 }}>
        <div>
          <div className="acr-eyebrow">Flip analyzer</div>
          <h1 className="acr-cc-greeting" data-testid="text-page-title">
            What is the most you can pay?
            <span className="acr-cc-greeting-soft">
              {" "}
              Your MAO estimate, built from an ARV you can source and your own
              rules — never a guess.
            </span>
          </h1>
        </div>
      </div>

      <RequiredDisclaimer type="valuation" className="mt-4" />

      <div className="mt-6 grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        {/* ── Subject ─────────────────────────────────────────────────── */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Home className="h-4 w-4 text-primary" aria-hidden="true" />
              Subject property
            </CardTitle>
            <CardDescription>
              Pick the house you are underwriting. Everything below is optional
              without one — you can analyse a deal by typing the numbers.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor="flip-subject">Property</Label>
              <PropertyCombobox
                id="flip-subject"
                value={propertyId}
                onChange={(id) => {
                  setPropertyId(id);
                  setCompsRequestedFor(null);
                  setMaoRequest(null);
                  setRentalRequest(null);
                }}
                onClear={() => {
                  setPropertyId(null);
                  setCompsRequestedFor(null);
                  setMaoRequest(null);
                  setRentalRequest(null);
                }}
                placeholder="No property — manual entry"
                aria-label="Property"
                data-testid="select-flip-subject"
              />
            </div>

            {propertyId !== null && subjectQuery.isLoading ? (
              <div className="space-y-2" aria-busy="true">
                <Skeleton className="h-5 w-2/3" />
                <Skeleton className="h-5 w-1/2" />
                <Skeleton className="h-5 w-1/3" />
              </div>
            ) : propertyId !== null && subjectQuery.isError ? (
              <QueryErrorState
                error={subjectQuery.error as Error}
                onRetry={() => subjectQuery.refetch()}
                compact
                testId="flip-subject-error"
              />
            ) : subject ? (
              <dl className="space-y-1" data-testid="flip-subject-snapshot">
                <FigureRow
                  label="Saved ARV (estimate)"
                  value={subject.arv ? dollars(subject.arv.arvCents) : "None on file"}
                  note={
                    subject.arv ? (
                      // Truth-state in the canonical chip; the comp count and
                      // the server's high/medium/low tier stay words beside
                      // it — the tier was never a measured percentage.
                      <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                        <span>
                          {subject.arv.compCount} comp
                          {subject.arv.compCount === 1 ? "" : "s"}
                          {subject.arv.confidence
                            ? ` · ${subject.arv.confidence} confidence`
                            : ""}
                        </span>
                        <DataProvenanceChip
                          source="Your ARV calculation"
                          sourceAsOf={subject.arv.calculatedAt}
                          classification="estimate"
                        />
                      </span>
                    ) : (
                      "Nothing has been calculated for this parcel yet."
                    )
                  }
                />
                <FigureRow
                  label="Rehab estimate"
                  value={
                    subject.rehabEstimate ? dollars(subject.rehabEstimate.cents) : "None on file"
                  }
                  note={
                    subject.rehabEstimate
                      ? subject.rehabEstimate.source === "rehab_lines"
                        ? "Your estimate, from the priced line items on this property's rehab."
                        : subject.rehabEstimate.source === "rehab_budget"
                        ? "Your estimate, the budget you typed on this property's rehab. None of its line items is priced."
                        : "Your estimate, from the property's repair-cost field."
                      : "Type your own below."
                  }
                />
                <FigureRow
                  label="Subject size"
                  value={
                    subject.property.squareFeet
                      ? `${subject.property.squareFeet.toLocaleString("en-US")} sq ft`
                      : "Not on file"
                  }
                />
              </dl>
            ) : null}

            {subject && !subject.arv ? (
              <GapNotice
                title="No ARV on file for this property"
                message="The MAO is a function of ARV, so nothing is computed until one exists. Pull sold comps below and build an ARV on the parcel page, or type an ARV you already trust."
                testId="flip-no-arv-notice"
              />
            ) : null}

            {subject ? (
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline" size="sm">
                  <Link href={`/parcels/${subject.property.id}`}>
                    <Ruler className="mr-2 h-4 w-4" aria-hidden="true" />
                    Build an ARV from comps
                  </Link>
                </Button>
                <Button asChild variant="ghost" size="sm">
                  <Link href="/rehabs">
                    <Hammer className="mr-2 h-4 w-4" aria-hidden="true" />
                    Active rehabs
                  </Link>
                </Button>
              </div>
            ) : null}
          </CardContent>
        </Card>

        {/* ── Comps ───────────────────────────────────────────────────── */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Search className="h-4 w-4 text-primary" aria-hidden="true" />
              Sold comps
            </CardTitle>
            <CardDescription>
              Sold residential comparables for the subject. Pulled only when you
              ask — a lookup can cost a provider credit.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <Button
              onClick={() => setCompsRequestedFor(propertyId)}
              disabled={propertyId === null || compsQuery.isFetching}
              data-testid="button-pull-comps"
            >
              <RefreshCw className="mr-2 h-4 w-4" aria-hidden="true" />
              {compsQuery.isFetching ? "Pulling comps…" : "Pull sold comps"}
            </Button>
            {propertyId === null ? (
              <p className="text-sm text-muted-foreground">
                Choose a property first — comps are pulled for a specific
                address, and RangeMeridian will not guess a location.
              </p>
            ) : null}

            {compsQuery.isFetching ? (
              <div className="space-y-2" aria-busy="true">
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-full" />
                <Skeleton className="h-8 w-5/6" />
              </div>
            ) : compsQuery.isError ? (
              <QueryErrorState
                error={compsQuery.error as Error}
                onRetry={() => compsQuery.refetch()}
                compact
                testId="flip-comps-error"
              />
            ) : compsQuery.data && compsQuery.data.status !== "ok" ? (
              <GapNotice
                title="Comps are not available for this property"
                message={
                  compsQuery.data.message ??
                  "The comps provider returned nothing for this subject. Enter an ARV by hand below."
                }
                testId="flip-comps-unavailable"
              />
            ) : compsQuery.data && compsQuery.data.comps.length === 0 ? (
              <GapNotice
                title="No usable comps came back"
                message="Every comparable the provider returned was missing a sale price, so none of them can support an ARV. Enter an ARV by hand below."
                testId="flip-comps-empty"
              />
            ) : compsQuery.data ? (
              <div className="space-y-3">
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead scope="col">Address</TableHead>
                        <TableHead scope="col">Sold</TableHead>
                        <TableHead scope="col">Price</TableHead>
                        <TableHead scope="col">Sq ft</TableHead>
                        <TableHead scope="col">Miles</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {compsQuery.data.comps.map((comp, i) => (
                        <TableRow key={`${comp.address ?? "comp"}-${i}`} data-testid={`row-comp-${i}`}>
                          <TableCell className="max-w-[16rem] truncate">
                            {comp.address ?? "Address not reported"}
                          </TableCell>
                          <TableCell className="tabular-nums">
                            {comp.soldDate ? formatDate(comp.soldDate) : "Date not reported"}
                          </TableCell>
                          <TableCell className="tabular-nums">
                            {dollars(comp.soldPriceCents)}
                          </TableCell>
                          <TableCell className="tabular-nums">
                            {comp.sqft ? comp.sqft.toLocaleString("en-US") : "—"}
                          </TableCell>
                          <TableCell className="tabular-nums">
                            {comp.distanceMiles !== null ? comp.distanceMiles.toFixed(2) : "—"}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
                <p className="text-xs text-muted-foreground">
                  {compsQuery.data.provenance}
                  {compsQuery.data.credentialSource
                    ? ` Pulled on the ${
                        compsQuery.data.credentialSource === "organization"
                          ? "organization's own"
                          : "platform"
                      } ATTOM credential.`
                    : ""}
                  {compsQuery.data.droppedNoPrice
                    ? ` ${compsQuery.data.droppedNoPrice} returned comparable${
                        compsQuery.data.droppedNoPrice === 1 ? " was" : "s were"
                      } dropped for having no sale price.`
                    : ""}
                </p>
                {compMedianPerSqftCents && subjectSqft ? (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={handleUseCompMedian}
                    data-testid="button-use-comp-median"
                  >
                    <Calculator className="mr-2 h-4 w-4" aria-hidden="true" />
                    Use median $/sq ft as a working ARV
                  </Button>
                ) : (
                  <p className="text-xs text-muted-foreground">
                    A median $/sq ft ARV needs both comp square footage and the
                    subject's square footage. One of them is missing, so RangeMeridian
                    will not derive one.
                  </p>
                )}
              </div>
            ) : null}
          </CardContent>
        </Card>
      </div>

      {/* ── Inputs + rules ────────────────────────────────────────────── */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <SlidersHorizontal className="h-4 w-4 text-primary" aria-hidden="true" />
            Your inputs
          </CardTitle>
          <CardDescription>
            The MAO is <span className="font-mono">ARV × your rule − rehab (with contingency) − fee</span>.
            Nothing here is filled in for you unless it came from a record you can see.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-6">
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (pendingRequest) setMaoRequest(pendingRequest);
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
              <MoneyField
                id="flip-arv"
                label="After-repair value (your ARV estimate, $)"
                value={arvField}
                onChange={(v) => {
                  setArvField(v);
                  setArvPrefilledFrom(null);
                  setArvBasisNote(null);
                }}
                placeholder="285,000"
                testId="input-flip-arv"
              >
                {arvPrefilledFrom ? (
                  <SourceBadge
                    source={arvPrefilledFrom}
                    sourceAsOf={subject?.arv?.calculatedAt ?? null}
                  />
                ) : null}
              </MoneyField>
              <MoneyField
                id="flip-rehab"
                label="Your rehab estimate ($)"
                value={rehabField}
                onChange={setRehabField}
                placeholder="45,000"
                testId="input-flip-rehab"
              >
                <p className="text-xs text-muted-foreground">Before contingency.</p>
              </MoneyField>
              <MoneyField
                id="flip-price"
                label="Price being tested ($, optional)"
                value={priceField}
                onChange={setPriceField}
                placeholder="Leave blank to model at the MAO"
                testId="input-flip-price"
              />
              <MoneyField
                id="flip-fee"
                label="Assignment fee ($, optional)"
                value={feeField}
                onChange={setFeeField}
                placeholder="0"
                testId="input-flip-fee"
              >
                <p className="text-xs text-muted-foreground">Carved out of the MAO.</p>
              </MoneyField>
            </div>

            {arvBasisNote ? (
              <GapNotice
                title="This ARV is an assumption, not a valuation"
                message={arvBasisNote}
                testId="flip-arv-assumption"
              />
            ) : null}

            <div className="flex flex-wrap items-center gap-3">
              <Button type="submit" disabled={pendingRequest === null} data-testid="button-compute-mao">
                <Calculator className="mr-2 h-4 w-4" aria-hidden="true" />
                Calculate MAO
              </Button>
              {pendingRequest === null ? (
                <span className="text-sm text-muted-foreground">
                  {inputsUnreadable
                    ? "Fix the amount marked above to calculate."
                    : "Enter an ARV — the MAO cannot be estimated without one."}
                </span>
              ) : null}
              {maoIsStale ? (
                <Badge variant="outline" data-testid="badge-mao-stale">
                  Inputs changed — recalculate
                </Badge>
              ) : null}
            </div>
          </form>

          {/* Rules — the org's own numbers, each badged with its provenance. */}
          <div className="border-t border-border pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-medium">Your rules</h2>
                <p className="text-xs text-muted-foreground">
                  {defaultsQuery.data?.isCustomised
                    ? "Some of these are your own; the rest are RangeMeridian starting points, labelled below."
                    : "You have saved none of these yet, so every one below is a RangeMeridian starting point — an assumption, not your underwriting."}
                </p>
              </div>
              <Button
                variant="outline"
                size="sm"
                onClick={() => setRulesOpen((v) => !v)}
                data-testid="button-toggle-rules"
                aria-expanded={rulesOpen}
              >
                {rulesOpen ? "Hide rules" : "Show rules"}
              </Button>
            </div>

            {rulesOpen ? (
              defaultsQuery.isLoading || !ruleForm || !defaultsQuery.data ? (
                <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4" aria-busy="true">
                  <Skeleton className="h-16 w-full" />
                  <Skeleton className="h-16 w-full" />
                  <Skeleton className="h-16 w-full" />
                  <Skeleton className="h-16 w-full" />
                </div>
              ) : defaultsQuery.isError ? (
                <QueryErrorState
                  error={defaultsQuery.error as Error}
                  onRetry={() => defaultsQuery.refetch()}
                  compact
                  testId="flip-defaults-error"
                />
              ) : (
                <form
                  className="mt-4 space-y-4"
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (rulesChanged && rulePlan.invalid.length === 0) saveRules.mutate(rulePlan.patch);
                  }}
                >
                  <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
                    {RULE_FIELDS.map((field) => {
                      const id = `flip-rule-${field.key}`;
                      const invalid = rulePlan.invalid.includes(field.key);
                      const isHolding = field.key === "monthlyHoldingCostCents";
                      const blank = ruleForm[field.key].trim() === "";
                      const fallback = ruleFormFrom(defaultsQuery.data.platformDefaults)[field.key];
                      return (
                        <div key={field.key} className="space-y-1">
                          <Label htmlFor={id}>{field.label}</Label>
                          <Input
                            id={id}
                            inputMode="decimal"
                            className="tabular-nums"
                            value={ruleForm[field.key]}
                            onChange={(e) =>
                              setRuleForm((prev) =>
                                prev === null ? prev : { ...prev, [field.key]: e.target.value },
                              )
                            }
                            placeholder={fallback === "" ? "Not set" : `${fallback} (default)`}
                            aria-invalid={invalid}
                            aria-describedby={invalid ? `${id}-error` : `${id}-hint`}
                            data-testid={`input-flip-rule-${field.key}`}
                          />
                          {invalid ? (
                            <p
                              id={`${id}-error`}
                              role="alert"
                              className="text-xs text-destructive"
                              data-testid={`input-flip-rule-${field.key}-error`}
                            >
                              {ruleFieldError(field)}
                            </p>
                          ) : null}
                          <div className="flex flex-wrap items-center gap-1">
                            <SourceBadge
                              source={
                                isHolding && (blank || defaultsQuery.data.values[field.key] === 0)
                                  ? "not_set"
                                  : blank
                                    ? "platform_default"
                                    : defaultsQuery.data.sources[field.key]
                              }
                            />
                          </div>
                          <p id={`${id}-hint`} className="text-xs text-muted-foreground">
                            {field.hint}
                          </p>
                          {isHolding && projectHoldingCents > 0 ? (
                            <p className="text-xs" data-testid="flip-project-holding-cost">
                              This property's rehab project says {dollars(projectHoldingCents)} a month,
                              so that is used here instead.
                            </p>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <Button
                      type="submit"
                      disabled={saveRules.isPending || !rulesChanged || rulePlan.invalid.length > 0}
                      data-testid="button-save-rules"
                    >
                      {saveRules.isPending ? "Saving…" : `${Verbs.SAVE} rules`}
                    </Button>
                    <span className="text-xs text-muted-foreground" data-testid="text-rules-state">
                      {rulePlan.invalid.length > 0
                        ? "Fix the rule marked above to save."
                        : rulesChanged
                          ? "Not saved yet. The numbers on this page still use your saved rules."
                          : "Leave a rule blank to use the default."}
                    </span>
                  </div>
                </form>
              )
            ) : null}
          </div>
        </CardContent>
      </Card>

      {/* ── The MAO ───────────────────────────────────────────────────── */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Calculator className="h-4 w-4 text-primary" aria-hidden="true" />
            Maximum allowable offer
            <Badge variant="outline" className="ml-1 font-normal" data-testid="flip-mao-screen-label">
              Screen — nothing recorded
            </Badge>
          </CardTitle>
          <CardDescription>
            Every line below traces to an input above or to a rule, labelled
            with which. Running it records nothing; record a decision below.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {maoRequest === null ? (
            <EmptyState
              icon={Calculator}
              headline="Nothing calculated yet"
              subtitle="Enter an ARV and your rehab estimate, then calculate. RangeMeridian shows no MAO until it has a real ARV to work from."
              // TODO(cta): the action lives in the inputs form directly above
              // this card — a second button here would just scroll to itself.
              cta={{ label: "", _noOp: true }}
              actionIcon={null}
            />
          ) : maoQuery.isPending ? (
            <div className="space-y-2" aria-busy="true">
              <Skeleton className="h-12 w-1/2" />
              <Skeleton className="h-5 w-full" />
              <Skeleton className="h-5 w-full" />
              <Skeleton className="h-5 w-2/3" />
            </div>
          ) : maoQuery.isError ? (
            <QueryErrorState
              error={maoQuery.error as Error}
              onRetry={() => maoQuery.refetch()}
              title="That MAO could not be computed"
              testId="flip-mao-error"
            />
          ) : maoQuery.data ? (
            <div className="space-y-5" data-testid="flip-mao-result">
              <div className="flex flex-wrap items-end gap-4">
                <div>
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">
                    Your MAO (estimate)
                  </p>
                  <p
                    className="text-4xl font-semibold tabular-nums"
                    data-testid="text-mao-value"
                  >
                    {dollars(maoQuery.data.maoCents)}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {percent(maoQuery.data.maoRulePct)} of {dollars(maoQuery.data.arvCents)} ARV estimate
                    {" − "}
                    {dollars(maoQuery.data.rehabWithContingencyCents)} rehab with contingency
                    {maoQuery.data.feeCents > 0
                      ? ` − ${dollars(maoQuery.data.feeCents)} fee`
                      : ""}
                  </p>
                </div>
                <div className="flex flex-wrap gap-2">
                  <SourceBadge source={maoQuery.data.arvSource} />
                  {maoQuery.data.rulesAreCustomised ? null : (
                    <Badge variant="outline">Computed on RangeMeridian default rules</Badge>
                  )}
                  {maoQuery.data.atOrBelowMao ? null : (
                    <Badge variant="destructive" data-testid="badge-above-mao">
                      Tested price is ABOVE your MAO
                    </Badge>
                  )}
                </div>
              </div>

              {maoQuery.data.arvBasis ? (
                <p className="text-xs text-muted-foreground" data-testid="text-arv-basis">
                  ARV basis: your saved calculation from {maoQuery.data.arvBasis.compCount} comp
                  {maoQuery.data.arvBasis.compCount === 1 ? "" : "s"}
                  {maoQuery.data.arvBasis.confidence
                    ? ` at ${maoQuery.data.arvBasis.confidence} confidence`
                    : ""}
                  , calculated {formatDate(maoQuery.data.arvBasis.calculatedAt)}.
                </p>
              ) : null}

              <div className="grid gap-6 md:grid-cols-2">
                <dl>
                  <FigureRow
                    label="ARV (estimate)"
                    value={dollars(maoQuery.data.arvCents)}
                    note={
                      maoQuery.data.arvSource === "saved_arv"
                        ? "Estimate from your saved ARV calculation."
                        : "Estimate you entered; RangeMeridian has not verified it."
                    }
                  />
                  <FigureRow
                    label="Rehab estimate"
                    value={dollars(maoQuery.data.rehabEstimateCents)}
                    note="Your estimate: the rehab figure you ran this screen on, entered by you or pre-filled from your rehab budget."
                  />
                  <FigureRow
                    label="Contingency"
                    value={dollars(maoQuery.data.contingencyCents)}
                    note="Your contingency rule applied to the estimate."
                  />
                  <FigureRow
                    label="Price used for the net model"
                    value={dollars(maoQuery.data.priceUsedCents)}
                    note={
                      maoQuery.data.profitBasis === "operator_price"
                        ? "The price you entered."
                        : "No price entered — modelled at your MAO estimate."
                    }
                  />
                  <FigureRow
                    label="Acquisition closing"
                    value={dollars(maoQuery.data.purchaseClosingCents)}
                  />
                  <FigureRow
                    label="Selling cost"
                    value={dollars(maoQuery.data.sellingCostCents)}
                  />
                  <FigureRow
                    label="Holding cost"
                    value={
                      maoQuery.data.holdingCostCents === null
                        ? "Not set — excluded"
                        : dollars(maoQuery.data.holdingCostCents)
                    }
                  />
                  <FigureRow
                    label="Total cash in"
                    value={dollars(maoQuery.data.totalCashInCents)}
                    strong
                  />
                  <FigureRow
                    label="Net profit"
                    value={
                      maoQuery.data.netProfitCents === null
                        ? "Not computed"
                        : dollars(maoQuery.data.netProfitCents)
                    }
                    note={
                      maoQuery.data.netProfitCents === null
                        ? "Holding cost is unknown, so RangeMeridian will not show a net it cannot stand behind."
                        : `${percent(maoQuery.data.netProfitPctOfArv ?? 0, { decimals: 1 })} of ARV · ${percent(
                            maoQuery.data.netRoiPct ?? 0,
                            { decimals: 1 },
                          )} on cash`
                    }
                    strong
                  />
                  <FigureRow
                    label="Rule-only profit"
                    value={dollars(maoQuery.data.ruleProfitCents)}
                    note="The raw 70%-rule line. It ignores acquisition closing and carry, so it reads HIGH — the net above is the fuller model."
                  />
                </dl>

                <div className="space-y-3">
                  <h3 className="text-sm font-medium">What went into this</h3>
                  <motion.ul
                    variants={staggerContainer}
                    initial="hidden"
                    animate="visible"
                    className="m-0 list-none space-y-2 p-0"
                    aria-label="Assumptions behind this MAO"
                  >
                    {maoQuery.data.assumptions.map((a) => (
                      <motion.li
                        key={a.key}
                        variants={staggerItem}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-card border border-border p-2"
                        data-testid={`assumption-${a.key}`}
                      >
                        <span className="text-sm">
                          {a.label}
                          <span className="block text-xs tabular-nums text-muted-foreground">
                            {a.display}
                          </span>
                        </span>
                        <SourceBadge source={a.source} />
                      </motion.li>
                    ))}
                  </motion.ul>

                  {maoQuery.data.meetsTargetProfit === null ? (
                    <p className="text-sm text-muted-foreground">
                      Whether this clears your target profit cannot be judged
                      while holding cost is unset.
                    </p>
                  ) : (
                    <p className="text-sm" data-testid="text-target-verdict">
                      {maoQuery.data.meetsTargetProfit
                        ? "This clears your target profit."
                        : "This does NOT clear your target profit."}
                    </p>
                  )}

                  {maoQuery.data.missing.length > 0 ? (
                    <ul className="m-0 list-none space-y-2 p-0" data-testid="flip-mao-missing">
                      {maoQuery.data.missing.map((m) => (
                        <li key={m}>
                          <GapNotice title="Known gap" message={m} />
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              </div>

              {/* Draft offer — a record, not a send, and never a payment. */}
              <div className="border-t border-border pt-4">
                <p className="text-sm text-muted-foreground">
                  Saving records the number on this property and, when a seller is
                  linked to it, starts a draft letter under Offers for you to write.
                  It sends nothing, and no money moves through RangeMeridian — payment
                  happens between you and the seller at closing.
                </p>
                {/* WHEN WILL YOU KNOW? Asked at the moment the operator actually
                    knows — the shared control explains why nothing is pre-selected. */}
                <ReviewDateChoice className="mt-4" value={reviewInDays} onChange={setReviewInDays} />

                <Button
                  className="mt-3"
                  disabled={
                    propertyId === null ||
                    reviewInDays === undefined ||
                    createDraftOffer.isPending ||
                    offerIsSaved ||
                    maoIsStale ||
                    (maoQuery.data.profitBasis === "operator_price" && !maoQuery.data.atOrBelowMao)
                  }
                  onClick={() => {
                    if (propertyId === null || !maoQuery.data || reviewInDays === undefined) return;
                    createDraftOffer.mutate({
                      propertyId,
                      offerCents: maoQuery.data.priceUsedCents,
                      mao: maoQuery.data,
                      reviewInDays,
                    });
                  }}
                  data-testid="button-draft-offer"
                >
                  <FileText className="mr-2 h-4 w-4" aria-hidden="true" />
                  {createDraftOffer.isPending
                    ? "Saving draft…"
                    : offerIsSaved
                      ? `Draft offer saved at ${dollars(maoQuery.data.priceUsedCents)}`
                      : `Save draft offer at ${dollars(maoQuery.data.priceUsedCents)}`}
                </Button>
                {offerIsSaved && savedOffer ? (
                  <div className="mt-3 flex flex-wrap items-center gap-3" role="status" data-testid="flip-offer-saved">
                    <p className="text-sm">{savedOffer.note}</p>
                    <Button asChild variant="outline" size="sm">
                      {savedOffer.letterId !== null ? (
                        <Link href="/offers">Write the letter</Link>
                      ) : (
                        <Link href={`/parcels/${savedOffer.propertyId}`}>Open the property</Link>
                      )}
                    </Button>
                  </div>
                ) : null}
                {propertyId === null ? (
                  <p className="mt-2 text-sm text-muted-foreground">
                    A draft offer needs a property — pick one above.
                  </p>
                ) : reviewInDays === undefined ? (
                  <p className="mt-2 text-sm text-muted-foreground">
                    Answer “When will you know how this went?” to save the draft.
                  </p>
                ) : null}
              </div>
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* ── Buy-and-hold comparison ───────────────────────────────────── */}
      <Card className="mt-6">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Home className="h-4 w-4 text-primary" aria-hidden="true" />
            If you kept it instead
          </CardTitle>
          <CardDescription>
            The same house as a rental, at the price you are testing and with the
            rehab above. Expenses you don't enter are replaced by a stated
            40%-of-rent assumption, and labelled as one.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <form
            className="grid gap-4 sm:grid-cols-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (pendingRental) setRentalRequest(pendingRental);
            }}
          >
            <MoneyField
              id="flip-rent"
              label="Monthly rent ($)"
              value={rentField}
              onChange={setRentField}
              placeholder="1,850"
              testId="input-flip-rent"
            />
            <MoneyField
              id="flip-expenses"
              label="Monthly operating expenses ($)"
              value={expensesField}
              onChange={setExpensesField}
              placeholder="Leave blank to see the assumption"
              testId="input-flip-expenses"
            />
            <div className="flex items-end">
              <Button
                type="submit"
                variant="outline"
                disabled={pendingRental === null}
                data-testid="button-compute-rental"
              >
                Compare as a rental
              </Button>
            </div>
          </form>
          {rentCents !== null && pendingRental === null ? (
            <p className="text-sm text-muted-foreground" data-testid="text-rental-blocked">
              {[priceTyped, rehabTyped, expensesTyped].some((t) => t.kind === "invalid")
                ? "Fix the marked amount to compare."
                : "Enter a price above, or calculate the MAO first, to compare."}
            </p>
          ) : null}
          {rentalIsStale ? (
            <Badge variant="outline" data-testid="badge-rental-stale">
              Inputs changed — compare again
            </Badge>
          ) : null}

          {rentalRequest === null ? null : rentalQuery.isPending ? (
            <div className="space-y-2" aria-busy="true">
              <Skeleton className="h-5 w-1/2" />
              <Skeleton className="h-5 w-1/3" />
            </div>
          ) : rentalQuery.isError ? (
            <QueryErrorState
              error={rentalQuery.error as Error}
              onRetry={() => rentalQuery.refetch()}
              compact
              testId="flip-rental-error"
            />
          ) : rentalQuery.data ? (
            <div className="space-y-3" data-testid="flip-rental-result">
              <dl>
                <FigureRow
                  label="Annual NOI"
                  value={dollars(rentalQuery.data.annualNoiCents)}
                  note={
                    rentalQuery.data.expenseBasis === "operator"
                      ? "Using the expenses you entered."
                      : "Using a stated 40%-of-rent expense assumption."
                  }
                />
                <FigureRow
                  label="Monthly cash flow"
                  value={dollars(rentalQuery.data.monthlyCashFlowCents)}
                />
                <FigureRow
                  label={
                    rentalQuery.data.rehabWithContingencyCents === null
                      ? "Yearly return on price and closing, without rehab"
                      : "Yearly return on everything you'd spend"
                  }
                  value={percent(rentalQuery.data.returnOnTotalCostPct, { decimals: 1 })}
                  note={`Annual NOI on ${dollars(rentalQuery.data.totalCostCents)}: price ${dollars(
                    rentalQuery.data.purchasePriceCents,
                  )}${
                    rentalQuery.data.rehabWithContingencyCents === null
                      ? ""
                      : `, rehab with contingency ${dollars(rentalQuery.data.rehabWithContingencyCents)}`
                  }, closing ${dollars(rentalQuery.data.purchaseClosingCents)}. No loan is counted.`}
                />
                <FigureRow
                  label="Gross rent multiplier"
                  value={rentalQuery.data.grossRentMultiplier.toFixed(1)}
                  note="Price alone against a year's rent."
                />
              </dl>
              {rentalQuery.data.missing.map((m) => (
                <GapNotice key={m} title="Known gap" message={m} />
              ))}
            </div>
          ) : null}
        </CardContent>
      </Card>

      {/* ── The decision — kit-recorded, with its evidence (§3.1–3.3) ───── */}
      <FlipDecisionPanel
        screenRun={!!maoQuery.data && !maoIsStale}
        propertyId={propertyId}
        arvCents={arvCents}
        savedArvCents={subject?.arv?.arvCents ?? null}
        arvFromCompMedian={arvBasisNote !== null}
        rehabProjectId={subject?.rehabProjectId ?? null}
        rehabFieldCents={rehabCents}
        purchasePriceCents={priceCents}
        feeCents={feeCents}
        holdComparisonSeen={
          rentalRequest && rentalQuery.data
            ? {
                purchasePriceCents: rentalRequest.purchasePriceCents,
                monthlyRentCents: rentalRequest.monthlyRentCents,
                monthlyExpensesCents: rentalRequest.monthlyExpensesCents,
                rehabEstimateCents: rentalRequest.rehabEstimateCents,
              }
            : null
        }
      />

      {selectedProperty ? (
        <p className="mt-6 text-xs text-muted-foreground">
          Subject: {selectedProperty.address ?? `Property #${selectedProperty.id}`}
          {selectedProperty.state ? ` (${selectedProperty.state})` : ""}. Figures on
          this page are your underwriting, not an appraisal.
        </p>
      ) : null}
    </PageShell>
  );
}
