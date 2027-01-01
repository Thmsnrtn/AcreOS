/**
 * What each lot has — corner, frontage, water, view… — for the premium rules
 * on /lot-pricing to match. Saved in the lot's `dueDiligenceData.pricingFacts`
 * by PUT /api/parcels/:id/lots/:lotId/pricing-facts, which leaves everything
 * else in that column as it was.
 */

import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useToast } from "@/hooks/use-toast";
import { Verbs } from "@/lib/labels";
import { LOT_FACTS } from "@shared/subdivision/lotPricing";

export interface PricedLot {
  id: number;
  name: string;
  sizeAcres: number;
  attributes: Record<string, number | string | boolean>;
}

function factsText(lot: PricedLot): string {
  const recorded = LOT_FACTS.filter((f) => lot.attributes[f.key] !== undefined);
  if (recorded.length === 0) return "Nothing recorded yet";
  const has = recorded.flatMap((f) => {
    const v = lot.attributes[f.key];
    if (!f.yesNo) return [`${v} ft of road frontage`];
    return v === true ? [f.label] : [];
  });
  return has.length > 0 ? has.join(", ") : "None of these";
}

export function LotFactsCard({ parcelId, lots, canEdit, onSaved, csrfHeader }: {
  parcelId: number;
  lots: PricedLot[];
  canEdit: boolean;
  onSaved: () => void;
  csrfHeader: () => Record<string, string>;
}) {
  const [editing, setEditing] = useState<number | null>(null);
  return (
    <Card className="mb-6" data-testid="lot-facts">
      <CardHeader>
        <CardTitle className="text-base">Lot details</CardTitle>
        <CardDescription>
          Record what each lot has. A rule for a corner, water or a view only changes a lot that has it recorded here.
        </CardDescription>
      </CardHeader>
      <CardContent>
        {lots.length === 0 ? (
          <p className="text-sm text-muted-foreground">No lots yet. Add them on the parcel's Subdivision tab.</p>
        ) : (
          <ul className="divide-y divide-border/40">
            {lots.map((lot) => (
              <li key={lot.id} className="py-2" data-testid={`lot-facts-${lot.id}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <p className="text-sm font-medium">
                      {lot.name}
                      <span className="ml-2 text-xs font-normal text-muted-foreground">
                        {lot.sizeAcres > 0 ? `${lot.sizeAcres} ac` : "No acres recorded"}
                      </span>
                    </p>
                    <p className="text-xs text-muted-foreground">{factsText(lot)}</p>
                  </div>
                  {canEdit && editing !== lot.id && (
                    <Button size="sm" variant="outline" onClick={() => setEditing(lot.id)} aria-label={`${Verbs.EDIT} ${lot.name}`}>
                      {Verbs.EDIT}
                    </Button>
                  )}
                </div>
                {editing === lot.id && (
                  <LotFactsForm
                    parcelId={parcelId}
                    lot={lot}
                    csrfHeader={csrfHeader}
                    onClose={() => setEditing(null)}
                    onSaved={onSaved}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
      </CardContent>
    </Card>
  );
}

function LotFactsForm({ parcelId, lot, csrfHeader, onClose, onSaved }: {
  parcelId: number;
  lot: PricedLot;
  csrfHeader: () => Record<string, string>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [has, setHas] = useState<Record<string, boolean>>(
    () => Object.fromEntries(LOT_FACTS.filter((f) => f.yesNo).map((f) => [f.key, lot.attributes[f.key] === true])),
  );
  const [frontage, setFrontage] = useState(() => (lot.attributes.frontage === undefined ? "" : String(lot.attributes.frontage)));
  const feet = frontage.trim() === "" ? null : Number(frontage.replace(/,/g, ""));
  const frontageWrong = feet !== null && !(Number.isFinite(feet) && feet >= 0);

  const save = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/parcels/${parcelId}/lots/${lot.id}/pricing-facts`, {
        method: "PUT",
        credentials: "include",
        headers: csrfHeader(),
        body: JSON.stringify({ ...has, frontage: feet }),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["/api/parcels", parcelId, "pricing-rules"] });
      toast({ title: `${lot.name} saved` });
      onSaved();
      onClose();
    },
    onError: (err: Error) => toast({ title: `${lot.name} was not saved`, description: err.message, variant: "destructive" }),
  });

  return (
    <div className="mt-2 space-y-3 rounded-md border border-border/60 p-3">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {LOT_FACTS.filter((f) => f.yesNo).map((f) => (
          <div key={f.key} className="flex items-center gap-2">
            <Checkbox
              id={`lot-${lot.id}-${f.key}`}
              checked={has[f.key]}
              onCheckedChange={(v) => setHas((h) => ({ ...h, [f.key]: v === true }))}
            />
            <Label className="text-xs" htmlFor={`lot-${lot.id}-${f.key}`}>{f.label}</Label>
          </div>
        ))}
      </div>
      <div>
        <Label className="text-xs" htmlFor={`lot-${lot.id}-frontage`}>Road frontage (ft)</Label>
        <Input
          id={`lot-${lot.id}-frontage`}
          inputMode="decimal"
          value={frontage}
          onChange={(e) => setFrontage(e.target.value)}
          aria-invalid={frontageWrong}
          className="h-8 w-32 text-xs"
        />
        {frontageWrong && <p className="mt-1 text-xs text-acr-neg">Enter the frontage in feet, or leave it blank.</p>}
      </div>
      <div className="flex gap-2">
        <Button size="sm" onClick={() => save.mutate()} disabled={save.isPending || frontageWrong}>{Verbs.SAVE}</Button>
        <Button size="sm" variant="ghost" onClick={onClose} disabled={save.isPending}>{Verbs.CANCEL}</Button>
      </div>
    </div>
  );
}
