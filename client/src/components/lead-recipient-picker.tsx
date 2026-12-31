/**
 * Choose several leads to reach: used by the campaign sends and by sequence
 * enrollment. The search runs on the server, so a lead past the first page is
 * found, and a choice made on one page survives a new search.
 *
 * A lead that cannot be reached on the channel is shown with the reason and
 * cannot be ticked. That is only what the lead's own row says (no address, do
 * not contact). Consent, opt-outs, quiet hours and the rest stay the server's
 * decision, and its answer is what the result screen shows.
 */
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { useLeadsPaginated } from "@/hooks/use-leads";
import { plural } from "@/lib/format";
import type { Lead } from "@shared/schema";

const PAGE_SIZE = 50;

/** Chosen leads: id to name, so a result can name someone not on screen. */
export type ChosenLeads = ReadonlyMap<number, string>;

function leadName(l: Lead): string {
  return `${l.firstName ?? ""} ${l.lastName ?? ""}`.trim() || "Unnamed lead";
}

type PickerChannel = "email" | "sms" | "mail" | "any";

function cannotReach(l: Lead, channel: PickerChannel): string | null {
  if (l.doNotContact) return "Do not contact";
  if (channel === "mail" && (l.optOutDate || l.mailOptOutDate)) return "Asked not to be mailed";
  if (channel === "mail" && !(l.address && l.city && l.state && l.zip)) return "No complete mailing address";
  if (channel === "email" && !l.email?.trim()) return "No email address";
  if (channel === "sms" && !l.phone?.trim()) return "No phone number";
  return null;
}

/** What the row shows under the name: where this channel would reach them. */
function reachedAt(l: Lead, channel: PickerChannel): string | null {
  if (channel === "sms") return l.phone;
  if (channel === "mail") return `${l.address}, ${l.city}, ${l.state} ${l.zip}`;
  return l.email || l.phone;
}

export function LeadRecipientPicker({
  channel,
  chosen,
  onChange,
}: {
  channel: PickerChannel;
  chosen: ChosenLeads;
  onChange: (next: ChosenLeads) => void;
}) {
  const [input, setInput] = useState("");
  const [term, setTerm] = useState("");
  const [page, setPage] = useState(1);
  useEffect(() => {
    const t = setTimeout(() => {
      setTerm(input);
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [input]);
  const q = useLeadsPaginated({ page, pageSize: PAGE_SIZE, q: term });
  const rows = (q.data?.data ?? []) as Lead[];
  const total = q.data?.total ?? 0;
  const totalPages = q.data?.totalPages ?? 1;
  // Most mail is written to sellers and each piece costs money, so a buyer is
  // mailed only when they are ticked by name.
  const buyersByName = channel === "mail";
  const reachable = rows.filter((l) => !cannotReach(l, channel) && !(buyersByName && l.type === "buyer"));
  const allOnPage = reachable.length > 0 && reachable.every((l) => chosen.has(l.id));

  const set = (leads: Lead[], on: boolean) => {
    const next = new Map(chosen);
    for (const l of leads) {
      if (on) next.set(l.id, leadName(l));
      else next.delete(l.id);
    }
    onChange(next);
  };

  return (
    <div className="space-y-3">
      <div className="space-y-2">
        <Label htmlFor="recipient-search">Find leads</Label>
        <Input
          id="recipient-search"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          placeholder="Name, email or phone"
          data-testid="input-recipient-search"
        />
      </div>

      {q.isError ? (
        <QueryErrorState error={q.error} onRetry={() => q.refetch()} isRetrying={q.isFetching} compact />
      ) : q.isLoading ? (
        <div className="space-y-2" role="status" aria-label="Loading leads">
          {[0, 1, 2, 3].map((i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground" data-testid="text-no-recipients">
          {term ? "No leads match that search." : "You have no leads yet. Add or import leads first."}
        </p>
      ) : (
        <>
          <div className="flex items-center gap-2">
            <Checkbox
              id="recipient-all"
              checked={allOnPage}
              disabled={reachable.length === 0}
              onCheckedChange={(on) => set(reachable, on === true)}
              data-testid="checkbox-recipient-all"
            />
            <Label htmlFor="recipient-all">Everyone on this page who can be reached{buyersByName && ", except buyers"} ({reachable.length})</Label>
          </div>
          <ul className="max-h-64 overflow-y-auto rounded-card border divide-y" data-testid="list-recipients">
            {rows.map((l) => {
              const why = cannotReach(l, channel);
              const id = `recipient-${l.id}`;
              return (
                <li key={l.id} className="flex items-center gap-3 p-2">
                  <Checkbox
                    id={id}
                    checked={chosen.has(l.id)}
                    disabled={why !== null}
                    onCheckedChange={(on) => set([l], on === true)}
                    data-testid={`checkbox-recipient-${l.id}`}
                  />
                  <Label htmlFor={id} className="flex-1 font-normal">
                    {leadName(l)}
                    {buyersByName && l.type === "buyer" && <span className="ml-2 text-xs text-muted-foreground">Buyer</span>}
                    <span className="block text-xs text-muted-foreground">
                      {why ?? reachedAt(l, channel)}
                    </span>
                  </Label>
                </li>
              );
            })}
          </ul>
          {totalPages > 1 && (
            <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
              <Button type="button" variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                Previous
              </Button>
              <span className="tabular-nums">
                Page {page} of {totalPages} · {plural(total, "lead")}
              </span>
              <Button type="button" variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage(page + 1)}>
                Next
              </Button>
            </div>
          )}
        </>
      )}

      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium tabular-nums" aria-live="polite" data-testid="text-recipient-count">
          {plural(chosen.size, "lead")} chosen
        </p>
        {chosen.size > 0 && (
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange(new Map())}>
            Clear
          </Button>
        )}
      </div>
    </div>
  );
}
