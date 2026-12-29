import { useState, useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { nullOn404 } from "@/lib/fetch-honesty";
import { QueryErrorState } from "@/components/query-error-state";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  CheckCircle2,
  Circle,
  ExternalLink,
  MapPin,
  DollarSign,
  TrendingUp,
  AlertTriangle,
  FileText,
  Loader2,
  Save,
  Building2,
  Map,
  Home,
  Search,
} from "lucide-react";
import { apiRequest } from "@/lib/queryClient";
import { isPaidCompsRead } from "@/lib/propertyReads";
import { useToast } from "@/hooks/use-toast";
import type { Property } from "@shared/schema";

interface ResearchSummaryPanelProps {
  property: Property;
}

interface CompsQuickSummary {
  averagePricePerAcre: number | null;
  medianPricePerAcre: number | null;
  estimatedValue: number | null;
  sampleSize: number;
  lastFetched: string | null;
}

interface ResearchChecklist {
  hasCoordinates: boolean;
  hasParcelBoundary: boolean;
  hasIntelligenceData: boolean;
  hasCompsData: boolean;
  hasMarketValue: boolean;
  hasZoning: boolean;
  hasRoadAccess: boolean;
  hasDueDiligence: boolean;
}

// Calculate data completeness based on available property data
function calculateResearchCompleteness(property: Property): {
  score: number;
  checklist: ResearchChecklist;
  grade: "A" | "B" | "C" | "D" | "F";
} {
  const checklist: ResearchChecklist = {
    hasCoordinates: !!(property.latitude && property.longitude) || !!property.parcelCentroid,
    hasParcelBoundary: !!property.parcelBoundary,
    hasIntelligenceData: !!(property.dueDiligenceData as any)?.hazards || !!(property.dueDiligenceData as any)?.scores,
    hasCompsData: false, // Will be updated via API
    hasMarketValue: !!property.marketValue && Number(property.marketValue) > 0,
    hasZoning: !!property.zoning,
    hasRoadAccess: !!property.roadAccess,
    hasDueDiligence: !!(property.dueDiligenceData as any)?.checklistCompleted,
  };

  const weights = {
    hasCoordinates: 15,
    hasParcelBoundary: 10,
    hasIntelligenceData: 20,
    hasCompsData: 25,
    hasMarketValue: 10,
    hasZoning: 5,
    hasRoadAccess: 5,
    hasDueDiligence: 10,
  };

  let score = 0;
  for (const [key, weight] of Object.entries(weights)) {
    if (checklist[key as keyof ResearchChecklist]) {
      score += weight;
    }
  }

  let grade: "A" | "B" | "C" | "D" | "F" = "F";
  if (score >= 85) grade = "A";
  else if (score >= 70) grade = "B";
  else if (score >= 55) grade = "C";
  else if (score >= 40) grade = "D";

  return { score, checklist, grade };
}

// Build external research links
function buildExternalLinks(property: Property): { label: string; url: string; icon: typeof MapPin }[] {
  const links: { label: string; url: string; icon: typeof MapPin }[] = [];
  
  const address = property.address || `${property.county}, ${property.state}`;
  const encodedAddress = encodeURIComponent(address);
  const lat = property.latitude || (property.parcelCentroid as any)?.lat;
  const lng = property.longitude || (property.parcelCentroid as any)?.lng;

  // Google Maps
  if (lat && lng) {
    links.push({
      label: "Google Maps",
      url: `https://www.google.com/maps?q=${lat},${lng}`,
      icon: Map,
    });
  } else {
    links.push({
      label: "Google Maps",
      url: `https://www.google.com/maps/search/${encodedAddress}`,
      icon: Map,
    });
  }

  // Zillow
  links.push({
    label: "Zillow",
    url: `https://www.zillow.com/homes/${encodedAddress}_rb/`,
    icon: Home,
  });

  // County Assessor (generic search)
  const countyEncoded = encodeURIComponent(`${property.county} county ${property.state} assessor`);
  links.push({
    label: "County Assessor",
    url: `https://www.google.com/search?q=${countyEncoded}`,
    icon: Building2,
  });

  // APN lookup
  const apnSearch = encodeURIComponent(`${property.apn} ${property.county} ${property.state}`);
  links.push({
    label: "APN Lookup",
    url: `https://www.google.com/search?q=${apnSearch}`,
    icon: Search,
  });

  return links;
}

export function ResearchSummaryPanel({ property }: ResearchSummaryPanelProps) {
  const existingNotes: string = (property.dueDiligenceData as { researchNotes?: string } | null)?.researchNotes || "";
  const [notes, setNotes] = useState(existingNotes);
  const [isSaving, setIsSaving] = useState(false);
  const [lastSaved, setLastSaved] = useState<Date | null>(null);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  // Fetch quick comps summary
  const {
    data: compsData,
    isLoading: compsLoading,
    isError: compsFailed,
    error: compsError,
    refetch: refetchComps,
    isRefetching: compsRetrying,
  } = useQuery({
    queryKey: ["/api/properties", property.id, "comps-summary"],
    queryFn: async () => {
      const hasCoords = property.parcelCentroid || (property.latitude && property.longitude);
      if (!hasCoords) return null;

      const res = await fetch(`/api/properties/${property.id}/comps?radius=5`, {
        credentials: "include",
      });
      // A 404 means this property has no comps — a real answer. Anything
      // else is a failed read, and rendering it as "no comps" states a fact
      // about the market out of a failure to look at it. It THROWS, and the
      // card says it couldn't load comps, with a retry (DEFECT-0281: a catch
      // here turned the throw back into "No comps data available").
      const data = await nullOn404<any>(res);
      if (data === null) return null;
      return {
        averagePricePerAcre: data.marketAnalysis?.averagePricePerAcre || null,
        medianPricePerAcre: data.marketAnalysis?.medianPricePerAcre || null,
        estimatedValue: data.marketAnalysis?.estimatedValue || null,
        sampleSize: data.comps?.length || 0,
        lastFetched: new Date().toISOString(),
      } as CompsQuickSummary;
    },
    staleTime: 1000 * 60 * 5, // 5 minute cache
    enabled: !!(property.parcelCentroid || (property.latitude && property.longitude)),
  });

  // Calculate completeness
  const { score, checklist, grade } = calculateResearchCompleteness(property);
  const completenessWithComps = compsData?.sampleSize ? Math.min(100, score + 25) : score;
  const finalGrade = completenessWithComps >= 85 ? "A" : completenessWithComps >= 70 ? "B" : completenessWithComps >= 55 ? "C" : completenessWithComps >= 40 ? "D" : "F";

  // The box saves its whole text, and Pax or a teammate can add to the same
  // notes while someone types. So each save says which text it started from, and
  // the answer is the notes as kept: what was added meanwhile stays in them.
  const saveNotesMutation = useMutation({
    mutationFn: async (box: { text: string; basedOn: string }) => {
      const res = await apiRequest("PUT", `/api/properties/${property.id}/research-notes`, box);
      const saved = (await res.json()) as Property;
      return String((saved.dueDiligenceData as { researchNotes?: string } | null)?.researchNotes ?? "");
    },
    onSuccess: (kept, { text }) => {
      setLastSaved(new Date());
      if (kept.trim() !== text.trim()) {
        toast({ title: "Someone added to these notes while you were typing", description: "Their text and yours are both saved." });
      }
      queryClient.invalidateQueries({ queryKey: ["/api/properties"], predicate: (q) => !isPaidCompsRead(q.queryKey) });
      queryClient.invalidateQueries({ queryKey: [`/api/properties/${property.id}`] });
    },
    onError: (error: Error) => {
      toast({
        title: "Couldn't save research notes",
        description: error.message
          ? `${error.message}. Your text is still here — try editing again to retry.`
          : "Your text is still here — try editing again to retry.",
        variant: "destructive",
      });
    },
  });

  /** The saved text the box was last level with. */
  const basedOn = useRef(existingNotes);
  const typed = useRef(notes);
  typed.current = notes;
  const show = (saved: string) => {
    basedOn.current = saved;
    setNotes(saved);
  };

  // The dialog opens on the list's copy and then loads the current one. Show
  // the current notes unless the user has already started typing.
  useEffect(() => {
    if (typed.current === basedOn.current) show(existingNotes);
  }, [existingNotes]);

  // One save at a time: the next one starts from what the last one saved.
  const saves = useRef<Promise<void>>(Promise.resolve());
  const save = (text: string) => {
    saves.current = saves.current.then(async () => {
      if (text === basedOn.current) return;
      setIsSaving(true);
      try {
        const kept = await saveNotesMutation.mutateAsync({ text, basedOn: basedOn.current });
        // Typing went on during the save: the box still starts from what it sent.
        if (typed.current === text) show(kept);
        else basedOn.current = text;
      } catch {
        unsavedNotes.current ??= text; // the toast above has said so
      } finally {
        setIsSaving(false);
      }
    });
  };

  // Text typed but not yet saved. Closing the dialog or changing tab inside the
  // 1.5 second wait used to drop it.
  const unsavedNotes = useRef<string | null>(null);
  const saveNow = useRef(save);
  saveNow.current = save;
  useEffect(
    () => () => {
      if (unsavedNotes.current !== null) saveNow.current(unsavedNotes.current);
    },
    [],
  );

  // Auto-save debounce
  useEffect(() => {
    if (notes === basedOn.current) {
      unsavedNotes.current = null;
      return;
    }
    unsavedNotes.current = notes;

    const timer = setTimeout(() => {
      unsavedNotes.current = null;
      saveNow.current(notes);
    }, 1500);

    return () => clearTimeout(timer);
  }, [notes]);

  const formatCurrency = (value: number | null) => {
    if (value === null || value === undefined) return "—";
    return new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 0,
    }).format(value);
  };

  const externalLinks = buildExternalLinks(property);
  const enrichmentData = property.dueDiligenceData as any;
  const hasHazardWarnings = enrichmentData?.hazards?.overallRiskLevel === "high" || 
    enrichmentData?.hazards?.floodRisk === "high" ||
    enrichmentData?.hazards?.wildfireRisk === "high";

  return (
    <Card className="border-primary/20" data-testid="research-summary-panel">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between">
          <CardTitle className="text-base flex items-center gap-2">
            <FileText className="w-4 h-4" aria-hidden="true" />
            Research Summary
          </CardTitle>
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge
                variant={finalGrade === "A" || finalGrade === "B" ? "default" : finalGrade === "C" ? "secondary" : "destructive"}
                className="cursor-help"
                data-testid="badge-research-grade"
              >
                {completenessWithComps}% Complete ({finalGrade})
              </Badge>
            </TooltipTrigger>
            <TooltipContent>
              <p className="text-xs">Data completeness score based on available research data</p>
            </TooltipContent>
          </Tooltip>
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {/* Data Completeness Progress */}
        <div className="space-y-2">
          <Progress value={completenessWithComps} className="h-2" data-testid="progress-research-completeness" />
          <div className="flex flex-wrap gap-2 text-xs">
            {/* r7 Ingrid caught a duplicate: checklist already includes
                hasCompsData, AND there was a separate explicit "Comps
                Data" entry below using live compsData.sampleSize. The
                duplicate is removed; when compsData.sampleSize is known
                it can override the checklist-derived value. */}
            {Object.entries(checklist).map(([key, value]) => {
              const label = key.replace(/^has/, "").replace(/([A-Z])/g, " $1").trim();
              const isComps = key === "hasCompsData";
              const effective = isComps ? (value || !!compsData?.sampleSize) : value;
              return (
                <div key={key} className="flex items-center gap-1" data-testid={`checklist-${key}`}>
                  {effective ? (
                    <CheckCircle2 className="w-3 h-3 text-acr-pos" aria-hidden="true" />
                  ) : (
                    <Circle className="w-3 h-3 text-muted-foreground" aria-hidden="true" />
                  )}
                  <span className={effective ? "text-foreground" : "text-muted-foreground"}>
                    {label}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        <Separator />

        {/* Quick Comps Summary */}
        <div className="space-y-2">
          <div className="flex items-center gap-2 text-sm font-medium">
            <TrendingUp className="w-4 h-4" aria-hidden="true" />
            Comps Quick View
          </div>
          {compsLoading ? (
            <div
              className="grid grid-cols-2 gap-3"
              role="status"
              aria-busy="true"
              aria-live="polite"
            >
              <span className="sr-only">Loading comps…</span>
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="space-y-1">
                  <Skeleton announce={false} className="h-3 w-16" />
                  <Skeleton announce={false} className="h-4 w-20" />
                </div>
              ))}
            </div>
          ) : compsFailed ? (
            <QueryErrorState
              compact
              error={compsError instanceof Error ? compsError : null}
              title="Couldn't load comps"
              description="The comps for this parcel could not be read — that is not the same as having none."
              onRetry={() => refetchComps()}
              isRetrying={compsRetrying}
              testId="comps-quick-view-error"
            />
          ) : compsData ? (
            <div className="grid grid-cols-2 gap-3 text-sm">
              <div className="space-y-0.5">
                <span className="text-muted-foreground text-xs">Avg $/Acre</span>
                <p className="font-semibold" data-testid="text-avg-price-acre">{formatCurrency(compsData.averagePricePerAcre)}</p>
              </div>
              <div className="space-y-0.5">
                <span className="text-muted-foreground text-xs">Median $/Acre</span>
                <p className="font-semibold" data-testid="text-median-price-acre">{formatCurrency(compsData.medianPricePerAcre)}</p>
              </div>
              <div className="space-y-0.5">
                <span className="text-muted-foreground text-xs">Est. Value</span>
                <p className="font-semibold text-primary" data-testid="text-est-value">{formatCurrency(compsData.estimatedValue)}</p>
              </div>
              <div className="space-y-0.5">
                <span className="text-muted-foreground text-xs">Sample Size</span>
                <p className="font-semibold" data-testid="text-sample-size">{compsData.sampleSize} comps</p>
              </div>
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              {/* r2 Dana: hint that bulk fetch is available from /properties
                  top bar (the "Fetch Boundaries" button pulls for the whole
                  inventory). Per-property clicking is a dealbreaker at 500+
                  row scale; nudge toward the bulk action. */}
              {checklist.hasCoordinates
                ? "No comps data available for this parcel."
                : <>Parcel data isn't fetched yet. Click <strong>Fetch Boundaries</strong> on the Inventory page to pull coordinates + comps in bulk, or open this parcel's <strong>Intelligence</strong> tab to fetch just this one.</>}
            </p>
          )}
        </div>

        {/* Hazard Warning */}
        {hasHazardWarnings && (
          <>
            <Separator />
            <div className="flex items-start gap-2 p-2 bg-destructive/10 rounded-md text-sm" data-testid="hazard-warning" role="alert">
              <AlertTriangle className="w-4 h-4 text-destructive shrink-0 mt-0.5" aria-hidden="true" />
              <div>
                <span className="font-medium text-destructive">High Risk Factors Detected</span>
                <p className="text-muted-foreground text-xs mt-0.5">
                  {enrichmentData?.hazards?.floodRisk === "high" && "Flood risk • "}
                  {enrichmentData?.hazards?.wildfireRisk === "high" && "Wildfire risk • "}
                  {enrichmentData?.hazards?.earthquakeRisk === "high" && "Earthquake risk"}
                </p>
              </div>
            </div>
          </>
        )}

        <Separator />

        {/* Research Notes */}
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-sm font-medium flex items-center gap-2">
              <FileText className="w-4 h-4" aria-hidden="true" />
              Research Notes
            </span>
            <span
              className="text-xs text-muted-foreground flex items-center gap-1"
              role="status"
              aria-live="polite"
            >
              {isSaving ? (
                <>
                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                  Saving…
                </>
              ) : lastSaved ? (
                <>
                  <Save className="w-3 h-3" aria-hidden="true" />
                  Saved
                </>
              ) : (
                "Auto-saves"
              )}
            </span>
          </div>
          <Textarea
            aria-label="Research notes"
            placeholder="Add your research notes, analysis, and offer reasoning here…"
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            className="min-h-[80px] text-sm resize-none"
            data-testid="textarea-research-notes"
          />
        </div>

        <Separator />

        {/* External Links */}
        <div className="space-y-2">
          <span className="text-sm font-medium flex items-center gap-2">
            <ExternalLink className="w-4 h-4" aria-hidden="true" />
            Quick Research Links
          </span>
          <div className="flex flex-wrap gap-2">
            {externalLinks.map((link) => (
              <Button
                key={link.label}
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={() => window.open(link.url, "_blank", "noopener,noreferrer")}
                data-testid={`link-${link.label.toLowerCase().replace(/\s+/g, "-")}`}
                aria-label={`${link.label} (opens in new tab)`}
              >
                <link.icon className="w-3 h-3 mr-1" aria-hidden="true" />
                {link.label}
              </Button>
            ))}
          </div>
        </div>

        {/* Key Property Stats */}
        <Separator />
        <div className="grid grid-cols-3 gap-2 text-xs">
          <div className="space-y-0.5">
            <span className="text-muted-foreground">Size</span>
            <p className="font-medium">{property.sizeAcres} ac</p>
          </div>
          <div className="space-y-0.5">
            <span className="text-muted-foreground">Market Value</span>
            <p className="font-medium">{formatCurrency(property.marketValue ? Number(property.marketValue) : null)}</p>
          </div>
          <div className="space-y-0.5">
            <span className="text-muted-foreground">Status</span>
            <Badge variant="outline" className="text-xs capitalize">
              {property.status.replace(/_/g, " ")}
            </Badge>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
