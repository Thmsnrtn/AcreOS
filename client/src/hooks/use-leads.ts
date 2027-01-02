import React from "react";
import { useQuery, useQueries, useMutation, useQueryClient, useInfiniteQuery, keepPreviousData, type QueryClient } from "@tanstack/react-query";
import { WHERE_DELETED_LEADS_ARE } from "@shared/leads/deletedLeads";
import { api, buildUrl, type InsertLead } from "@shared/routes";
import type { Lead } from "@shared/schema";
import { apiRequest, ApiError, STALE_TIMES, CACHE_TIMES, throwIfResNotOk } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { getErrorMessage, getErrorTitle, refusalMessage } from "@/lib/error-utils";
import { useOptimisticUpdate } from "@/lib/optimistic-mutation";

// Page size used when walking /api/leads/paginated to build the legacy
// flat-list cache. The route clamps `limit` to 100 (DEFECT-0169): this asked
// for 250 and was served 100, so every figure derived from 250 was wrong.
const LEGACY_PAGE_SIZE = 100;
// Hard ceiling on auto-pagination. Beyond this the legacy hook stops and
// the caller should reach for useLeadsPaginated() or the cursor hook
// directly. The hook reports `total` and `isPartial`, so a caller that
// shows a count or offers a choice can say when the list is shorter than
// the book instead of presenting the first 4,000 as all of it.
const LEGACY_MAX_PAGES = 40;
export const LEGACY_LEAD_CEILING = LEGACY_PAGE_SIZE * LEGACY_MAX_PAGES; // 4,000

export interface PaginatedLeadsResponse {
  data: any[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

/**
 * Fetch leads with server-side pagination.
 * Returns { data, total, page, pageSize, totalPages }.
 */
export function useLeadsPaginated(params: { page: number; pageSize: number; sortBy?: string; sortOrder?: string; stage?: string; assignedTo?: string; q?: string }) {
  const queryParams = new URLSearchParams();
  queryParams.set("page", String(params.page));
  queryParams.set("pageSize", String(params.pageSize));
  if (params.sortBy) queryParams.set("sortBy", params.sortBy);
  if (params.sortOrder) queryParams.set("sortOrder", params.sortOrder);
  if (params.stage) queryParams.set("stage", params.stage);
  if (params.assignedTo) queryParams.set("assignedTo", params.assignedTo);
  if (params.q && params.q.trim()) queryParams.set("q", params.q.trim());
  const url = `${api.leads.list.path}?${queryParams.toString()}`;

  return useQuery<PaginatedLeadsResponse>({
    queryKey: [api.leads.list.path, "paginated", params.page, params.pageSize, params.sortBy, params.sortOrder, params.stage, params.assignedTo, params.q],
    queryFn: async () => {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json();
    },
    staleTime: STALE_TIMES.short,
    gcTime: CACHE_TIMES.medium,
    placeholderData: keepPreviousData,
  });
}

/**
 * Legacy hook: returns the flat leads array for backward compatibility.
 *
 * The previous implementation hard-capped this at `?page=1&pageSize=100`,
 * which meant any org with >100 leads silently truncated the list. Every
 * consumer felt it: MobileLeadList's "Hot" filter ran over only the first
 * 100 (so on a 1,000-lead org, ~95% of hot leads disappeared), the
 * command-palette search missed any name on page 2+, the dashboard
 * "active leads" KPI under-counted, and today.tsx's decision-queue
 * derivation walked an arbitrary slice.
 *
 * Replacement: a useInfiniteQuery that walks /api/leads/paginated via
 * cursor pages, then flattens to the array shape every caller already
 * expects via `data`. The walk is auto-driven (fetchNextPage chained as
 * long as hasMore && page count < LEGACY_MAX_PAGES) so consumers don't
 * have to know about pagination. Past LEGACY_LEAD_CEILING (4,000) the walk
 * stops; `total` is the server's count of the whole permitted book and
 * `isPartial` says the list in `data` is shorter than it (DEFECT-0169).
 * A picker must not be built on this hook — use LeadCombobox, which
 * searches on the server — and a by-id lookup uses useLeadsByIds.
 */
export function useLeads() {
  const PAGINATED_URL = "/api/leads/paginated";

  // Distinct cache key so the new useInfiniteQuery shape ({pages, pageParams})
  // doesn't fight every other consumer that stores Lead[] under the bare
  // ["/api/leads"] key (decision-queue, pipeline, inbox, ops-dashboard,
  // the command palette — all have their own normalize-to-array queryFns
  // that would crash on the infinite-query envelope). Existing
  // `invalidateQueries({queryKey: ["/api/leads"]})` calls still match
  // this key by react-query's default prefix semantics.
  const query = useInfiniteQuery({
    queryKey: [api.leads.list.path, "infinite-flat"],
    queryFn: async ({ pageParam }) => {
      const cursor = pageParam as string | undefined;
      const url = new URL(PAGINATED_URL, window.location.origin);
      url.searchParams.set("limit", String(LEGACY_PAGE_SIZE));
      if (cursor) url.searchParams.set("cursor", cursor);
      const res = await fetch(url.toString(), { credentials: "include" });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json() as Promise<{
        data: any[];
        nextCursor: string | null;
        hasMore: boolean;
        total: number;
      }>;
    },
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage, allPages) => {
      // Stop at the hard ceiling — beyond LEGACY_MAX_PAGES the consumer
      // should be using the explicitly-paginated hook.
      if (allPages.length >= LEGACY_MAX_PAGES) return undefined;
      return lastPage.hasMore ? lastPage.nextCursor ?? undefined : undefined;
    },
    staleTime: STALE_TIMES.short,
    gcTime: CACHE_TIMES.medium,
    // The shared queryKey "/api/leads" is read by other call sites
    // (command-palette, UniversalTabs) whose own queryFns store different
    // shapes (sometimes a bare array, sometimes a paginated object). We
    // normalize to ALWAYS surface a flat array via `data`, defending
    // against both the new paginated shape and any legacy fallback.
    select: (raw: unknown): { rows: any[]; total: number | undefined } => {
      if (Array.isArray(raw)) return { rows: raw, total: undefined };
      const asPaginated = raw as { pages?: unknown[] } | undefined;
      if (Array.isArray(asPaginated?.pages)) {
        const rows: any[] = [];
        for (const page of asPaginated!.pages!) {
          const pageData = (page as { data?: unknown }).data;
          if (Array.isArray(pageData)) rows.push(...pageData);
        }
        const first = asPaginated!.pages![0] as { total?: unknown } | undefined;
        return { rows, total: typeof first?.total === "number" ? first.total : undefined };
      }
      // Defensive — any stray-shape cache (older command-palette write,
      // bare `{ data: [...] }` from somewhere) still flattens to an array.
      const data = (raw as { data?: unknown })?.data;
      return { rows: Array.isArray(data) ? data : [], total: undefined };
    },
  });

  // Walk the rest of the pages automatically so consumers see the full
  // list without driving an IntersectionObserver themselves. This is the
  // "legacy" hook's whole contract — flat array of leads in `data`.
  //
  // The `select` above reshapes `query.data` to an array, so we count
  // pages via the (flattened) length / page size approximation. The
  // hasNextPage flag from react-query carries the real authority for
  // whether another page is reachable; the count is only the LEGACY cap.
  const rows = query.data?.rows;
  const flatLength = rows?.length ?? 0;
  React.useEffect(() => {
    if (
      query.hasNextPage &&
      !query.isFetchingNextPage &&
      !query.isFetching &&
      flatLength < LEGACY_PAGE_SIZE * LEGACY_MAX_PAGES
    ) {
      void query.fetchNextPage();
    }
    // We deliberately depend on the booleans + flat length rather than
    // `query` itself so the effect re-fires after each page lands.
  }, [
    query.hasNextPage,
    query.isFetchingNextPage,
    query.isFetching,
    flatLength,
    query.fetchNextPage,
  ]);

  const total = query.data?.total;
  return {
    ...query,
    data: rows,
    /** The server's count of the whole permitted book (undefined until read). */
    total,
    /** `data` is shorter than the book: still walking, or past the ceiling. */
    isPartial: total !== undefined && flatLength < total,
  };
}

/**
 * Leads by their ids, each read on its own (DEFECT-0169). A lookup joined
 * against useLeads() came back missing for any lead past the ceiling, so a
 * note's borrower printed as "Borrower #N". Shares the ["/api/leads",
 * "by-id", id] key with the inbox and offers lookups.
 */
export function useLeadsByIds(ids: Array<number | null | undefined>) {
  const wanted = [...new Set(ids.filter((v): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0))].sort((a, b) => a - b);
  const results = useQueries({
    queries: wanted.map((id) => ({
      queryKey: [api.leads.list.path, "by-id", id],
      queryFn: async (): Promise<Lead> => {
        const res = await apiRequest("GET", buildUrl(api.leads.get.path, { id }));
        return (await res.json()) as Lead;
      },
      staleTime: STALE_TIMES.short,
    })),
  });
  const byId = new Map<number, Lead>();
  results.forEach((r, i) => {
    if (r.data && r.data.id === wanted[i]) byId.set(wanted[i], r.data);
  });
  return { byId, isError: results.some((r) => r.isError), isLoading: results.some((r) => r.isLoading) };
}

export function useLead(id: number) {
  return useQuery({
    queryKey: [api.leads.get.path, id],
    queryFn: async () => {
      const url = buildUrl(api.leads.get.path, { id });
      const res = await fetch(url, { credentials: "include" });
      if (res.status === 404) return null;
      if (!res.ok) await throwIfResNotOk(res);
      return api.leads.get.responses[200].parse(await res.json());
    },
    enabled: !!id,
  });
}

export function useCreateLead() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (data: Omit<InsertLead, 'organizationId'>) => {
      const res = await fetch(api.leads.create.path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(data),
        credentials: "include",
      });
      if (!res.ok) {
        // Carry the server's own sentence (a duplicate, a plan limit, a bad
        // field) as an ApiError so the caller can show WHY, not "Failed".
        const body = await res.json().catch(() => null);
        const sent = body && typeof body.message === "string" && body.message.trim() ? body.message : "The lead could not be saved. Nothing was created.";
        throw new ApiError(res.status, sent, body);
      }
      return api.leads.create.responses[201].parse(await res.json());
    },
    onSuccess: () => {
      // F-D20: invalidate AND force refetch — the paginated list uses
      // keepPreviousData, so a passive invalidation leaves the user staring
      // at the old list (without their new lead) until the user navigates.
      // refetchType: "active" forces an immediate refetch on any mounted
      // query matching the prefix.
      queryClient.invalidateQueries({
        queryKey: [api.leads.list.path],
        refetchType: "active",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/onboarding/checklist-status"] });
      // Audit F-11-1 (completeness pass): the Today door reads /api/today and
      // surfaces an unscored-lead nudge — a freshly created lead is exactly
      // that, so the create path must invalidate it too (delete already did).
      queryClient.invalidateQueries({ queryKey: ["/api/today"] });
      toast({
        title: "Success",
        description: "Lead created successfully.",
      });
    },
    onError: (error) => {
      toast({
        title: getErrorTitle(error),
        description: refusalMessage(error),
        variant: "destructive",
      });
    },
  });
}

export function useUpdateLead() {
  // Optimistic update: instantly reflect the new lead state (e.g. "contacted",
  // status change, score) across every cached leads query. Snapshot the
  // previous cache and roll it back on error. Backed by the
  // useOptimisticUpdate factory (client/src/lib/optimistic-mutation.ts).
  return useOptimisticUpdate<{ id: number } & Partial<InsertLead>>({
    mutationFn: async ({ id, ...updates }) => {
      const url = buildUrl(api.leads.update.path, { id });
      const res = await fetch(url, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(updates),
        credentials: "include",
      });
      if (!res.ok) await throwIfResNotOk(res);
      return api.leads.update.responses[200].parse(await res.json());
    },
    listKeys: [[api.leads.list.path]],
    // Audit F-11-1 (completeness pass): a status/score change moves the lead
    // in the Today door's priority feed — invalidate /api/today too. A corrected
    // name can leave a contract with the old one.
    extraInvalidateKeys: [["/api/today"], ["/api/generated-documents"], ["/api/documents/overview"]],
    detailKey: ({ id }) => [api.leads.get.path, id],
    getId: ({ id }) => id,
    successToast: { title: "Success", description: "Lead updated successfully." },
    describeError: refusalMessage,
  });
}

/** Brings one deleted lead back, and everything that counts or lists leads with it. Throws when it is refused. */
async function restoreLead(queryClient: QueryClient, id: number): Promise<void> {
  await apiRequest("PATCH", `/api/leads/${id}/restore`);
  for (const key of [api.leads.list.path, "/api/leads/deleted", "/api/dashboard/stats", "/api/dashboard/today-priorities", "/api/today", "/api/leads/aging"]) {
    queryClient.invalidateQueries({ queryKey: [key] });
  }
}

export function useRestoreLead() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  // allow-no-invalidation: restoreLead does it, for this and for Undo.
  return useMutation({
    mutationFn: (id: number) => restoreLead(queryClient, id),
    onSuccess: () => toast({ title: "Lead restored", description: "It's back in your leads." }),
    onError: (error) => toast({ title: "Couldn't restore that lead", description: refusalMessage(error), variant: "destructive" }),
  });
}

export function useDeleteLead() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (id: number) => {
      const res = await fetch(`/api/leads/${id}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) throw new Error(`${res.status}: Failed to delete lead`);
      return id;
    },
    onSuccess: (_data, id) => {
      // Invalidate every consumer that displays lead counts or lists. The
      // /leads list refreshing alone isn't enough — /today's overdue tile,
      // /today's decision queue, the leads-aging chart, and the dashboard
      // KPI strip all derive from separate queries. Without these the
      // founder sees the deleted lead persist in the dashboard count
      // (caught 2026-05-12: "I deleted 17 sample leads, they never
      // disappeared from the dashboard").
      queryClient.invalidateQueries({ queryKey: [api.leads.list.path] });
      queryClient.invalidateQueries({ queryKey: ["/api/leads/deleted"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/stats"] });
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/today-priorities"] });
      // Audit F-11-1: the Today door reads /api/today (not today-priorities);
      // without this the primary customer door goes stale after a mutation.
      queryClient.invalidateQueries({ queryKey: ["/api/today"] });
      queryClient.invalidateQueries({ queryKey: ["/api/leads/aging"] });
      queryClient.removeQueries({ queryKey: [api.leads.get.path, id] });
      toast({
        title: "Lead deleted",
        description: WHERE_DELETED_LEADS_ARE,
        action: React.createElement("button", {
          className: "shrink-0 rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted",
          onClick: async () => {
            // restoreLead throws when the server refuses, so a restore that
            // didn't happen is said to the person who pressed Undo.
            try {
              await restoreLead(queryClient, id);
            } catch (err) {
              toast({
                title: "Couldn't undo that",
                description: `${refusalMessage(err)} The lead is still deleted. ${WHERE_DELETED_LEADS_ARE}`,
                variant: "destructive",
              });
            }
          },
        }, "Undo") as any,
        duration: 10000,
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

/**
 * Re-run the Betty score for a lead and invalidate every dependent cache.
 *
 * Replaces two duplicate mutations in pages/leads.tsx (the score-details
 * modal and the row dropdown menu). Both previously invalidated only
 * ['/api/leads'] and missed:
 *   - the per-lead detail cache (header score badge stays old)
 *   - the score-history query (timeline chart stays stale)
 */
export function useRescoreLead() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (leadId: number) => {
      const res = await apiRequest("POST", `/api/leads/${leadId}/betty-score`, { triggerSource: "manual" });
      if (!res.ok) throw new Error("Failed to rescore lead");
      return res.json();
    },
    onSuccess: (_data, leadId) => {
      queryClient.invalidateQueries({ queryKey: [api.leads.list.path] });
      queryClient.invalidateQueries({ queryKey: [api.leads.get.path, leadId] });
      queryClient.invalidateQueries({ queryKey: ["/api/leads", leadId, "score-history"] });
      toast({
        title: "Lead rescored",
        description: "The lead score has been updated.",
      });
    },
    onError: () => {
      toast({
        title: "Couldn't rescore lead",
        description: "The existing score is unchanged. Try again.",
        variant: "destructive",
      });
    },
  });
}

export interface AgingLead {
  id: number;
  firstName: string;
  lastName: string;
  nurturingStage: string;
  score: number | null;
  lastContactedAt: string | null;
  daysSinceContact: number;
  urgency: 'urgent' | 'warning' | 'info';
}

export function useAgingLeads() {
  return useQuery<AgingLead[]>({
    queryKey: ['/api/leads/aging'],
    queryFn: async () => {
      const res = await fetch('/api/leads/aging', { credentials: "include" });
      if (!res.ok) await throwIfResNotOk(res);
      return res.json();
    },
  });
}
