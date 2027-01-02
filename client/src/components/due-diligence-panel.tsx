import { RequiredDisclaimer } from "@/components/required-disclaimer";
import { useState, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { clientLogger } from "@/lib/clientLogger";
import {
  useDueDiligenceChecklist,
  useUpdateDueDiligenceChecklist,
  useLookupFloodZone,
  useLookupWetlands,
  useLookupTax,
  useLookupSoilData,
  useLookupEnvironmental,
  useRequestAIDossier,
  useLatestAIDossier,
  isDossierUnfinished,
  useChecklistAnnotations,
  type ChecklistAnnotation,
} from "@/hooks/use-due-diligence";
import { useToast } from "@/hooks/use-toast";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { GlossaryTerm } from "@/components/Glossary";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Textarea } from "@/components/ui/textarea";
import { Separator } from "@/components/ui/separator";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import {
  CheckCircle,
  XCircle,
  AlertTriangle,
  Clock,
  SkipForward,
  Search,
  Loader2,
  Leaf,
  DollarSign,
  Scale,
  Route,
  Zap,
  PlayCircle,
  Brain,
  FileSearch,
  MapPin,
  Building,
  Users,
  TrendingUp,
  ShieldCheck,
  ShieldAlert,
  Sparkles,
  Info,
  HelpCircle,
} from "lucide-react";
import { DataProvenanceChip } from "@/components/data-provenance-chip";
import { formatDate } from "@/lib/format";
import type { DueDiligenceChecklist, DueDiligenceDossier } from "@shared/schema";
import { NOT_ENOUGH_CHECKED } from "@shared/diligence/dossierWords";
import {
  applyLookups,
  checklistProgress,
  readChecklistItem,
  setItemNotes,
  setItemStatus,
  type DiligenceItem,
  type DiligenceLookup,
  type DiligenceStatus,
  type LookupRun,
  type ReadChecklistItem,
} from "@shared/diligence/checklistLookups";

interface DueDiligencePanelProps {
  propertyId: number;
}

const statusIcons: Record<ReadChecklistItem["status"], { icon: typeof CheckCircle; className: string }> = {
  pending: { icon: Clock, className: "text-muted-foreground" },
  passed: { icon: CheckCircle, className: "text-acr-pos" },
  failed: { icon: XCircle, className: "text-acr-neg" },
  warning: { icon: AlertTriangle, className: "text-acr-warn" },
  skipped: { icon: SkipForward, className: "text-muted-foreground" },
  not_verified: { icon: HelpCircle, className: "text-acr-warn" },
};

const lookupLabels: Record<DiligenceLookup, string> = {
  flood: "Flood zone",
  wetlands: "Wetlands",
  soil: "Soil",
  environmental: "EPA facilities",
  tax: "Taxes",
};

const categoryIcons: Record<string, typeof Leaf> = {
  environmental: Leaf,
  taxes: DollarSign,
  legal: Scale,
  access: Route,
  utilities: Zap,
};

const categoryLabels: Record<string, string> = {
  environmental: "Environmental",
  taxes: "Taxes",
  legal: "Legal",
  access: "Access",
  utilities: "Utilities",
};

type TitleStatusFinding = NonNullable<NonNullable<DueDiligenceDossier["findings"]>["titleStatus"]>;

/**
 * Title-search body. "Title appears clear" is a claim, so it renders ONLY for a
 * VERIFIED finding whose source said `clear === true`. An unverified finding
 * carries no liens/encumbrances arrays at all, and `!undefined?.length` read
 * that silence as a clear title under a "Not verified" badge.
 */
export function TitleFindingsDetail({ title }: { title: TitleStatusFinding }) {
  const liens = title.liens ?? [];
  const encumbrances = title.encumbrances ?? [];
  const verifiedClear = !title.unverified && title.clear === true && liens.length === 0 && encumbrances.length === 0;
  return (
    <div className="space-y-2 text-sm" data-testid="title-findings-detail">
      {liens.length > 0 && (
        <div>
          <span className="font-medium">Liens:</span>
          <ul className="list-disc list-inside text-muted-foreground">
            {liens.map((lien, i) => (
              <li key={i}>{lien}</li>
            ))}
          </ul>
        </div>
      )}
      {encumbrances.length > 0 && (
        <div>
          <span className="font-medium">Encumbrances:</span>
          <ul className="list-disc list-inside text-muted-foreground">
            {encumbrances.map((enc, i) => (
              <li key={i}>{enc}</li>
            ))}
          </ul>
        </div>
      )}
      {verifiedClear ? (
        <p className="text-muted-foreground">No liens or encumbrances found. Title appears clear.</p>
      ) : title.unverified ? (
        <p className="text-muted-foreground">Title has not been verified. Order a title report before relying on it.</p>
      ) : null}
      {!verifiedClear && (title.issues ?? []).length > 0 && (
        <ul className="list-disc list-inside text-muted-foreground">
          {(title.issues ?? []).map((issue, i) => (
            <li key={i}>{issue}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function DueDiligencePanel({ propertyId }: DueDiligencePanelProps) {
  const { data: checklist, isLoading, isLoadingError, error: checklistError, refetch: refetchChecklist, isRefetching: isRetryingChecklist } = useDueDiligenceChecklist(propertyId);
  const { mutateAsync: updateChecklistAsync, isPending: isUpdating } = useUpdateDueDiligenceChecklist();
  const { mutateAsync: lookupFlood, isPending: isLookingUpFlood } = useLookupFloodZone();
  const { mutateAsync: lookupWetlands, isPending: isLookingUpWetlands } = useLookupWetlands();
  const { mutateAsync: lookupTax, isPending: isLookingUpTax } = useLookupTax();
  const { mutateAsync: lookupSoil, isPending: isLookingUpSoil } = useLookupSoilData();
  const { mutateAsync: lookupEnvironmental, isPending: isLookingUpEnvironmental } = useLookupEnvironmental();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const lastWrite = useRef<Promise<unknown>>(Promise.resolve());

  // Maren #6: confidence-aware annotations. Lazy — only fetched once the user
  // opts in (the open-data lookups are slow), and rendered read-only. They
  // never check off an item; the human still verifies.
  const [annotationsEnabled, setAnnotationsEnabled] = useState(false);
  const {
    data: annotationData,
    isFetching: isAnnotating,
    isError: annotationError,
  } = useChecklistAnnotations(propertyId, { enabled: annotationsEnabled });
  const annotations = annotationData?.annotations ?? {};

  const [editingNotes, setEditingNotes] = useState<Record<string, string>>({});
  const [runningAll, setRunningAll] = useState(false);
  
  const { mutateAsync: requestDossier, isPending: isRequestingDossier } = useRequestAIDossier();
  const dossierQuery = useLatestAIDossier(propertyId);
  const dossier = dossierQuery.data;
  // An unanswered check counts as a bad one in both scores, so a dossier that
  // could not check enough shows none.
  const isScored = dossier?.recommendation !== NOT_ENOUGH_CHECKED;

  const handleGenerateDossier = async () => {
    try {
      const result = await requestDossier(propertyId);
      if (result.success && result.dossierId) {
        toast({
          title: "AI dossier started",
          description: "It can take a few minutes. You can leave this page and come back to it.",
        });
      }
    } catch (error: any) {
      toast({
        variant: "destructive",
        title: "Couldn't generate dossier",
        description: `${error.message || "No analysis was started"} — your due-diligence settings are unchanged.`,
      });
    }
  };

  const getRecommendationBadge = (recommendation: string | null | undefined) => {
    if (!recommendation) return null;
    const variants: Record<string, { variant: "default" | "destructive" | "secondary" | "outline"; label: string }> = {
      hold: { variant: "secondary", label: "Hold" },
      pass: { variant: "outline", label: "Pass" },
      avoid: { variant: "destructive", label: "Avoid" },
    };
    const config = variants[recommendation] || { variant: "secondary" as const, label: recommendation };
    return <Badge variant={config.variant}>{config.label}</Badge>;
  };

  if (isLoading) {
    return (
      <Card data-testid="due-diligence-panel">
        <CardContent className="py-6 space-y-3" role="status" aria-busy="true" aria-live="polite">
          <span className="sr-only">Loading due-diligence checklist</span>
          {Array.from({ length: 5 }).map((_, i) => (
            <div key={i} className="flex items-center gap-3">
              <Skeleton announce={false} className="h-5 w-5 rounded-sm shrink-0" />
              <Skeleton announce={false} className="h-4 flex-1 max-w-72" />
              <Skeleton announce={false} className="h-5 w-20 shrink-0 ml-auto rounded-full" />
            </div>
          ))}
        </CardContent>
      </Card>
    );
  }

  if (isLoadingError) {
    return (
      <QueryErrorState
        error={checklistError}
        onRetry={() => void refetchChecklist()}
        isRetrying={isRetryingChecklist}
        title="Couldn't load the due diligence checklist"
        description="What you have recorded is unchanged. Try again."
        compact
        testId="error-state-due-diligence"
      />
    );
  }

  if (!checklist) return null;

  const items = (checklist.items || []) as DiligenceItem[];
  const progress = checklistProgress(items);
  const itemsByCategory = items.reduce((acc, item) => {
    if (!acc[item.category]) acc[item.category] = [];
    acc[item.category].push(item);
    return acc;
  }, {} as Record<string, DiligenceItem[]>);

  // The server stores the whole list, so each write must start from the latest
  // one: writes wait their turn and read the cached list when it comes. Five
  // lookups writing from one stale render used to keep only the last.
  const save = (change: (current: DiligenceItem[]) => DiligenceItem[]) => {
    const write = lastWrite.current.then(() => {
      const latest = queryClient.getQueryData<DueDiligenceChecklist>(["/api/due-diligence", propertyId]);
      const current = (latest?.items ?? checklist.items ?? []) as DiligenceItem[];
      return updateChecklistAsync({ propertyId, updates: { items: change(current) } });
    });
    // A refused write is already shown by the mutation; the next one still runs.
    const settled = write.then(() => true, () => false);
    lastWrite.current = settled;
    return settled;
  };

  const handleStatusChange = (itemId: string, newStatus: DiligenceStatus) =>
    save((current) => setItemStatus(current, itemId, newStatus, new Date().toISOString()));

  const handleNotesChange = (itemId: string, notes: string) => {
    setEditingNotes(prev => ({ ...prev, [itemId]: notes }));
  };

  const handleNotesSave = async (itemId: string) => {
    const notes = editingNotes[itemId];
    if (notes === undefined) return;
    if (!(await save((current) => setItemNotes(current, itemId, notes)))) return;
    setEditingNotes(prev => {
      if (prev[itemId] !== notes) return prev; // typed more while it saved
      const { [itemId]: _, ...rest } = prev;
      return rest;
    });
  };

  const lookupFns: Record<DiligenceLookup, (id: number) => Promise<unknown>> = {
    flood: lookupFlood,
    wetlands: lookupWetlands,
    soil: lookupSoil,
    environmental: lookupEnvironmental,
    tax: lookupTax,
  };

  /** Run the lookups, then write every result in one save. */
  const runLookups = async (types: DiligenceLookup[]) => {
    const runs = await Promise.all(
      types.map(async (type): Promise<LookupRun> => {
        try {
          return { type, result: await lookupFns[type](propertyId) };
        } catch (error: unknown) {
          clientLogger.error(`Lookup ${type} failed:`, error);
          return { type, error: "the lookup failed. Try again." };
        }
      }),
    );
    await save((current) => applyLookups(current, runs, new Date().toISOString()));
    const failed = runs.filter((r) => "error" in r).map((r) => lookupLabels[r.type]);
    if (failed.length > 0) {
      toast({
        variant: "destructive",
        title: `${failed.join(", ")}: lookup failed`,
        description: "Nothing was marked as checked for these. Try again.",
      });
    }
  };

  const runAllLookups = async () => {
    setRunningAll(true);
    try {
      await runLookups(["flood", "wetlands", "soil", "environmental", "tax"]);
    } finally {
      setRunningAll(false);
    }
  };

  const StatusButton = ({ status, itemId, itemName }: { status: ReadChecklistItem["status"]; itemId: string; itemName: string }) => {
    const { icon: Icon, className } = statusIcons[status];
    return (
      <Button
        variant="ghost"
        size="icon"
        className="shrink-0"
        aria-label={`${itemName} — status ${status.replace("_", " ")}. Click to advance status.`}
        onClick={() => {
          const statusOrder: DiligenceStatus[] = ["pending", "passed", "warning", "failed", "skipped"];
          // "Not verified" is an open item, so it advances like one.
          const nextIndex = (statusOrder.indexOf(status === "not_verified" ? "pending" : status) + 1) % statusOrder.length;
          handleStatusChange(itemId, statusOrder[nextIndex]);
        }}
        data-testid={`button-status-${itemId}`}
      >
        <Icon className={`w-5 h-5 ${className}`} aria-hidden="true" />
      </Button>
    );
  };

  // Maren #6: advisory open-data annotation rendered under an item. Read-only
  // text (not a tooltip) so screen readers get it; honest "verify" framing; it
  // never mutates the checklist status.
  const AnnotationChip = ({ annotation }: { annotation: ChecklistAnnotation }) => {
    const verdictStyle: Record<ChecklistAnnotation["verdict"], { icon: typeof Info; className: string }> = {
      likely_clears: { icon: ShieldCheck, className: "text-acr-pos" },
      needs_attention: { icon: AlertTriangle, className: "text-acr-warn" },
      flagged: { icon: ShieldAlert, className: "text-acr-neg" },
      unknown: { icon: HelpCircle, className: "text-muted-foreground" },
    };
    const { icon: VIcon, className } = verdictStyle[annotation.verdict];
    // The verbal high/medium/low band from the annotation contract stays a
    // word — it was never a measured percentage, and inventing a number for
    // it is forbidden (refuse-not-fabricate).
    const tierWord = annotation.confidence === "none" ? null : `${annotation.confidence} confidence`;
    return (
      <div
        className="mt-2 flex items-start gap-2 rounded-md border border-dashed bg-muted/40 px-2 py-1.5"
        data-testid={`annotation-${annotation.itemId}`}
        role="note"
        aria-label={`Open-data annotation for this item: ${annotation.summary}`}
      >
        <VIcon className={`w-4 h-4 mt-0.5 shrink-0 ${className}`} aria-hidden="true" />
        <div className="min-w-0 text-xs">
          <p className="text-foreground">{annotation.summary}</p>
          {(annotation.source || tierWord) && (
            <p className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
              {/* Canonical provenance render. The annotation is a data-backed
                  derivation from open data (advisory, "verify" framing), so it
                  classifies as an estimate — never an authoritative record. */}
              <DataProvenanceChip
                source={annotation.source}
                sourceAsOf={annotation.asOf}
                classification="estimate"
              />
              {tierWord && (
                <span className="text-micro text-muted-foreground leading-none">
                  {tierWord}
                </span>
              )}
            </p>
          )}
        </div>
      </div>
    );
  };

  return (
    <Card data-testid="due-diligence-panel">
      <CardHeader className="pb-3">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <CardTitle className="flex items-center gap-2 text-lg">
            Checklist
            <Badge variant="outline" data-testid="text-progress-percent" aria-label={`Checklist ${progress.percent}% complete`}>
              <span className="tabular-nums">{progress.percent}</span>% complete
            </Badge>
          </CardTitle>
          <div className="flex items-center gap-2 flex-wrap">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setAnnotationsEnabled(true)}
              disabled={isAnnotating}
              aria-busy={isAnnotating}
              aria-label={
                isAnnotating
                  ? "Pre-flagging environmental items from open data"
                  : "Auto-annotate environmental items from free open data"
              }
              data-testid="button-annotate-checklist"
            >
              {isAnnotating ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
              ) : (
                <Sparkles className="w-4 h-4 mr-2" aria-hidden="true" />
              )}
              Auto-annotate
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={runAllLookups}
              disabled={runningAll || isLookingUpFlood || isLookingUpWetlands || isLookingUpTax || isLookingUpSoil || isLookingUpEnvironmental}
              aria-busy={runningAll}
              aria-label={runningAll ? "Running all lookups" : "Run all due-diligence lookups"}
              data-testid="button-run-all-lookups"
            >
              {runningAll ? (
                <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
              ) : (
                <PlayCircle className="w-4 h-4 mr-2" aria-hidden="true" />
              )}
              Run all lookups
            </Button>
          </div>
        </div>
        {annotationsEnabled && (
          <p className="text-xs text-muted-foreground mt-2 flex items-center gap-1.5" data-testid="annotation-disclaimer">
            <Info className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
            Open-data annotations are advisory — they inform your review but never check an item off. Always verify.
          </p>
        )}
        {annotationsEnabled && annotationError && (
          <p className="text-xs text-acr-warn mt-2" role="alert" data-testid="annotation-error">
            Couldn't load open-data annotations — your checklist is unchanged. Run individual lookups instead.
          </p>
        )}
        <Progress
          value={progress.percent}
          className="h-2 mt-2"
          data-testid="progress-checklist"
          aria-label="Checklist completion"
          aria-valuenow={progress.percent}
          aria-valuemin={0}
          aria-valuemax={100}
        />
      </CardHeader>
      <CardContent className="space-y-6">
        <Card className="border-2 border-dashed" data-testid="ai-dossier-section">
          <CardHeader className="pb-3">
            <CardTitle className="flex items-center gap-2 text-base">
              <Brain className="w-5 h-5 text-primary" aria-hidden="true" />
              AI dossier
            </CardTitle>
            <CardDescription>
              Comprehensive <GlossaryTerm slug="due_diligence">due-diligence</GlossaryTerm> report — title, tax, environmental, zoning, access, market <GlossaryTerm slug="comp">comps</GlossaryTerm>, and owner research, in one pass.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <RequiredDisclaimer type="ai" className="mb-4" />
            {dossierQuery.isPending && <Skeleton className="h-9 w-full" />}
            {dossier === null && (
              <Button
                type="button"
                onClick={handleGenerateDossier}
                disabled={isRequestingDossier}
                aria-busy={isRequestingDossier}
                aria-label={isRequestingDossier ? "Requesting AI dossier" : "Generate AI dossier"}
                className="w-full"
                data-testid="button-generate-dossier"
              >
                {isRequestingDossier ? (
                  <>
                    <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                    Requesting…
                  </>
                ) : (
                  <>
                    <Brain className="w-4 h-4 mr-2" aria-hidden="true" />
                    Generate AI dossier
                  </>
                )}
              </Button>
            )}
            
            {isDossierUnfinished(dossier) && (
              <div
                className="flex flex-col items-center justify-center py-6 space-y-3"
                data-testid="dossier-loading"
                role="status"
                aria-live="polite"
              >
                <Loader2 className="w-8 h-8 animate-spin text-primary" aria-hidden="true" />
                <p className="text-sm text-muted-foreground">
                  {dossier?.status === "running" ? "Checking the property and writing the report…" : "Starting…"}
                </p>
                {dossier?.agentsAssigned && (
                  <div className="flex flex-wrap gap-1 justify-center">
                    {Object.entries(dossier.agentsAssigned).map(([key, agent]) => (
                      <Badge 
                        key={key} 
                        variant={agent?.status === "completed" ? "default" : agent?.status === "running" ? "secondary" : "outline"}
                        className="text-xs"
                      >
                        {key.replace(/([A-Z])/g, ' $1').trim()}
                        {agent?.status === "running" && <Loader2 className="w-3 h-3 ml-1 animate-spin" aria-hidden="true" />}
                        {agent?.status === "completed" && <CheckCircle className="w-3 h-3 ml-1" aria-hidden="true" />}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            )}

            {dossierQuery.isLoadingError && (
              <QueryErrorState
                error={dossierQuery.error}
                onRetry={() => void dossierQuery.refetch()}
                isRetrying={dossierQuery.isFetching}
                title="Couldn't load the AI dossier"
                description="Any report already written is unchanged. Try again."
                compact
                testId="dossier-error"
              />
            )}

            {dossier?.status === "failed" && (
              <div className="text-center py-4" data-testid="dossier-failed" role="alert">
                <XCircle className="w-8 h-8 text-destructive mx-auto mb-2" aria-hidden="true" />
                <p className="text-sm text-destructive">The dossier didn't finish, so there is no report.</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={handleGenerateDossier}
                  disabled={isRequestingDossier}
                  className="mt-2"
                  aria-label="Try again to generate AI dossier"
                  data-testid="button-regenerate-dossier"
                >
                  Try again
                </Button>
              </div>
            )}

            {dossier?.status === "completed" && dossier.findings && (
              <div className="space-y-4" data-testid="dossier-results">
                <div className="flex items-center justify-between gap-3 flex-wrap">
                  <div className="flex items-center gap-2">
                    <span className="text-sm font-medium">Recommendation:</span>
                    {getRecommendationBadge(dossier.recommendation)}
                  </div>
                  {isScored && (
                  <div className="flex items-center gap-4 text-sm">
                    <div className="flex items-center gap-1" aria-label={`Investability ${dossier.investabilityScore}%`}>
                      <ShieldCheck className="w-4 h-4 text-acr-pos" aria-hidden="true" />
                      <span aria-hidden="true">Investability: <span className="tabular-nums">{dossier.investabilityScore}</span>%</span>
                    </div>
                    <div className="flex items-center gap-1" aria-label={`Risk ${dossier.riskScore}%`}>
                      <ShieldAlert className="w-4 h-4 text-acr-warn" aria-hidden="true" />
                      <span aria-hidden="true">Risk: <span className="tabular-nums">{dossier.riskScore}</span>%</span>
                    </div>
                  </div>
                  )}
                </div>

                {!isScored && (
                  <p className="text-sm text-muted-foreground" data-testid="dossier-not-scored">
                    There is no score, because too many checks got no answer. They are listed below.
                  </p>
                )}
                {isScored && (
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <span id="dossier-investability-label" className="text-xs text-muted-foreground">Investability</span>
                    <Progress
                      value={dossier.investabilityScore || 0}
                      className="h-2"
                      data-testid="progress-investability"
                      aria-labelledby="dossier-investability-label"
                      aria-valuenow={dossier.investabilityScore || 0}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    />
                  </div>
                  <div>
                    <span id="dossier-risk-label" className="text-xs text-muted-foreground">Risk level</span>
                    <Progress
                      value={dossier.riskScore || 0}
                      className="h-2"
                      data-testid="progress-risk"
                      aria-labelledby="dossier-risk-label"
                      aria-valuenow={dossier.riskScore || 0}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    />
                  </div>
                </div>
                )}

                {(dossier.greenFlags && dossier.greenFlags.length > 0) && (
                  <section aria-labelledby="dossier-green-flags-label" className="space-y-1">
                    <span id="dossier-green-flags-label" className="text-xs font-medium text-acr-pos">Green flags:</span>
                    <ul aria-labelledby="dossier-green-flags-label" className="flex flex-wrap gap-1 list-none p-0 m-0">
                      {(dossier.greenFlags as string[]).map((flag, i) => (
                        <li key={i}>
                          <Badge variant="outline" className="text-xs text-acr-pos border-acr-pos-soft">
                            <CheckCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                            {flag}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                {(dossier.redFlags && dossier.redFlags.length > 0) && (
                  <section aria-labelledby="dossier-red-flags-label" className="space-y-1">
                    <span id="dossier-red-flags-label" className="text-xs font-medium text-acr-neg">Red flags:</span>
                    <ul aria-labelledby="dossier-red-flags-label" className="flex flex-wrap gap-1 list-none p-0 m-0">
                      {(dossier.redFlags as string[]).map((flag, i) => (
                        <li key={i}>
                          <Badge variant="outline" className="text-xs text-acr-neg border-acr-neg-soft">
                            <AlertTriangle className="w-3 h-3 mr-1" aria-hidden="true" />
                            {flag}
                          </Badge>
                        </li>
                      ))}
                    </ul>
                  </section>
                )}

                <Separator />

                <Accordion type="multiple" defaultValue={["title", "tax", "environmental"]} className="w-full">
                  {dossier.findings.titleStatus && (
                    <AccordionItem value="title" data-testid="dossier-title-section">
                      <AccordionTrigger className="hover:no-underline">
                        <div className="flex items-center gap-2">
                          <FileSearch className="w-4 h-4" aria-hidden="true" />
                          <span>Title search</span>
                          <Badge variant={dossier.findings.titleStatus.unverified ? "outline" : dossier.findings.titleStatus.clear ? "default" : "destructive"} className="text-xs">
                            {dossier.findings.titleStatus.unverified ? "Not verified" : dossier.findings.titleStatus.clear ? "Clear" : "Issues found"}
                          </Badge>
                        </div>
                      </AccordionTrigger>
                      <AccordionContent>
                        <TitleFindingsDetail title={dossier.findings.titleStatus} />
                      </AccordionContent>
                    </AccordionItem>
                  )}

                  {dossier.findings.taxStatus && (
                    <AccordionItem value="tax" data-testid="dossier-tax-section">
                      <AccordionTrigger className="hover:no-underline">
                        <div className="flex items-center gap-2">
                          <DollarSign className="w-4 h-4" aria-hidden="true" />
                          <span>Tax analysis</span>
                          <Badge variant={dossier.findings.taxStatus.unverified ? "outline" : dossier.findings.taxStatus.current ? "default" : "destructive"} className="text-xs">
                            {dossier.findings.taxStatus.unverified ? "Not verified" : dossier.findings.taxStatus.current ? "Current" : "Delinquent"}
                          </Badge>
                        </div>
                      </AccordionTrigger>
                      <AccordionContent>
                        <div className="space-y-2 text-sm">
                          {dossier.findings.taxStatus.amountDue !== undefined && dossier.findings.taxStatus.amountDue > 0 && (
                            <p><span className="font-medium">Amount Due:</span> ${dossier.findings.taxStatus.amountDue.toLocaleString()}</p>
                          )}
                          {dossier.findings.taxStatus.yearsDelinquent !== undefined && dossier.findings.taxStatus.yearsDelinquent > 0 && (
                            <p><span className="font-medium">Years Delinquent:</span> {dossier.findings.taxStatus.yearsDelinquent}</p>
                          )}
                          {dossier.findings.taxStatus.specialAssessments && dossier.findings.taxStatus.specialAssessments.length > 0 && (
                            <div>
                              <span className="font-medium">Special Assessments:</span>
                              <ul className="list-disc list-inside text-muted-foreground">
                                {dossier.findings.taxStatus.specialAssessments.map((assessment, i) => (
                                  <li key={i}>{assessment}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {dossier.findings.taxStatus.current && !dossier.findings.taxStatus.amountDue && (
                            <p className="text-muted-foreground">Taxes are current with no outstanding balance.</p>
                          )}
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  )}

                  {dossier.findings.environmental && (
                    <AccordionItem value="environmental" data-testid="dossier-environmental-section">
                      <AccordionTrigger className="hover:no-underline">
                        <div className="flex items-center gap-2">
                          <Leaf className="w-4 h-4" aria-hidden="true" />
                          <span>Environmental</span>
                          <Badge variant={dossier.findings.environmental.unverified ? "outline" : dossier.findings.environmental.clean ? "default" : "secondary"} className="text-xs">
                            {dossier.findings.environmental.unverified ? "Not verified" : dossier.findings.environmental.clean ? "Clean" : "Concerns"}
                          </Badge>
                        </div>
                      </AccordionTrigger>
                      <AccordionContent>
                        <div className="space-y-2 text-sm">
                          {dossier.findings.environmental.wetlands && (
                            <p><span className="font-medium">Wetlands:</span> Mapped at the property's pin</p>
                          )}
                          {dossier.findings.environmental.floodZone && (
                            <p><span className="font-medium">Flood Zone:</span> {dossier.findings.environmental.floodZone}</p>
                          )}
                          {dossier.findings.environmental.concerns && dossier.findings.environmental.concerns.length > 0 && (
                            <div>
                              <span className="font-medium">Concerns:</span>
                              <ul className="list-disc list-inside text-muted-foreground">
                                {dossier.findings.environmental.concerns.map((concern, i) => (
                                  <li key={i}>{concern}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                          {dossier.findings.environmental.clean && !dossier.findings.environmental.wetlands && (
                            <p className="text-muted-foreground">Nothing found at the property's pin: flood zone, wetlands and EPA sites nearby. This is not a site inspection.</p>
                          )}
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  )}

                  {dossier.findings.zoning && (
                    <AccordionItem value="zoning" data-testid="dossier-zoning-section">
                      <AccordionTrigger className="hover:no-underline">
                        <div className="flex items-center gap-2">
                          <Building className="w-4 h-4" aria-hidden="true" />
                          <span>Zoning</span>
                          <Badge variant="outline" className="text-xs">{dossier.findings.zoning.current}</Badge>
                        </div>
                      </AccordionTrigger>
                      <AccordionContent>
                        <div className="space-y-2 text-sm">
                          {dossier.findings.zoning.allowedUses && dossier.findings.zoning.allowedUses.length > 0 && (
                            <div>
                              <span className="font-medium">Allowed Uses:</span>
                              <div className="flex flex-wrap gap-1 mt-1">
                                {dossier.findings.zoning.allowedUses.map((use, i) => (
                                  <Badge key={i} variant="secondary" className="text-xs">{use}</Badge>
                                ))}
                              </div>
                            </div>
                          )}
                          {dossier.findings.zoning.restrictions && dossier.findings.zoning.restrictions.length > 0 && (
                            <div>
                              <span className="font-medium">Restrictions:</span>
                              <ul className="list-disc list-inside text-muted-foreground">
                                {dossier.findings.zoning.restrictions.map((restriction, i) => (
                                  <li key={i}>{restriction}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  )}

                  {dossier.findings.access && (
                    <AccordionItem value="access" data-testid="dossier-access-section">
                      <AccordionTrigger className="hover:no-underline">
                        <div className="flex items-center gap-2">
                          <Route className="w-4 h-4" aria-hidden="true" />
                          <span>Access</span>
                          <Badge variant={dossier.findings.access.unverified ? "outline" : dossier.findings.access.legal ? "default" : "destructive"} className="text-xs">
                            {dossier.findings.access.unverified ? "Not verified" : dossier.findings.access.legal ? "Legal access" : "Access issues"}
                          </Badge>
                        </div>
                      </AccordionTrigger>
                      <AccordionContent>
                        <div className="space-y-2 text-sm">
                          <p><span className="font-medium">Road Type:</span> {dossier.findings.access.type}</p>
                          {dossier.findings.access.roadMaintenance && (
                            <p><span className="font-medium">Maintenance:</span> {dossier.findings.access.roadMaintenance}</p>
                          )}
                          {dossier.findings.access.easements && dossier.findings.access.easements.length > 0 && (
                            <div>
                              <span className="font-medium">Easements:</span>
                              <ul className="list-disc list-inside text-muted-foreground">
                                {dossier.findings.access.easements.map((easement, i) => (
                                  <li key={i}>{easement}</li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  )}

                  {dossier.findings.comps && (
                    <AccordionItem value="comps" data-testid="dossier-comps-section">
                      <AccordionTrigger className="hover:no-underline">
                        <div className="flex items-center gap-2">
                          <TrendingUp className="w-4 h-4" aria-hidden="true" />
                          <span>Market comps</span>
                          {(dossier.findings.comps.unverified || dossier.findings.comps.trend) && (
                            <Badge variant="outline" className="text-xs">
                              {dossier.findings.comps.unverified ? "Not checked" : dossier.findings.comps.trend}
                            </Badge>
                          )}
                        </div>
                      </AccordionTrigger>
                      <AccordionContent>
                        <div className="space-y-2 text-sm">
                          {dossier.findings.comps.unverified && (
                            <p className="text-muted-foreground">No source of area sales answered. Look for comparable sales yourself before you make an offer.</p>
                          )}
                          {dossier.findings.comps.medianPrice !== undefined && (
                            <p><span className="font-medium">Median Price:</span> ${dossier.findings.comps.medianPrice.toLocaleString()}</p>
                          )}
                          {dossier.findings.comps.pricePerAcre !== undefined && (
                            <p><span className="font-medium">Price per Acre:</span> ${dossier.findings.comps.pricePerAcre.toLocaleString()}</p>
                          )}
                          {dossier.findings.comps.salesCount !== undefined && (
                            <p><span className="font-medium">Recent Sales:</span> {dossier.findings.comps.salesCount} comparable sales found</p>
                          )}
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  )}

                  {dossier.findings.owner && (
                    <AccordionItem value="owner" data-testid="dossier-owner-section">
                      <AccordionTrigger className="hover:no-underline">
                        <div className="flex items-center gap-2">
                          <Users className="w-4 h-4" aria-hidden="true" />
                          <span>Owner research</span>
                          <Badge variant="outline" className="text-xs">{dossier.findings.owner.type}</Badge>
                        </div>
                      </AccordionTrigger>
                      <AccordionContent>
                        <div className="space-y-2 text-sm">
                          <p><span className="font-medium">Owner:</span> {dossier.findings.owner.name ?? "Not on record"}</p>
                          <p><span className="font-medium">Type:</span> {dossier.findings.owner.type}</p>
                          {dossier.findings.owner.motivationSignals && dossier.findings.owner.motivationSignals.length > 0 && (
                            <div>
                              <span className="font-medium">Motivation Indicators:</span>
                              <div className="flex flex-wrap gap-1 mt-1">
                                {dossier.findings.owner.motivationSignals.map((signal, i) => (
                                  <Badge key={i} variant="secondary" className="text-xs">{signal}</Badge>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      </AccordionContent>
                    </AccordionItem>
                  )}
                </Accordion>

                {dossier.executiveSummary && (
                  <div className="mt-4 p-3 bg-muted rounded-md">
                    <span className="text-xs font-medium">Executive summary:</span>
                    <p className="text-sm text-muted-foreground mt-1">{dossier.executiveSummary}</p>
                  </div>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-muted-foreground">
                    {dossier.completedAt ? `Written ${formatDate(dossier.completedAt)}` : null}
                  </p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={handleGenerateDossier}
                    disabled={isRequestingDossier}
                    aria-busy={isRequestingDossier}
                    data-testid="button-rerun-dossier"
                  >
                    Write a new dossier
                  </Button>
                </div>
              </div>
            )}
          </CardContent>
        </Card>

        <Separator />

        <Accordion type="multiple" defaultValue={Object.keys(categoryLabels)} className="w-full">
          {Object.entries(categoryLabels).map(([categoryKey, categoryLabel]) => {
            const categoryItems = itemsByCategory[categoryKey] || [];
            const CategoryIcon = categoryIcons[categoryKey] || Leaf;
            const completedInCategory = checklistProgress(items, categoryKey).done;
            
            return (
              <AccordionItem key={categoryKey} value={categoryKey} data-testid={`accordion-${categoryKey}`}>
                <AccordionTrigger className="hover:no-underline">
                  <div className="flex items-center gap-2">
                    <CategoryIcon className="w-4 h-4" aria-hidden="true" />
                    <span>{categoryLabel}</span>
                    <Badge variant="secondary" className="text-xs">
                      {completedInCategory}/{categoryItems.length}
                    </Badge>
                  </div>
                </AccordionTrigger>
                <AccordionContent>
                  <div className="space-y-3 pt-2">
                    {categoryItems.map((item) => {
                      const read = readChecklistItem(item, items);
                      return (
                      <div
                        key={item.id}
                        className="border rounded-md p-3 space-y-2"
                        data-testid={`checklist-item-${item.id}`}
                      >
                        <div className="flex items-start gap-2">
                          <StatusButton status={read.status} itemId={item.id} itemName={item.name} />
                          <div className="flex-1 min-w-0">
                            <div className="flex items-center justify-between gap-2 flex-wrap">
                              <span className="font-medium flex items-center gap-2 flex-wrap">
                                {item.name}
                                {read.status === "not_verified" && (
                                  <Badge variant="outline" className="text-xs text-acr-warn" data-testid={`not-verified-${item.id}`}>
                                    Not verified
                                  </Badge>
                                )}
                              </span>
                              {/* Bare named-source label (present even before a
                                  lookup runs), so no classification is claimed. */}
                              {item.dataSource && (
                                <DataProvenanceChip source={item.dataSource} />
                              )}
                            </div>
                            {read.lookupNote && (
                              <p className="text-sm text-muted-foreground mt-1" data-testid={`lookup-note-${item.id}`}>{read.lookupNote}</p>
                            )}
                            {read.status === "not_verified" && (
                              <p className="text-xs text-muted-foreground mt-1">
                                Saved earlier as checked, but no source answered. If you checked it yourself, set the status.
                              </p>
                            )}
                            {annotations[item.id] && (
                              <AnnotationChip annotation={annotations[item.id]} />
                            )}
                          </div>
                          {(item.id === "env-flood" || item.id === "env-wetlands" || item.id === "env-soil" || item.id === "env-epa" || item.id === "tax-history") && (() => {
                            const isBusy =
                              (item.id === "env-flood" && isLookingUpFlood) ||
                              (item.id === "env-wetlands" && isLookingUpWetlands) ||
                              (item.id === "env-soil" && isLookingUpSoil) ||
                              (item.id === "env-epa" && isLookingUpEnvironmental) ||
                              (item.id === "tax-history" && isLookingUpTax);
                            return (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => {
                                  if (item.id === "env-flood") runLookups(["flood"]);
                                  else if (item.id === "env-wetlands") runLookups(["wetlands"]);
                                  else if (item.id === "env-soil") runLookups(["soil"]);
                                  else if (item.id === "env-epa") runLookups(["environmental"]);
                                  else runLookups(["tax"]);
                                }}
                                disabled={isBusy}
                                data-testid={`button-lookup-${item.id}`}
                                aria-label={isBusy ? `Looking up ${item.name}…` : `Run lookup for ${item.name}`}
                              >
                                {isBusy ? (
                                  <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" />
                                ) : (
                                  <Search className="w-3 h-3" aria-hidden="true" />
                                )}
                              </Button>
                            );
                          })()}
                        </div>
                        <div className="pl-9">
                          <Textarea
                            aria-label={`Notes for ${item.name}`}
                            placeholder="Add notes…"
                            className="min-h-[60px] text-sm"
                            value={editingNotes[item.id] ?? read.notes}
                            onChange={(e) => handleNotesChange(item.id, e.target.value)}
                            onBlur={() => handleNotesSave(item.id)}
                            data-testid={`textarea-notes-${item.id}`}
                          />
                        </div>
                      </div>
                      );
                    })}
                  </div>
                </AccordionContent>
              </AccordionItem>
            );
          })}
        </Accordion>
      </CardContent>
    </Card>
  );
}
