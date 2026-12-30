/**
 * Edit a property: the details the add form took, plus the ones that only come
 * later (status, purchase date, list price, sold price and date). Saves through
 * PUT /api/properties/:id with the changed fields only.
 */
import { useState } from "react";
import { useForm, type ControllerRenderProps } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, Pencil } from "lucide-react";
import { propertyEditFormSchema, type PropertyEditForm } from "@shared/forms/entity-forms";
import { PROPERTY_STATUSES, PROPERTY_STATUS_LABELS } from "@shared/lifecycle/property-statuses";
import { changedPropertyFields, propertyToEditForm, type EditableProperty } from "@/lib/propertyEdit";
import { isPaidCompsRead } from "@/lib/propertyReads";
import { apiRequest } from "@/lib/queryClient";
import { serverSentence } from "@/lib/error-utils";
import { useToast } from "@/hooks/use-toast";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalDescription,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
} from "@/components/ui/responsive-modal";

export function EditPropertyButton({ property, className }: { property: EditableProperty; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        type="button"
        variant="outline"
        className={className}
        onClick={() => setOpen(true)}
        data-testid="button-edit-property"
      >
        <Pencil className="w-4 h-4 mr-2" aria-hidden="true" />
        Edit property
      </Button>
      <ResponsiveModal open={open} onOpenChange={setOpen}>
        <ResponsiveModalContent className="sm:max-w-[600px] max-h-[90vh] overflow-y-auto">
          <ResponsiveModalHeader>
            <ResponsiveModalTitle>Edit property</ResponsiveModalTitle>
            <ResponsiveModalDescription>Only the fields you change are saved.</ResponsiveModalDescription>
          </ResponsiveModalHeader>
          {open && <PropertyEditFields property={property} onDone={() => setOpen(false)} />}
        </ResponsiveModalContent>
      </ResponsiveModal>
    </>
  );
}

type TextField = Exclude<keyof PropertyEditForm, "status" | "description">;
interface InputOptions {
  type?: "number" | "date";
  decimal?: boolean;
  required?: boolean;
}

/** The `render` of a labelled text input. */
function textInput(label: string, { type, decimal, required }: InputOptions = {}) {
  return function TextInputRender({ field }: { field: ControllerRenderProps<PropertyEditForm, TextField> }) {
    return (
      <FormItem>
        <FormLabel>
          {label}
          {required && <span className="text-destructive" aria-label="required"> *</span>}
        </FormLabel>
        <FormControl>
          <Input
            {...field}
            value={field.value ?? ""}
            type={type ?? "text"}
            step={type === "number" ? "any" : undefined}
            inputMode={decimal ? "decimal" : undefined}
            autoComplete="off"
            data-testid={`input-edit-${field.name}`}
          />
        </FormControl>
        <FormMessage />
      </FormItem>
    );
  };
}

function PropertyEditFields({ property, onDone }: { property: EditableProperty; onDone: () => void }) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  // The version being edited, fixed when the form opened: a refetch behind the
  // form must not change what counts as "changed".
  const [before] = useState(() => propertyToEditForm(property));
  const form = useForm<PropertyEditForm>({
    resolver: zodResolver(propertyEditFormSchema),
    defaultValues: before,
  });
  const now = form.watch();
  const held = ["owned", "listed", "sold"].includes(now.status);
  const showPurchaseDate = held || !!now.purchaseDate;
  const showListPrice = held || !!now.listPrice;
  const showSale = now.status === "sold" || !!now.soldPrice || !!now.soldDate;
  // A row saved with a value that is not a status keeps showing it until changed.
  const oldStatus = (PROPERTY_STATUSES as readonly string[]).includes(before.status) ? null : before.status;

  const save = useMutation({
    mutationFn: async (body: Record<string, string | null>) => {
      const res = await apiRequest("PUT", `/api/properties/${property.id}`, body);
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/properties"], predicate: (q) => !isPaidCompsRead(q.queryKey) });
      queryClient.invalidateQueries({ queryKey: [`/api/properties/${property.id}`] });
      queryClient.invalidateQueries({ queryKey: ["/api/today"] });
      // A sale or a cost recorded here shows on the parent's lots and in Finance.
      queryClient.invalidateQueries({ queryKey: ["/api/parcels"], predicate: (q) => q.queryKey[2] === "subdivision" || q.queryKey[2] === "basis-allocation" });
      queryClient.invalidateQueries({ queryKey: ["/api/lots/economics-summary"] });
      queryClient.invalidateQueries({ queryKey: ["/api/finance/portfolio-summary"] });
      // New coordinates put the flood and wetlands checks back to "needs a check".
      queryClient.invalidateQueries({ queryKey: ["/api/due-diligence", property.id] });
      toast({ title: "Property saved" });
      onDone();
    },
    onError: (error: unknown) => {
      toast({
        title: "Couldn't save the property",
        description: serverSentence(error) || "Nothing was changed. Your edits are still here, so you can try again.",
        variant: "destructive",
      });
    },
  });

  const onSubmit = (after: PropertyEditForm) => {
    const body = changedPropertyFields(before, after);
    if (Object.keys(body).length === 0) return onDone();
    save.mutate(body);
  };

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4 pt-4" noValidate data-testid="form-edit-property">
        <FormField
          control={form.control}
          name="status"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Status</FormLabel>
              <Select value={field.value} onValueChange={field.onChange}>
                <FormControl>
                  <SelectTrigger data-testid="select-edit-status">
                    <SelectValue />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  {oldStatus && <SelectItem value={oldStatus}>{oldStatus.replace(/_/g, " ")} (old value)</SelectItem>}
                  {PROPERTY_STATUSES.map((s) => (
                    <SelectItem key={s} value={s}>{PROPERTY_STATUS_LABELS[s]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FormMessage />
            </FormItem>
          )}
        />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <FormField control={form.control} name="apn" render={textInput("APN", { required: true })} />
          <FormField control={form.control} name="sizeAcres" render={textInput("Acres", { decimal: true, required: true })} />
          <FormField control={form.control} name="county" render={textInput("County", { required: true })} />
          <FormField control={form.control} name="state" render={textInput("State", { required: true })} />
          <FormField control={form.control} name="address" render={textInput("Address")} />
          <FormField control={form.control} name="city" render={textInput("City")} />
          <FormField control={form.control} name="zip" render={textInput("ZIP")} />
          <FormField control={form.control} name="zoning" render={textInput("Zoning")} />
          <FormField control={form.control} name="latitude" render={textInput("Latitude")} />
          <FormField control={form.control} name="longitude" render={textInput("Longitude")} />
          <FormField control={form.control} name="purchasePrice" render={textInput("Purchase price (USD)", { type: "number", decimal: true })} />
          {showPurchaseDate && <FormField control={form.control} name="purchaseDate" render={textInput("Purchase date", { type: "date" })} />}
          <FormField control={form.control} name="marketValue" render={textInput("Market value (USD)", { type: "number", decimal: true })} />
          {showListPrice && <FormField control={form.control} name="listPrice" render={textInput("List price (USD)", { type: "number", decimal: true })} />}
          {showSale && <FormField control={form.control} name="soldPrice" render={textInput("Sold price (USD)", { type: "number", decimal: true })} />}
          {showSale && <FormField control={form.control} name="soldDate" render={textInput("Sold date", { type: "date" })} />}
        </div>
        <FormField
          control={form.control}
          name="description"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Description</FormLabel>
              <FormControl>
                <Textarea {...field} value={field.value ?? ""} data-testid="input-edit-description" />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />
        <Button type="submit" className="w-full min-h-[44px] pointer-fine:md:min-h-9" disabled={save.isPending} data-testid="button-save-property">
          {save.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />}
          Save changes
        </Button>
      </form>
    </Form>
  );
}
