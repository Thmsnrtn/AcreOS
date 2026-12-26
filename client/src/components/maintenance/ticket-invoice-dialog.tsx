/**
 * Asks for the invoice when a maintenance ticket is marked done, and lets one
 * be added later, since invoices often arrive after the work. The amount is
 * optional and a blank is saved as "not recorded", never as $0. It is what
 * "Roll in maintenance" on the Expenses tab reads.
 */
import { useState } from "react";
import { useMutation } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { parseDollarsInput } from "@/lib/dollars-input";
import { getErrorMessage } from "@/lib/error-utils";
import { Verbs } from "@/lib/labels";
import { apiRequest, queryClient } from "@/lib/queryClient";

export function TicketInvoiceDialog({ ticket, onClose }: {
  ticket: { id: string; title: string; status: string };
  onClose: () => void;
}) {
  const done = ticket.status === "completed";
  const [amount, setAmount] = useState("");
  const [notes, setNotes] = useState("");
  const parsed = parseDollarsInput(amount);

  const save = useMutation({
    mutationFn: () => {
      const body = {
        invoiceCents: parsed.kind === "amount" ? parsed.cents : undefined,
        repairNotes: notes.trim() || undefined,
      };
      // A finished ticket is edited, not completed again: completing it again
      // would move its completion date to today.
      return done
        ? apiRequest("PATCH", `/api/maintenance-tickets/${ticket.id}`, body)
        : apiRequest("POST", `/api/maintenance-tickets/${ticket.id}/complete`, body);
    },
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/maintenance-tickets"] });
      onClose();
    },
  });

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{done ? "Add the invoice" : "Mark this ticket done"}</DialogTitle>
          <DialogDescription>
            {ticket.title}. With an amount, "Roll in maintenance" on the property's Expenses tab can record it as a repair.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div>
            <Label htmlFor="ticket-invoice">Invoice amount ($){done ? "" : ", optional"}</Label>
            <Input
              id="ticket-invoice"
              inputMode="decimal"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              aria-invalid={parsed.kind === "invalid"}
              aria-describedby="ticket-invoice-help"
            />
            <p id="ticket-invoice-help" className="mt-1 text-xs text-muted-foreground">
              {parsed.kind === "invalid"
                ? "Enter an amount like 1,150.00."
                : done ? "The total on the vendor's invoice." : "Leave blank if it hasn't come yet. You can add it later."}
            </p>
          </div>
          <div>
            <Label htmlFor="ticket-repair-notes">What was done (optional)</Label>
            <Textarea id="ticket-repair-notes" value={notes} onChange={(e) => setNotes(e.target.value)} />
          </div>
          {save.error && (
            <p role="alert" className="text-sm text-destructive">{getErrorMessage(save.error)}</p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button
            disabled={parsed.kind === "invalid" || (done && parsed.kind === "blank") || save.isPending}
            onClick={() => save.mutate()}
            data-testid="button-ticket-invoice-submit"
          >
            {done ? "Save invoice" : "Mark done"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
