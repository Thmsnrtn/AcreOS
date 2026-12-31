import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useToast } from "@/hooks/use-toast";
import { refusalMessage } from "@/lib/error-utils";
import { apiRequest } from "@/lib/queryClient";

/** Remove a saved A/B test record. */
export function useDeleteAbTest() {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  return useMutation({
    mutationFn: async (testId: number) => {
      await apiRequest("DELETE", `/api/ab-tests/${testId}`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/ab-tests"] });
      toast({ title: "A/B test deleted" });
    },
    onError: (err) => {
      toast({ title: "Couldn't delete the A/B test", description: refusalMessage(err), variant: "destructive" });
    },
  });
}
