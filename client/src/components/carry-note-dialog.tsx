/**
 * CarryNoteDialog — the "Close & Carry" bridge UI.
 *
 * Welds the Deals door to the Finance door: when a sale the operator financed
 * closes, this sets up the serviced note through POST
 * /api/notes/from-deal/:dealId, then routes to the Finance door.
 *
 * The price and first payment date come from the deal. The buyer's down
 * payment, rate and term do not: a deal records no such terms (its saved
 * analysis is the ROI calculator's record of the operator's own purchase), so
 * they start blank and are required. shadcn/ui + accessible (labelled inputs,
 * focus states) + mobile/desktop via ResponsiveModal.
 */
import { useState } from "react";
import {
  ResponsiveModal,
  ResponsiveModalContent,
  ResponsiveModalHeader,
  ResponsiveModalTitle,
  ResponsiveModalDescription,
  ResponsiveModalFooter,
} from "@/components/ui/responsive-modal";
import { Button } from "@/components/ui/button";
import { NoteBorrowerFields, TermField } from "@/components/finance/NoteBorrowerFields";
import { Banknote, Loader2, ArrowRight } from "lucide-react";
import { useMutation } from "@tanstack/react-query";
import { useLocation } from "wouter";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import type { Deal } from "@shared/schema";
import { Verbs } from "@/lib/labels";
import { todayForInput } from "@/lib/calendar-date";
import { usd } from "@/lib/format";
import { readLateFeeTerms, typedNumber, type NoteBorrowerTerms } from "@/lib/note-borrower-terms";
import { calculateMonthlyPayment, carriedPrincipal } from "@shared/notes/monthlyPayment";

interface CarryNoteDialogProps {
  deal: Pick<
    Deal,
    "id" | "acceptedAmount" | "offerAmount" | "closingDate"
  >;
  /** The lead the property records as its buyer, if it records one. Never the seller. */
  buyerId: number | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/** Add one calendar month, clamping the day for short months. */
function oneMonthAfter(iso: string): string {
  const base = new Date(iso);
  if (Number.isNaN(base.getTime())) return "";
  const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() + 1, 1));
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(base.getUTCDate(), lastDay));
  return d.toISOString().slice(0, 10);
}

export function CarryNoteDialog({ deal, buyerId, open, onOpenChange }: CarryNoteDialogProps) {
  return (
    <ResponsiveModal open={open} onOpenChange={onOpenChange}>
      <ResponsiveModalContent className="max-w-lg max-h-[85vh] overflow-y-auto">
        {/* Mounted when the dialog opens, so what is typed starts from the deal each time and a background refetch cannot wipe it. */}
        <CarryNoteForm key={deal.id} deal={deal} buyerId={buyerId} onOpenChange={onOpenChange} />
      </ResponsiveModalContent>
    </ResponsiveModal>
  );
}

function CarryNoteForm({ deal, buyerId, onOpenChange }: Omit<CarryNoteDialogProps, "open">) {
  const { toast } = useToast();
  const [, navigate] = useLocation();

  const [salePrice, setSalePrice] = useState(() => String(deal.acceptedAmount || deal.offerAmount || ""));
  const [downPayment, setDownPayment] = useState("");
  const [interestRate, setInterestRate] = useState("");
  const [termMonths, setTermMonths] = useState("");
  const [firstPaymentDate, setFirstPaymentDate] = useState(() => {
    const closing = deal.closingDate
      ? new Date(deal.closingDate).toISOString().slice(0, 10)
      : todayForInput();
    return oneMonthAfter(closing);
  });
  const [borrower, setBorrower] = useState<NoteBorrowerTerms>({ borrowerId: buyerId ?? null, lateFee: "", gracePeriodDays: "" });
  const [tried, setTried] = useState(false);

  const price = typedNumber(salePrice);
  const down = typedNumber(downPayment);
  const rate = typedNumber(interestRate);
  const term = typedNumber(termMonths);
  const late = readLateFeeTerms(borrower);
  const errors = {
    price: price !== null && price > 0 ? undefined : "Enter the sale price.",
    down: down === null || Number.isNaN(down)
      ? "Enter the buyer's down payment. Type 0 if there was none."
      : price !== null && down >= price ? "The down payment must be less than the sale price." : undefined,
    rate: rate !== null && rate <= 100 ? undefined : "Enter the yearly interest rate, from 0 to 100.",
    term: term !== null && Number.isInteger(term) && term >= 1 && term <= 1200 ? undefined : "Enter the term in whole months, at least 1.",
  };
  const loanIsComplete = !errors.price && !errors.down && !errors.rate && !errors.term;
  const financed = price !== null && down !== null && !errors.price && !errors.down ? carriedPrincipal(price, down) : null;
  const payment = loanIsComplete && financed !== null && rate !== null && term !== null ? calculateMonthlyPayment(financed, rate, term) : null;
  // A blank field is not scolded before the first try to save.
  const shown = (text: string, error?: string) => (tried || text.trim() !== "" ? error : undefined);

  const carryMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/notes/from-deal/${deal.id}`, {
        salePrice: price,
        downPayment: down,
        interestRate: rate,
        termMonths: term,
        firstPaymentDate: firstPaymentDate || undefined,
        borrowerId: borrower.borrowerId,
        lateFee: late.lateFee,
        gracePeriodDays: late.gracePeriodDays,
      });
      return (await res.json()) as { note: { id: number }; alreadyCarried?: boolean };
    },
    onSuccess: (data) => {
      queryClient.invalidateQueries({ queryKey: ["/api/notes"] });
      toast({
        title: data.alreadyCarried ? "This deal is already carried" : "Note originated",
        description: data.alreadyCarried
          ? "Opening the note that was already carried from this deal."
          : "The serviced note was created from this deal. Complete origination next.",
      });
      onOpenChange(false);
      // Route to the Finance door, where the carried note now lives in the
      // book. (/notes/:id renders the acquired-notes vertical, a different
      // shape — the seller-finance servicing book is the Finance door.)
      navigate("/finance");
    },
    onError: (error: Error) => {
      toast({
        title: "Couldn't carry this note",
        description: `${error.message} — the deal is unchanged.`,
        variant: "destructive",
      });
    },
  });

  const confirm = () => {
    setTried(true);
    if (loanIsComplete && !late.errors.lateFee && !late.errors.gracePeriodDays) carryMutation.mutate();
  };

  return (
    <>
      <ResponsiveModalHeader>
        <ResponsiveModalTitle className="flex items-center gap-2">
          <Banknote className="w-5 h-5 text-acr-pos" aria-hidden="true" />
          Carry this note
        </ResponsiveModalTitle>
        <ResponsiveModalDescription>
          Set up the loan you gave the buyer on this closed sale. The price comes from the deal. Enter the
          down payment, rate and term from your agreement with the buyer.
        </ResponsiveModalDescription>
      </ResponsiveModalHeader>

      <div className="space-y-4 py-2">
        <div className="grid grid-cols-2 gap-3">
          <TermField id="carry-sale-price" label="Sale price" inputMode="decimal" required value={salePrice} onChange={setSalePrice} error={shown(salePrice, errors.price)} data-testid="input-carry-sale-price" />
          <TermField id="carry-down-payment" label="Down payment" inputMode="decimal" required value={downPayment} onChange={setDownPayment} error={shown(downPayment, errors.down)} data-testid="input-carry-down-payment" />
          <TermField id="carry-interest-rate" label="Interest rate (%)" inputMode="decimal" required value={interestRate} onChange={setInterestRate} error={shown(interestRate, errors.rate)} data-testid="input-carry-interest-rate" />
          <TermField id="carry-term-months" label="Term (months)" inputMode="numeric" required value={termMonths} onChange={setTermMonths} error={shown(termMonths, errors.term)} data-testid="input-carry-term-months" />
          <div className="col-span-2">
            <TermField id="carry-first-payment" label="First payment date" type="date" value={firstPaymentDate} onChange={setFirstPaymentDate} data-testid="input-carry-first-payment" />
          </div>
        </div>

        <div role="status" aria-live="polite">
          <dl className="rounded-card bg-muted/50 p-3 text-sm space-y-1">
            <div className="flex items-center justify-between">
              <dt className="text-muted-foreground">Financed principal</dt>
              <dd className="tabular-nums font-medium" data-testid="text-carry-financed">{usd(financed)}</dd>
            </div>
            <div className="flex items-center justify-between">
              <dt className="text-muted-foreground">Monthly payment</dt>
              <dd className="tabular-nums font-medium" data-testid="text-carry-payment">
                {payment === null ? "Enter the terms to see it" : usd(payment)}
              </dd>
            </div>
          </dl>
        </div>

        <NoteBorrowerFields
          idPrefix="carry"
          borrowerLabel="Buyer"
          borrowerHint="You can leave this for later and set it on the note in Finance. Until then the note can't send payment reminders or open the borrower portal."
          value={borrower}
          onChange={setBorrower}
        />

        <p className="text-xs text-muted-foreground">
          The note starts as <strong>pending</strong>. You'll complete
          Reg-Z origination on the note. The deal's documents stay linked as the
          note's origination record.
        </p>
      </div>

      <ResponsiveModalFooter>
        <Button
          variant="outline"
          onClick={() => onOpenChange(false)}
          className="min-h-[44px]"
          data-testid="button-carry-cancel"
        >
          {Verbs.CANCEL}
        </Button>
        <Button
          onClick={confirm}
          disabled={carryMutation.isPending}
          className="min-h-[44px] gap-2"
          data-testid="button-carry-confirm"
        >
          {carryMutation.isPending ? (
            <>
              <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" /> Carrying…
            </>
          ) : (
            <>
              Carry note <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </>
          )}
        </Button>
      </ResponsiveModalFooter>
    </>
  );
}
