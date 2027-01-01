/**
 * The fields of a listing, for a new one and for changing one. The property is
 * asked for only on a new listing: the server never moves a listing to another.
 */
import type { UseFormReturn } from "react-hook-form";
import type { z } from "zod";
import { DollarSign, Loader2 } from "lucide-react";
import type { PropertyListing } from "@shared/schema";
import type { listingFormSchema } from "@shared/forms/entity-forms";
import { PropertyCombobox } from "@/components/property-combobox";
import { Button } from "@/components/ui/button";
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { Verbs } from "@/lib/labels";
import { photoUrlsFromText } from "@/lib/listingPhotos";

export type ListingFormValues = z.infer<typeof listingFormSchema>;

const TERMS = [12, 24, 36, 48, 60, 84, 120];

export const EMPTY_LISTING = {
  title: "",
  description: "",
  askingPrice: "",
  minimumPrice: "",
  sellerFinancingAvailable: false,
  downPaymentMin: "",
  monthlyPaymentMin: "",
  interestRate: "9.9",
  termMonths: 60,
  photoUrls: "",
  syndicationTargets: [],
};

/** A saved listing as the form shows it. Terms never saved start as a new listing's do. */
export const listingAsForm = (l: PropertyListing): ListingFormValues => ({
  propertyId: l.propertyId,
  title: l.title,
  description: l.description ?? "",
  askingPrice: String(l.askingPrice),
  minimumPrice: l.minimumPrice ?? "",
  sellerFinancingAvailable: l.sellerFinancingAvailable === true,
  downPaymentMin: l.downPaymentMin ?? "",
  monthlyPaymentMin: l.monthlyPaymentMin ?? "",
  interestRate: l.interestRate ?? EMPTY_LISTING.interestRate,
  termMonths: l.termMonths ?? EMPTY_LISTING.termMonths,
  photoUrls: (l.photos ?? []).map((p) => p.url).join("\n"),
  syndicationTargets: [],
});

/**
 * What to send. The financing terms go only while financing is on: the form
 * starts with a rate and a term filled in, and a cash-only listing saved them.
 */
export function listingToSend(v: ListingFormValues, saved?: PropertyListing) {
  const before = new Map((saved?.photos ?? []).map((p) => [p.url, p]));
  const photos = photoUrlsFromText(v.photoUrls).map((p) => ({ ...before.get(p.url), ...p }));
  return {
    title: v.title,
    description: v.description || null,
    askingPrice: v.askingPrice,
    minimumPrice: v.minimumPrice || null,
    sellerFinancingAvailable: v.sellerFinancingAvailable,
    ...(v.sellerFinancingAvailable && {
      downPaymentMin: v.downPaymentMin || null,
      monthlyPaymentMin: v.monthlyPaymentMin || null,
      interestRate: v.interestRate || null,
      termMonths: v.termMonths || null,
    }),
    photos: photos.length > 0 ? photos : null,
  };
}

export function ListingForm({ form, forNew = false, onSubmit, onCancel, isSaving }: {
  form: UseFormReturn<ListingFormValues>;
  forNew?: boolean;
  onSubmit: (values: ListingFormValues) => void;
  onCancel: () => void;
  isSaving: boolean;
}) {
  const term = form.watch("termMonths");
  const terms = term && !TERMS.includes(term) ? [...TERMS, term].sort((a, b) => a - b) : TERMS;
  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-6">
        {forNew && (
          <FormField
            control={form.control}
            name="propertyId"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Property</FormLabel>
                <FormControl>
                  <PropertyCombobox
                    value={field.value ?? null}
                    onChange={(id) => field.onChange(id)}
                    placeholder="Select a property"
                    aria-label="Property"
                    data-testid="select-property"
                  />
                </FormControl>
                <FormMessage />
              </FormItem>
            )}
          />
        )}

        <FormField
          control={form.control}
          name="title"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Listing title</FormLabel>
              <FormControl>
                <Input
                  data-testid="input-title"
                  placeholder="e.g., Beautiful 5-acre wooded lot"
                  autoCapitalize="words"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <FormField
          control={form.control}
          name="description"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Description</FormLabel>
              <FormControl>
                <Textarea
                  data-testid="input-description"
                  placeholder="Describe the property…"
                  rows={4}
                  autoCapitalize="sentences"
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <div className="grid grid-cols-2 gap-4">
          <FormField
            control={form.control}
            name="askingPrice"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Asking price</FormLabel>
                <div className="relative">
                  <DollarSign className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
                  <FormControl>
                    <Input
                      data-testid="input-asking-price"
                      type="number"
                      inputMode="decimal"
                      className="pl-9 tabular-nums"
                      placeholder="25000"
                      {...field}
                    />
                  </FormControl>
                </div>
                <FormMessage />
              </FormItem>
            )}
          />

          <FormField
            control={form.control}
            name="minimumPrice"
            render={({ field }) => (
              <FormItem>
                <FormLabel>Minimum price (optional)</FormLabel>
                <div className="relative">
                  <DollarSign className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
                  <FormControl>
                    <Input
                      data-testid="input-minimum-price"
                      type="number"
                      inputMode="decimal"
                      className="pl-9 tabular-nums"
                      placeholder="20000"
                      {...field}
                    />
                  </FormControl>
                </div>
                <FormMessage />
              </FormItem>
            )}
          />
        </div>

        <div className="border rounded-md p-4 space-y-4">
          <FormField
            control={form.control}
            name="sellerFinancingAvailable"
            render={({ field }) => (
              <FormItem className="flex items-center justify-between gap-4">
                <div>
                  <FormLabel>Seller financing available</FormLabel>
                  <p className="text-sm text-muted-foreground">
                    Allow buyers to pay over time.
                  </p>
                </div>
                <FormControl>
                  <Switch
                    data-testid="switch-seller-financing"
                    checked={field.value}
                    onCheckedChange={field.onChange}
                  />
                </FormControl>
              </FormItem>
            )}
          />

          {form.watch("sellerFinancingAvailable") && (
            <div className="grid grid-cols-2 gap-4 pt-4 border-t">
              <FormField
                control={form.control}
                name="downPaymentMin"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Min down payment %</FormLabel>
                    <FormControl>
                      <Input
                        data-testid="input-down-payment"
                        type="number"
                        inputMode="decimal"
                        className="tabular-nums"
                        placeholder="10"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="interestRate"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Interest rate %</FormLabel>
                    <FormControl>
                      <Input
                        data-testid="input-interest-rate"
                        type="number"
                        inputMode="decimal"
                        step="0.1"
                        className="tabular-nums"
                        placeholder="9.9"
                        {...field}
                      />
                    </FormControl>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="termMonths"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Term (months)</FormLabel>
                    <Select
                      onValueChange={(value) => field.onChange(parseInt(value))}
                      value={field.value?.toString()}
                    >
                      <FormControl>
                        <SelectTrigger data-testid="select-term-months">
                          <SelectValue placeholder="Select term" />
                        </SelectTrigger>
                      </FormControl>
                      <SelectContent>
                        {terms.map((months) => (
                          <SelectItem key={months} value={String(months)}>{months} months</SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <FormMessage />
                  </FormItem>
                )}
              />

              <FormField
                control={form.control}
                name="monthlyPaymentMin"
                render={({ field }) => (
                  <FormItem>
                    <FormLabel>Min monthly payment</FormLabel>
                    <div className="relative">
                      <DollarSign className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-muted-foreground" aria-hidden="true" />
                      <FormControl>
                        <Input
                          data-testid="input-monthly-payment"
                          type="number"
                          inputMode="decimal"
                          className="pl-9 tabular-nums"
                          placeholder="250"
                          {...field}
                        />
                      </FormControl>
                    </div>
                    <FormMessage />
                  </FormItem>
                )}
              />
            </div>
          )}
        </div>

        <FormField
          control={form.control}
          name="photoUrls"
          render={({ field }) => (
            <FormItem>
              <FormLabel>Photo URLs (optional, one per line — the first is the cover photo)</FormLabel>
              <FormControl>
                <Textarea
                  data-testid="input-photo-urls"
                  inputMode="url"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  rows={4}
                  placeholder={"https://example.com/photo-1.jpg\nhttps://example.com/photo-2.jpg"}
                  {...field}
                />
              </FormControl>
              <FormMessage />
            </FormItem>
          )}
        />

        <div className="flex justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            onClick={onCancel}
            data-testid="button-cancel-create"
          >
            {Verbs.CANCEL}
          </Button>
          <Button
            type="submit"
            disabled={isSaving}
            data-testid="button-submit-listing"
          >
            {isSaving && (
              <Loader2 className="h-4 w-4 mr-2 animate-spin" aria-hidden="true" />
            )}
            {forNew ? "Create listing" : Verbs.SAVE}
          </Button>
        </div>
      </form>
    </Form>
  );
}
