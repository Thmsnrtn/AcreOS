/**
 * CountySupplyContent — the County Supply Board, as a tab of the
 * /founder/admin/costs hub (four-door doctrine: instrument panels live
 * in the admin namespace, never as new top-level routes).
 *
 * Ranks every dossiered county by usability (the 2026-12 scoring pass),
 * quotes baskets, and drives onboarding. Founder-only end to end: the
 * API 404s for non-founders, and this module is imported only by the
 * founder bundle's costs hub.
 *
 * Onboard honesty: a county whose pack carries a signature or any spend
 * does NOT go live from here — staging opens an FD5 decision card and
 * the licence records only after that card reads approved (enforced in
 * the service; the Complete button just retries the recording).
 * Determinations shown are the packs' DRAFT determinations.
 */

import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { QueryErrorState } from "@/components/query-error-state";
import { useToast } from "@/hooks/use-toast";
import { apiRequest } from "@/lib/queryClient";

type Posture = "permitted" | "permitted_with_conditions" | "prohibited" | "unresolved";

interface BoardRow {
  key: string;
  county: string;
  state: string;
  tier: number;
  score: number;
  classes: Record<"internal" | "display" | "redistribution" | "resale" | "lookup", Posture>;
  priceUsd: number | null;
  agreementRequired: boolean;
  vendor: string;
  dataForm: string;
  parcels: number | null;
  needsFounderCard: boolean;
  onboard: { id: number; stage: string } | null;
}

interface BoardResponse {
  rows: BoardRow[];
  total: number;
  tierCounts: Record<string, number>;
  states: string[];
}

interface BasketQuote {
  totalUsd: number;
  unpricedCount: number;
  agreementsRequired: number;
  parcelsKnown: number;
  parcelsUnknownCount: number;
  missingKeys: string[];
}

const TIERS = ["T1 Ready", "T2 Unlockable", "T3 Partial", "T4 Closed", "T5 Unresolved"];
const SHORT: Record<Posture, string> = {
  permitted: "Yes",
  permitted_with_conditions: "Cond.",
  prohibited: "No",
  unresolved: "—",
};
const PAGE_SIZE = 50;
const usdFmt = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const selCls = "mt-1 block rounded-md border bg-background px-2 py-1.5 text-sm text-foreground";

export function CountySupplyContent() {
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [stateFilter, setStateFilter] = useState("");
  const [tierFilter, setTierFilter] = useState("");
  const [classFilter, setClassFilter] = useState("");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const [basket, setBasket] = useState<ReadonlySet<string>>(new Set());
  const [quote, setQuote] = useState<BasketQuote | null>(null);

  const qs = useMemo(() => {
    const p = new URLSearchParams();
    if (stateFilter) p.set("state", stateFilter);
    if (tierFilter) p.set("tier", tierFilter);
    if (classFilter) p.set("classCoverage", classFilter);
    if (search.trim()) p.set("search", search.trim());
    p.set("limit", String(PAGE_SIZE));
    p.set("offset", String(offset));
    return p.toString();
  }, [stateFilter, tierFilter, classFilter, search, offset]);

  const board = useQuery<BoardResponse>({
    queryKey: ["/api/founder/county-supply/board", qs],
    queryFn: () => apiRequest("GET", `/api/founder/county-supply/board?${qs}`).then((r) => r.json()),
  });

  const fail = (title: string) => (e: Error) =>
    toast({ title, description: e.message, variant: "destructive" });

  const onboardMutation = useMutation({
    mutationFn: (row: BoardRow) =>
      apiRequest("POST", "/api/founder/county-supply/onboard", { state: row.state, county: row.county })
        .then((r) => r.json() as Promise<{ message: string }>),
    onSuccess: (d) => {
      toast({ title: "Onboard staged", description: d.message });
      queryClient.invalidateQueries({ queryKey: ["/api/founder/county-supply/board"] });
    },
    onError: fail("Onboard failed"),
  });

  const completeMutation = useMutation({
    mutationFn: (id: number) =>
      apiRequest("POST", `/api/founder/county-supply/onboard/${id}/complete`, {})
        .then((r) => r.json() as Promise<{ message: string }>),
    onSuccess: (d) => {
      toast({ title: "County live", description: d.message });
      queryClient.invalidateQueries({ queryKey: ["/api/founder/county-supply/board"] });
    },
    onError: fail("Not live yet"),
  });

  // allow-no-invalidation: a basket quote is a read-only computation; its
  // result lands in local state and no server state changes.
  const quoteMutation = useMutation({
    mutationFn: (keys: string[]) =>
      apiRequest("POST", "/api/founder/county-supply/basket/quote", { keys })
        .then((r) => r.json() as Promise<BasketQuote>),
    onSuccess: setQuote,
    onError: fail("Quote failed"),
  });

  const toggleBasket = (key: string) => {
    setBasket((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    setQuote(null);
  };

  return (
    <div className="space-y-4">
      <div className="rounded-md border p-4 space-y-3">
          <p className="text-sm text-muted-foreground">
            Counties ranked by usability. Onboarding records the pack&apos;s license terms as the enforced
            ceiling; signatures and spend route through a Decisions card first — nothing here signs or pays.
            Determinations are DRAFT (attorney review pending).
          </p>
          {board.data && (
            <p className="text-xs text-muted-foreground tabular-nums">
              {TIERS.map((label, i) => `${label} ${board.data.tierCounts[String(i + 1)] ?? 0}`).join(" · ")}
            </p>
          )}
          <div className="flex flex-wrap items-end gap-2">
            {([
              { label: "State", value: stateFilter, set: setStateFilter, options: [["", "All states"], ...(board.data?.states ?? []).map((s) => [s, s] as [string, string])] },
              { label: "Tier", value: tierFilter, set: setTierFilter, options: [["", "All tiers"], ...TIERS.map((t, i) => [String(i + 1), t] as [string, string])] },
              { label: "Requires class", value: classFilter, set: setClassFilter, options: [["", "Any"], ["internal", "Internal"], ["display", "Display"], ["redistribution", "Redistribution"], ["resale", "Resale"], ["lookup", "Live lookup"]] as [string, string][] },
            ] as const).map((f) => (
              <label key={f.label} className="text-xs text-muted-foreground">
                {f.label}
                <select className={selCls} value={f.value} onChange={(e) => { f.set(e.target.value); setOffset(0); }}>
                  {f.options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </label>
            ))}
            <label className="text-xs text-muted-foreground">
              Search
              <input className={selCls} value={search} onChange={(e) => { setSearch(e.target.value); setOffset(0); }} placeholder="County name" />
            </label>
            <div className="ml-auto flex items-center gap-2">
              <span className="text-xs text-muted-foreground tabular-nums">Basket: {basket.size}</span>
              <Button size="sm" variant="outline" disabled={basket.size === 0 || quoteMutation.isPending} onClick={() => quoteMutation.mutate([...basket])}>
                Quote basket
              </Button>
              <Button size="sm" variant="ghost" disabled={basket.size === 0} onClick={() => { setBasket(new Set()); setQuote(null); }}>
                Clear
              </Button>
            </div>
          </div>
          {quote && (
            <p className="rounded-md border p-3 text-sm">
              <span className="font-medium tabular-nums">Verified total {usdFmt.format(quote.totalUsd)}</span>
              <span className="text-muted-foreground">
                {" "}· {quote.unpricedCount} unpriced/non-flat (verify first) · {quote.agreementsRequired} agreements ·{" "}
                {quote.parcelsKnown.toLocaleString("en-US")} parcels
                {quote.parcelsUnknownCount ? ` (+${quote.parcelsUnknownCount} counties uncounted)` : ""}
                {quote.missingKeys.length ? ` · not in corpus: ${quote.missingKeys.join(", ")}` : ""}
              </span>
            </p>
          )}
      </div>

      {board.isLoading && <p className="text-sm text-muted-foreground">Loading the board…</p>}
      {board.isError && (
        <QueryErrorState title="Failed to load the county supply board" error={board.error} onRetry={() => board.refetch()} />
      )}
      {board.data && (
        <div className="rounded-md border">
          <div className="p-0">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    {["", "County", "Tier", "Score", "I / D / R / S / L", "Price", "Parcels", "Form", ""].map((h) => (
                      <th key={h} className="px-3 py-2">{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {board.data.rows.map((row) => {
                    const cells = [
                      `${row.county}, ${row.state}`,
                      TIERS[row.tier - 1],
                      String(row.score),
                      [row.classes.internal, row.classes.display, row.classes.redistribution, row.classes.resale, row.classes.lookup].map((c) => SHORT[c]).join(" / "),
                      (row.priceUsd != null ? usdFmt.format(row.priceUsd) : "—") + (row.agreementRequired ? " · agr." : ""),
                      row.parcels != null ? row.parcels.toLocaleString("en-US") : "—",
                      row.dataForm + (row.vendor ? ` · ${row.vendor}` : ""),
                    ];
                    return (
                      <tr key={row.key} className="border-b last:border-0">
                        <td className="px-3 py-2">
                          <input type="checkbox" aria-label={`Add ${row.county}, ${row.state} to basket`} checked={basket.has(row.key)} onChange={() => toggleBasket(row.key)} />
                        </td>
                        {cells.map((c, i) => (
                          <td key={i} className={i === 0 ? "px-3 py-2 font-medium" : "px-3 py-2 tabular-nums"}>{c}</td>
                        ))}
                        <td className="px-3 py-2 text-right whitespace-nowrap">
                          {row.onboard?.stage === "live" && <Badge>Live</Badge>}
                          {row.onboard?.stage === "awaiting_founder" && (
                            <>
                              <Badge variant="secondary">Card open</Badge>{" "}
                              <Button size="sm" variant="outline" disabled={completeMutation.isPending} onClick={() => completeMutation.mutate(row.onboard!.id)}>Complete</Button>
                            </>
                          )}
                          {!row.onboard && (
                            <Button size="sm" disabled={onboardMutation.isPending} onClick={() => onboardMutation.mutate(row)}>
                              {row.needsFounderCard ? "Stage (card)" : "Onboard"}
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between px-3 py-2 text-xs text-muted-foreground">
              <span className="tabular-nums">
                {board.data.total} counties · showing {offset + 1}–{Math.min(offset + PAGE_SIZE, board.data.total)}
              </span>
              <span className="flex gap-2">
                <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>Prev</Button>
                <Button size="sm" variant="outline" disabled={offset + PAGE_SIZE >= board.data.total} onClick={() => setOffset(offset + PAGE_SIZE)}>Next</Button>
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
