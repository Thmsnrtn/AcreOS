/**
 * "Your cash buyers" inside the Buyer blasts page: add a buyer with a buy box,
 * edit it, and score the active buyers against one property. A blast goes only
 * to buyers matched to its property, so without this every blast reaches nobody.
 */
import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus, Search, Send, Users } from "lucide-react";
import { EmptyState } from "@/components/empty-state";
import { PropertyCombobox } from "@/components/property-combobox";
import { QueryErrorFor } from "@/components/query-error-state";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { refusalMessage } from "@/lib/error-utils";
import { formatDate, usd } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { apiRequest } from "@/lib/queryClient";
import { BuyerDialog, type Buyer } from "./BuyerDialog";

/** One row of POST /api/ai/buyer-matching/match. */
interface Match {
  id: number;
  buyerProfileId: number;
  matchScore: number;
  matchReasons: string[] | null;
  potentialConcerns: string[] | null;
}

/** The composer's own starting filter: score 70+, cash, an email, not opted out. */
const DEFAULT_BLAST_SCORE = 70;

function range(min: number | null, max: number | null, fmt: (n: number) => string): string | null {
  if (min !== null && max !== null) return `${fmt(min)} to ${fmt(max)}`;
  if (max !== null) return `up to ${fmt(max)}`;
  if (min !== null) return `${fmt(min)} and up`;
  return null;
}

function buyBoxText(b: Buyer): string {
  const parts = [
    b.targetStates.length > 0 ? b.targetStates.join(", ") : null,
    b.targetCounties.length > 0 ? `${b.targetCounties.join(", ")} (counties)` : null,
    range(b.priceRangeMin, b.priceRangeMax, (n) => usd(n, { noCents: true })),
    range(b.acreageMin, b.acreageMax, (n) => `${n} ac`),
    b.financingType ? b.financingType.replace(/_/g, " ") : null,
  ].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(" · ") : "No buy box recorded";
}

/** Why a blast would skip this buyer, or null when nothing on file stops it. */
function blockedFromBlast(b: Buyer): string | null {
  if (b.leadId === null) return "No live lead, so a blast can't reach them";
  if (!b.isActive) return "Inactive: not matched or blasted";
  if (b.optedOut) return "Opted out: not blasted";
  if (!b.email) return "No email, so a blast can't reach them";
  return null;
}

const nameOf = (b: Buyer | undefined, id: number) => b?.name ?? `Buyer #${id}`;

export function BuyersSection({ onBlast }: { onBlast: (propertyId: number) => void }) {
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<Buyer | null>(null);
  const [propertyId, setPropertyId] = useState<number | null>(null);

  const q = useQuery<{ buyers?: Buyer[]; total?: number }>({
    queryKey: ["/api/buyer-profiles"],
    queryFn: async () => (await apiRequest("GET", "/api/buyer-profiles")).json(),
  });
  const buyers = q.data?.buyers ?? [];
  const byId = new Map(buyers.map((b) => [b.id, b]));

  // allow-no-invalidation: the scores render from mutation.data; the blast preview is read fresh each time
  const match = useMutation({
    mutationFn: async (id: number) => {
      const res = await apiRequest("POST", "/api/ai/buyer-matching/match", { propertyId: id });
      return (await res.json()) as Match[];
    },
  });
  const matches = match.data ?? [];
  const ready = matches.filter((m) => {
    const b = byId.get(m.buyerProfileId);
    return m.matchScore >= DEFAULT_BLAST_SCORE && b !== undefined && b.financingType === "cash" && blockedFromBlast(b) === null;
  }).length;

  return (
    <section aria-labelledby="buyers-heading" className="mb-8" data-testid="buyers-section">
      <div className="flex items-start justify-between gap-4 mb-3">
        <div>
          <h2 id="buyers-heading" className="text-lg font-semibold flex items-center gap-2">
            <Users className="w-5 h-5 text-primary" aria-hidden="true" />
            Your cash buyers
          </h2>
          <p className="text-sm text-muted-foreground mt-1">
            A blast goes only to buyers you have matched to the property.
          </p>
        </div>
        {!q.isError && buyers.length > 0 && (
          <Button variant="outline" onClick={() => setAdding(true)} data-testid="add-buyer">
            <Plus className="w-4 h-4 mr-1.5" aria-hidden="true" /> Add a buyer
          </Button>
        )}
      </div>

      {q.isError ? (
        <QueryErrorFor q={q} what="your buyers" />
      ) : q.isLoading ? (
        <Card><div className="p-5"><Skeleton className="h-24" /></div></Card>
      ) : buyers.length === 0 ? (
        <EmptyState
          icon={Users}
          headline="Add your first cash buyer"
          subtitle="Record where they buy, what they pay and how much land they want. Then match them to a property and email them."
          cta={{ label: "Add a buyer", onClick: () => setAdding(true), "data-testid": "add-buyer" }}
          actionIcon={null}
        />
      ) : (
        <>
          <Card className="mb-4">
            <ul className="divide-y divide-border/40" data-testid="buyer-list">
              {buyers.map((b) => {
                const blocked = blockedFromBlast(b);
                return (
                  <li key={b.id} className="flex items-start justify-between gap-3 px-4 py-3 text-sm" data-testid={`buyer-${b.id}`}>
                    <div className="min-w-0">
                      <div className="font-medium">{nameOf(b, b.id)}{b.email && <span className="font-normal text-xs text-muted-foreground"> · {b.email}</span>}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">{buyBoxText(b)}</div>
                      <div className="text-xs text-muted-foreground mt-0.5">
                        Last contact: {b.lastContactDate ? formatDate(b.lastContactDate) : "unknown"}
                      </div>
                      {blocked && <div className="text-xs text-acr-warning mt-0.5">{blocked}</div>}
                    </div>
                    <Button variant="ghost" size="sm" onClick={() => setEditing(b)} aria-label={`Edit buy box for ${nameOf(b, b.id)}`} data-testid={`edit-buyer-${b.id}`}>
                      {Verbs.EDIT}
                    </Button>
                  </li>
                );
              })}
            </ul>
            {(q.data?.total ?? 0) > buyers.length && (
              <p className="px-4 py-2 text-xs text-muted-foreground">Showing the newest {buyers.length} of {q.data?.total}. Matching covers all of them.</p>
            )}
          </Card>

          <Card>
            <div className="p-4 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-end gap-3">
                <div className="flex-1 min-w-0 space-y-1.5">
                  <Label htmlFor="match-property" className="text-xs">Property</Label>
                  <PropertyCombobox id="match-property" value={propertyId} onChange={(id) => { setPropertyId(id); match.reset(); }} placeholder="Choose a property…" aria-label="Property to match" />
                </div>
                <Button onClick={() => propertyId !== null && match.mutate(propertyId)} disabled={propertyId === null || match.isPending} data-testid="find-matches">
                  <Search className="w-4 h-4 mr-1.5" aria-hidden="true" />
                  {match.isPending ? "Matching…" : "Find matches for this property"}
                </Button>
              </div>
              <p className="text-xs text-muted-foreground" data-testid="match-cost-note">
                Matching compares each active buyer's buy box with the property's own record. It uses no AI, no credits and no paid data.
                If you have turned on a workflow that starts on a buyer match, each new match runs it, and it can email the buyer.
              </p>
              {match.isError && <p role="alert" className="text-sm text-destructive" data-testid="match-error">{refusalMessage(match.error)}</p>}
              {match.isSuccess && (
                <div className="space-y-2" data-testid="match-results">
                  <p className="text-sm font-medium">
                    {matches.length === 0
                      ? "No active buyer scores 40 or more on this property. Check their buy boxes, or add a buyer."
                      : `${matches.length} buyer${matches.length === 1 ? "" : "s"} matched. ${ready} can get a blast at its starting settings (score ${DEFAULT_BLAST_SCORE} or more, pays cash, has an email).`}
                  </p>
                  {matches.length > 0 && (
                    <>
                      <ul className="divide-y divide-border/40 text-sm">
                        {matches.map((m) => {
                          const b = byId.get(m.buyerProfileId);
                          const blocked = b ? blockedFromBlast(b) : null;
                          return (
                            <li key={m.id} className="flex items-start justify-between gap-3 py-2">
                              <div className="min-w-0">
                                <div className="font-medium">{nameOf(b, m.buyerProfileId)}</div>
                                <div className="text-xs text-muted-foreground">{[...(m.matchReasons ?? []), ...(m.potentialConcerns ?? [])].join(" · ")}</div>
                                {blocked && <div className="text-xs text-acr-warning">{blocked}</div>}
                              </div>
                              <span className="font-mono text-sm" aria-label={`Match score ${m.matchScore} out of 100`}>{m.matchScore}</span>
                            </li>
                          );
                        })}
                      </ul>
                      <Button variant="outline" size="sm" onClick={() => propertyId !== null && onBlast(propertyId)} data-testid="blast-matches">
                        <Send className="w-3.5 h-3.5 mr-1.5" aria-hidden="true" /> Blast this property
                      </Button>
                    </>
                  )}
                  <p className="text-xs text-muted-foreground">Match again after you change a buy box or the property's price.</p>
                </div>
              )}
            </div>
          </Card>
        </>
      )}

      {adding && <BuyerDialog buyers={buyers} onClose={() => setAdding(false)} />}
      {editing && <BuyerDialog key={editing.id} buyer={editing} buyers={buyers} onClose={() => setEditing(null)} />}
    </section>
  );
}
