import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { useOptimisticUpdate } from "@/lib/optimistic-mutation";
import { isPaidCompsRead, SALE_KEYS } from "@/lib/propertyReads";
import type { ChecklistTemplate, DealChecklist, DealChecklistItem } from "@shared/schema";
import { stageDetailsBody, type StageDetails } from "@/components/deals/StageDetailsDialog";

interface DealChecklistWithStatus extends DealChecklist {
  completionStatus: {
    completed: number;
    total: number;
    percentage: number;
  };
}

interface StageGateResult {
  canAdvance: boolean;
  incompleteItems: DealChecklistItem[];
}

export function useChecklistTemplates() {
  return useQuery<ChecklistTemplate[]>({
    queryKey: ["/api/checklist-templates"],
  });
}

export function useDealChecklist(dealId: number | null) {
  return useQuery<DealChecklistWithStatus | null>({
    queryKey: ["/api/deals", dealId, "checklist"],
    enabled: !!dealId,
  });
}

export function useApplyChecklistTemplate(dealId: number) {
  return useMutation({
    mutationFn: async (templateId: number) => {
      const res = await apiRequest("POST", `/api/deals/${dealId}/checklist`, { templateId });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/deals", dealId, "checklist"] });
    },
  });
}

export function useUpdateChecklistItem(dealId: number) {
  return useMutation({
    mutationFn: async ({
      itemId,
      checked,
      documentUrl,
      verification,
    }: {
      itemId: string;
      checked?: boolean;
      documentUrl?: string;
      /** The wire-fraud step's evidence (DEFECT-0176). */
      verification?: { phoneNumber: string; numberSource: string; spokeWith: string };
    }) => {
      const res = await apiRequest("PATCH", `/api/deals/${dealId}/checklist/items/${itemId}`, { checked, documentUrl, verification });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/deals", dealId, "checklist"] });
    },
  });
}

export function useStageGate(dealId: number | null) {
  return useQuery<StageGateResult>({
    queryKey: ["/api/deals", dealId, "stage-gate"],
    enabled: !!dealId,
  });
}

/**
 * Deal-stage move with `force`: the deal page's "Close with these open". The
 * items stay open and the price and date go with the close; the server records who closed it and which ones were.
 * Every other stage move goes through `useUpdateDeal`.
 */
export function useUpdateDealStage(dealId: number) {
  return useOptimisticUpdate<{ stage: string; force?: boolean; details?: StageDetails }>({
    mutationFn: async ({ stage, force, details }) => {
      const res = await apiRequest("PATCH", `/api/deals/${dealId}/stage`, { stage, force, details: details && stageDetailsBody(details) });
      return res.json();
    },
    listKeys: [["/api/deals"]],
    detailKey: () => ["/api/deals", dealId],
    getId: () => dealId,
    buildPatch: ({ stage }) => ({ status: stage }),
    extraInvalidateKeys: [["/api/today"], [`/api/deals/${dealId}/track`], ...SALE_KEYS],
    skipInvalidate: isPaidCompsRead,
  });
}
