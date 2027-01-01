/**
 * Change a listing: its price, words, terms or photos. The route existed with
 * no screen (until 2026-12-31), so a wrong price meant deleting the listing and
 * typing it again.
 */
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation } from "@tanstack/react-query";
import { useForm, type Resolver } from "react-hook-form";
import type { PropertyListing } from "@shared/schema";
import { listingFormSchema } from "@shared/forms/entity-forms";
import { ListingForm, listingAsForm, listingToSend, type ListingFormValues } from "@/components/listings/listing-form";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useToast } from "@/hooks/use-toast";
import { refusalMessage } from "@/lib/error-utils";
import { apiRequest, queryClient } from "@/lib/queryClient";

export function EditListingDialog({ listing, onClose }: { listing: PropertyListing; onClose: () => void }) {
  const { toast } = useToast();
  const form = useForm<ListingFormValues>({
    resolver: zodResolver(listingFormSchema) as Resolver<ListingFormValues>,
    defaultValues: listingAsForm(listing),
  });
  const isOut = listing.status !== "draft" || (listing.syndicationTargets ?? []).length > 0;

  const save = useMutation({
    mutationFn: (values: ListingFormValues) => apiRequest("PUT", `/api/listings/${listing.id}`, listingToSend(values, listing)),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/listings"] });
      toast({ title: "Listing saved", ...(isOut && { description: "Ads you already posted keep the old details until you change them there." }) });
      onClose();
    },
    onError: (error) => {
      toast({ title: "Couldn't save the listing", description: `${refusalMessage(error)} What you typed is still in the form.`, variant: "destructive" });
    },
  });

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Change this listing</DialogTitle>
          <DialogDescription>
            {isOut
              ? "This changes the listing here. Ads you already posted on other sites keep the old details: change them there, or publish again for fresh text."
              : "Nothing has been posted yet."}
          </DialogDescription>
        </DialogHeader>
        <ListingForm form={form} onSubmit={(values) => save.mutate(values)} onCancel={onClose} isSaving={save.isPending} />
      </DialogContent>
    </Dialog>
  );
}
