import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { apiRequest, STALE_TIMES, CACHE_TIMES } from "@/lib/queryClient";
import type { Payment } from "@shared/schema";
import type { HandReversalReason } from "@shared/notes/handRecordedPayment";
import type { DISPUTE_LOST_REASON } from "@shared/notes/lostDispute";
import { useOperationKey } from "./use-operation-key";

export function usePayments(noteId?: number) {
  return useQuery<Payment[]>({
    queryKey: ['/api/payments', noteId],
    queryFn: async () => {
      const url = noteId ? `/api/payments?noteId=${noteId}` : '/api/payments';
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch payments");
      return res.json();
    },
    enabled: noteId !== undefined,
    staleTime: STALE_TIMES.short,
    gcTime: CACHE_TIMES.medium,
  });
}

export function useRecordPayment() {
  const queryClient = useQueryClient();
  // Money path. `{ idempotent: true }` minted a NEW key per call, so an
  // operator who saw a timeout and clicked again recorded the payment twice
  // (audit of 92bf405). The key is held across retries of the SAME payment —
  // keyed on what makes it the same payment (note, amount, method), not on
  // the body, whose paymentDate is a fresh timestamp on every click.
  const operationKey = useOperationKey();
  return useMutation({
    // `receivedDate` (YYYY-MM-DD, optional) is the day the money arrived; the
    // late-fee rule measures from it (DEFECT-0265 (3)). It is part of what
    // makes the payment the same payment, as the amount is. So is
    // `extraPrincipal`: the lender says the money is extra principal.
    mutationFn: async (data: { noteId: number; amount: string; paymentMethod: string; receivedDate?: string; extraPrincipal?: true }) => {
      const idempotencyKey = operationKey.keyFor({
        noteId: data.noteId,
        amount: String(data.amount),
        paymentMethod: data.paymentMethod ?? null,
        receivedDate: data.receivedDate ?? null,
        extraPrincipal: data.extraPrincipal ?? false,
      });
      const res = await apiRequest("POST", "/api/payments", data, { idempotencyKey });
      return res.json();
    },
    onSuccess: (_, variables) => {
      operationKey.settle();
      queryClient.invalidateQueries({ queryKey: ['/api/payments', variables.noteId] });
      queryClient.invalidateQueries({ queryKey: ['/api/notes'] });
    },
  });
}

/**
 * Take back a payment recorded by hand. A payment has one reversal on the
 * server, so a retry needs no Idempotency-Key: it answers with the first one.
 */
export function useReversePayment() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ paymentId, reason }: { paymentId: number; reason: HandReversalReason | typeof DISPUTE_LOST_REASON }) => {
      const res = await apiRequest("POST", `/api/payments/${paymentId}/reverse`, { reason });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ['/api/payments'] });
      queryClient.invalidateQueries({ queryKey: ['/api/notes'] });
      queryClient.invalidateQueries({ queryKey: ['/api/finance/portfolio-summary'] });
    },
  });
}
