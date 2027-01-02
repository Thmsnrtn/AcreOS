/**
 * DealDetailContent — shared body for the deal-detail surface.
 *
 * Used by both:
 *   - <DealDetailDrawer /> (modal sheet on /deals)
 *   - /deals/:id route (full-page detail view)
 *
 * Extracted from client/src/pages/deals.tsx as part of P1-28 (URL routes
 * for deal-detail).
 */
import { RequiredDisclaimer } from "@/components/required-disclaimer";
import { WireVerificationDialog } from "@/components/wire-verification-dialog";
import React, { useState, useEffect } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Verbs } from "@/lib/labels";
import { WITHDRAWS_DOCUMENTS } from "@/lib/deal-endings";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Progress } from "@/components/ui/progress";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
  ResponsiveModalDescription,
} from "@/components/ui/responsive-modal";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { packageOutcome } from "@/components/documents/what-it-needs";
import { QueryErrorState } from "@/components/query-error-state";
import { ListSkeleton } from "@/components/list-skeleton";
import { Skeleton } from "@/components/ui/skeleton";
import { ActivityTimeline } from "@/components/activity-timeline";
import { DealNextAction } from "@/components/deals/DealNextAction";
import { DealTermsCard } from "@/components/deals/DealTermsCard";
import { ContractsToWithdraw } from "@/components/documents/changed-terms";
import { StageDetailsDialog, stageAsksForDetails, type StageDetails } from "@/components/deals/StageDetailsDialog";
import { AssignmentPanel } from "@/components/deals/AssignmentPanel";
import { DealPurchaseAgreementSection } from "@/components/deals/DealPurchaseAgreementSection";
import { SellerFollowUpsPanel } from "@/components/deals/SellerFollowUpsPanel";
import { CmaPanel } from "@/components/deals/CmaPanel";
import { AgencyDisclosurePanel } from "@/components/deals/AgencyDisclosurePanel";
import { DocumentsPanel } from "@/components/documents-panel";
import { CustomFieldValuesEditor } from "@/components/custom-fields";
import { DealJourney } from "@/components/ui/deal-journey";
import { FraudCheckPanel } from "@/components/deals/FraudCheckPanel";
import { DealCalculator, type AnalysisResults } from "@/components/deal-calculator";
import { useUpdateDeal, useSaveDealAnalysis } from "@/hooks/use-deals";
import { useDealChecklist, useChecklistTemplates, useApplyChecklistTemplate, useUpdateChecklistItem, useStageGate, useUpdateDealStage } from "@/hooks/use-checklists";
import { useToast } from "@/hooks/use-toast";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { format } from "date-fns";
import { usd } from "@/lib/format";
import { formatCalendarDate } from "@/lib/calendar-date";
import { refusalMessage } from "@/lib/error-utils";
import {
  Plus, MapPin, Calendar, FileText, Trash2, Loader2, Calculator, ClipboardCheck,
  Upload, AlertTriangle, CheckSquare, Square, Clock, Package, Play, Eye, FolderPlus,
  Sparkles, Flame, Snowflake, Minus, CheckCircle, X, Banknote, ArrowRight,
} from "lucide-react";
import { CarryNoteDialog } from "@/components/carry-note-dialog";
import { DataProvenanceChip } from "@/components/data-provenance-chip";
import type { Deal, Property, DealChecklistItem, DocumentPackage, Note } from "@shared/schema";

type DealWithProperty = Deal & { property?: Property };

const itemWord = (n: number) => (n === 1 ? "item" : "items");

const dealStages = [
  { value: 'negotiating', label: 'Negotiating', color: 'bg-muted' },
  { value: 'offer_sent', label: 'Offer Sent', color: 'bg-acr-brand-soft' },
  { value: 'countered', label: 'Countered', color: 'bg-acr-warn-soft' },
  { value: 'accepted', label: 'Accepted', color: 'bg-acr-pos-soft' },
  { value: 'in_escrow', label: 'In Escrow', color: 'bg-acr-warn-soft' },
  { value: 'closed', label: 'Closed', color: 'bg-acr-pos-soft' },
];

const statusColors: Record<string, string> = {
  negotiating: 'bg-muted text-muted-foreground',
  offer_sent: 'bg-acr-brand-soft text-acr-brand-soft-ink',
  countered: 'bg-acr-warn-soft text-acr-warn-soft-ink',
  accepted: 'bg-acr-pos-soft text-acr-pos-soft-ink',
  in_escrow: 'bg-acr-warn-soft text-acr-warn-soft-ink',
  closed: 'bg-acr-pos-soft text-acr-pos-soft-ink',
  cancelled: 'bg-acr-neg-soft text-acr-neg-soft-ink',
};

interface PricingRecommendation {
  suggestedOffer: number;
  confidence: number;
  pricePerAcre: number;
  priceRangeMin: number;
  priceRangeMax: number;
  comparables: any;
  marketCondition: 'hot' | 'neutral' | 'cold';
  reasoning: string;
  propertyAcres: number;
}

export function DealDetailContent({ deal, onDelete, headerActions }: { deal: DealWithProperty; onDelete?: () => void; headerActions?: React.ReactNode }) {
  const { mutate: updateDeal, isPending } = useUpdateDeal();
  const { mutate: saveAnalysis, isPending: isSavingAnalysis } = useSaveDealAnalysis();
  const { data: checklist, isLoading: isChecklistLoading, isLoadingError: checklistFailed, error: checklistError, refetch: refetchChecklist, isRefetching: isChecklistRetrying } = useDealChecklist(deal.id);
  const { data: templates, isLoadingError: templatesFailed, error: templatesError, refetch: refetchTemplates, isRefetching: isTemplatesRetrying } = useChecklistTemplates();
  const { mutate: applyTemplate, isPending: isApplyingTemplate } = useApplyChecklistTemplate(deal.id);
  const { mutate: updateChecklistItem, isPending: isUpdatingItem } = useUpdateChecklistItem(deal.id);
  const { data: stageGate } = useStageGate(deal.id);
  const { mutate: forceStage, isPending: isClosingWithOpenItems } = useUpdateDealStage(deal.id);
  const { toast } = useToast();
  
  const [pricingRecommendation, setPricingRecommendation] = useState<PricingRecommendation | null>(null);
  const [isPricingPopoverOpen, setIsPricingPopoverOpen] = useState(false);
  const [negotiationScript, setNegotiationScript] = useState<string | null>(null);
  const [isNegotiationOpen, setIsNegotiationOpen] = useState(false);
  const [pendingTemplateId, setPendingTemplateId] = useState<number | null>(null);
  const [pendingWireItemId, setPendingWireItemId] = useState<string | null>(null);
  // Entering escrow records "contract signed" only with evidence: a signed
  // document on the deal, or the operator's attestation that the agreement
  // was signed outside RangeMeridian (DEFECT-0232 — the server accepted the
  // attestation, and no screen could send it).
  const [escrowPending, setEscrowPending] = useState(false);
  const [cancelPending, setCancelPending] = useState(false);
  const [escrowAttested, setEscrowAttested] = useState(false);
  // Accepted and Closed ask for the agreed price (and closing date) first.
  const [detailsStage, setDetailsStage] = useState<"accepted" | "closed" | null>(null);
  // A close refused because closing items are open: the open items, critical
  // ones first, shown so the operator can close with them open instead of
  // ticking steps nobody did.
  const [openAtClose, setOpenAtClose] = useState<DealChecklistItem[]>([]);
  const [closePending, setClosePending] = useState(false);
  // Set by "Close with these open": the price is still asked for, then the close is forced.
  const [closeWithOpen, setCloseWithOpen] = useState(false);

  // allow-no-invalidation: generated script lands in component-local state (setNegotiationScript)
  const negotiationMutation = useMutation({
    mutationFn: async () => {
      // No invented price (DEFECT-0168): the script is about the offer on this
      // deal, so without one there is nothing to write. It used to send the
      // assessed value as the "asking price" and call every seller motivated.
      if (!deal.offerAmount) {
        throw new Error("Add an offer amount to this deal first");
      }
      const response = await apiRequest("POST", "/api/ai/negotiation/script", {
        offerAmount: deal.offerAmount,
      });
      if (!response.ok) throw new Error("Failed to generate negotiation script");
      return response.json() as Promise<{ script: string }>;
    },
    onSuccess: (data) => {
      setNegotiationScript(data.script);
      setIsNegotiationOpen(true);
    },
    onError: (error: any) => {
      toast({ title: "Couldn't generate negotiation script", description: `${error.message} — your deal data is unchanged.`, variant: "destructive" });
    },
  });
  
  // allow-no-invalidation: recommendation lands in the pricing popover's local state
  const pricingMutation = useMutation({
    mutationFn: async () => {
      if (!deal.propertyId) throw new Error("No property associated with this deal");
      const response = await apiRequest("POST", "/api/ai/pricing/optimize", {
        propertyId: deal.propertyId,
        sellerAskingPrice: deal.property?.assessedValue || null,
        dealType: deal.type,
      });
      if (!response.ok) {
        const errorData = await response.json().catch(() => ({}));
        throw new Error(errorData.message || "Failed to get pricing recommendation");
      }
      return response.json() as Promise<PricingRecommendation>;
    },
    onSuccess: (data) => {
      setPricingRecommendation(data);
      setIsPricingPopoverOpen(true);
    },
    onError: (error: any) => {
      toast({
        title: "Couldn't get pricing recommendation",
        description: `${error.message || "Try again later"} — your deal pricing is unchanged.`,
        variant: "destructive",
      });
    },
  });
  
  const handleApplyPricingSuggestion = () => {
    if (pricingRecommendation) {
      updateDeal({ 
        id: deal.id, 
        offerAmount: pricingRecommendation.suggestedOffer.toString() 
      }, {
        onSuccess: () => {
          toast({
            title: "Offer amount updated",
            description: `Set to ${usd(pricingRecommendation.suggestedOffer, { noCents: true })}`,
          });
          setIsPricingPopoverOpen(false);
        },
      });
    }
  };
  
  const getMarketConditionIcon = (condition: 'hot' | 'neutral' | 'cold') => {
    switch (condition) {
      case 'hot': return <Flame className="w-4 h-4 text-acr-warn" />;
      case 'cold': return <Snowflake className="w-4 h-4 text-acr-accent" />;
      default: return <Minus className="w-4 h-4 text-muted-foreground" />;
    }
  };
  
  const getMarketConditionLabel = (condition: 'hot' | 'neutral' | 'cold') => {
    switch (condition) {
      case 'hot': return "Hot Market";
      case 'cold': return "Cold Market";
      default: return "Neutral Market";
    }
  };

  const { data: dealPackages, isLoading: packagesLoading, isError: packagesError } = useQuery<DocumentPackage[]>({
    queryKey: ["/api/document-packages", "deal", deal.id],
    queryFn: async () => {
      // GET /api/deals/:id/packages (routes-doc-system.ts). This fetched
      // /api/document-packages/deal/:id, which no server route matches, so the
      // tab always showed "No document packages" behind an error toast.
      const response = await fetch(`/api/deals/${deal.id}/packages`, { credentials: 'include' });
      if (!response.ok) throw new Error(`Failed to load document packages (${response.status})`);
      return response.json();
    },
  });

  useEffect(() => {
    if (packagesError) {
      toast({
        title: "Couldn't load document packages",
        description: "Check your connection and reopen the Docs tab to retry.",
        variant: "destructive",
      });
    }
  }, [packagesError, toast]);

  // Close & Carry — reverse link: the note (if any) originated from this deal.
  const [isCarryOpen, setIsCarryOpen] = useState(false);
  const { data: carriedNote, isLoading: isCarriedNoteLoading, isLoadingError: carriedNoteFailed, error: carriedNoteError, refetch: refetchCarriedNote, isRefetching: isCarriedNoteRetrying } = useQuery<{ note: Note | null }>({
    queryKey: ["/api/notes/from-deal", deal.id],
  });
  const originatedNote = carriedNote?.note ?? null;
  // Only the owner and admins may read or set up the loan.
  const carryIsNotTheirs = carriedNoteError instanceof ApiError && carriedNoteError.status === 403;

  const generateAllMutation = useMutation({
    mutationFn: async ({ id }: { id: number }) => {
      const res = await apiRequest("POST", `/api/document-packages/${id}/generate-all`, {});
      return res.json() as Promise<{ package: DocumentPackage }>;
    },
    onSuccess: ({ package: pkg }) => {
      queryClient.invalidateQueries({ queryKey: ["/api/document-packages"] });
      queryClient.invalidateQueries({ queryKey: ["/api/documents/overview"] });
      const { made, of } = packageOutcome(pkg);
      toast(made === of
        ? { title: "Documents generated successfully" }
        : { title: `${made} of ${of} documents made`, description: "Open the package to see what the rest still need." });
    },
    onError: (error: any) => {
      toast({ title: "Couldn't generate documents", description: `${error.message} — the document package is unchanged.`, variant: "destructive" });
    },
  });

  // Ask the gate about THIS transition (DEFECT-0180 audit): the stage-less
  // gate blocks on every closing phase, so a deal could neither enter escrow
  // nor be cancelled from this page while closing items were open.
  const handleStatusChange = async (newStatus: string) => {
    try {
      const res = await fetch(`/api/deals/${deal.id}/stage-gate?to=${encodeURIComponent(newStatus)}`, { credentials: "include" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const gate = (await res.json()) as { canAdvance: boolean; incompleteItems: DealChecklistItem[] };
      if (!gate.canAdvance && gate.incompleteItems.length > 0) {
        if (newStatus === "closed") {
          setOpenAtClose([...gate.incompleteItems].sort((a, b) => Number(b.critical ?? false) - Number(a.critical ?? false)));
          setClosePending(true);
          return;
        }
        toast({
          title: "Couldn't advance stage",
          description: `Complete ${gate.incompleteItems.length} required checklist item(s) first.`,
          variant: "destructive",
        });
        return;
      }
    } catch (err) {
      toast({
        title: "Couldn't check the checklist",
        description: `${err instanceof Error ? err.message : String(err)} — the stage is unchanged.`,
        variant: "destructive",
      });
      return;
    }
    if (newStatus === "cancelled") {
      setCancelPending(true);
      return;
    }
    if (newStatus === "in_escrow") {
      setEscrowAttested(false);
      setEscrowPending(true);
      return;
    }
    if (stageAsksForDetails(newStatus)) {
      setCloseWithOpen(false);
      setDetailsStage(newStatus);
      return;
    }
    updateDeal({ id: deal.id, status: newStatus });
  };

  const confirmStageDetails = ([details]: StageDetails[]) => {
    if (!detailsStage) return;
    if (!closeWithOpen) {
      updateDeal({ ...details, id: deal.id, status: detailsStage }, { onSuccess: () => setDetailsStage(null) });
      return;
    }
    const n = openAtClose.length;
    forceStage(
      { stage: detailsStage, force: true, details },
      {
        onSuccess: () => {
          setDetailsStage(null);
          toast({
            title: "Deal closed",
            description: `${n} closing ${itemWord(n)} stayed open. The deal's timeline says so.`,
          });
        },
        onError: (err) => toast({ title: "Deal not closed", description: refusalMessage(err), variant: "destructive" }),
      },
    );
  };

  const confirmCloseWithOpenItems = () => {
    setClosePending(false);
    setCloseWithOpen(true);
    setDetailsStage("closed");
  };

  const confirmEscrow = () => {
    updateDeal({ id: deal.id, status: "in_escrow", ...(escrowAttested ? { contractSignedAttested: true } : {}) });
    setEscrowPending(false);
  };

  const handleSaveAnalysis = (results: AnalysisResults) => {
    saveAnalysis(
      { dealId: deal.id, analysisResults: results },
      {
        onSuccess: () => {
          toast({
            title: "Analysis saved",
            description: "ROI analysis has been saved to this deal.",
          });
        },
        onError: () => {
          toast({
            title: "Couldn't save analysis",
            description: "Your previous analysis is unchanged. Try again.",
            variant: "destructive",
          });
        },
      }
    );
  };

  return (
    <>
        <div className="sticky top-0 z-docked bg-surface-veil backdrop-blur-lg border-b border-border/50 p-4 md:p-6">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <Badge variant={deal.type === 'acquisition' ? 'default' : 'secondary'}>
                  {deal.type === 'acquisition' ? 'Acquisition' : 'Disposition'}
                </Badge>
                <Badge className={statusColors[deal.status] || statusColors.negotiating}>
                  {deal.status?.replace(/_/g, ' ')}
                </Badge>
              </div>
              <h2 id="deal-drawer-title" className="text-section-h2 font-semibold mt-2 line-clamp-2" data-testid="text-deal-title">
                {deal.property ? `${deal.property.county}, ${deal.property.state}` : `Deal #${deal.id}`}
              </h2>
              <div className="mt-3 max-w-md">
                <DealJourney status={deal.status as any} />
              </div>
            </div>
            {headerActions ? (
              <div className="flex items-center gap-1 flex-shrink-0">{headerActions}</div>
            ) : null}
          </div>
        </div>

        <div className="p-4 md:p-6">
          {/* W6.2c — the track IS the spine of a deal: Timeline is the first
              tab and the default, so opening a deal answers "what happened,
              what next" before showing form fields. */}
          <Tabs defaultValue="timeline" className="space-y-4 md:space-y-6">
            <TabsList className="grid w-full grid-cols-5 h-auto p-1">
              <TabsTrigger value="timeline" className="min-h-[44px] flex-col gap-1 md:flex-row md:gap-2 text-xs md:text-sm px-1 md:px-3" data-testid="tab-deal-timeline">
                <Clock className="w-4 h-4" aria-hidden="true" />
                <span className="sr-only sm:not-sr-only sm:inline">Timeline</span>
              </TabsTrigger>
              <TabsTrigger value="details" className="min-h-[44px] flex-col gap-1 md:flex-row md:gap-2 text-xs md:text-sm px-1 md:px-3" data-testid="tab-deal-details">
                <FileText className="w-4 h-4" aria-hidden="true" />
                <span className="sr-only sm:not-sr-only sm:inline">Details</span>
              </TabsTrigger>
              <TabsTrigger value="documents" className="min-h-[44px] flex-col gap-1 md:flex-row md:gap-2 text-xs md:text-sm px-1 md:px-3" data-testid="tab-deal-documents">
                <Package className="w-4 h-4" aria-hidden="true" />
                <span className="sr-only sm:not-sr-only sm:inline">Docs</span>
              </TabsTrigger>
              <TabsTrigger value="checklist" className="min-h-[44px] flex-col gap-1 md:flex-row md:gap-2 text-xs md:text-sm px-1 md:px-3" data-testid="tab-deal-checklist">
                <ClipboardCheck className="w-4 h-4" aria-hidden="true" />
                <span className="sr-only sm:not-sr-only sm:inline">Tasks</span>
              </TabsTrigger>
              <TabsTrigger value="analysis" className="min-h-[44px] flex-col gap-1 md:flex-row md:gap-2 text-xs md:text-sm px-1 md:px-3" data-testid="tab-deal-analysis">
                <Calculator className="w-4 h-4" aria-hidden="true" />
                <span className="sr-only sm:not-sr-only sm:inline">ROI</span>
              </TabsTrigger>
            </TabsList>

            <TabsContent value="details" className="space-y-6">
              <Card className="shadow-acr-1">
                <CardHeader className="pb-2">
                  <CardTitle className="text-base">Update status</CardTitle>
                </CardHeader>
                <CardContent>
                  <Select 
                    value={deal.status} 
                    onValueChange={handleStatusChange}
                    disabled={isPending}
                  >
                    <SelectTrigger data-testid="select-deal-status">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {dealStages.map(stage => (
                        <SelectItem key={stage.value} value={stage.value}>
                          {stage.label}
                        </SelectItem>
                      ))}
                      <SelectItem value="cancelled">Cancelled</SelectItem>
                    </SelectContent>
                  </Select>
                  {isPending && (
                    <p className="text-sm text-muted-foreground mt-2 flex items-center gap-2">
                      <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> Updating…
                    </p>
                  )}
                </CardContent>
              </Card>

              {/* Close & Carry — bridge the closed SALE into a serviced note. On a
                  purchase this account is the buyer and holds no loan; a note
                  already carried from one is still linked. */}
              {deal.status === 'closed' && (deal.type === 'disposition' || originatedNote) && (
                <Card className="shadow-acr-1 border-acr-pos/30">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base flex items-center gap-2">
                      <Banknote className="w-4 h-4 text-acr-pos" aria-hidden="true" /> Carry the note
                    </CardTitle>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {originatedNote ? (
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <p className="text-sm text-muted-foreground">
                          This deal originated a serviced note.
                        </p>
                        <Button asChild variant="outline" size="sm" className="min-h-[44px] gap-1.5">
                          <Link href="/finance" data-testid="link-originated-note">
                            View originated note <ArrowRight className="w-4 h-4" aria-hidden="true" />
                          </Link>
                        </Button>
                      </div>
                    ) : isCarriedNoteLoading ? (
                      <Skeleton className="h-11 w-full" />
                    ) : carryIsNotTheirs ? (
                      <p className="text-sm text-muted-foreground" data-testid="text-carry-owner-only">
                        The account owner or an admin sets up the buyer's loan.
                      </p>
                    ) : carriedNoteFailed ? (
                      <QueryErrorState
                        error={carriedNoteError}
                        onRetry={() => void refetchCarriedNote()}
                        isRetrying={isCarriedNoteRetrying}
                        title="Couldn't check for a loan on this deal"
                        description="It may already have one, so setting one up is off until this loads. Try again."
                        compact
                        testId="error-state-carried-note"
                      />
                    ) : (
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <p className="text-sm text-muted-foreground">
                          If you financed this sale yourself, set up the buyer's loan here. The price comes from the deal.
                        </p>
                        <Button
                          size="sm"
                          className="min-h-[44px] gap-1.5"
                          onClick={() => setIsCarryOpen(true)}
                          data-testid="button-carry-note"
                        >
                          <Banknote className="w-4 h-4" aria-hidden="true" /> Carry this note
                        </Button>
                      </div>
                    )}
                  </CardContent>
                </Card>
              )}

              <CarryNoteDialog deal={deal} buyerId={deal.property?.buyerId ?? null} open={isCarryOpen} onOpenChange={setIsCarryOpen} />

              <div className="grid grid-cols-2 gap-4">
                <Card className="shadow-acr-1">
                  <CardContent className="p-4">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm text-muted-foreground">Offer amount</p>
                      <Popover open={isPricingPopoverOpen} onOpenChange={setIsPricingPopoverOpen}>
                        <PopoverTrigger asChild>
                          <Button
                            size="sm"
                            variant="outline"
                            className="min-h-[44px] min-w-[44px]"
                            onClick={() => pricingMutation.mutate()}
                            disabled={pricingMutation.isPending || !deal.propertyId}
                            aria-label={pricingMutation.isPending ? "Generating AI pricing recommendation" : "Get AI pricing recommendation"}
                            data-testid="button-ai-pricing"
                          >
                            {pricingMutation.isPending ? (
                              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                            ) : (
                              <Sparkles className="w-4 h-4" aria-hidden="true" />
                            )}
                          </Button>
                        </PopoverTrigger>
                        <PopoverContent className="w-80 p-0" align="end">
                          {pricingRecommendation && (
                            <div className="bg-card rounded-card overflow-hidden">
                              <div className="bg-gradient-to-r from-primary/10 to-primary/5 p-4 border-b">
                                <div className="flex items-center gap-2">
                                  <Sparkles className="w-5 h-5 text-primary" aria-hidden="true" />
                                  <h3 className="font-semibold">AI price recommendation</h3>
                                </div>
                              </div>
                              <div className="p-4 space-y-4">
                                <RequiredDisclaimer type="ai" />
                                <div className="text-center">
                                  <p className="text-sm text-muted-foreground mb-1">Suggested offer</p>
                                  <p className="text-3xl font-bold tabular-nums text-primary" data-testid="text-suggested-offer">
                                    {usd(pricingRecommendation.suggestedOffer, { noCents: true })}
                                  </p>
                                  <p className="text-xs text-muted-foreground mt-1 tabular-nums">
                                    Range: {usd(pricingRecommendation.priceRangeMin, { noCents: true })} &ndash; {usd(pricingRecommendation.priceRangeMax, { noCents: true })}
                                  </p>
                                </div>
                                
                                <div className="flex items-center justify-center gap-3">
                                  <DataProvenanceChip
                                    source="AI pricing model"
                                    confidence={pricingRecommendation.confidence}
                                    classification="modeled"
                                  />
                                  <div className="flex items-center gap-1.5">
                                    {getMarketConditionIcon(pricingRecommendation.marketCondition)}
                                    <span className="text-xs text-muted-foreground">
                                      {getMarketConditionLabel(pricingRecommendation.marketCondition)}
                                    </span>
                                  </div>
                                </div>
                                
                                <div className="bg-muted/50 rounded-card p-3 space-y-2">
                                  <div className="flex justify-between text-sm">
                                    <span className="text-muted-foreground">Price per Acre</span>
                                    <span className="font-mono font-medium">${pricingRecommendation.pricePerAcre.toLocaleString(undefined, { maximumFractionDigits: 0 })}</span>
                                  </div>
                                  <div className="flex justify-between text-sm">
                                    <span className="text-muted-foreground">Property Size</span>
                                    <span className="font-medium">{pricingRecommendation.propertyAcres} acres</span>
                                  </div>
                                  {pricingRecommendation.comparables?.count > 0 && (
                                    <div className="flex justify-between text-sm">
                                      <span className="text-muted-foreground">Comparables Used</span>
                                      <span className="font-medium">{pricingRecommendation.comparables.count} properties</span>
                                    </div>
                                  )}
                                </div>
                                
                                {pricingRecommendation.reasoning && (
                                  <p className="text-xs text-muted-foreground italic">
                                    {pricingRecommendation.reasoning}
                                  </p>
                                )}
                                
                                <Button
                                  className="w-full min-h-[44px]"
                                  onClick={handleApplyPricingSuggestion}
                                  disabled={isPending}
                                  data-testid="button-apply-suggestion"
                                >
                                  {isPending ? (
                                    <>
                                      <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                                      Applying…
                                    </>
                                  ) : (
                                    <>
                                      <CheckCircle className="w-4 h-4 mr-2" aria-hidden="true" />
                                      Apply suggestion
                                    </>
                                  )}
                                </Button>
                              </div>
                            </div>
                          )}
                        </PopoverContent>
                      </Popover>

                      <Button
                        variant="outline"
                        size="sm"
                        className="gap-1.5 min-h-[44px] min-w-[44px] text-primary border-primary/20 hover:bg-primary/5 dark:border-primary/30 dark:hover:bg-primary/10"
                        onClick={() => negotiationMutation.mutate()}
                        disabled={negotiationMutation.isPending}
                        aria-label={negotiationMutation.isPending ? "Generating negotiation script" : "Generate AI negotiation script"}
                      >
                        {negotiationMutation.isPending ? (
                          <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />
                        ) : (
                          <Sparkles className="w-4 h-4" aria-hidden="true" />
                        )}
                        <span className="sr-only sm:not-sr-only sm:inline">Negotiate</span>
                      </Button>
                    </div>

                    {/* Negotiation script dialog */}
                    <ResponsiveModal open={isNegotiationOpen} onOpenChange={setIsNegotiationOpen}>
                      <ResponsiveModalContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
                        <ResponsiveModalHeader>
                          <ResponsiveModalTitle className="flex items-center gap-2">
                            <Sparkles className="w-5 h-5 text-primary" aria-hidden="true" />
                            Negotiation coaching
                          </ResponsiveModalTitle>
                          <ResponsiveModalDescription>A script for talking through your offer on this deal.</ResponsiveModalDescription>
                        </ResponsiveModalHeader>
                        {negotiationScript && (
                          <div className="space-y-4">
                            <RequiredDisclaimer type="ai" />
                            <div className="bg-primary/5 dark:bg-primary/10 rounded-card p-4 border border-primary/20">
                              <pre className="text-sm whitespace-pre-wrap font-sans leading-relaxed">{negotiationScript}</pre>
                            </div>
                            <p className="text-sm text-muted-foreground" data-testid="negotiation-patience">
                              If the seller is in a hard spot, be patient and give them time to get advice from a lawyer or
                              someone they trust.
                            </p>
                            <Button
                              variant="outline"
                              size="sm"
                              className="gap-2 min-h-[44px]"
                              onClick={() => { navigator.clipboard.writeText(negotiationScript); toast({ title: "Script copied to clipboard" }); }}
                            >
                              Copy script
                            </Button>
                          </div>
                        )}
                      </ResponsiveModalContent>
                    </ResponsiveModal>
                    <p className="acr-metric-value tabular-nums mt-1">
                      {deal.offerAmount != null && deal.offerAmount !== ''
                        ? usd(deal.offerAmount, { noCents: true })
                        : <span className="text-muted-foreground">—</span>}
                    </p>
                  </CardContent>
                </Card>
                <Card className="shadow-acr-1">
                  <CardContent className="p-4">
                    <p className="text-sm text-muted-foreground">Agreed price</p>
                    <p className="acr-metric-value tabular-nums text-acr-pos mt-1">
                      {deal.acceptedAmount != null && deal.acceptedAmount !== ''
                        ? usd(deal.acceptedAmount, { noCents: true })
                        : <span className="text-muted-foreground">—</span>}
                    </p>
                  </CardContent>
                </Card>
              </div>

              {deal.property && (
                <Card className="shadow-acr-1">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base flex items-center gap-2">
                      <MapPin className="w-4 h-4" aria-hidden="true" /> Property details
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <div className="grid grid-cols-2 gap-4 text-sm">
                      <div>
                        <p className="text-muted-foreground">Location</p>
                        <p className="font-medium">{deal.property.county}, {deal.property.state}</p>
                      </div>
                      <div>
                        <p className="text-muted-foreground">APN</p>
                        <p className="font-mono">{deal.property.apn}</p>
                      </div>
                      <div>
                        <p className="text-muted-foreground">Size</p>
                        <p className="font-medium">{deal.property.sizeAcres} acres</p>
                      </div>
                      <div>
                        <p className="text-muted-foreground">Assessed value</p>
                        <p className="tabular-nums">{usd(deal.property.assessedValue, { noCents: true })}</p>
                      </div>
                    </div>
                  </CardContent>
                </Card>
              )}

              <Card className="shadow-acr-1">
                <CardHeader className="pb-2">
                  <CardTitle className="text-base flex items-center gap-2">
                    <Calendar className="w-4 h-4" aria-hidden="true" /> Timeline
                  </CardTitle>
                </CardHeader>
                <CardContent>
                  <div className="space-y-3 text-sm">
                    {deal.offerDate && (
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Offer date</span>
                        <span>{formatCalendarDate(deal.offerDate)}</span>
                      </div>
                    )}
                    {deal.closingDate && (
                      <div className="flex justify-between">
                        <span className="text-muted-foreground">Closing date</span>
                        <span>{formatCalendarDate(deal.closingDate)}</span>
                      </div>
                    )}
                    <div className="flex justify-between">
                      <span className="text-muted-foreground">Created</span>
                      <span>{deal.createdAt ? format(new Date(deal.createdAt), 'MMM d, yyyy') : 'N/A'}</span>
                    </div>
                  </div>
                </CardContent>
              </Card>

              <DealTermsCard deal={deal} />
              <ContractsToWithdraw about={{ dealId: deal.id }} />

              {deal.notes && (
                <Card className="shadow-acr-1">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-base flex items-center gap-2">
                      <FileText className="w-4 h-4" aria-hidden="true" /> Notes
                    </CardTitle>
                  </CardHeader>
                  <CardContent>
                    <p className="text-sm whitespace-pre-wrap">{deal.notes}</p>
                  </CardContent>
                </Card>
              )}

              {/* Agency disclosure record (agent_investor only) — self-gates. */}
              <AgencyDisclosurePanel dealId={deal.id} />

              <Card className="shadow-acr-1">
                <CardContent className="pt-6">
                  <CustomFieldValuesEditor entityType="deal" entityId={deal.id} />
                </CardContent>
              </Card>

            </TabsContent>

            <TabsContent value="documents" className="space-y-4 md:space-y-6">
              {/* The deal's purchase agreement: the same review → draft →
                  send chain as the Contracts tab of /offers, opened from the
                  deal itself. The server decides eligibility and names gaps. */}
              <DealPurchaseAgreementSection
                dealId={deal.id}
                dealLabel={`Deal #${deal.id} · ${deal.property?.address ?? `Property #${deal.propertyId}`}`}
              />
              {/* W6.1 — the wholesaler's assignment-of-contract flow. Renders
                  only for wholesaler orgs (or when assignment records already
                  exist on this deal) — the panel self-gates. */}
              <AssignmentPanel dealId={deal.id} propertyId={deal.propertyId} dealStatus={deal.status} propertyStatus={deal.property?.status} />

              {/* Slice 5 (docs/docstore-design-2026-11.md §9) — the customer's
                  OWN PDFs on this deal (PSA, title commitment, deed). Sits
                  above the generated packages because `uploaded_documents` is
                  the mirror of `generated_documents`: what the customer
                  brought, versus what RangeMeridian produced. */}
              <DocumentsPanel objectType="deal" objectId={deal.id} />

              {/* Wholesale §6.2 — seller follow-up drafts built from the org's
                  own follow-up templates. Prepared, never sent: copy is the
                  only way text leaves it. Renders only for wholesaler orgs (or
                  when drafts already exist on this deal) — the panel self-gates. */}
              <SellerFollowUpsPanel dealId={deal.id} />
              <div className="flex items-center justify-between gap-3">
                <h3 className="font-medium text-sm md:text-base">Document packages</h3>
                <Button asChild size="sm" className="min-h-[44px]" data-testid="button-create-package-from-deal">
                  <Link href={`/documents?action=create-package&dealId=${deal.id}`} aria-label="Create package">
                    <FolderPlus className="w-4 h-4 mr-2" aria-hidden="true" />
                    <span className="sr-only sm:not-sr-only sm:inline">Create package</span>
                    <span className="sm:hidden">New</span>
                  </Link>
                </Button>
              </div>

              {packagesLoading ? (
                <ListSkeleton count={2} variant="compact" />
              ) : !dealPackages || dealPackages.length === 0 ? (
                <Card className="shadow-acr-1">
                  <CardContent className="p-6 text-center space-y-4">
                    <Package className="w-12 h-12 mx-auto text-muted-foreground" aria-hidden="true" />
                    <div>
                      <h3 className="font-medium">No document packages</h3>
                      <p className="text-sm text-muted-foreground">Create a package to bundle documents for this deal.</p>
                    </div>
                    <Button asChild variant="outline" className="min-h-[44px]" data-testid="button-create-first-package">
                      <Link href={`/documents?action=create-package&dealId=${deal.id}`}>
                        <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                        Create package
                      </Link>
                    </Button>
                  </CardContent>
                </Card>
              ) : (
                <div className="space-y-3">
                  {dealPackages.map(pkg => {
                    const docsCount = (pkg.documents as any[] || []).length;
                    const generatedCount = (pkg.documents as any[] || []).filter((d: any) => d.documentId).length;
                    const pkgStatusColors: Record<string, string> = {
                      draft: "bg-muted text-muted-foreground",
                      complete: "bg-acr-brand-soft text-acr-brand-soft-ink",
                      sent: "bg-acr-warn-soft text-acr-warn-soft-ink",
                      signed: "bg-acr-pos-soft text-acr-pos-soft-ink",
                    };

                    return (
                      <Card key={pkg.id} className="shadow-acr-1" data-testid={`card-deal-package-${pkg.id}`}>
                        <CardContent className="p-3 md:p-4">
                          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                            <div className="flex items-center gap-3 flex-1 min-w-0">
                              <div className="p-2 rounded-card bg-muted flex-shrink-0">
                                <Package className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                              </div>
                              <div className="flex-1 min-w-0">
                                <h4 className="font-medium truncate text-sm md:text-base" data-testid={`text-deal-package-name-${pkg.id}`}>
                                  {pkg.name}
                                </h4>
                                <div className="flex items-center gap-2 mt-1 flex-wrap">
                                  <Badge variant="outline" className={`text-xs ${pkgStatusColors[pkg.status] || ""}`}>
                                    {pkg.status}
                                  </Badge>
                                  <span className="text-xs text-muted-foreground">
                                    {generatedCount}/{docsCount} generated
                                  </span>
                                </div>
                              </div>
                            </div>
                            <div className="flex items-center gap-2 ml-9 sm:ml-0">
                              <Button asChild variant="outline" size="sm" className="min-h-[44px] min-w-[44px]" data-testid={`button-view-deal-package-${pkg.id}`}>
                                <Link href={`/documents?packageId=${pkg.id}`} aria-label={`View package ${pkg.name}`}>
                                  <Eye className="w-4 h-4 sm:mr-1" aria-hidden="true" />
                                  <span className="sr-only sm:not-sr-only sm:inline">View</span>
                                </Link>
                              </Button>
                              {generatedCount < docsCount && (
                                <Button
                                  size="sm"
                                  className="min-h-[44px] min-w-[44px]"
                                  onClick={() => generateAllMutation.mutate({ id: pkg.id })}
                                  disabled={generateAllMutation.isPending}
                                  aria-label={generateAllMutation.isPending ? `Generating ${pkg.name}` : `Generate ${pkg.name}`}
                                  data-testid={`button-generate-deal-package-${pkg.id}`}
                                >
                                  {generateAllMutation.isPending ? (
                                    <Loader2 className="w-4 h-4 sm:mr-1 animate-spin" aria-hidden="true" />
                                  ) : (
                                    <Play className="w-4 h-4 sm:mr-1" aria-hidden="true" />
                                  )}
                                  <span className="sr-only sm:not-sr-only sm:inline">Generate</span>
                                </Button>
                              )}
                            </div>
                          </div>
                        </CardContent>
                      </Card>
                    );
                  })}
                </div>
              )}
            </TabsContent>

            <TabsContent value="timeline" className="space-y-4">
              {/* W6.2 — the single track: /track unions events across the
                  deal, its property, and the seller lead PLUS the real
                  source tables (offers, inbound comms, campaign responses,
                  mail pieces — W6.2b), so this timeline reads
                  lead → mail → response → offer → contract → close
                  instead of only the deal's own slice. The coach banner
                  (W6.2c) answers "so what do I do next?" at the top. */}
              <DealNextAction dealId={deal.id} />
              <ActivityTimeline
                entityType="deal"
                entityId={deal.id}
                endpointOverride={`/api/deals/${deal.id}/track`}
              />
            </TabsContent>

            <TabsContent value="checklist" className="space-y-6">
              {/* W5a — fraud-check signals before an offer or closing. */}
              <FraudCheckPanel dealId={deal.id} />
              {stageGate && !stageGate.canAdvance && (
                <Card role="status" className="border-acr-warn/50 bg-acr-warn/10">
                  <CardContent className="p-4 flex items-center gap-3">
                    <AlertTriangle className="w-5 h-5 text-acr-warn" aria-hidden="true" />
                    <div>
                      <p className="font-medium text-acr-warn dark:text-acr-warn" data-testid="text-stage-gate-warning">
                        {deal.status === "closed" ? "Closed with items open" : "Stage advancement blocked"}
                      </p>
                      <p className="text-sm text-muted-foreground">
                        {deal.status === "closed"
                          ? `${stageGate.incompleteItems.length} required ${itemWord(stageGate.incompleteItems.length)} still open on this deal.`
                          : `Complete ${stageGate.incompleteItems.length} required ${itemWord(stageGate.incompleteItems.length)} before advancing to the next stage.`}
                      </p>
                    </div>
                  </CardContent>
                </Card>
              )}

              {isChecklistLoading ? (
                <ListSkeleton count={4} variant="compact" />
              ) : checklistFailed ? (
                <QueryErrorState
                  error={checklistError}
                  onRetry={() => void refetchChecklist()}
                  isRetrying={isChecklistRetrying}
                  title="Couldn't load this deal's checklist"
                  description="It may already have one. Nothing on it has changed. Try again."
                  compact
                  testId="error-state-deal-checklist"
                />
              ) : !checklist ? (
                <Card className="shadow-acr-1">
                  <CardContent className="p-6 text-center space-y-4">
                    <ClipboardCheck className="w-12 h-12 mx-auto text-muted-foreground" aria-hidden="true" />
                    <div>
                      <h3 className="font-medium">No checklist applied</h3>
                      <p className="text-sm text-muted-foreground">Select a template to start tracking due diligence items.</p>
                    </div>
                    {templatesFailed && (
                      <QueryErrorState
                        error={templatesError}
                        onRetry={() => void refetchTemplates()}
                        isRetrying={isTemplatesRetrying}
                        title="Couldn't load the checklist templates"
                        compact
                        testId="error-state-checklist-templates"
                      />
                    )}
                    <Select
                      onValueChange={(templateId) => applyTemplate(Number(templateId))}
                      disabled={isApplyingTemplate}
                    >
                      <SelectTrigger className="max-w-xs mx-auto min-h-[44px]" data-testid="select-checklist-template" aria-label="Select a checklist template">
                        <SelectValue placeholder="Select a template…" />
                      </SelectTrigger>
                      <SelectContent>
                        {templates?.map((t) => (
                          <SelectItem key={t.id} value={String(t.id)}>
                            {t.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {isApplyingTemplate && (
                      <p className="text-sm text-muted-foreground flex items-center justify-center gap-2">
                        <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> Applying template…
                      </p>
                    )}
                  </CardContent>
                </Card>
              ) : (
                <>
                  <Card className="shadow-acr-1">
                    <CardHeader className="pb-2">
                      <CardTitle className="text-base flex items-center justify-between gap-2">
                        <span className="flex items-center gap-2">
                          <ClipboardCheck className="w-4 h-4" aria-hidden="true" /> Progress
                        </span>
                        <Badge variant="secondary" data-testid="badge-checklist-progress">
                          {checklist.completionStatus.completed} / {checklist.completionStatus.total}
                        </Badge>
                      </CardTitle>
                    </CardHeader>
                    <CardContent>
                      <Progress
                        value={checklist.completionStatus.percentage}
                        className="h-2"
                        aria-label={`Checklist ${checklist.completionStatus.percentage}% complete`}
                        data-testid="progress-checklist"
                      />
                      <p className="text-sm text-muted-foreground mt-2">
                        {checklist.completionStatus.percentage}% complete
                      </p>
                    </CardContent>
                  </Card>

                  <div className="space-y-2">
                    {checklist.items.map((item: DealChecklistItem) => (
                      <Card 
                        key={item.id} 
                        className={`shadow-acr-1 transition-colors ${item.checkedAt ? 'bg-acr-pos/5' : ''}`}
                        data-testid={`checklist-item-${item.id}`}
                      >
                        <CardContent className="p-3 md:p-4">
                          <div className="flex items-start gap-3">
                            <button
                              type="button"
                              role="checkbox"
                              aria-checked={!!item.checkedAt}
                              aria-label={`${item.checkedAt ? 'Mark incomplete' : 'Mark complete'}: ${item.title}`}
                              onClick={() =>
                                // The wire-fraud step is ticked with its evidence, not on a click (DEFECT-0176).
                                item.category === "fraud_gate" && !item.checkedAt
                                  ? setPendingWireItemId(item.id)
                                  : updateChecklistItem({ itemId: item.id, checked: !item.checkedAt })
                              }
                              disabled={isUpdatingItem}
                              className="shrink-0 inline-flex items-center justify-center min-h-[44px] min-w-[44px] -m-2 touch-manipulation rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              data-testid={`checkbox-item-${item.id}`}
                            >
                              {item.checkedAt ? (
                                <CheckSquare className="w-6 h-6 text-acr-pos" aria-hidden="true" />
                              ) : (
                                <Square className="w-6 h-6 text-muted-foreground" aria-hidden="true" />
                              )}
                            </button>
                            <div className="flex-1 min-w-0 pt-0.5">
                              <div className="flex items-center gap-2 flex-wrap">
                                <span className={`font-medium text-sm md:text-base ${item.checkedAt ? 'line-through text-muted-foreground' : ''}`}>
                                  {item.title}
                                </span>
                                {item.required && (
                                  <Badge variant="outline" className="text-xs">Required</Badge>
                                )}
                                {item.documentRequired && (
                                  <Badge variant="outline" className="text-xs hidden sm:inline-flex">Doc Required</Badge>
                                )}
                              </div>
                              {item.description && (
                                <p className="text-xs md:text-sm text-muted-foreground mt-1">{item.description}</p>
                              )}
                              {item.checkedAt && item.checkedBy && (
                                <p className="text-xs text-muted-foreground mt-2">
                                  Completed {format(new Date(item.checkedAt), 'MMM d, yyyy')}
                                </p>
                              )}
                            </div>
                            {item.documentRequired && (
                              <Button
                                size="icon"
                                variant="ghost"
                                disabled={isUpdatingItem}
                                onClick={() => {
                                  // Upload UI lives on the Docs tab — route there
                                  // rather than leaving this button as a no-op.
                                  toast({
                                    title: "Upload from the Docs tab",
                                    description: `Open the Docs tab on this deal to attach a file for "${item.title}".`,
                                  });
                                }}
                                className="min-h-[44px] min-w-[44px] flex-shrink-0"
                                aria-label={`Upload document for ${item.title}`}
                                data-testid={`button-upload-doc-${item.id}`}
                              >
                                <Upload className="w-4 h-4" aria-hidden="true" />
                              </Button>
                            )}
                          </div>
                        </CardContent>
                      </Card>
                    ))}
                  </div>

                  <div className="pt-4 border-t">
                    <Select
                      onValueChange={(templateId) => setPendingTemplateId(Number(templateId))}
                      disabled={isApplyingTemplate}
                    >
                      <SelectTrigger className="max-w-xs min-h-[44px]" data-testid="select-change-template" aria-label="Change checklist template">
                        <SelectValue placeholder="Change template…" />
                      </SelectTrigger>
                      <SelectContent>
                        {templates?.map((t) => (
                          <SelectItem key={t.id} value={String(t.id)}>
                            {t.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <ConfirmDialog
                    open={pendingTemplateId !== null}
                    onOpenChange={(open) => { if (!open) setPendingTemplateId(null); }}
                    title="Apply this template?"
                    description="Adds the selected template's items to this deal's checklist. Completed items and closing steps are kept; unfinished items from the previous template are replaced."
                    confirmLabel="Apply template"
                    cancelLabel="Cancel"
                    isLoading={isApplyingTemplate}
                    variant="destructive"
                    onConfirm={() => {
                      if (pendingTemplateId !== null) {
                        applyTemplate(pendingTemplateId);
                        setPendingTemplateId(null);
                      }
                    }}
                  />
                  <WireVerificationDialog
                    key={pendingWireItemId ?? "closed"}
                    open={pendingWireItemId !== null}
                    onOpenChange={(open) => { if (!open) setPendingWireItemId(null); }}
                    isSubmitting={isUpdatingItem}
                    onConfirm={(verification) => {
                      if (pendingWireItemId === null) return;
                      updateChecklistItem(
                        { itemId: pendingWireItemId, checked: true, verification },
                        {
                          onSuccess: () => setPendingWireItemId(null),
                          onError: (err) =>
                            toast({ title: "Not recorded", description: err instanceof Error ? err.message : String(err), variant: "destructive" }),
                        },
                      );
                    }}
                  />
                </>
              )}
            </TabsContent>

            <TabsContent value="analysis" className="space-y-4 md:space-y-6">
              {/* CMA (agent_investor only) — self-gates, so it renders for
                  licensed-agent orgs and is invisible to every other persona.
                  Sits above the ROI calculator because the CMA's comps + AVM
                  are the market context the offer math reasons from. */}
              <CmaPanel dealId={deal.id} />
              <DealCalculator
                deal={deal}
                property={deal.property}
                onSave={handleSaveAnalysis}
                isSaving={isSavingAnalysis}
                showSaveButton={true}
              />
            </TabsContent>
          </Tabs>
        </div>
        {/* Outside the tabs: the status select lives on Details, and an
            inactive tab's content is unmounted — inside Checklist this
            dialog never opened where the move was made (audit of the H6
            change). */}
          {detailsStage && (
            <StageDetailsDialog
              deals={[{ ...deal, label: `Deal #${deal.id}` }]}
              stage={detailsStage}
              stageLabel={dealStages.find((s) => s.value === detailsStage)?.label ?? detailsStage}
              isPending={isPending || isClosingWithOpenItems}
              onConfirm={confirmStageDetails}
              onClose={() => setDetailsStage(null)}
            />
          )}
          <ConfirmDialog
            open={closePending}
            onOpenChange={setClosePending}
            title={`${openAtClose.length} required closing ${itemWord(openAtClose.length)} still open`}
            description="You can close the deal anyway. These items will stay open on it, and its timeline will say you closed it with them open."
            confirmLabel="Close with these open"
            cancelLabel="Go back"
            variant="default"
            onConfirm={confirmCloseWithOpenItems}
          >
            <ul
              className="max-h-[40vh] space-y-2 overflow-y-auto rounded-card border p-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              aria-label="Open closing items"
              tabIndex={0}
              data-testid="list-open-closing-items"
            >
              {openAtClose.map((item) => (
                <li key={item.id} className="flex items-start justify-between gap-2">
                  <span>{item.title}</span>
                  {item.critical && <Badge variant="destructive">Critical</Badge>}
                </li>
              ))}
            </ul>
          </ConfirmDialog>
          <ConfirmDialog
            open={cancelPending}
            onOpenChange={setCancelPending}
            title="Cancel this deal?"
            description={`${WITHDRAWS_DOCUMENTS} A cancelled deal can't be moved back to another stage.`}
            confirmLabel="Cancel the deal"
            cancelLabel="Keep the deal"
            isLoading={isPending}
            onConfirm={() => updateDeal({ id: deal.id, status: "cancelled" })}
          />
          <Dialog open={escrowPending} onOpenChange={setEscrowPending}>
            <DialogContent>
              <DialogHeader>
                <DialogTitle>Move to escrow</DialogTitle>
                <DialogDescription>
                  A signed document on this deal is recorded as the signed contract. If the purchase agreement was signed outside RangeMeridian, you can say so here — it is recorded as your attestation, not as a signature.
                </DialogDescription>
              </DialogHeader>
              <div className="flex items-start gap-2 py-2">
                <Checkbox
                  id="escrow-attest"
                  checked={escrowAttested}
                  onCheckedChange={(v) => setEscrowAttested(v === true)}
                  data-testid="checkbox-contract-attested"
                />
                <Label htmlFor="escrow-attest" className="text-sm leading-snug">
                  The purchase agreement is signed (outside RangeMeridian).
                </Label>
              </div>
              <DialogFooter>
                <Button type="button" variant="outline" onClick={() => setEscrowPending(false)}>
                  {Verbs.CANCEL}
                </Button>
                <Button type="button" onClick={confirmEscrow} disabled={isPending} data-testid="button-confirm-escrow">
                  Move to escrow
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
    </>
  );
}
