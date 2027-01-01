/**
 * /lot-pricing?parcelId=N — lot-pricing rules editor (SD-5).
 *
 * Brigid §5: "A pricing-rules editor where I define premium percentages per
 * attribute (corner +10%, frontage > 150ft +8%, water feature +15%,
 * cul-de-sac +5%, lot < 1.5ac -10%), apply them to all child lots in a
 * subdivision, see the proposed asking-price grid, override any cell, and
 * lock the grid. Re-run when comps refresh. The base price comes from the
 * AVM on the parent's per-acre value."
 */

import { useEffect, useMemo, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useSearch } from "wouter";
import { DollarSign, Plus, Trash2, Lock, Sparkles } from "lucide-react";

import { PageShell } from "@/components/page-shell";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Checkbox } from "@/components/ui/checkbox";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Separator } from "@/components/ui/separator";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { QueryErrorFor } from "@/components/query-error-state";
import { TableScroll } from "@/components/ui/table";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { LotFactsCard, type PricedLot } from "@/components/parcels/lot-facts-card";
import { useUserPermissions } from "@/hooks/use-organization";
import { parseDollarsInput } from "@/lib/dollars-input";
import {
  LOT_FACTS,
  lotPriceChanges,
  type BasePriceFrom,
  type LotPricingRule as Rule,
  type PlannedLotPrice,
} from "@shared/subdivision/lotPricing";

interface RulesResponse {
  rules: {
    id: string;
    name: string;
    basePriceSource: string;
    fixedPerAcreCents: number | null;
    rules: Rule[];
    lockedAt: string | null;
  } | null;
  /** What the parcel's own value comes to per acre; null when there is nothing to work it out from. */
  parentValue?: { perAcreCents: number; from: BasePriceFrom } | null;
  lots?: PricedLot[];
}

interface PreviewResponse {
  basePerAcreCents: number;
  basePriceFrom: BasePriceFrom;
  grid: PlannedLotPrice[];
}

interface LockResponse {
  lockedGrid: unknown[];
  changed?: PlannedLotPrice[];
  leftAlone?: PlannedLotPrice[];
  decisionRecorded?: boolean;
  decisionWhy?: string | null;
}

const ATTRIBUTE_OPTIONS = [
  { value: "acres", label: "Acreage" },
  ...LOT_FACTS.map((f) => ({ value: f.key as string, label: f.label as string })),
];
const YES_NO = new Set<string>(LOT_FACTS.filter((f) => f.yesNo).map((f) => f.key));
const RECORDED_BY_HAND = new Set<string>(LOT_FACTS.map((f) => f.key));

const BASE_FROM: Record<BasePriceFrom, string> = {
  fixed: "the fixed price you set",
  market_value: "the parcel's market value",
  purchase_price: "the parcel's purchase price, because no market value is recorded",
};

/** A rule as it is being typed: numbers stay text, so "7.5" can be typed through "7.". */
interface RuleDraft {
  attribute: string;
  operator: Rule["operator"];
  threshold: string;
  premium: string;
  label: string;
}

const toDraft = (r: Rule): RuleDraft => ({
  attribute: r.attribute,
  operator: r.operator,
  threshold: String(r.threshold ?? ""),
  premium: String(Number((r.premiumPct * 100).toFixed(4))),
  label: r.label ?? "",
});

const typedNumber = (text: string): number | null => {
  const n = text.trim() === "" ? NaN : Number(text);
  return Number.isFinite(n) ? n : null;
};

/** The rule to save, or what is wrong with it. */
function fromDraft(d: RuleDraft): Rule | string {
  const label = d.label || undefined;
  const name = d.label || ATTRIBUTE_OPTIONS.find((o) => o.value === d.attribute)?.label || d.attribute;
  const premium = typedNumber(d.premium);
  if (premium === null) return `Enter a premium for the rule "${name}".`;
  const premiumPct = Number((premium / 100).toFixed(6));
  if (YES_NO.has(d.attribute)) return { attribute: d.attribute, operator: "==", threshold: d.threshold !== "false", premiumPct, label };
  const threshold = typedNumber(d.threshold);
  if (threshold !== null) return { attribute: d.attribute, operator: d.operator, threshold, premiumPct, label };
  // Zoning is matched as text; acres and frontage are numbers.
  if (d.attribute !== "acres" && !RECORDED_BY_HAND.has(d.attribute) && d.threshold.trim() !== "") {
    return { attribute: d.attribute, operator: d.operator, threshold: d.threshold, premiumPct, label };
  }
  return `Enter a number to compare with for the rule "${name}".`;
}

/** One comparable text for a set of rules, so unsaved changes can be told from saved ones. */
const comparable = (name: string, source: string, fixed: number | null, rules: Rule[]) =>
  JSON.stringify([name, source, fixed, rules.map((r) => [r.attribute, r.operator, r.threshold ?? null, r.premiumPct, r.label || null])]);

const DEFAULT_RULES: Rule[] = [
  { attribute: "corner", operator: "==", threshold: true, premiumPct: 0.10, label: "Corner lot" },
  { attribute: "frontage", operator: ">", threshold: 150, premiumPct: 0.08, label: "Frontage > 150ft" },
  { attribute: "water_feature", operator: "==", threshold: true, premiumPct: 0.15, label: "Water feature" },
  { attribute: "cul_de_sac", operator: "==", threshold: true, premiumPct: 0.05, label: "Cul-de-sac" },
  { attribute: "acres", operator: "<", threshold: 1.5, premiumPct: -0.10, label: "Sub-1.5 acre lot" },
];

/** A request the server refused, with what it sent back. */
class RequestFailed extends Error {
  constructor(message: string, readonly status: number, readonly details: unknown) {
    super(message);
  }
}

async function send<T>(method: "PUT" | "POST", url: string, body: unknown): Promise<T> {
  const res = await fetch(url, { method, credentials: "include", headers: csrfHeader(), body: JSON.stringify(body) });
  if (!res.ok) {
    const detail = await res.json().catch(() => ({}));
    throw new RequestFailed(detail.message ?? `Failed (${res.status})`, res.status, detail.details);
  }
  return res.json();
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

function fmtUsdCents(c: number | null | undefined): string {
  if (c === null || c === undefined) return "—";
  return new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(c / 100);
}

function csrfHeader(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return { "Content-Type": "application/json", "x-csrf-token": decodeURIComponent(m?.[1] ?? "") };
}

export default function LotPricingPage() {
  useDocumentTitle("Lot pricing — RangeMeridian");
  // useLocation() is the path only, so the parcel in `?parcelId=` was never
  // found there and this page always opened with no parcel.
  const search = useSearch();
  const parcelId = useMemo(() => {
    const params = new URLSearchParams(search);
    const id = parseInt(params.get("parcelId") ?? "0", 10);
    return Number.isFinite(id) && id > 0 ? id : null;
  }, [search]);

  if (!parcelId) {
    return (
      <PageShell label="Lot pricing">
        <Card>
          <CardContent className="py-8 text-sm text-muted-foreground">
            Open this page from a parent parcel: <code className="text-xs">/lot-pricing?parcelId=&lt;id&gt;</code>
          </CardContent>
        </Card>
      </PageShell>
    );
  }
  // Keyed, so one parcel's rules on screen are never saved onto another.
  return <LotPricingEditor key={parcelId} parcelId={parcelId} />;
}

function LotPricingEditor({ parcelId }: { parcelId: number }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const rulesKey = ["/api/parcels", parcelId, "pricing-rules"];
  // The server refuses these for a read-only member; the page says so first.
  const readOnly = useUserPermissions().data?.permissions?.canEditProperties === false;

  const [name, setName] = useState("Standard rural");
  const [basePriceSource, setBasePriceSource] = useState<"avm_per_acre" | "fixed_per_acre">("avm_per_acre");
  const [fixedPerAcre, setFixedPerAcre] = useState("");
  const [rules, setRules] = useState<RuleDraft[]>(() => DEFAULT_RULES.map(toDraft));
  const editRule = (idx: number, change: Partial<RuleDraft>) =>
    setRules((all) => all.map((r, i) => (i === idx ? { ...r, ...change } : r)));

  // The review date is the operator's OWN answer, and it is required: pick a
  // date, or say "no set date". There is deliberately no default — a date the
  // operator did not choose would be a manufactured one.
  const [reviewDate, setReviewDate] = useState("");
  const [noReviewDate, setNoReviewDate] = useState(false);
  // Set from the lock response when prices saved but no decision was recorded.
  const [lockNotice, setLockNotice] = useState<string | null>(null);
  // What locking would do, as the server last said it for the saved rules.
  const [plan, setPlan] = useState<PreviewResponse | null>(null);
  // Open while the person is asked about prices that would be replaced.
  const [confirming, setConfirming] = useState<{ grid: PlannedLotPrice[]; note: string | null } | null>(null);
  const [locked, setLocked] = useState<LockResponse | null>(null);
  const earliestReviewDate = useMemo(() => {
    const t = new Date();
    t.setDate(t.getDate() + 1);
    return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
  }, []);
  /** null = unanswered; otherwise { value } where value null means "no set date". */
  const reviewAnswer: { value: string | null } | null = noReviewDate
    ? { value: null }
    : reviewDate && reviewDate >= earliestReviewDate
      ? { value: new Date(`${reviewDate}T12:00:00`).toISOString() }
      : null;

  const existing = useQuery<RulesResponse>({
    queryKey: rulesKey,
    queryFn: async () => {
      const res = await fetch(`/api/parcels/${parcelId}/pricing-rules`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const savedRules = existing.data?.rules ?? null;
  useEffect(() => {
    if (!savedRules) return;
    setName(savedRules.name);
    setBasePriceSource(savedRules.basePriceSource === "fixed_per_acre" ? "fixed_per_acre" : "avm_per_acre");
    setFixedPerAcre(savedRules.fixedPerAcreCents !== null ? String(savedRules.fixedPerAcreCents / 100) : "");
    setRules((savedRules.rules ?? []).map(toDraft));
    // Only when another set of rules arrives, never over what is being typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedRules?.id]);

  const fixed = parseDollarsInput(fixedPerAcre);
  const fixedCents = basePriceSource === "fixed_per_acre" && fixed.kind === "amount" ? fixed.cents : null;
  const typedRules = rules.map(fromDraft);
  const goodRules = typedRules.filter((r): r is Rule => typeof r !== "string");
  /** Why what is on the screen can't be saved, or null. */
  const problem = !name.trim()
    ? "Give the rules a name."
    : basePriceSource === "fixed_per_acre" && !fixedCents
      ? "Enter the fixed price per acre, in dollars."
      : typedRules.find((r): r is string => typeof r === "string") ?? null;
  const dirty = !savedRules || problem !== null
    || comparable(name, basePriceSource, fixedCents, goodRules)
      !== comparable(savedRules.name, savedRules.basePriceSource, savedRules.fixedPerAcreCents, savedRules.rules ?? []);

  const saveRules = async () => {
    if (problem) throw new Error(problem);
    const saved = await send<{ rules: NonNullable<RulesResponse["rules"]> }>("PUT", `/api/parcels/${parcelId}/pricing-rules`, {
      name, basePriceSource, fixedPerAcreCents: fixedCents, rules: goodRules,
    });
    queryClient.setQueryData<RulesResponse>(rulesKey, (old) => ({ ...old, rules: saved.rules }));
  };
  /** Preview and Lock work from the saved rules, so what is on the screen is saved first. A failed save stops them. */
  const readPlan = async () => {
    if (dirty) await saveRules();
    const next = await send<PreviewResponse>("POST", `/api/parcels/${parcelId}/pricing-rules/preview`, {});
    setPlan(next);
    return next;
  };

  const save = useMutation({
    mutationFn: saveRules,
    onSuccess: () => {
      toast({ title: "Pricing rules saved" });
      queryClient.invalidateQueries({ queryKey: rulesKey });
    },
    onError: (err: Error) => toast({ title: "Save failed", description: err.message, variant: "destructive" }),
  });

  const preview = useMutation({
    mutationFn: readPlan,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: rulesKey }),
    onError: (err: Error) => toast({ title: "Preview failed", description: err.message, variant: "destructive" }),
  });

  const lock = useMutation({
    // The last lock's result is not this one's.
    onMutate: () => { setLocked(null); setLockNotice(null); },
    /** `agreed` is the list the person confirmed; without it, prices that would be replaced are asked about first. */
    mutationFn: async (agreed: PlannedLotPrice[] | null): Promise<LockResponse | null> => {
      if (!reviewAnswer) throw new Error("Choose a review date, or tick “No set date”, before locking.");
      const grid = agreed ?? (await readPlan()).grid;
      const changes = lotPriceChanges(grid);
      if (!agreed && changes.some((l) => l.currentPriceCents !== null)) {
        setConfirming({ grid, note: null });
        return null;
      }
      try {
        return await send<LockResponse>("POST", `/api/parcels/${parcelId}/pricing-rules/lock`, {
          overrides: {},
          confirmed: changes.map((l) => ({ lotId: l.childParcelId, fromCents: l.currentPriceCents, toCents: l.askingPriceCents })),
          reviewDueAt: reviewAnswer.value,
        });
      } catch (err) {
        // A price or a lot changed since the list was shown: show the new list.
        const fresh = err instanceof RequestFailed && err.status === 409 ? (err.details as { grid?: PlannedLotPrice[] } | undefined)?.grid : undefined;
        if (!fresh) throw err;
        setConfirming({ grid: fresh, note: "Something changed since you last looked, so nothing was locked. Here is the list as it is now." });
        return null;
      }
    },
    onSuccess: (r) => {
      if (!r) return;
      setConfirming(null);
      setPlan(null);
      setLocked(r);
      const changed = r.changed?.length ?? 0;
      toast({ title: "Grid locked", description: changed > 0 ? `${count(changed, "list price")} changed` : "No list price changed" });
      setLockNotice(r.decisionRecorded === false ? (r.decisionWhy ?? "Prices saved; no decision was recorded.") : null);
      for (const key of ["pricing-rules", "subdivision"]) queryClient.invalidateQueries({ queryKey: ["/api/parcels", parcelId, key] });
      queryClient.invalidateQueries({ queryKey: ["/api/properties"] });
    },
    onError: (err: Error) => {
      setConfirming(null);
      toast({ title: "Lock failed", description: err.message, variant: "destructive" });
    },
  });

  const lots = existing.data?.lots ?? [];
  const parentValue = existing.data?.parentValue ?? null;
  const busy = save.isPending || preview.isPending || lock.isPending;
  // Until the saved rules are here, what is on the screen may not be them.
  const ready = existing.isSuccess && !busy && !readOnly;

  return (
    <PageShell label="Lot pricing">
      <div className="mb-6">
        <h1 className="text-2xl font-semibold tracking-tight flex items-center gap-2">
          <DollarSign className="w-6 h-6 text-primary" aria-hidden="true" />
          Lot pricing rules
        </h1>
        <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
          Set a price per acre and what adds to it or takes from it, then apply it
          to every lot that is still for sale.
        </p>
      </div>

      {existing.isError && (
        <div className="mb-6">
          <QueryErrorFor q={existing} what="this parcel's saved pricing rules" />
        </div>
      )}

      {readOnly && (
        <Alert className="mb-6" role="status">
          <AlertDescription>Your role can look at lot pricing but not change it.</AlertDescription>
        </Alert>
      )}

      {/* Rules editor */}
      <Card className="mb-6">
        <CardHeader>
          <CardTitle className="text-base">Premium rules</CardTitle>
          <CardDescription>
            Each matching rule's premium adds (or subtracts). Multiple rules
            stack additively.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-xl">
            <div>
              <Label className="text-xs" htmlFor="lot-ruleset-name">Ruleset name</Label>
              <Input id="lot-ruleset-name" value={name} onChange={(e) => setName(e.target.value)} className="h-9" />
            </div>
            <div>
              <Label className="text-xs" htmlFor="lot-base-source">Base price source</Label>
              <Select value={basePriceSource} onValueChange={(v) => setBasePriceSource(v === "fixed_per_acre" ? v : "avm_per_acre")}>
                <SelectTrigger id="lot-base-source" className="h-9 text-xs"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="avm_per_acre">
                    {parentValue?.from === "purchase_price" ? "Purchase price / acre" : "Parent value / acre"}
                  </SelectItem>
                  <SelectItem value="fixed_per_acre">Fixed $/acre</SelectItem>
                </SelectContent>
              </Select>
              {basePriceSource === "avm_per_acre" && existing.isSuccess && (
                <p className="mt-1 text-xs text-muted-foreground" data-testid="lot-base-from">
                  {parentValue
                    ? `${fmtUsdCents(parentValue.perAcreCents)} an acre, from ${BASE_FROM[parentValue.from]}.`
                    : "This parcel has no market value or purchase price, or its acres aren't recorded. Add them, or set a fixed price."}
                </p>
              )}
            </div>
            {basePriceSource === "fixed_per_acre" && (
              <div className="sm:col-span-2">
                <Label className="text-xs" htmlFor="lot-fixed-per-acre">Fixed price per acre ($)</Label>
                <Input
                  id="lot-fixed-per-acre"
                  inputMode="decimal"
                  value={fixedPerAcre}
                  onChange={(e) => setFixedPerAcre(e.target.value)}
                  className="h-9"
                  placeholder="35,000"
                />
              </div>
            )}
          </div>

          <Separator />

          <div className="space-y-2">
            {rules.map((r, idx) => (
              <div key={idx} className="grid grid-cols-2 gap-2 border-b border-border/40 pb-2 sm:grid-cols-12 sm:items-end sm:border-0 sm:pb-0">
                <div className="sm:col-span-3">
                  <Label className="text-xs" htmlFor={`lot-rule-${idx}-attribute`}>Attribute</Label>
                  <Select
                    value={r.attribute}
                    onValueChange={(v) => editRule(idx, {
                      attribute: v,
                      // A yes/no rule has no number to compare with, and a number rule no yes/no.
                      ...(YES_NO.has(v) === YES_NO.has(r.attribute) ? {} : YES_NO.has(v) ? { operator: "==", threshold: "true" } : { operator: ">", threshold: "" }),
                    })}
                  >
                    <SelectTrigger id={`lot-rule-${idx}-attribute`} className="h-8 text-xs"><SelectValue placeholder={r.attribute} /></SelectTrigger>
                    <SelectContent>
                      {ATTRIBUTE_OPTIONS.map((o) => (
                        <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
                {YES_NO.has(r.attribute) ? (
                  <div className="sm:col-span-4">
                    <Label className="text-xs" htmlFor={`lot-rule-${idx}-yes-no`}>Applies when</Label>
                    <Select value={r.threshold === "false" ? "false" : "true"} onValueChange={(v) => editRule(idx, { threshold: v })}>
                      <SelectTrigger id={`lot-rule-${idx}-yes-no`} className="h-8 text-xs"><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="true">Yes</SelectItem>
                        <SelectItem value="false">No</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                ) : (
                  <>
                    <div className="sm:col-span-2">
                      <Label className="text-xs" htmlFor={`lot-rule-${idx}-operator`}>Compare</Label>
                      <Select value={r.operator} onValueChange={(v) => editRule(idx, { operator: v as Rule["operator"] })}>
                        <SelectTrigger id={`lot-rule-${idx}-operator`} className="h-8 text-xs"><SelectValue /></SelectTrigger>
                        <SelectContent>
                          <SelectItem value="==">=</SelectItem>
                          <SelectItem value=">">&gt;</SelectItem>
                          <SelectItem value="<">&lt;</SelectItem>
                          <SelectItem value=">=">≥</SelectItem>
                          <SelectItem value="<=">≤</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <div className="sm:col-span-2">
                      <Label className="text-xs" htmlFor={`lot-rule-${idx}-threshold`}>With</Label>
                      <Input
                        id={`lot-rule-${idx}-threshold`}
                        value={r.threshold}
                        onChange={(e) => editRule(idx, { threshold: e.target.value })}
                        className="h-8 text-xs"
                      />
                    </div>
                  </>
                )}
                <div className="sm:col-span-2">
                  <Label className="text-xs" htmlFor={`lot-rule-${idx}-premium`}>Premium %</Label>
                  <Input
                    id={`lot-rule-${idx}-premium`}
                    value={r.premium}
                    onChange={(e) => editRule(idx, { premium: e.target.value })}
                    className="h-8 text-xs"
                  />
                </div>
                <div className="sm:col-span-2">
                  <Label className="text-xs" htmlFor={`lot-rule-${idx}-label`}>Label</Label>
                  <Input
                    id={`lot-rule-${idx}-label`}
                    value={r.label}
                    onChange={(e) => editRule(idx, { label: e.target.value })}
                    className="h-8 text-xs"
                  />
                </div>
                <div className="col-span-2 flex justify-end sm:col-span-1">
                  {!readOnly && (
                    <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => {
                      setRules(rules.filter((_, i) => i !== idx));
                    }} aria-label={`Remove rule ${r.label || idx + 1}`}>
                      <Trash2 className="w-4 h-4" aria-hidden="true" />
                    </Button>
                  )}
                </div>
                {RECORDED_BY_HAND.has(r.attribute) && lots.length > 0 && lots.every((l) => l.attributes[r.attribute] === undefined) && (
                  <p className="col-span-2 text-xs text-acr-warning sm:col-span-12" data-testid={`lot-rule-${idx}-unused`}>
                    No lot has this recorded, so this rule changes nothing yet. Record it under Lot details below.
                  </p>
                )}
              </div>
            ))}
            {!readOnly && (
              <Button variant="ghost" size="sm" onClick={() => setRules([...rules, { attribute: "acres", operator: ">", threshold: "", premium: "", label: "" }])}>
                <Plus className="w-4 h-4 mr-1" aria-hidden="true" /> Add rule
              </Button>
            )}
          </div>

          <div className="space-y-2 pt-2" data-testid="lot-lock-review">
            <p className="text-xs text-muted-foreground">
              Locking prices a decision on the whole parcel. Say when you will know how it went — you will be asked for the outcome then (sold or abandoned on the parcel; lot-by-lot sell-through is not captured).
            </p>
            <div className="flex flex-wrap items-end gap-4">
              <div>
                <Label className="text-xs" htmlFor="lot-lock-review-date">Review date</Label>
                <Input
                  id="lot-lock-review-date"
                  type="date"
                  min={earliestReviewDate}
                  value={reviewDate}
                  disabled={noReviewDate}
                  onChange={(e) => setReviewDate(e.target.value)}
                  className="h-8 w-44 text-xs"
                />
              </div>
              <div className="flex items-center gap-2 pb-1">
                <Checkbox
                  id="lot-lock-no-review-date"
                  checked={noReviewDate}
                  onCheckedChange={(v) => setNoReviewDate(v === true)}
                />
                <Label className="text-xs" htmlFor="lot-lock-no-review-date">No set date</Label>
              </div>
            </div>
          </div>

          {problem && existing.isSuccess && <p className="text-xs text-acr-warning" data-testid="lot-rules-problem">{problem}</p>}
          <div className="flex flex-wrap items-center gap-2 pt-2">
            <Button onClick={() => save.mutate()} disabled={!ready || problem !== null}>Save rules</Button>
            <Button variant="outline" onClick={() => preview.mutate()} disabled={!ready || problem !== null}>
              <Sparkles className="w-4 h-4 mr-1" aria-hidden="true" /> Preview grid
            </Button>
            <Button variant="default" onClick={() => lock.mutate(null)} disabled={!ready || problem !== null || !reviewAnswer}>
              <Lock className="w-4 h-4 mr-1" aria-hidden="true" /> Lock grid
            </Button>
            {dirty && existing.isSuccess && !readOnly && (
              <span className="text-xs text-muted-foreground">Unsaved changes. Preview and Lock save them first.</span>
            )}
          </div>
        </CardContent>
      </Card>

      {existing.data && (
        <LotFactsCard parcelId={parcelId} lots={lots} canEdit={!readOnly} onSaved={() => setPlan(null)} csrfHeader={csrfHeader} />
      )}

      {locked && (
        <Alert className="mb-6" role="status" data-testid="lot-lock-result">
          <AlertTitle>
            {locked.changed?.length ? `${count(locked.changed.length, "list price")} changed` : "No list price changed"}
          </AlertTitle>
          <AlertDescription>
            {locked.changed && locked.changed.length > 0 && <PriceChanges grid={locked.changed} />}
            {locked.leftAlone && <LeftAlone lots={locked.leftAlone} />}
          </AlertDescription>
        </Alert>
      )}

      {lockNotice && (
        <Alert className="mb-6" role="status" data-testid="lot-lock-notice">
          <AlertTitle>Prices saved — no decision recorded</AlertTitle>
          <AlertDescription>{lockNotice}</AlertDescription>
        </Alert>
      )}

      {/* Preview / locked grid */}
      {plan && !dirty && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Proposed asking-price grid</CardTitle>
            <CardDescription>
              Base: {fmtUsdCents(plan.basePerAcreCents)} an acre, from {BASE_FROM[plan.basePriceFrom]}. Nothing changes until you lock.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <TableScroll>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground border-b border-border">
                  <th className="px-2 py-2 text-left font-medium">Lot</th>
                  <th className="px-2 py-2 text-right font-medium">Acres</th>
                  <th className="px-2 py-2 text-right font-medium">Base</th>
                  <th className="px-2 py-2 text-right font-medium">Premium</th>
                  <th className="px-2 py-2 text-left font-medium">Matched</th>
                  <th className="px-2 py-2 text-right font-medium">Now</th>
                  <th className="px-2 py-2 text-right font-medium">Asking</th>
                </tr>
              </thead>
              <tbody>
                {plan.grid.map((g) => (
                  <tr key={g.childParcelId} className="border-b border-border/40">
                    <td className="px-2 py-2 font-medium">{g.name}</td>
                    <td className="px-2 py-2 text-right">{g.sizeAcres > 0 ? g.sizeAcres.toFixed(2) : "—"}</td>
                    <td className="px-2 py-2 text-right text-muted-foreground">{fmtUsdCents(g.basePriceCents)}</td>
                    <td className={`px-2 py-2 text-right ${g.premiumPct > 0 ? "text-acr-pos" : g.premiumPct < 0 ? "text-acr-neg" : ""}`}>
                      {(g.premiumPct * 100).toFixed(1)}%
                    </td>
                    <td className="px-2 py-2 text-xs">
                      {g.matchedRules.map((m, i) => (
                        <Badge key={i} variant="outline" className="mr-1 text-micro">{ATTRIBUTE_OPTIONS.find((o) => o.value === m.attribute)?.label ?? m.attribute} {(m.premiumPct * 100).toFixed(0)}%</Badge>
                      ))}
                    </td>
                    <td className="px-2 py-2 text-right text-muted-foreground">{fmtUsdCents(g.currentPriceCents)}</td>
                    <td className="px-2 py-2 text-right font-semibold">
                      {g.leftAlone === null ? fmtUsdCents(g.askingPriceCents) : (
                        <span className="text-xs font-normal text-muted-foreground">Left alone: {g.leftAlone}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </TableScroll>
          </CardContent>
        </Card>
      )}

      {confirming && (
        <ConfirmPrices
          {...confirming}
          isLoading={lock.isPending}
          onCancel={() => setConfirming(null)}
          onConfirm={() => lock.mutate(confirming.grid)}
        />
      )}
    </PageShell>
  );
}

/** "Lot 1: $20,000 → $24,000", a line each. */
function PriceChanges({ grid }: { grid: PlannedLotPrice[] }) {
  return (
    <ul className="space-y-1 text-sm">
      {grid.map((l) => (
        <li key={l.childParcelId}>
          {l.name}: {l.currentPriceCents === null ? "no price" : fmtUsdCents(l.currentPriceCents)} → {fmtUsdCents(l.askingPriceCents)}
        </li>
      ))}
    </ul>
  );
}

function LeftAlone({ lots }: { lots: PlannedLotPrice[] }) {
  if (lots.length === 0) return null;
  return (
    <div className="mt-2 text-sm">
      <p className="font-medium">Left alone</p>
      <ul className="space-y-1 text-muted-foreground">
        {lots.map((l) => <li key={l.childParcelId}>{l.name}: {l.leftAlone}</li>)}
      </ul>
    </div>
  );
}

/** Which prices locking would replace, with what, and which lots it leaves alone. */
function ConfirmPrices({ grid, note, isLoading, onCancel, onConfirm }: {
  grid: PlannedLotPrice[];
  note: string | null;
  isLoading: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const changes = lotPriceChanges(grid);
  const replaced = changes.filter((l) => l.currentPriceCents !== null);
  const first = changes.length - replaced.length;
  const what = replaced.length > 0
    ? `Locking replaces the list price on ${count(replaced.length, "lot")}${first > 0 ? ` and sets a first price on ${count(first, "lot")}` : ""}.`
    : `Locking sets a first price on ${count(first, "lot")} and replaces none.`;
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => { if (!open && !isLoading) onCancel(); }}
      title={replaced.length > 0 ? `Replace ${count(replaced.length, "price")}?` : "Lock these prices?"}
      description={note ? `${note} ${what}` : what}
      confirmLabel={replaced.length > 0 ? "Replace and lock" : "Lock"}
      variant="default"
      isLoading={isLoading}
      onConfirm={onConfirm}
    >
      <div className="max-h-64 overflow-y-auto" data-testid="lot-lock-changes">
        <PriceChanges grid={changes} />
        <LeftAlone lots={grid.filter((l) => l.leftAlone !== null)} />
      </div>
    </ConfirmDialog>
  );
}
