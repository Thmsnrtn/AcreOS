import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { api, type InsertNote } from "@shared/routes";
import { toast } from "@/hooks/use-toast";

export function useNotes() {
  return useQuery({
    queryKey: [api.notes.list.path],
    queryFn: async () => {
      const res = await fetch(api.notes.list.path, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch notes");
      return api.notes.list.responses[200].parse(await res.json());
    },
  });
}

export function useCreateNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (data: Omit<InsertNote, 'organizationId'>) => {
      const res = await fetch(api.notes.create.path, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...data,
          startDate: new Date(data.startDate),
        }),
        credentials: "include",
      });
      if (!res.ok) {
        // Carry the server's own sentence (a usury limit, a plan limit) to
        // the form; a bare "Failed to create note" hid the reason.
        const body = await res.json().catch(() => null);
        const message = body && typeof body.message === "string" && body.message.trim() ? body.message : null;
        throw new Error(message ?? "The note could not be saved. Nothing was created.");
      }
      return api.notes.create.responses[201].parse(await res.json());
    },
    // Optimistic insert so the note appears instantly in any list view
    // (lead/property/deal note tabs). We tag the optimistic row with a
    // negative id so the real server id from the create response wins
    // on the subsequent invalidation.
    onMutate: async (data) => {
      await queryClient.cancelQueries({ queryKey: [api.notes.list.path] });
      const previous = queryClient.getQueryData<any[]>([api.notes.list.path]);
      const optimistic = {
        ...data,
        id: -Date.now(),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        _optimistic: true,
      };
      if (Array.isArray(previous)) {
        queryClient.setQueryData([api.notes.list.path], [optimistic, ...previous]);
      } else {
        queryClient.setQueryData([api.notes.list.path], [optimistic]);
      }
      return { previous };
    },
    onError: (_err, _data, context) => {
      if (context?.previous !== undefined) {
        queryClient.setQueryData([api.notes.list.path], context.previous);
      }
    },
    onSettled: () => {
      queryClient.invalidateQueries({ queryKey: [api.notes.list.path] });
      queryClient.invalidateQueries({ queryKey: ["/api/onboarding/checklist-status"] });
    },
  });
}

/** The server's reason for refusing a note edit. `needsConfirm`: it will save once the person says the records on the note are the new borrower's. */
export class NoteUpdateRefused extends Error {
  constructor(message: string, readonly needsConfirm: boolean) {
    super(message);
  }
}

/** Who owes a note and its late-fee terms. A field left out is left as it is. */
export function useUpdateNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ id, ...changes }: { id: number; borrowerId?: number | null; lateFee?: string; gracePeriodDays?: number | null; recordsAreTheirs?: true }) => {
      const res = await fetch(`/api/notes/${id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(changes),
        credentials: "include",
      });
      if (!res.ok) {
        // The server's own sentence: why a borrower may not be changed, say.
        const body = await res.json().catch(() => null);
        const message = body && typeof body.message === "string" && body.message.trim() ? body.message : null;
        throw new NoteUpdateRefused(message ?? "The note could not be saved. Nothing was changed.", body?.details?.code === "BORROWER_RECORDS_UNCONFIRMED");
      }
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [api.notes.list.path] }),
  });
}

export function useDeleteNote() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (id: number) => {
      const res = await fetch(`/api/notes/${id}`, {
        method: "DELETE",
        credentials: "include",
      });
      if (!res.ok) {
        // The server's own sentence: a payment on the note still clearing, say.
        const body = await res.json().catch(() => null);
        const message = body && typeof body.message === "string" && body.message.trim() ? body.message : null;
        throw new Error(message ?? "Something went wrong. Nothing was changed.");
      }
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [api.notes.list.path] });
    },
    onError: (error) => toast({ title: "The note wasn't deleted", description: error.message, variant: "destructive" }),
  });
}
