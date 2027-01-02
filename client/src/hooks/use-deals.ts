import { useQuery, useMutation, useQueryClient, keepPreviousData } from "@tanstack/react-query";
import { apiRequest, STALE_TIMES, CACHE_TIMES } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { getErrorMessage, getErrorTitle, refusalMessage, serverSentence } from "@/lib/error-utils";
import { useOptimisticUpdate } from "@/lib/optimistic-mutation";
import { isPaidCompsRead, refreshAfterSale, SALE_KEYS } from "@/lib/propertyReads";
import { stageDetailsBody, type StageDetails } from "@/components/deals/StageDetailsDialog";
import type { Deal, InsertDeal } from "@shared/schema";

export interface PaginatedDealsResponse {
  data: Deal[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Fetch deals with server-side pagination.
 * Returns { data, total, page, pageSize, totalPages }.
 */
export function useDealsPaginated(params: { page: number; pageSize: number; sortBy?: string; sortOrder?: string; type?: string }) {
  const queryParams = new URLSearchParams();
  queryParams.set("page", String(params.page));
  queryParams.set("pageSize", String(params.pageSize));
  if (params.sortBy) queryParams.set("sortBy", params.sortBy);
  if (params.sortOrder) queryParams.set("sortOrder", params.sortOrder);
  const type = params.type ?? "all";
  if (type !== "all") queryParams.set("type", type);
  const url = `/api/deals?${queryParams.toString()}`;

  return useQuery<PaginatedDealsResponse>({
    queryKey: ['/api/deals', "paginated", params.page, params.pageSize, params.sortBy, params.sortOrder, type],
    queryFn: async () => {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch deals");
      return res.json();
    },
    staleTime: STALE_TIMES.short,
    gcTime: CACHE_TIMES.medium,
    placeholderData: keepPreviousData,
  });
}

// T0-10 — shape of GET /api/deals/aggregates (see server/services/dealAggregates.ts).
export interface DealAggregatesResponse {
  totals: {
    totalDeals: number;
    acquisitions: number;
    dispositions: number;
    totalPipelineValue: number;
    /** Open deals with no agreed price and no offer: not in totalPipelineValue. */
    openWithoutPriceCount?: number;
    closedValue: number;
    /** Closed deals with no agreed price: not in closedValue, so the tile says so. */
    closedWithoutPriceCount: number;
    stalledCount: number;
    warningCount: number;
  };
  stages: { status: string; count: number; value: number }[];
}

/**
 * T0-10 — org-wide deal aggregates for the Deals header KPIs + stage bar.
 *
 * The header previously reduced the CURRENT PAGE of useDealsPaginated
 * (25 rows), so orgs with >25 deals saw wrong pipeline/closed/stalled
 * numbers. This hook reads the server-side SQL aggregation instead.
 * The queryKey starts with the bare '/api/deals' prefix so every existing
 * deal-mutation invalidation cascades to it automatically.
 */
export function useDealAggregates(type: string = "all") {
  const search = type !== "all" ? `?type=${encodeURIComponent(type)}` : "";
  return useQuery<DealAggregatesResponse>({
    queryKey: ['/api/deals', "aggregates", type],
    queryFn: async () => {
      const res = await fetch(`/api/deals/aggregates${search}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch deal aggregates");
      return res.json();
    },
    staleTime: STALE_TIMES.short,
    gcTime: CACHE_TIMES.medium,
    placeholderData: keepPreviousData,
  });
}

/**
 * Legacy hook: returns the flat deals array for backward compatibility.
 * Fetches page 1 with pageSize=100 (capped — pageSize=1000 was loading
 * the entire deals table on every consumer mount, which is the kind of
 * unbounded query that makes pages feel sluggish on cold cache or
 * cellular). UIs that need server-paginated access should use
 * useDealsPaginated. The queryKey is intentionally bare ['/api/deals']
 * so write-side mutation invalidations still cascade through.
 */
export function useDeals() {
  return useQuery<Deal[]>({
    queryKey: ['/api/deals'],
    queryFn: async () => {
      const res = await fetch('/api/deals?page=1&pageSize=100', { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch deals");
      const json = await res.json();
      return json.data ?? json;
    },
    staleTime: STALE_TIMES.short,
    gcTime: CACHE_TIMES.medium,
  });
}

export function useDeal(id: number) {
  return useQuery<Deal>({
    queryKey: ['/api/deals', id],
    enabled: !!id,
  });
}

export function useCreateDeal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (data: Omit<InsertDeal, 'organizationId'>) => {
      const res = await apiRequest("POST", "/api/deals", data);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/deals'] });
      queryClient.invalidateQueries({ queryKey: ["/api/onboarding/checklist-status"] });
      queryClient.invalidateQueries({ queryKey: ["/api/today"] }); // F-11-1: Today door key (create parity with delete)
      toast({
        title: "Success",
        description: "Deal created successfully.",
      });
    },
    onError: (error) => {
      // A refused create says why, in the server's own words.
      toast({
        title: getErrorTitle(error),
        description: refusalMessage(error),
        variant: "destructive",
      });
    },
  });
}

export function useUpdateDeal() {
  // Optimistic deal update — primary use case is stage/status drag-and-drop
  // on the deals board, where instant feedback is critical. Backed by the
  // useOptimisticUpdate factory (client/src/lib/optimistic-mutation.ts).
  // `contractSignedAttested`: the operator's attestation, sent with a move to
  // in_escrow, that the agreement was signed outside AcreOS (DEFECT-0232).
  return useOptimisticUpdate<{ id: number; contractSignedAttested?: boolean } & Partial<InsertDeal>, Deal>({
    mutationFn: async ({ id, ...data }) => {
      const res = await apiRequest("PUT", `/api/deals/${id}`, data);
      return res.json();
    },
    listKeys: [["/api/deals"]],
    // F-11-1: stage/status change moves the deal in the Today feed; closing a sale marks its property sold;
    // a new price or closing date can leave a contract behind.
    extraInvalidateKeys: [["/api/today"], ["/api/generated-documents"], ["/api/documents/overview"], ...SALE_KEYS],
    skipInvalidate: isPaidCompsRead,
    detailKey: ({ id }) => ["/api/deals", id],
    getId: ({ id }) => id,
    successToast: { title: "Success", description: "Deal updated successfully." },
    // Said here, not by the caller: a swiped card has already left its column
    // (and unmounted) when the refusal arrives.
    describeError: refusalMessage,
  });
}

export function useDeleteDeal() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (id: number) => {
      // Single deletion uses the same mounted permission/scoping path as bulk deletion.
      const res = await apiRequest("POST", "/api/deals/bulk-delete", { ids: [id] });
      if (!res.ok) throw new Error(`${res.status}: Failed to delete deal`);
    },
    onSuccess: (_data, id) => {
      // Mirrors the leads-delete fix (commit 26c20669). A bare /api/deals
      // invalidation leaves dashboard widgets (stats, intelligence,
      // today-priorities) holding stale rows, plus the per-deal detail
      // cache still exists if the user navigates back to it.
      queryClient.invalidateQueries({ queryKey: ['/api/deals'] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/today-priorities"] });
      queryClient.invalidateQueries({ queryKey: ["/api/today"] }); // F-11-1: Today door key
      queryClient.removeQueries({ queryKey: ['/api/deals', id] });
      toast({
        title: "Success",
        description: "Deal deleted successfully.",
      });
    },
    onError: (error) => {
      const title = getErrorTitle(error);
      const description = getErrorMessage(error);
      toast({
        title,
        description,
        variant: "destructive",
      });
    },
  });
}

export function useSaveDealAnalysis() {
  // Optimistic analysis save — patches analysisResults into every cached
  // deal list + the detail cache so the UI never shows a stale empty
  // analysis panel after the calc is submitted. Backed by useOptimisticUpdate.
  return useOptimisticUpdate<{ dealId: number; analysisResults: object }, Deal>({
    mutationFn: async ({ dealId, analysisResults }) => {
      const res = await apiRequest("PUT", `/api/deals/${dealId}`, { analysisResults });
      return res.json();
    },
    listKeys: [["/api/deals"]],
    detailKey: ({ dealId }) => ["/api/deals", dealId],
    getId: ({ dealId }) => dealId,
    buildPatch: ({ analysisResults }) => ({ analysisResults }),
    successToast: { title: "Success", description: "Deal analysis saved successfully." },
  });
}

export interface BulkStageUpdatePreview {
  requiresConfirmation: boolean;
  message: string;
  dealsToUpdate: Array<{
    id: number;
    propertyId: number;
    currentStage: string;
    newStage: string;
  }>;
  skippedCount: number;
}

export interface BulkStageUpdateResult {
  success: boolean;
  message: string;
  updatedCount: number;
  skippedCount: number;
  previousStates: Array<{ id: number; previousStage: string }>;
  undoAvailable: boolean;
}

export function useBulkStageUpdate() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  
  return useMutation({
    mutationFn: async ({ ids, newStage, confirmed = false, details = [] }: { 
      ids: number[]; 
      newStage: string; 
      confirmed?: boolean;
      /** Each deal's agreed price and closing date, when the stage asks for them. */
      details?: StageDetails[];
    }): Promise<BulkStageUpdatePreview | BulkStageUpdateResult> => {
      const res = await apiRequest("POST", "/api/deals/bulk-stage-update", { 
        ids, 
        newStage, 
        confirmed,
        details: details.map(stageDetailsBody),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message || "Bulk stage update failed");
      }
      return res.json();
    },
    onSuccess: (data) => {
      if ('success' in data && data.success) {
        queryClient.invalidateQueries({ queryKey: ['/api/deals'] });
        refreshAfterSale(queryClient);
      }
    },
    onError: (error) => {
      const title = getErrorTitle(error);
      const description = getErrorMessage(error);
      toast({
        title,
        description,
        variant: "destructive",
      });
    },
  });
}

/**
 * Advance a deal to the next pipeline stage — drives the SwipeableCard
 * right-swipe gesture on mobile. Uses the dedicated POST endpoint so the
 * server's state-machine logic (DEAL_STATUS_TRANSITIONS) is always the
 * source of truth; we never compute the next stage client-side.
 */
export function useAdvanceDealStage() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (dealId: number) => {
      const res = await apiRequest("POST", `/api/deals/${dealId}/advance-stage`, {});
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error((err as any).message || "Failed to advance stage");
      }
      return res.json() as Promise<{ deal: import("@shared/schema").Deal; previousStatus: string; nextStatus: string }>;
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/deals"] });
      queryClient.invalidateQueries({ queryKey: ["/api/deals", data.deal.id] });
      refreshAfterSale(queryClient);
      toast({
        title: "Stage advanced",
        description: `Deal moved to ${data.nextStatus.replace(/_/g, " ")}.`,
      });
    },
    onError: (error) => {
      // Nothing moved: the swiped card springs back on its own. A refusal says
      // why in the server's words (open closing items are named there).
      toast({
        title: serverSentence(error) ? "Stage not changed" : getErrorTitle(error),
        description: refusalMessage(error),
        variant: "destructive",
      });
    },
  });
}

export function useBulkStageUndo() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  
  return useMutation({
    mutationFn: async (previousStates: Array<{ id: number; previousStage: string }>) => {
      const res = await apiRequest("POST", "/api/deals/bulk-stage-undo", { previousStates });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message || "Undo failed");
      }
      return res.json();
    },
    // Say what was undone — a 207 counts as ok, and "Stage changes have been
    // undone." showed even when nothing was (a double click, or a deal that
    // moved again after the bulk move; audit of 9ed61f4).
    onSuccess: (data: { restoredCount?: number; errors?: Array<{ id: number; error: string }> }) => {
      queryClient.invalidateQueries({ queryKey: ['/api/deals'] });
      refreshAfterSale(queryClient); // undoing a close puts its parcel back too
      const restored = data?.restoredCount ?? 0;
      const skipped = data?.errors?.length ?? 0;
      if (restored === 0) {
        toast({
          title: "Nothing was undone",
          description: skipped > 0 ? data.errors![0].error : "These deals no longer match the move being undone.",
          variant: "destructive",
        });
        return;
      }
      toast({
        title: "Undone",
        description:
          skipped > 0
            ? `${restored} deal(s) moved back; ${skipped} could not be (they changed since).`
            : `${restored} deal(s) moved back.`,
      });
    },
    onError: (error) => {
      const title = getErrorTitle(error);
      const description = getErrorMessage(error);
      toast({
        title,
        description,
        variant: "destructive",
      });
    },
  });
}
