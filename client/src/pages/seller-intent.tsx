import { useState, useId } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { PageShell } from "@/components/page-shell";
import { QueryErrorFor } from "@/components/query-error-state";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LeadCombobox } from "@/components/record-pickers";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/hooks/use-toast";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { apiRequest } from "@/lib/queryClient";
import { usd, formatDate } from "@/lib/format";
import { Skeleton } from "@/components/ui/skeleton";
import { Flame, Thermometer, Wind, Snowflake, Loader2, TrendingUp, DollarSign, Clock } from "lucide-react";

/**
 * One prediction as the server stores it (`seller_intent_predictions`). Until
 * 2026-12-21 this interface described fields the predictor never writes
 * (`urgencyScore`, `offerRange`, boolean `has…` signals, levels hot/warm/
 * cool/cold), so every card read "Cool" and showed no signals or range.
 */
interface SellerIntentPrediction {
  id: number;
  leadId: number;
  intentScore: number;
  intentLevel: string;
  signals?: {
    urgency?: { score: number; indicators?: string[] };
    financial?: { score: number; indicators?: string[] };
    emotional?: { score: number; indicators?: string[] };
  } | null;
  recommendedApproach?: string | null;
  approachReasoning?: string | null;
  suggestedOfferRange?: { max: number; basis?: "land"; howItWasWorkedOut?: string } | null;
  createdAt: string;
}

/** GET /api/seller-intent/hot-leads — tiles over the whole book, cards capped. */
interface SellerIntentBook {
  minScore: number;
  trackedLeads: number;
  veryHigh: number;
  high: number;
  averageScore: number | null;
  aboveMinScore: number;
  predictions: SellerIntentPrediction[];
}

/** The five levels `determineIntentLevel` writes, highest first. */
const INTENT_CONFIG: Record<string, { icon: React.ElementType; color: string; label: string }> = {
  very_high: { icon: Flame, color: "text-acr-neg", label: "Very high" },
  high: { icon: Thermometer, color: "text-acr-warn", label: "High" },
  moderate: { icon: Wind, color: "text-acr-accent", label: "Moderate" },
  low: { icon: Snowflake, color: "text-acr-accent", label: "Low" },
  very_low: { icon: Snowflake, color: "text-muted-foreground", label: "Very low" },
};

/** The indicator strings the predictor records, most telling categories first. */
function indicatorsOf(prediction: SellerIntentPrediction): string[] {
  const s = prediction.signals ?? {};
  return [s.urgency, s.financial, s.emotional]
    .flatMap((group) => group?.indicators ?? [])
    .slice(0, 4);
}

/**
 * What each stored approach means. "aggressive" is missing on purpose: it told
 * the reader to push for a fast close, and rows saved before 2026-12-23 may
 * still hold it. An approach that isn't here isn't shown.
 */
const APPROACH_LABEL: Record<string, string> = {
  standard: "Make your offer and explain it",
  patient: "Be patient",
  walk_away: "Leave it for now",
};

function IntentCard({ prediction }: { prediction: SellerIntentPrediction }) {
  const config = INTENT_CONFIG[prediction.intentLevel] ?? { icon: Wind, color: "text-muted-foreground", label: prediction.intentLevel };
  const Icon = config.icon;
  const indicators = indicatorsOf(prediction);
  const urgencyScore = prediction.signals?.urgency?.score;
  const approach = APPROACH_LABEL[prediction.recommendedApproach ?? ""];
  // Only a figure worked out from the land. Ranges saved before 2026-12-23 went
  // down as the seller's need went up.
  const offer = prediction.suggestedOfferRange?.basis === "land" ? prediction.suggestedOfferRange : null;

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <Icon className={`w-5 h-5 shrink-0 ${config.color}`} aria-label={`${config.label} intent`} />
            <CardTitle className="text-sm truncate">Lead #<span className="tabular-nums">{prediction.leadId}</span></CardTitle>
          </div>
          <Badge variant={prediction.intentLevel === "very_high" ? "destructive" : "outline"}>
            {config.label}
          </Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        <div>
          <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
            <span>Intent score</span>
            <span className="font-medium tabular-nums">{prediction.intentScore}/100</span>
          </div>
          <Progress
            value={prediction.intentScore}
            className="h-2"
            aria-label={`Intent score ${prediction.intentScore} of 100`}
          />
        </div>

        {typeof urgencyScore === "number" && (
          <div>
            <div className="flex items-center justify-between text-xs text-muted-foreground mb-1">
              <span>Urgency score</span>
              <span className="font-medium tabular-nums">{urgencyScore}/100</span>
            </div>
            <Progress
              value={urgencyScore}
              className="h-1.5"
              aria-label={`Urgency score ${urgencyScore} of 100`}
            />
          </div>
        )}

        {indicators.length > 0 && (
          <ul className="flex flex-wrap gap-1" aria-label="Intent signals">
            {indicators.map((text, i) => (
              <li key={i}>
                <Badge variant="secondary" className="text-xs">
                  {text}
                </Badge>
              </li>
            ))}
          </ul>
        )}

        {approach && (
          <div className="text-xs text-muted-foreground border-l-2 border-primary/30 pl-2 space-y-1">
            <p className="font-medium text-foreground">{approach}</p>
            {prediction.approachReasoning && <p>{prediction.approachReasoning}</p>}
          </div>
        )}

        {offer && (
          <div className="text-xs text-muted-foreground space-y-1" data-testid="seller-intent-offer">
            <p className="flex items-center gap-1">
              <DollarSign className="w-3 h-3 text-acr-pos" aria-hidden="true" />
              <span>
                Most you could offer: <span className="tabular-nums font-medium text-foreground">{usd(offer.max, { noCents: true })}</span>
              </span>
            </p>
            {offer.howItWasWorkedOut && <p>{offer.howItWasWorkedOut}</p>}
          </div>
        )}

        <p className="text-xs text-muted-foreground tabular-nums">{formatDate(prediction.createdAt)}</p>
      </CardContent>
    </Card>
  );
}

export default function SellerIntentPage() {
  useDocumentTitle("Seller intent");
  const { toast } = useToast();
  const qc = useQueryClient();
  const leadIdInputId = useId();
  const [leadId, setLeadId] = useState("");

  const { data: hotLeads, isLoading, isError, error, refetch, isRefetching } = useQuery<SellerIntentBook>({
    queryKey: ["/api/seller-intent/hot-leads"],
    queryFn: () => fetch("/api/seller-intent/hot-leads").then(r => { if (!r.ok) throw new Error(`Failed (${r.status})`); return r.json(); }),
  });

  const { data: prediction } = useQuery<{ prediction: SellerIntentPrediction }>({
    queryKey: ["/api/seller-intent", leadId],
    queryFn: () => fetch(`/api/seller-intent/${leadId}`).then(r => { if (!r.ok) throw new Error(`Failed (${r.status})`); return r.json(); }),
    enabled: !!leadId,
  });

  const predictMutation = useMutation({
    mutationFn: (id: string) => apiRequest("POST", `/api/seller-intent/${id}/predict`),
    onSuccess: () => {
      toast({ title: "Seller intent analysis complete" });
      qc.invalidateQueries({ queryKey: ["/api/seller-intent", leadId] });
      qc.invalidateQueries({ queryKey: ["/api/seller-intent/hot-leads"] });
    },
    onError: () =>
      toast({
        title: "Analysis didn't run",
        description: "The lead's previous intent score is unchanged. Try again in a moment.",
        variant: "destructive",
      }),
  });

  const onAnalyzeSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (leadId) predictMutation.mutate(leadId);
  };

  // Every figure below is the server's count over the whole book; the cards
  // are the highest-scoring leads, capped, and say so when they are short.
  const hotPredictions = hotLeads?.predictions ?? [];
  const tracked = hotLeads?.trackedLeads ?? 0;

  return (
    <PageShell>
      <div>
        <h1 className="text-2xl md:text-3xl font-bold" data-testid="text-seller-intent-title">
          Seller intent
        </h1>
        <p className="text-muted-foreground text-sm md:text-base">
          AI-predicted seller motivation and recommended outreach approach.
        </p>
      </div>

      <dl className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <Card>
          <CardContent className="p-4">
            <dt className="flex items-center gap-2 text-acr-neg mb-1">
              <Flame className="w-4 h-4" aria-hidden="true" />
              <span className="text-xs">Very high intent</span>
            </dt>
            <dd className="text-2xl font-bold tabular-nums" data-testid="seller-intent-very-high">{hotLeads ? hotLeads.veryHigh : "—"}</dd>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <dt className="flex items-center gap-2 text-acr-warn mb-1">
              <Thermometer className="w-4 h-4" aria-hidden="true" />
              <span className="text-xs">High intent</span>
            </dt>
            <dd className="text-2xl font-bold tabular-nums" data-testid="seller-intent-high">{hotLeads ? hotLeads.high : "—"}</dd>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <dt className="flex items-center gap-2 text-muted-foreground mb-1">
              <TrendingUp className="w-4 h-4" aria-hidden="true" />
              <span className="text-xs">Leads analyzed</span>
            </dt>
            <dd className="text-2xl font-bold tabular-nums" data-testid="seller-intent-tracked">{hotLeads ? tracked : "—"}</dd>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="p-4">
            <dt className="flex items-center gap-2 text-muted-foreground mb-1">
              <Clock className="w-4 h-4" aria-hidden="true" />
              <span className="text-xs">Avg intent score</span>
            </dt>
            <dd className="text-2xl font-bold tabular-nums" data-testid="seller-intent-average">
              {hotLeads?.averageScore ?? "—"}
            </dd>
          </CardContent>
        </Card>
      </dl>

      <Card>
        <CardHeader>
          <CardTitle className="text-base">Analyze lead intent</CardTitle>
          <CardDescription>Choose a lead to run or view their seller intent analysis.</CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={onAnalyzeSubmit} className="flex gap-2 flex-wrap">
            <div className="flex-1 min-w-[220px]">
              <Label htmlFor={leadIdInputId} className="sr-only">Lead</Label>
              <LeadCombobox
                id={leadIdInputId}
                value={leadId ? Number(leadId) : null}
                onChange={(id) => setLeadId(String(id))}
                aria-label="Lead"
              />
            </div>
            <Button
              type="submit"
              disabled={!leadId || predictMutation.isPending}
              aria-label={leadId ? `Analyze lead ${leadId}` : "Analyze lead intent"}
            >
              {predictMutation.isPending ? (
                <><Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />Analyzing…</>
              ) : (
                "Analyze"
              )}
            </Button>
          </form>

          {leadId && prediction?.prediction && (
            <div className="mt-4">
              <IntentCard prediction={prediction.prediction} />
            </div>
          )}
        </CardContent>
      </Card>

      {isLoading ? (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4" role="status" aria-live="polite">
          <span className="sr-only">Loading seller intent data…</span>
          {Array.from({ length: 6 }).map((_, i) => (
            <Card key={i}>
              <CardContent className="pt-6 space-y-3">
                <div className="flex items-center justify-between">
                  <Skeleton announce={false} className="h-5 w-24" />
                  <Skeleton announce={false} className="h-5 w-14" />
                </div>
                <Skeleton announce={false} className="h-4 w-full" />
                <Skeleton announce={false} className="h-4 w-2/3" />
              </CardContent>
            </Card>
          ))}
        </div>
      ) : isError ? (
        <QueryErrorFor q={{ error, refetch, isRefetching }} what="seller intent" />
      ) : hotPredictions.length > 0 ? (
        <section aria-labelledby="high-priority-heading">
          <h2 id="high-priority-heading" className="text-lg font-semibold mb-1">High-priority sellers</h2>
          <p className="text-sm text-muted-foreground mb-3" data-testid="seller-intent-list-scope">
            {hotLeads && hotLeads.aboveMinScore > hotPredictions.length
              ? `The ${hotPredictions.length} highest of ${hotLeads.aboveMinScore} leads scoring ${hotLeads.minScore} or more.`
              : `Leads scoring ${hotLeads?.minScore ?? 60} or more.`}
          </p>
          <ul className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4" aria-label="High-intent seller leads">
            {hotPredictions.map(p => (
              <li key={p.id}>
                <IntentCard prediction={p} />
              </li>
            ))}
          </ul>
        </section>
      ) : tracked > 0 ? (
        <div className="text-center py-12 text-muted-foreground text-sm" data-testid="seller-intent-none-above">
          No analyzed lead scores {hotLeads?.minScore ?? 60} or more yet.
        </div>
      ) : (
        <div className="text-center py-12 text-muted-foreground text-sm">
          No seller intent data yet. Run an analysis on individual leads above.
        </div>
      )}
    </PageShell>
  );
}
