/**
 * The deal's figures, editable: offer, agreed price, closing date, title
 * company and closing costs. The server always took them; no screen sent them.
 *
 * Only what the customer has typed is held here, so a refused save keeps their
 * text and a change made elsewhere shows through.
 */
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { GlossaryTerm } from "@/components/Glossary";
import { amountToInput } from "@/components/deals/StageDetailsDialog";
import { useUpdateDeal } from "@/hooks/use-deals";
import { calendarDateToInput } from "@/lib/calendar-date";
import { Verbs } from "@/lib/labels";
import { parseCalendarDate } from "@shared/dates/calendar";
import { readDealAmount } from "@shared/lifecycle/dealStageDetails";
import type { Deal, InsertDeal } from "@shared/schema";

type Terms = Pick<Deal, "id" | "offerAmount" | "acceptedAmount" | "closingDate" | "closingCosts" | "titleCompany" | "escrowNumber">;
type Field = "offerAmount" | "acceptedAmount" | "closingDate" | "titleCompany" | "closingCosts";

const AMOUNTS = ["offerAmount", "acceptedAmount", "closingCosts"] as const;

export function DealTermsCard({ deal }: { deal: Terms }) {
  const { mutate: updateDeal, isPending } = useUpdateDeal();
  const [typed, setTyped] = useState<Partial<Record<Field, string>>>({});

  const saved: Record<Field, string> = {
    offerAmount: amountToInput(deal.offerAmount),
    acceptedAmount: amountToInput(deal.acceptedAmount),
    closingDate: calendarDateToInput(deal.closingDate),
    titleCompany: deal.titleCompany ?? "",
    closingCosts: amountToInput(deal.closingCosts),
  };
  const valueOf = (field: Field) => typed[field] ?? saved[field];
  const changed = (field: Field) => typed[field] !== undefined && typed[field] !== saved[field];
  const amountOf = (field: (typeof AMOUNTS)[number]) => readDealAmount(valueOf(field), { allowZero: field === "closingCosts" });

  const dirty = (Object.keys(saved) as Field[]).some(changed);
  const invalid = AMOUNTS.some((field) => changed(field) && !amountOf(field).ok);

  const save = (e: FormEvent) => {
    e.preventDefault();
    if (!dirty || invalid) return;
    const updates: Partial<InsertDeal> = {};
    for (const field of AMOUNTS) {
      const read = amountOf(field);
      if (changed(field) && read.ok) updates[field] = read.value;
    }
    if (changed("closingDate")) updates.closingDate = parseCalendarDate(valueOf("closingDate"));
    if (changed("titleCompany")) updates.titleCompany = valueOf("titleCompany").trim() || null;
    updateDeal({ id: deal.id, ...updates }, { onSuccess: () => setTyped({}) });
  };

  const input = (field: Field, label: string, type: "amount" | "date" | "text") => {
    const id = `deal-${deal.id}-${field}`;
    const read = type === "amount" && changed(field) ? amountOf(field as (typeof AMOUNTS)[number]) : null;
    const problem = read && !read.ok ? read.message : null;
    return (
      <div className="space-y-1">
        <Label htmlFor={id}>{label}</Label>
        <Input
          id={id}
          type={type === "date" ? "date" : "text"}
          inputMode={type === "amount" ? "decimal" : undefined}
          autoComplete="off"
          value={valueOf(field)}
          onChange={(e) => setTyped((all) => ({ ...all, [field]: e.target.value }))}
          aria-invalid={problem !== null}
          aria-describedby={problem ? `${id}-error` : undefined}
          data-testid={`input-deal-${field}`}
        />
        {problem && <p id={`${id}-error`} role="alert" className="text-xs text-destructive">{problem}</p>}
      </div>
    );
  };

  return (
    <Card className="shadow-acr-1" data-testid="card-deal-terms">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">
          Price and closing · <GlossaryTerm slug="title_commitment">title commitment</GlossaryTerm> · <GlossaryTerm slug="earnest_money">earnest money</GlossaryTerm>
        </CardTitle>
      </CardHeader>
      <CardContent>
        <form onSubmit={save} className="space-y-4" noValidate>
          <div className="grid gap-4 sm:grid-cols-2">
            {input("offerAmount", "Offer", "amount")}
            {input("acceptedAmount", "Agreed price", "amount")}
            {input("closingDate", "Closing date", "date")}
            {input("closingCosts", "Closing costs", "amount")}
            {input("titleCompany", "Title company", "text")}
          </div>
          {deal.escrowNumber && (
            <div className="flex justify-between text-sm">
              <span className="text-muted-foreground">Escrow #</span>
              <span className="font-mono">{deal.escrowNumber}</span>
            </div>
          )}
          <div className="flex justify-end gap-2">
            {dirty && (
              <Button type="button" variant="outline" onClick={() => setTyped({})} disabled={isPending}>
                Undo changes
              </Button>
            )}
            <Button type="submit" disabled={!dirty || invalid || isPending} data-testid="button-save-deal-terms">
              {Verbs.SAVE}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}
