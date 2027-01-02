/**
 * Deletes a rehab project made by mistake, after asking. The server keeps one
 * with real records on it, and its own words say which ones they are.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { navigate } from "wouter/use-browser-location";
import { Trash2 } from "lucide-react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Button } from "@/components/ui/button";
import { useToast } from "@/hooks/use-toast";
import { refusalMessage } from "@/lib/error-utils";
import { apiRequest, queryClient } from "@/lib/queryClient";

interface Props {
  rehabId: string;
  name: string;
  /** Everything else that shows this project reads again. */
  onDeleted: () => void;
}

export function DeleteProject({ rehabId, name, onDeleted }: Props) {
  const { toast } = useToast();
  const [asking, setAsking] = useState(false);
  const remove = useMutation({
    mutationFn: () => apiRequest("DELETE", `/api/rehabs/${rehabId}`),
    onSuccess: () => {
      toast({ title: "Project deleted", description: `${name} is off your rehabs list.` });
      navigate("/rehabs");
      queryClient.removeQueries({ queryKey: ["/api/rehabs", rehabId] });
      queryClient.invalidateQueries({ queryKey: ["/api/tasks"] });
      onDeleted();
    },
    onError: (error) => toast({ title: "The project wasn't deleted", description: refusalMessage(error), variant: "destructive" }),
  });
  return (
    <>
      <Button variant="outline" size="sm" className="h-8 text-xs" onClick={() => setAsking(true)} disabled={remove.isPending} data-testid="button-delete-project">
        <Trash2 className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
        {remove.isPending ? "Deleting…" : "Delete project"}
      </Button>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Delete ${name}?`}
        description="This is for a project made by mistake. Its lines, photos, draws, bids and tasks are deleted with it, and this can't be undone here. The property stays. A project with real spending, payments or change orders on it is kept, and you'll be told why."
        confirmLabel="Delete project"
        isLoading={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </>
  );
}
