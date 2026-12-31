import { useState, useMemo, useId } from "react";
import { useLeadsPaginated } from "@/hooks/use-leads";
import { usePropertiesByIds, usePropertiesBySellerIds } from "@/hooks/use-properties";
import { PageShell } from "@/components/page-shell";
import { RequiredDisclaimer } from "@/components/required-disclaimer";
import { ListSkeleton } from "@/components/list-skeleton";
import { useQuery, useMutation, useQueries } from "@tanstack/react-query";
import { queryClient, apiRequest, fetchJsonArray } from "@/lib/queryClient";
import { useOptimisticUpdate } from "@/lib/optimistic-mutation";
import { useMailLane, type MailLaneSummary } from "@/hooks/use-outreach-mail";
import { offerLetterQueueRefusal } from "@shared/outreach/offerLetterQueue";
import { useToast } from "@/hooks/use-toast";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { usd } from "@/lib/format";
import { formatCalendarDate } from "@/lib/calendar-date";
import "./today.css";
import { OfferPreflightChecklist } from "@/components/offer-preflight-checklist";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { QueryErrorState } from "@/components/query-error-state";
import { Skeleton } from "@/components/ui/skeleton";
import { staggerContainer, staggerItem } from "@/lib/animations";
import { motion } from "@/lib/motion-features";
import type { OfferLetter, OfferTemplate, Lead, Property, Deal } from "@shared/schema";

import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider } from "@/components/ui/slider";
import { Checkbox } from "@/components/ui/checkbox";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogTrigger } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { EmptyState } from "@/components/empty-state";
import { ContractReviewDialog } from "@/components/deals/ContractReviewDialog";
import {
  Calculator, Mail, Send, FileText, Plus, Trash2, Edit,
  Loader2, Filter, ClipboardCheck,
  FileSignature, ScrollText
} from "lucide-react";
import { format } from "date-fns";
import { Verbs } from "@/lib/labels";

// Status → semantic --acr-* tone (Tier 1 pattern). Re-skins across all
// five themes; replaces raw blue/indigo/purple/amber/emerald/red hardcodes.
const offerStatuses = [
  { value: "draft", label: "Draft", color: "bg-acr-surface-2 text-acr-ink-3 border-transparent" },
  { value: "queued", label: "Queued", color: "bg-acr-brand-soft text-acr-brand-soft-ink border-transparent" },
  { value: "sent", label: "Sent", color: "bg-acr-brand-soft text-acr-brand-soft-ink border-transparent" },
  { value: "delivered", label: "Delivered", color: "bg-acr-accent/10 text-acr-accent border-transparent" },
  { value: "responded", label: "Responded", color: "bg-acr-warn-soft text-acr-warn-soft-ink border-transparent" },
  { value: "accepted", label: "Accepted", color: "bg-acr-pos-soft text-acr-pos-soft-ink border-transparent" },
  { value: "rejected", label: "Rejected", color: "bg-acr-neg-soft text-acr-neg-soft-ink border-transparent" },
  { value: "expired", label: "Expired", color: "bg-acr-surface-2 text-acr-ink-3 border-transparent" },
];

const getStatusBadge = (status: string) => {
  const statusConfig = offerStatuses.find(s => s.value === status) || offerStatuses[0];
  return <Badge className={`${statusConfig.color} no-default-hover-elevate`}>{statusConfig.label}</Badge>;
};

// ───────────────────────────────────────────────────────────────────────────
// Wave D2 client surface — accepted offer → state-specific purchase agreement
// → the existing e-sign rail.
//
// The backend (server/routes-contract-chain.ts +
// server/services/contracts/contractAssembly.ts) shipped mounted and
// unreachable: an accepted offer never became a merged purchase agreement in
// the product. This section is that chain's UI, and it is deliberately THREE
// separate human actions:
//
//   1. REVIEW  — GET /api/deals/:id/contract-preview assembles and returns the
//                exact body, writing nothing. Refusals land here, named.
//   2. CREATE  — POST /api/deals/:id/contract, gated on an explicit
//                confirmation plus the sha256 of the content the operator was
//                actually shown. Persists a DRAFT. Sends nothing.
//   3. SEND    — the pre-existing rail
//                POST /api/generated-documents/:id/request-signature, a
//                separate click that mints per-signer links for the operator
//                to deliver themselves.
//
// Legal signing is a permanent founder-only hard-stop, so nothing here fires
// on mount, on a query, or as a side effect of another action. Founder ruling
// #15 holds too: documents and signatures only — no payment, no escrow, no
// funds movement.
// ───────────────────────────────────────────────────────────────────────────

/**
 * What queuing really does, said before the click: the letters print, cannot be
 * called back, and cost money on the org's own mail lane. A lane that would
 * refuse them says so instead; an unknown lane states both ways of paying
 * rather than guessing one.
 */
function mailingConsequence(printing: string, lane: MailLaneSummary | undefined): string {
  if (lane?.lob.lane === "refused") {
    return `RangeMeridian can't mail letters for you yet. ${lane.lob.message ?? "Check your mail settings."} Anything you queue now comes back to Draft.`;
  }
  const credits = lane?.houseRates.letter;
  const payment =
    lane?.lob.lane === "own_account"
      ? "Each letter prints on your own Lob account, which bills you for it."
      : lane?.lob.lane === "house"
        ? `Each letter prints as RangeMeridian mail and is paid from your purchased credits: ${credits} credit${credits === 1 ? "" : "s"} for a one-page letter, more for extra pages.`
        : "You pay for each letter: on your own Lob account if one is connected (Lob bills you), otherwise as RangeMeridian mail from your purchased credits.";
  return `${printing} A printed letter can't be called back. ${payment}`;
}

/** What a draft or a bounced letter needs, under its status. Renders nothing for the rest. */
function OfferLetterNotes({ offer }: { offer: OfferLetter }) {
  if (offer.status !== "draft") return null;
  const refusal = offerLetterQueueRefusal(offer);
  if (!refusal && !offer.responseNotes) return null;
  return (
    <div className="mt-1 max-w-sm space-y-1 whitespace-normal text-xs">
      {offer.responseNotes && (
        <p className="text-acr-neg">Last attempt: {offer.responseNotes}</p>
      )}
      {refusal && <p className="text-muted-foreground">{refusal}</p>}
    </div>
  );
}

/** Deal statuses the chain will assemble from (mirrors the server's list). */
const CONTRACT_ELIGIBLE_STATUSES = ["accepted", "in_escrow"];

/**
 * Exported for `tests/unit/contractChainReview.test.tsx`, which pins the
 * review-then-send gate: nothing is created without an explicit confirmation
 * of the exact reviewed content, and nothing reaches the signing rail without
 * a further explicit click. The review dialog itself is shared with the
 * deal's own Documents tab (components/deals/ContractReviewDialog.tsx), so
 * both doors open the same chain.
 */
export function ContractChainSection({
  deals,
  dealsLoading,
  dealsError,
  onRetryDeals,
  properties,
}: {
  deals: Deal[];
  dealsLoading: boolean;
  dealsError: Error | null;
  onRetryDeals: () => void;
  properties: Property[] | undefined;
}) {
  const [reviewDealId, setReviewDealId] = useState<number | null>(null);

  const eligible = useMemo(
    () => deals.filter((d) => CONTRACT_ELIGIBLE_STATUSES.includes(d.status)),
    [deals],
  );

  const reviewDeal = eligible.find((d) => d.id === reviewDealId) ?? null;
  const addressOf = (deal: Deal) =>
    properties?.find((p) => p.id === deal.propertyId)?.address ?? `Property #${deal.propertyId}`;

  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <h3 className="text-lg font-medium">Accepted offers ready for a contract</h3>
        <p className="text-sm text-muted-foreground">
          RangeMeridian assembles the state-specific purchase agreement from the accepted
          amount and closing date on the deal, shows you exactly what would go
          out, and only then — as a separate click — hands it to the signing
          rail. Nothing is ever sent automatically.
        </p>
      </div>

      {dealsLoading ? (
        <ListSkeleton count={3} />
      ) : dealsError ? (
        <QueryErrorState
          error={dealsError}
          onRetry={onRetryDeals}
          title="Couldn't load your accepted deals"
          testId="contracts-deals-error"
        />
      ) : eligible.length === 0 ? (
        <EmptyState
          icon={FileSignature}
          headline="No accepted offers yet"
          subtitle="Once a deal is marked accepted — with the accepted amount and closing date on it — its purchase agreement can be assembled here."
          cta={{ label: "Open the pipeline", href: "/deals" }}
          actionIcon={null}
        />
      ) : (
        <motion.ul
          variants={staggerContainer}
          initial="hidden"
          animate="visible"
          className="m-0 grid list-none gap-4 p-0 md:grid-cols-2"
          aria-label={`${eligible.length} accepted deal${eligible.length === 1 ? "" : "s"}`}
        >
          {eligible.map((deal) => (
            <motion.li key={deal.id} variants={staggerItem}>
              <Card data-testid={`card-contract-deal-${deal.id}`}>
                <CardHeader className="pb-3">
                  <CardTitle className="text-base">{addressOf(deal)}</CardTitle>
                  <CardDescription>
                    Deal #{deal.id} · {deal.status.replace(/_/g, " ")}
                  </CardDescription>
                </CardHeader>
                <CardContent className="space-y-3">
                  <dl className="space-y-1 text-sm">
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="text-muted-foreground">Accepted amount</dt>
                      <dd className="tabular-nums">
                        {deal.acceptedAmount ? usd(deal.acceptedAmount) : "Not recorded"}
                      </dd>
                    </div>
                    <div className="flex items-baseline justify-between gap-2">
                      <dt className="text-muted-foreground">Closing date</dt>
                      <dd className="tabular-nums">
                        {deal.closingDate ? formatCalendarDate(deal.closingDate) : "Not recorded"}
                      </dd>
                    </div>
                  </dl>
                  <Button
                    variant="outline"
                    onClick={() => setReviewDealId(deal.id)}
                    data-testid={`button-prepare-contract-${deal.id}`}
                  >
                    <ScrollText className="mr-2 h-4 w-4" aria-hidden="true" />
                    Review purchase agreement
                  </Button>
                </CardContent>
              </Card>
            </motion.li>
          ))}
        </motion.ul>
      )}

      {/* The review step. Opening this dialog reads; it never writes or sends. */}
      <ContractReviewDialog
        dealId={reviewDealId}
        dealLabel={reviewDeal ? `Deal #${reviewDeal.id} · ${addressOf(reviewDeal)}` : ""}
        onClose={() => setReviewDealId(null)}
      />
    </div>
  );
}

export default function OffersPage() {
  useDocumentTitle("Offer letters");
  const { toast } = useToast();
  const [activeTab, setActiveTab] = useState("queue");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [selectedOffers, setSelectedOffers] = useState<number[]>([]);
  
  // Calculator state
  const [offerPercent, setOfferPercent] = useState(25);
  const [expirationDays, setExpirationDays] = useState(30);
  const [selectedLeadIds, setSelectedLeadIds] = useState<number[]>([]);
  const [leadPage, setLeadPage] = useState(1);
  const [leadSearch, setLeadSearch] = useState("");
  const [leadFilter, setLeadFilter] = useState({ county: "", status: "" });
  
  // Template dialog state
  const [isTemplateDialogOpen, setIsTemplateDialogOpen] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<OfferTemplate | null>(null);
  const [templateForm, setTemplateForm] = useState({ name: "", type: "blind_offer", subject: "", content: "" });
  
  // Preflight checklist state
  const [isPreflightOpen, setIsPreflightOpen] = useState(false);
  const [pendingDeleteOffer, setPendingDeleteOffer] = useState<OfferLetter | null>(null);
  const [pendingDeleteTemplate, setPendingDeleteTemplate] = useState<OfferTemplate | null>(null);
  const [pendingBulkDelete, setPendingBulkDelete] = useState(false);
  // Queuing an offer is a binding act of communication — the offer-mail
  // worker prints and mails it to the seller within minutes, at the
  // operator's cost and as their word on price. Confirm before queuing.
  const [pendingSendOffer, setPendingSendOffer] = useState<OfferLetter | null>(null);
  const [pendingBulkSend, setPendingBulkSend] = useState(false);
  const [letterOffer, setLetterOffer] = useState<OfferLetter | null>(null);
  const [letterText, setLetterText] = useState("");
  const letterTextId = useId();
  const mailLane = useMailLane();
  
  // Queries — fetchJsonArray handles both raw [] and {data:[...]} envelopes
  // so all four queries are safe even though some endpoints wrap in envelopes.
  const { data: offerLetters, isLoading: offersLoading, ...offersQuery } = useQuery<OfferLetter[]>({
    queryKey: ['/api/offer-letters'],
    queryFn: () => fetchJsonArray<OfferLetter>('/api/offer-letters'),
    // The worker empties the queue on its own schedule: keep looking while a
    // letter waits, so "sent" or the reason it bounced shows without a reload.
    refetchInterval: (query) => query.state.data?.some((o) => o.status === "queued") ? 60_000 : false,
  });

  const { data: templates, isLoading: templatesLoading, ...templatesQuery } = useQuery<OfferTemplate[]>({
    queryKey: ['/api/offer-templates'],
    queryFn: () => fetchJsonArray<OfferTemplate>('/api/offer-templates'),
  });

  // Search the whole permitted book in SQL; this page is explicitly bounded.
  const leadCandidates = useLeadsPaginated({ page: leadPage, pageSize: 100, q: leadSearch });
  // Letters and selections refer to exact leads, even when they are absent
  // from the current search page. Never resolve their identities from a list.
  const lookupIds = [...new Set([
    ...(offerLetters ?? []).map((offer) => offer.leadId), ...selectedLeadIds,
  ].filter((id): id is number => typeof id === "number" && id > 0))];
  const leadLookups = useQueries({ queries: lookupIds.map((id) => ({
    queryKey: ["/api/leads", "by-id", id],
    queryFn: async (): Promise<Lead | null> => {
      const res = await apiRequest("GET", `/api/leads/${id}`);
      return await res.json() as Lead;
    },
  })) });
  const leads = [...new Map([
    ...((leadCandidates.data?.data ?? []) as Lead[]),
    ...leadLookups.flatMap((lookup) => lookup.data ? [lookup.data] : []),
  ].map((lead) => [lead.id, lead])).values()];


  // Accepted deals feed the contract chain (Contracts tab). Fetched only when
  // that tab is open — the offer queue doesn't need it.
  //
  // Deliberately NOT fetchJsonArray: that helper swallows failures into `[]`,
  // which on this surface would render "no accepted offers yet" — a false
  // statement about the business. apiRequest throws, so a failure shows a
  // QueryErrorState with a retry instead of an empty truth-claim.
  const dealsQuery = useQuery<Deal[]>({
    queryKey: ['/api/deals', 'contract-chain'],
    queryFn: async () => {
      const res = await apiRequest('GET', '/api/deals?pageSize=100');
      const body = await res.json();
      if (Array.isArray(body)) return body as Deal[];
      if (Array.isArray(body?.data)) return body.data as Deal[];
      return [];
    },
    enabled: activeTab === 'contracts',
  });

  // Properties are resolved BY ID (DEFECT-0168). This read the bare list —
  // the newest 25 — so an offer or contract on any older property showed
  // "Property #N" or nothing, and the campaign preview valued every lead
  // whose property was not among those 25 at $0.
  const { data: propertiesById } = usePropertiesByIds([
    ...(offerLetters ?? []).map((o) => o.propertyId),
    ...(dealsQuery.data ?? []).map((d) => d.propertyId),
  ]);
  const properties = propertiesById ? [...propertiesById.values()] : undefined;
  const { data: propertiesBySeller, isError: propertiesBySellerFailed } = usePropertiesBySellerIds((leads ?? []).map((l) => l.id));

  // Mutations
  const createBatchMutation = useMutation({
    mutationFn: async (data: { leadIds: number[]; offerPercent: number; expirationDays: number }) => {
      const res = await apiRequest('POST', '/api/offer-letters/batch', data);
      return (await res.json()) as {
        count: number;
        skipped?: Array<{ leadId: number; reason: string }>;
      };
    },
    onSuccess: (result) => {
      queryClient.invalidateQueries({ queryKey: ['/api/offer-letters'] });
      setSelectedLeadIds([]);
      // The old copy said letters were generated "for selected leads" whatever
      // happened. The server now refuses to price a lead with no assessed value
      // rather than writing a $0 offer, so some selections legitimately do not
      // become letters — and the operator has to be told which, or the count in
      // front of them silently disagrees with the count they chose.
      const skipped = result?.skipped ?? [];
      toast({
        title: skipped.length > 0 ? "Drafts created, some leads skipped." : "Drafts created.",
        description:
          skipped.length > 0
            ? `${result.count} priced draft${result.count === 1 ? "" : "s"} created, with no letter text yet: write it on each draft before you queue it. ` +
              `${skipped.length} lead${skipped.length === 1 ? " was" : "s were"} skipped — ` +
              `${skipped[0].reason}${skipped.length > 1 ? " (and similar)" : ""}. ` +
              `A lead with no assessed value cannot be priced, and an unpriced letter ` +
              `would carry a wrong number rather than no number.`
            : `${result.count} priced draft${result.count === 1 ? "" : "s"} created, with no letter text yet: write it on each draft before you queue it.`,
      });
    },
    onError: (error: any) => {
      toast({
        title: "Couldn't create batch",
        description: `${error.message} — no offer letters were generated. Your lead selection is unchanged.`,
        variant: "destructive",
      });
    },
  });

  const sendOfferMutation = useMutation({
    mutationFn: async (id: number) => {
      return apiRequest('POST', `/api/offer-letters/${id}/send`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/offer-letters'] });
      toast({
        title: "Queued for mailing.",
        description: "RangeMeridian prints and mails it within the next few minutes. If it can't, it comes back to Draft with the reason.",
      });
    },
    onError: (error: any) => {
      toast({
        title: "Couldn't queue offer",
        description: `${error.message} — the offer is still a draft and nothing was sent.`,
        variant: "destructive",
      });
    },
  });

  const saveLetterMutation = useMutation({
    mutationFn: async ({ id, letterContent }: { id: number; letterContent: string }) => {
      return apiRequest('PUT', `/api/offer-letters/${id}`, { letterContent });
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/offer-letters'] });
      setLetterOffer(null);
      toast({ title: "Letter saved.", description: "Nothing is mailed until you queue it." });
    },
    onError: (error: Error) => {
      toast({
        title: "Couldn't save letter",
        description: `${error.message} Your text is still open here.`,
        variant: "destructive",
      });
    },
  });

  const deleteOfferMutation = useMutation({
    mutationFn: async (id: number) => {
      return apiRequest('DELETE', `/api/offer-letters/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/offer-letters'] });
      toast({ title: "Offer letter deleted." });
    },
    onError: (error: any) => {
      toast({
        title: "Couldn't delete offer letter",
        description: `${error.message} — the offer letter still exists.`,
        variant: "destructive",
      });
    },
  });
  
  const createTemplateMutation = useMutation({
    mutationFn: async (data: { name: string; type: string; subject: string; content: string }) => {
      return apiRequest('POST', '/api/offer-templates', data);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/offer-templates'] });
      setIsTemplateDialogOpen(false);
      setTemplateForm({ name: "", type: "blind_offer", subject: "", content: "" });
      toast({ title: "Template created.", description: "Your template has been saved." });
    },
    onError: (error: any) => {
      toast({
        title: "Couldn't create template",
        description: `${error.message} — no template was saved.`,
        variant: "destructive",
      });
    },
  });

  const updateTemplateMutation = useOptimisticUpdate<{ id: number; data: Partial<OfferTemplate> }>(
    {
      mutationFn: async ({ id, data }) => {
        return apiRequest('PUT', `/api/offer-templates/${id}`, data);
      },
      listKeys: [["/api/offer-templates"]],
      getId: ({ id }) => id,
      buildPatch: ({ data }) => data as Record<string, unknown>,
      successToast: { title: "Template updated.", description: "Your template has been updated." },
    },
    {
      onSuccess: () => {
        setIsTemplateDialogOpen(false);
        setEditingTemplate(null);
      },
    },
  );

  const deleteTemplateMutation = useMutation({
    mutationFn: async (id: number) => {
      return apiRequest('DELETE', `/api/offer-templates/${id}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/offer-templates'] });
      toast({ title: "Template deleted." });
    },
    onError: (error: any) => {
      toast({
        title: "Couldn't delete template",
        description: `${error.message} — the template still exists.`,
        variant: "destructive",
      });
    },
  });
  
  // Computed values
  const filteredOffers = useMemo(() => {
    if (!offerLetters) return [];
    if (statusFilter === "all") return offerLetters;
    return offerLetters.filter(o => o.status === statusFilter);
  }, [offerLetters, statusFilter]);
  
  const filteredLeads = useMemo(() => {
    return ((leadCandidates.data?.data ?? []) as Lead[]).filter(lead => {
      if (leadFilter.status && leadFilter.status !== "all" && lead.status !== leadFilter.status) return false;
      return true;
    });
  }, [leadCandidates.data, leadFilter]);
  
  const propertyMap = useMemo(() => propertiesBySeller ?? new Map<number, Property>(), [propertiesBySeller]);
  
  // Properties are read for the leads loaded so far, so a selected lead still
  // being looked up must not read as "no assessed value".
  const selectedLeadsLoaded = selectedLeadIds.every((id) => leads.some((lead) => lead.id === id));
  const previewReadFailed = selectedLeadIds.length > 0 && (
    propertiesBySellerFailed || lookupIds.some((id, i) => selectedLeadIds.includes(id) && leadLookups[i]?.isError)
  );

  // Priced exactly as the batch route prices: per lead, rounded per letter, and
  // a lead with no usable assessed value gets no letter, so it is counted apart
  // instead of dragging the average down as a $0 offer. While a selected lead's
  // property is still loading it is neither: the figures wait (null).
  const previewCalculation = useMemo(() => {
    const count = selectedLeadIds.length;
    if (count === 0) return { count, totalValue: 0, avgOffer: null, unpriced: 0 };
    if (!selectedLeadsLoaded || !propertiesBySeller) return { count, totalValue: null, avgOffer: null, unpriced: 0 };

    const offers = selectedLeadIds.flatMap((leadId) => {
      const assessed = Number(propertyMap.get(leadId)?.assessedValue ?? NaN);
      return Number.isFinite(assessed) && assessed > 0 ? [Math.round(assessed * (offerPercent / 100))] : [];
    });
    const totalValue = offers.reduce((sum, offer) => sum + offer, 0);
    return {
      count,
      totalValue,
      avgOffer: offers.length > 0 ? Math.round(totalValue / offers.length) : null,
      unpriced: count - offers.length,
    };
  }, [selectedLeadIds, offerPercent, propertyMap, propertiesBySeller, selectedLeadsLoaded]);

  const sendableSelected = (offerLetters ?? []).filter(
    (o) => selectedOffers.includes(o.id) && o.status === "draft" && !offerLetterQueueRefusal(o),
  );
  
  const handlePreflightCheck = () => {
    if (selectedLeadIds.length === 0) {
      toast({
        title: "No leads selected",
        description: "Select at least one lead before running the pre-flight check — nothing was checked.",
        variant: "destructive",
      });
      return;
    }
    setIsPreflightOpen(true);
  };

  const handleGenerateBatch = () => {
    if (selectedLeadIds.length === 0) {
      toast({
        title: "No leads selected",
        description: "Select at least one lead before generating a batch — no offers were created.",
        variant: "destructive",
      });
      return;
    }
    createBatchMutation.mutate({ leadIds: selectedLeadIds, offerPercent, expirationDays });
  };

  const handleRemoveInvalidLeads = (leadIds: number[]) => {
    setSelectedLeadIds(prev => prev.filter(id => !leadIds.includes(id)));
    toast({
      title: "Leads removed from selection.",
      description: `${leadIds.length} lead${leadIds.length === 1 ? "" : "s"} with errors removed from selection — no offers were sent.`,
    });
  };
  
  const handleSendSelected = () => {
    sendableSelected.forEach((offer) => sendOfferMutation.mutate(offer.id));
    setSelectedOffers([]);
  };
  
  const handleDeleteSelected = () => {
    selectedOffers.forEach(id => deleteOfferMutation.mutate(id));
    setSelectedOffers([]);
  };
  
  const openLetter = (offer: OfferLetter) => {
    setLetterOffer(offer);
    setLetterText(offer.letterContent ?? "");
  };

  const toggleOfferSelection = (id: number) => {
    setSelectedOffers(prev => 
      prev.includes(id) ? prev.filter(i => i !== id) : [...prev, id]
    );
  };
  
  const toggleLeadSelection = (id: number) => {
    setSelectedLeadIds(prev =>
      prev.includes(id) ? prev.filter(i => i !== id) : [...prev, id]
    );
  };
  
  const handleTemplateSubmit = () => {
    if (editingTemplate) {
      updateTemplateMutation.mutate({ id: editingTemplate.id, data: templateForm });
    } else {
      createTemplateMutation.mutate(templateForm);
    }
  };
  
  const openEditTemplate = (template: OfferTemplate) => {
    setEditingTemplate(template);
    setTemplateForm({
      name: template.name,
      type: template.type,
      subject: template.subject || "",
      content: template.content,
    });
    setIsTemplateDialogOpen(true);
  };

  return (
    <PageShell label="Offers">
        
          
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
            <div className="acr-cc-hero" style={{ marginTop: 0 }}>
              <div>
                <div className="acr-eyebrow">Offer letters</div>
                <h1 className="acr-cc-greeting" data-testid="text-page-title">
                  Make the offer.
                  <span className="acr-cc-greeting-soft">
                    {" "}Generate and track blind offers without leaving the app.
                  </span>
                </h1>
              </div>
            </div>
          </div>

          {/* Standing disclaimer — generated offers are templates for attorney review */}
          <RequiredDisclaimer type="document" className="mt-4" />

          <Tabs value={activeTab} onValueChange={setActiveTab} className="space-y-6">
            {/* TabsList is inline-flex so it doesn't shrink — at 390px the
                three labels + icons total ~408px and overflow the viewport.
                Wrap in a horizontal-scroll container so the bar can slide
                instead of clipping; visible on iPhone-class viewports. */}
            <div className="-mx-4 px-4 overflow-x-auto md:mx-0 md:px-0 md:overflow-visible">
              <TabsList data-testid="tabs-offers" className="w-max md:w-auto">
                <TabsTrigger value="queue" data-testid="tab-queue">
                  <Mail className="w-4 h-4 mr-2" aria-hidden="true" />
                  Offer queue
                </TabsTrigger>
                <TabsTrigger value="calculator" data-testid="tab-calculator">
                  <Calculator className="w-4 h-4 mr-2" aria-hidden="true" />
                  Batch calculator
                </TabsTrigger>
                <TabsTrigger value="contracts" data-testid="tab-contracts">
                  <FileSignature className="w-4 h-4 mr-2" aria-hidden="true" />
                  Contracts
                </TabsTrigger>
                <TabsTrigger value="templates" data-testid="tab-templates">
                  <FileText className="w-4 h-4 mr-2" aria-hidden="true" />
                  Templates
                </TabsTrigger>
              </TabsList>
            </div>
            
            <TabsContent value="queue" className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-2">
                  <Filter className="w-4 h-4 text-muted-foreground" aria-hidden="true" />
                  <Select value={statusFilter} onValueChange={setStatusFilter}>
                    <SelectTrigger className="w-40" data-testid="select-status-filter" aria-label="Filter offers by status">
                      <SelectValue placeholder="Filter by status" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All statuses</SelectItem>
                      {offerStatuses.map(s => (
                        <SelectItem key={s.value} value={s.value}>{s.label}</SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>

                {selectedOffers.length > 0 && (
                  <div className="flex items-center gap-2" role="group" aria-label={`Bulk actions for ${selectedOffers.length} selected offer${selectedOffers.length === 1 ? "" : "s"}`}>
                    <span className="text-sm text-muted-foreground tabular-nums" aria-live="polite">{selectedOffers.length} selected</span>
                    <Button
                      size="sm"
                      onClick={() => setPendingBulkSend(true)}
                      disabled={sendOfferMutation.isPending || sendableSelected.length === 0}
                      data-testid="button-send-selected"
                      aria-label={`Queue ${sendableSelected.length} of ${selectedOffers.length} selected offer${selectedOffers.length === 1 ? "" : "s"} for mailing`}
                    >
                      <Send className="w-4 h-4 mr-2" aria-hidden="true" />
                      Queue <span className="tabular-nums mx-1">{sendableSelected.length}</span> for mailing
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() => setPendingBulkDelete(true)}
                      disabled={deleteOfferMutation.isPending}
                      data-testid="button-delete-selected"
                      aria-label={`Delete ${selectedOffers.length} selected offer${selectedOffers.length === 1 ? "" : "s"}`}
                    >
                      <Trash2 className="w-4 h-4 mr-2" aria-hidden="true" />
                      {Verbs.DELETE}
                    </Button>
                  </div>
                )}
              </div>
              
              {offersLoading ? (
                <ListSkeleton count={5} />
              ) : offersQuery.isLoadingError ? (
                <QueryErrorState
                  compact
                  error={offersQuery.error}
                  onRetry={() => void offersQuery.refetch()}
                  title="Couldn't load your offer letters"
                  testId="error-state-offer-letters"
                />
              ) : filteredOffers.length === 0 ? (
                <EmptyState
                  icon={Mail}
                  headline="No offer letters"
                  subtitle="Generate batch offers using the calculator or create individual offers."
                  cta={{
                    label: "Open calculator",
                    onClick: () => setActiveTab("calculator"),
                    "data-testid": "offers-open-calculator",
                  }}
                  actionIcon={null}
                />
              ) : (
                <Card>
                  {/* Mobile: stacked offer cards — the 7-column table side-scrolls
                      at phone widths. md+ renders the full table below. */}
                  <ul className="md:hidden divide-y divide-border" data-testid="list-offers-mobile">
                    {filteredOffers.map((offer) => {
                      const lead = leads?.find(l => l.id === offer.leadId);
                      const property = properties?.find(p => p.id === offer.propertyId);
                      return (
                        <li key={offer.id} className="px-4 py-3" data-testid={`card-offer-${offer.id}`}>
                          <div className="flex items-start gap-3">
                            <Checkbox
                              checked={selectedOffers.includes(offer.id)}
                              onCheckedChange={() => toggleOfferSelection(offer.id)}
                              className="mt-1"
                              aria-label={`Select offer for ${property?.address || "property"}`}
                              data-testid={`checkbox-offer-${offer.id}-card`}
                            />
                            <div className="min-w-0 flex-1">
                              <div className="font-medium truncate">{property?.address || "No property"}</div>
                              <div className="text-sm text-muted-foreground truncate">
                                {lead ? `${lead.firstName} ${lead.lastName}` : "Unknown lead"}
                              </div>
                            </div>
                            <div className="text-right shrink-0">
                              <div className="font-medium tabular-nums">{usd(Number(offer.offerAmount))}</div>
                              {offer.offerPercent && (
                                <div className="text-xs text-muted-foreground tabular-nums">{offer.offerPercent}% of assessed</div>
                              )}
                            </div>
                          </div>
                          <div className="flex items-center justify-between gap-2 mt-2">
                            <div className="flex items-center gap-2 flex-wrap min-w-0">
                              {getStatusBadge(offer.status)}
                              <Badge variant="outline" className="capitalize">
                                {offer.deliveryMethod?.replace(/_/g, " ") || "Direct mail"}
                              </Badge>
                              <span className="text-xs text-muted-foreground tabular-nums">
                                {offer.sentAt ? (
                                  <time dateTime={new Date(offer.sentAt).toISOString()}>
                                    Sent {format(new Date(offer.sentAt), "MMM d, yyyy")}
                                  </time>
                                ) : "Not sent"}
                              </span>
                              <OfferLetterNotes offer={offer} />
                            </div>
                            <div className="flex items-center gap-1 shrink-0">
                              {offer.status === "draft" && (
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  className="min-h-11 min-w-11"
                                  onClick={() => openLetter(offer)}
                                  aria-label={`Write letter to ${lead ? `${lead.firstName} ${lead.lastName}` : "lead"} for ${property?.address || "property"}`}
                                  data-testid={`button-letter-${offer.id}-card`}
                                >
                                  <Edit className="w-4 h-4" aria-hidden="true" />
                                </Button>
                              )}
                              {offer.status === "draft" && (
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  className="min-h-11 min-w-11"
                                  onClick={() => setPendingSendOffer(offer)}
                                  disabled={sendOfferMutation.isPending || offerLetterQueueRefusal(offer) !== null}
                                  aria-label={`Queue for mailing: offer to ${lead ? `${lead.firstName} ${lead.lastName}` : "lead"} for ${property?.address || "property"}`}
                                  data-testid={`button-send-${offer.id}-card`}
                                >
                                  <Send className="w-4 h-4" aria-hidden="true" />
                                </Button>
                              )}
                              <Button
                                size="icon"
                                variant="ghost"
                                className="min-h-11 min-w-11"
                                onClick={() => setPendingDeleteOffer(offer)}
                                disabled={deleteOfferMutation.isPending}
                                aria-label={`Delete offer to ${lead ? `${lead.firstName} ${lead.lastName}` : "lead"} for ${property?.address || "property"}`}
                                data-testid={`button-delete-${offer.id}-card`}
                              >
                                <Trash2 className="w-4 h-4" aria-hidden="true" />
                              </Button>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>

                  {/* Desktop: full table. Hidden on mobile. */}
                  <div role="region" aria-label={`${filteredOffers.length} offer${filteredOffers.length === 1 ? "" : "s"}`} tabIndex={0} className="hidden md:block overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="w-12">
                          <Checkbox
                            aria-label="Select all offers"
                            checked={selectedOffers.length === filteredOffers.length && filteredOffers.length > 0}
                            onCheckedChange={(checked) => {
                              if (checked) {
                                setSelectedOffers(filteredOffers.map(o => o.id));
                              } else {
                                setSelectedOffers([]);
                              }
                            }}
                            data-testid="checkbox-select-all"
                          />
                        </TableHead>
                        <TableHead scope="col">Property / lead</TableHead>
                        <TableHead scope="col">Offer amount</TableHead>
                        <TableHead scope="col">Status</TableHead>
                        <TableHead scope="col">Delivery</TableHead>
                        <TableHead scope="col">Sent date</TableHead>
                        <TableHead scope="col" className="text-right">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredOffers.map((offer) => {
                        const lead = leads?.find(l => l.id === offer.leadId);
                        const property = properties?.find(p => p.id === offer.propertyId);
                        
                        return (
                          <TableRow key={offer.id} data-testid={`row-offer-${offer.id}`}>
                            <TableCell>
                              <Checkbox
                                aria-label={`Select offer on ${property?.address || "no property"}${lead ? ` from ${lead.firstName} ${lead.lastName}` : ""}`}
                                checked={selectedOffers.includes(offer.id)}
                                onCheckedChange={() => toggleOfferSelection(offer.id)}
                                data-testid={`checkbox-offer-${offer.id}`}
                              />
                            </TableCell>
                            <TableCell>
                              <div>
                                <div className="font-medium">
                                  {property?.address || "No property"}
                                </div>
                                <div className="text-sm text-muted-foreground">
                                  {lead ? `${lead.firstName} ${lead.lastName}` : "Unknown lead"}
                                </div>
                              </div>
                            </TableCell>
                            <TableCell>
                              <div className="font-medium tabular-nums">
                                {usd(Number(offer.offerAmount))}
                              </div>
                              {offer.offerPercent && (
                                <div className="text-xs text-muted-foreground tabular-nums">
                                  {offer.offerPercent}% of assessed
                                </div>
                              )}
                            </TableCell>
                            <TableCell>
                              {getStatusBadge(offer.status)}
                              <OfferLetterNotes offer={offer} />
                            </TableCell>
                            <TableCell>
                              <Badge variant="outline" className="capitalize">
                                {offer.deliveryMethod?.replace(/_/g, " ") || "Direct mail"}
                              </Badge>
                            </TableCell>
                            <TableCell>
                              {offer.sentAt ? (
                                <time dateTime={new Date(offer.sentAt).toISOString()} className="tabular-nums">{format(new Date(offer.sentAt), "MMM d, yyyy")}</time>
                              ) : "—"}
                            </TableCell>
                            <TableCell className="text-right">
                              <div className="flex items-center justify-end gap-1">
                                {offer.status === "draft" && (
                                  <Button
                                    size="icon"
                                    variant="ghost"
                                    onClick={() => openLetter(offer)}
                                    aria-label={`Write letter to ${lead ? `${lead.firstName} ${lead.lastName}` : "lead"} for ${property?.address || "property"}`}
                                    data-testid={`button-letter-${offer.id}`}
                                  >
                                    <Edit className="w-4 h-4" aria-hidden="true" />
                                  </Button>
                                )}
                                {offer.status === "draft" && (
                                  <Button
                                    size="icon"
                                    variant="ghost"
                                    onClick={() => setPendingSendOffer(offer)}
                                    disabled={sendOfferMutation.isPending || offerLetterQueueRefusal(offer) !== null}
                                    aria-label={`Queue for mailing: offer to ${lead ? `${lead.firstName} ${lead.lastName}` : "lead"} for ${property?.address || "property"}`}
                                    data-testid={`button-send-${offer.id}`}
                                  >
                                    <Send className="w-4 h-4" aria-hidden="true" />
                                  </Button>
                                )}
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  onClick={() => setPendingDeleteOffer(offer)}
                                  disabled={deleteOfferMutation.isPending}
                                  aria-label={`Delete offer to ${lead ? `${lead.firstName} ${lead.lastName}` : "lead"} for ${property?.address || "property"}`}
                                  data-testid={`button-delete-${offer.id}`}
                                >
                                  <Trash2 className="w-4 h-4" aria-hidden="true" />
                                </Button>
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                  </div>
                </Card>
              )}
            </TabsContent>

            <TabsContent value="calculator" className="space-y-6">
              <div className="grid md:grid-cols-2 gap-6">
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2">
                      <Calculator className="w-5 h-5" aria-hidden="true" />
                      Blind offer calculator
                    </CardTitle>
                    <CardDescription>
                      Configure offer parameters and select leads to generate batch offers.
                    </CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-6">
                    <div className="space-y-4">
                      <div className="space-y-2">
                        <div className="flex items-center justify-between">
                          <Label htmlFor="offer-percent-slider">Target % of assessed value</Label>
                          <span className="text-lg font-bold tabular-nums text-primary" data-testid="text-offer-percent" aria-live="polite">{offerPercent}%</span>
                        </div>
                        <Slider
                          id="offer-percent-slider"
                          value={[offerPercent]}
                          onValueChange={([value]) => setOfferPercent(value)}
                          min={10}
                          max={50}
                          step={1}
                          className="w-full"
                          data-testid="slider-offer-percent"
                          aria-label="Target percent of assessed value"
                          aria-valuetext={`${offerPercent} percent`}
                        />
                        <div className="flex justify-between text-xs text-muted-foreground tabular-nums">
                          <span>10%</span>
                          <span>30%</span>
                          <span>50%</span>
                        </div>
                      </div>

                      <div className="space-y-2">
                        <Label htmlFor="expiration-days">Offer expiration (days)</Label>
                        <Input
                          id="expiration-days"
                          type="number"
                          inputMode="numeric"
                          className="tabular-nums"
                          value={expirationDays}
                          onChange={(e) => setExpirationDays(parseInt(e.target.value) || 30)}
                          min={7}
                          max={90}
                          data-testid="input-expiration-days"
                        />
                      </div>

                      <div className="space-y-2">
                        <Label htmlFor="lead-status-filter">Filter this page by status</Label>
                        <Select value={leadFilter.status} onValueChange={(v) => setLeadFilter(f => ({ ...f, status: v }))}>
                          <SelectTrigger id="lead-status-filter" data-testid="select-lead-status-filter">
                            <SelectValue placeholder="All statuses" />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="all">All statuses</SelectItem>
                            <SelectItem value="new">New</SelectItem>
                            <SelectItem value="contacted">Contacted</SelectItem>
                            <SelectItem value="qualified">Qualified</SelectItem>
                            <SelectItem value="negotiating">Negotiating</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                    </div>

                    <div className="border-t pt-4 space-y-3">
                      <h4 className="font-medium">Preview calculation</h4>
                      <dl className="grid grid-cols-3 gap-4 text-center">
                        <div className="p-3 rounded-card bg-muted/50">
                          <dd className="text-2xl font-bold tabular-nums" data-testid="text-preview-count">{previewCalculation.count}</dd>
                          <dt className="text-xs text-muted-foreground">Leads selected</dt>
                        </div>
                        <div className="p-3 rounded-card bg-muted/50">
                          <dd className="text-2xl font-bold tabular-nums" data-testid="text-preview-total">
                            {usd(previewCalculation.totalValue)}
                          </dd>
                          <dt className="text-xs text-muted-foreground">Total offers</dt>
                        </div>
                        <div className="p-3 rounded-card bg-muted/50">
                          <dd className="text-2xl font-bold tabular-nums" data-testid="text-preview-avg">
                            {usd(previewCalculation.avgOffer)}
                          </dd>
                          <dt className="text-xs text-muted-foreground">Avg offer</dt>
                        </div>
                      </dl>
                      {previewReadFailed && (
                        <p className="text-sm text-acr-neg" role="alert">
                          Couldn't load every selected lead and its property, so the offers can't be previewed. Reload to try again.
                        </p>
                      )}
                      {previewCalculation.unpriced > 0 && (
                        <p className="text-sm text-muted-foreground" data-testid="text-preview-unpriced">
                          {previewCalculation.unpriced} of {previewCalculation.count} can't be priced (no assessed value on file) and won't get a letter. The average is over the other {previewCalculation.count - previewCalculation.unpriced}.
                        </p>
                      )}
                    </div>

                    <Button
                      className="w-full min-h-11"
                      onClick={handlePreflightCheck}
                      disabled={createBatchMutation.isPending || selectedLeadIds.length === 0}
                      data-testid="button-preflight-check"
                    >
                      {createBatchMutation.isPending ? (
                        <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                      ) : (
                        <ClipboardCheck className="w-4 h-4 mr-2" aria-hidden="true" />
                      )}
                      Review &amp; generate <span className="tabular-nums mx-1">{selectedLeadIds.length}</span> offer{selectedLeadIds.length === 1 ? "" : "s"}
                    </Button>
                  </CardContent>
                </Card>
                
                <Card>
                  <CardHeader>
                    <CardTitle>Select leads</CardTitle>
                    <CardDescription>
                      Search all your leads, then select from each page. Selections stay when you change pages.
                    </CardDescription>
                  </CardHeader>
                  <CardContent>
                    <div className="space-y-2 mb-4">
                      <Label htmlFor="offer-lead-search">Search all leads</Label>
                      <Input id="offer-lead-search" value={leadSearch} onChange={(event) => { setLeadSearch(event.target.value); setLeadPage(1); }} placeholder="Name, email or phone" />
                      {leadCandidates.isError ? (
                        <QueryErrorState error={leadCandidates.error} onRetry={() => void leadCandidates.refetch()} title="Couldn't load candidate leads" />
                      ) : leadCandidates.isPending ? (
                        <Skeleton className="h-10 w-full" />
                      ) : (
                        <p className="text-sm text-muted-foreground" role="status">
                          Page {leadCandidates.data?.page} of {Math.max(1, leadCandidates.data?.totalPages ?? 1)} · {leadCandidates.data?.total} matching leads · {selectedLeadIds.length} selected across pages
                        </p>
                      )}
                    </div>
                    <fieldset className="border-0 p-0 m-0" disabled={leadCandidates.isFetching || leadCandidates.isError}>
                      <legend className="sr-only">Choose leads to include in the batch</legend>
                      <ul className="max-h-96 overflow-y-auto space-y-2 list-none p-0 m-0" aria-label={`${filteredLeads.length} candidate lead${filteredLeads.length === 1 ? "" : "s"}`}>
                        {filteredLeads.length === 0 ? (
                          <li className="text-center text-muted-foreground py-8 list-none">
                            {leadCandidates.isError ? "Candidate leads are unavailable." : leadCandidates.isFetching ? "Loading candidate leads…" : "No leads match on this page."}
                          </li>
                        ) : (
                          filteredLeads.map(lead => {
                            const property = propertyMap.get(lead.id);
                            const assessedValue = property?.assessedValue ? Number(property.assessedValue) : 0;
                            const estimatedOffer = Math.round(assessedValue * (offerPercent / 100));
                            const cbId = `batch-lead-${lead.id}`;
                            const checked = selectedLeadIds.includes(lead.id);

                            return (
                              <li key={lead.id}>
                                <label
                                  htmlFor={cbId}
                                  className={`flex items-center gap-3 p-3 rounded-card border cursor-pointer transition-colors ${
                                    checked
                                      ? "border-primary bg-primary/5"
                                      : "border-border hover-elevate"
                                  }`}
                                  data-testid={`lead-select-${lead.id}`}
                                >
                                  <Checkbox
                                    id={cbId}
                                    checked={checked}
                                    onCheckedChange={() => toggleLeadSelection(lead.id)}
                                    data-testid={`checkbox-lead-${lead.id}`}
                                    aria-label={`Include ${lead.firstName} ${lead.lastName} in batch`}
                                  />
                                  <div className="flex-1 min-w-0">
                                    <div className="font-medium truncate">
                                      {lead.firstName} {lead.lastName}
                                    </div>
                                    <div className="text-sm text-muted-foreground truncate">
                                      {property?.address || "No property linked"}
                                    </div>
                                  </div>
                                  <div className="text-right">
                                    {assessedValue > 0 ? (
                                      <>
                                        <div className="text-xs text-muted-foreground tabular-nums">
                                          Assessed: {usd(assessedValue)}
                                        </div>
                                        <div className="text-sm font-medium text-primary tabular-nums">
                                          Offer: {usd(estimatedOffer)}
                                        </div>
                                      </>
                                    ) : (
                                      <span className="text-xs text-muted-foreground">No value</span>
                                    )}
                                  </div>
                                </label>
                              </li>
                            );
                          })
                        )}
                      </ul>
                    </fieldset>

                    <div className="flex items-center justify-between mt-4 pt-4 border-t">
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setSelectedLeadIds(ids => [...new Set([...ids, ...filteredLeads.map(l => l.id)])])}
                        disabled={leadCandidates.isFetching || leadCandidates.isError}
                        data-testid="button-select-all-leads"
                      >
                        Select this page
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setSelectedLeadIds([])}
                        data-testid="button-clear-selection"
                      >
                        Clear selection
                      </Button>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-4">
                      <Button variant="outline" disabled={leadPage <= 1 || leadCandidates.isFetching} onClick={() => setLeadPage(page => page - 1)}>Previous leads</Button>
                      <Button variant="outline" disabled={leadCandidates.isError || leadCandidates.isFetching || leadPage >= (leadCandidates.data?.totalPages ?? 1)} onClick={() => setLeadPage(page => page + 1)}>Next leads</Button>
                    </div>
                  </CardContent>
                </Card>
              </div>
            </TabsContent>
            
            <TabsContent value="contracts" className="space-y-4">
              <ContractChainSection
                deals={dealsQuery.data ?? []}
                dealsLoading={dealsQuery.isLoading}
                dealsError={(dealsQuery.error as Error | null) ?? null}
                onRetryDeals={() => dealsQuery.refetch()}
                properties={properties}
              />
            </TabsContent>

            <TabsContent value="templates" className="space-y-4">
              <div className="flex justify-between items-center">
                <h3 className="text-lg font-medium">Offer letter templates</h3>
                <Dialog open={isTemplateDialogOpen} onOpenChange={setIsTemplateDialogOpen}>
                  <DialogTrigger asChild>
                    <Button
                      onClick={() => {
                        setEditingTemplate(null);
                        setTemplateForm({ name: "", type: "blind_offer", subject: "", content: "" });
                      }}
                      data-testid="button-create-template"
                    >
                      <Plus className="w-4 h-4 mr-2" aria-hidden="true" />
                      New template
                    </Button>
                  </DialogTrigger>
                  <DialogContent className="max-w-2xl">
                    <DialogHeader>
                      <DialogTitle>{editingTemplate ? "Edit template" : "Create template"}</DialogTitle>
                      <DialogDescription>
                        Keep wording you reuse. Follow-up templates fill the variables below on a deal's follow-up draft. Other types are for you to copy: write the real values into the letter yourself.
                      </DialogDescription>
                    </DialogHeader>
                    <form
                      className="space-y-4"
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (templateForm.name && templateForm.content && !createTemplateMutation.isPending && !updateTemplateMutation.isPending) {
                          handleTemplateSubmit();
                        }
                      }}
                    >
                      <div className="space-y-2">
                        <Label htmlFor="template-name">Template name</Label>
                        <Input
                          id="template-name"
                          value={templateForm.name}
                          onChange={(e) => setTemplateForm(f => ({ ...f, name: e.target.value }))}
                          placeholder="e.g., Standard blind offer"
                          autoCapitalize="words"
                          data-testid="input-template-name"
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="template-type">Template type</Label>
                        <Select
                          value={templateForm.type}
                          onValueChange={(v) => setTemplateForm(f => ({ ...f, type: v }))}
                        >
                          <SelectTrigger id="template-type" data-testid="select-template-type">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="blind_offer">Blind offer</SelectItem>
                            <SelectItem value="follow_up">Follow-up</SelectItem>
                            <SelectItem value="final_offer">Final offer</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="template-subject">Subject line</Label>
                        <Input
                          id="template-subject"
                          value={templateForm.subject}
                          onChange={(e) => setTemplateForm(f => ({ ...f, subject: e.target.value }))}
                          placeholder="Cash offer for your property at {{address}}"
                          autoCapitalize="sentences"
                          data-testid="input-template-subject"
                        />
                      </div>
                      <div className="space-y-2">
                        <Label htmlFor="template-content">Letter content</Label>
                        <Textarea
                          id="template-content"
                          value={templateForm.content}
                          onChange={(e) => setTemplateForm(f => ({ ...f, content: e.target.value }))}
                          placeholder="Dear {{owner_name}},&#10;&#10;We are interested in purchasing your property at {{address}} for ${{offer_amount}}…"
                          rows={10}
                          autoCapitalize="sentences"
                          data-testid="textarea-template-content"
                        />
                        <p className="text-xs text-muted-foreground">
                          Filled in on follow-up drafts only: {"{{owner_name}}, {{address}}, {{offer_amount}}, {{company_name}}"}
                        </p>
                      </div>
                      <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => setIsTemplateDialogOpen(false)}>
                          {Verbs.CANCEL}
                        </Button>
                        <Button
                          type="submit"
                          disabled={createTemplateMutation.isPending || updateTemplateMutation.isPending || !templateForm.name || !templateForm.content}
                          data-testid="button-save-template"
                        >
                          {(createTemplateMutation.isPending || updateTemplateMutation.isPending) && (
                            <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />
                          )}
                          {editingTemplate ? "Update template" : "Create template"}
                        </Button>
                      </DialogFooter>
                    </form>
                  </DialogContent>
                </Dialog>
              </div>
              
              {templatesLoading ? (
                <ListSkeleton count={3} />
              ) : templatesQuery.isLoadingError ? (
                <QueryErrorState
                  compact
                  error={templatesQuery.error}
                  onRetry={() => void templatesQuery.refetch()}
                  title="Couldn't load your offer templates"
                  testId="error-state-offer-templates"
                />
              ) : !templates || templates.length === 0 ? (
                <EmptyState
                  icon={FileText}
                  headline="No offer templates"
                  subtitle="Save wording you reuse. A follow-up template can fill a follow-up draft on a deal. For an offer letter, copy the wording into the draft yourself: RangeMeridian does not merge a template into it."
                  cta={{
                    label: "Create template",
                    onClick: () => {
                      setEditingTemplate(null);
                      setTemplateForm({ name: "", type: "blind_offer", subject: "", content: "" });
                      setIsTemplateDialogOpen(true);
                    },
                    "data-testid": "offers-create-template",
                  }}
                  actionIcon={null}
                />
              ) : (
                <ul className="grid md:grid-cols-2 lg:grid-cols-3 gap-4 list-none p-0 m-0" aria-label={`${templates.length} offer-letter template${templates.length === 1 ? "" : "s"}`}>
                  {templates.map((template) => (
                    <li key={template.id}>
                    <Card data-testid={`card-template-${template.id}`}>
                      <CardHeader className="pb-3">
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <CardTitle className="text-base">{template.name}</CardTitle>
                            <Badge variant="outline" className="mt-1 capitalize" aria-label={`Type: ${template.type.replace(/_/g, " ")}`}>
                              {template.type.replace(/_/g, " ")}
                            </Badge>
                          </div>
                          {template.isDefault && (
                            <Badge className="bg-primary/10 text-primary" aria-label="Default template">Default</Badge>
                          )}
                        </div>
                      </CardHeader>
                      <CardContent className="space-y-3">
                        {template.subject && (
                          <div className="text-sm">
                            <span className="text-muted-foreground">Subject: </span>
                            {template.subject}
                          </div>
                        )}
                        <div className="text-sm text-muted-foreground line-clamp-3">
                          {template.content}
                        </div>
                        <div className="flex items-center gap-2 pt-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => openEditTemplate(template)}
                            data-testid={`button-edit-template-${template.id}`}
                            aria-label={`Edit ${template.name} template`}
                          >
                            <Edit className="w-4 h-4 mr-1" aria-hidden="true" />
                            {Verbs.EDIT}
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setPendingDeleteTemplate(template)}
                            disabled={deleteTemplateMutation.isPending}
                            data-testid={`button-delete-template-${template.id}`}
                            aria-label={`Delete ${template.name} template`}
                          >
                            <Trash2 className="w-4 h-4" aria-hidden="true" />
                          </Button>
                        </div>
                      </CardContent>
                    </Card>
                    </li>
                  ))}
                </ul>
              )}
            </TabsContent>
          </Tabs>
          {/* Preflight Checklist Dialog */}
          <OfferPreflightChecklist
            open={isPreflightOpen}
            onOpenChange={setIsPreflightOpen}
            selectedLeadIds={selectedLeadIds}
            leads={leads || []}
            propertyMap={propertyMap}
            onProceed={handleGenerateBatch}
            onRemoveLeads={handleRemoveInvalidLeads}
          />

          <Dialog open={!!letterOffer} onOpenChange={(open) => { if (!open && !saveLetterMutation.isPending) setLetterOffer(null); }}>
            <DialogContent className="max-w-2xl">
              <DialogHeader>
                <DialogTitle>Offer letter text</DialogTitle>
                <DialogDescription>
                  Write or paste the letter for this {usd(Number(letterOffer?.offerAmount ?? 0))} offer. It is printed as plain text with your line breaks. Saving mails nothing.
                </DialogDescription>
              </DialogHeader>
              <form
                className="space-y-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (letterOffer) saveLetterMutation.mutate({ id: letterOffer.id, letterContent: letterText });
                }}
              >
                <div className="space-y-2">
                  <Label htmlFor={letterTextId}>Letter</Label>
                  <Textarea
                    id={letterTextId}
                    value={letterText}
                    onChange={(e) => setLetterText(e.target.value)}
                    rows={14}
                    autoCapitalize="sentences"
                    aria-describedby={`${letterTextId}-help`}
                    data-testid="textarea-offer-letter"
                  />
                  <div id={`${letterTextId}-help`} className="space-y-1 text-xs text-muted-foreground">
                    <p>
                      Filled in when it prints: {"{firstName}"} (the owner), {"{offerPrice}"} (this offer's amount), {"{city}"} and {"{state}"} (the owner's mailing address, not the property).
                    </p>
                    {letterText.trim() !== "" && offerLetterQueueRefusal({ letterContent: letterText }) && (
                      <p className="text-acr-neg" role="status" data-testid="text-letter-refusal">
                        {offerLetterQueueRefusal({ letterContent: letterText })}
                      </p>
                    )}
                  </div>
                </div>
                <DialogFooter>
                  <Button type="button" variant="outline" onClick={() => setLetterOffer(null)} disabled={saveLetterMutation.isPending}>
                    {Verbs.CANCEL}
                  </Button>
                  <Button type="submit" disabled={saveLetterMutation.isPending} data-testid="button-save-letter">
                    {saveLetterMutation.isPending ? "Saving…" : "Save letter"}
                  </Button>
                </DialogFooter>
              </form>
            </DialogContent>
          </Dialog>

          <ConfirmDialog
            open={!!pendingDeleteOffer}
            onOpenChange={(open) => { if (!open) setPendingDeleteOffer(null); }}
            title="Delete this offer letter?"
            description={(() => {
              if (!pendingDeleteOffer) return "";
              const lead = leads?.find(l => l.id === pendingDeleteOffer.leadId);
              const property = properties?.find(p => p.id === pendingDeleteOffer.propertyId);
              const who = lead ? `${lead.firstName} ${lead.lastName}` : "the lead";
              const where = property?.address || "the property";
              return `Permanently removes the ${usd(Number(pendingDeleteOffer.offerAmount))} offer to ${who} for ${where}. If it has already been sent, the recipient still has their copy — this only deletes your record.`;
            })()}
            confirmLabel="Delete offer letter"
            variant="destructive"
            onConfirm={() => {
              if (pendingDeleteOffer) deleteOfferMutation.mutate(pendingDeleteOffer.id);
              setPendingDeleteOffer(null);
            }}
          />

          <ConfirmDialog
            open={!!pendingDeleteTemplate}
            onOpenChange={(open) => { if (!open) setPendingDeleteTemplate(null); }}
            title={`Delete template "${pendingDeleteTemplate?.name}"?`}
            description="Permanently removes this template. Your offer letters and saved follow-up drafts are not affected."
            confirmLabel="Delete template"
            variant="destructive"
            onConfirm={() => {
              if (pendingDeleteTemplate) deleteTemplateMutation.mutate(pendingDeleteTemplate.id);
              setPendingDeleteTemplate(null);
            }}
          />

          <ConfirmDialog
            open={pendingBulkDelete}
            onOpenChange={(open) => { if (!open) setPendingBulkDelete(false); }}
            title={`Delete ${selectedOffers.length} offer letter${selectedOffers.length === 1 ? "" : "s"}?`}
            description="Permanently removes the selected offer letters. Already-sent recipients still have their copies — this only deletes your records."
            confirmLabel={`Delete ${selectedOffers.length}`}
            variant="destructive"
            onConfirm={() => {
              handleDeleteSelected();
              setPendingBulkDelete(false);
            }}
          />

          {/* Send-offer confirmation. Sending an offer is the operator's
              binding word on price — gate it behind a confirm with the
              actual dollar amount and recipient surfaced so they can't
              accidentally email an offer they don't intend to. */}
          <ConfirmDialog
            open={!!pendingSendOffer}
            onOpenChange={(open) => { if (!open) setPendingSendOffer(null); }}
            title="Mail this offer?"
            description={(() => {
              if (!pendingSendOffer) return "";
              const lead = leads?.find(l => l.id === pendingSendOffer.leadId);
              const property = properties?.find(p => p.id === pendingSendOffer.propertyId);
              const who = lead ? `${lead.firstName} ${lead.lastName}` : "the lead";
              const where = property?.address || "the property";
              return mailingConsequence(
                `This prints your ${usd(Number(pendingSendOffer.offerAmount))} offer to ${who} for ${where} and mails it within the next few minutes.${pendingSendOffer.deliveryMethod === "both" ? " Only the paper letter goes out: RangeMeridian doesn't email offer letters." : ""}`,
                mailLane.data,
              );
            })()}
            confirmLabel="Mail this letter"
            variant="default"
            onConfirm={() => {
              if (pendingSendOffer) sendOfferMutation.mutate(pendingSendOffer.id);
              setPendingSendOffer(null);
            }}
          />

          <ConfirmDialog
            open={pendingBulkSend}
            onOpenChange={(open) => { if (!open) setPendingBulkSend(false); }}
            title={`Mail ${sendableSelected.length} offer${sendableSelected.length === 1 ? "" : "s"}?`}
            description={(() => {
              if (!pendingBulkSend) return "";
              const total = sendableSelected.reduce((sum, offer) => sum + Number(offer.offerAmount), 0);
              const left = selectedOffers.length - sendableSelected.length;
              const one = sendableSelected.length === 1;
              return mailingConsequence(
                `This prints ${sendableSelected.length} letter${one ? "" : "s"}, offering ${usd(total)} in total, and mails ${one ? "it" : "them"} over the next few minutes.${left > 0 ? ` ${left} of your selection ${left === 1 ? "is" : "are"} left out: only drafts with finished text are mailed.` : ""}`,
                mailLane.data,
              );
            })()}
            confirmLabel={`Mail ${sendableSelected.length}`}
            variant="default"
            onConfirm={() => {
              handleSendSelected();
              setPendingBulkSend(false);
            }}
          />
    </PageShell>
  );
}
