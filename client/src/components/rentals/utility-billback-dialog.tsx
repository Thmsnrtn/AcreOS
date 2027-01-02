/**
 * SPLIT A UTILITY BILL — the mobile-home park's master utility bill, split
 * across its pads, with one printable statement per pad.
 *
 * Opened from the Units tab of /leases (UnitsPanel) when the property has pads:
 * a dialog behind an existing tab, never a route or a nav entry.
 *
 * It is the first client caller of POST /api/properties/:id/utility-billback/generate.
 *
 * RECORD-AND-COMPUTE ONLY. The operator enters the bill, the period and the
 * split method; RangeMeridian works out each pad's share and writes the statement. It
 * posts no charge, creates nothing on any payment processor and moves no money
 * — the operator bills on their own account, outside RangeMeridian — and the copy says
 * so. A refusal (no meter read, shares not totalling 100%, ...) is shown in the
 * server's own words; nothing is estimated to get past it.
 *
 * Native labelled <select>s rather than Radix: the bundle sits at its ceiling,
 * and a native select is accessible and keyboard-operable by construction.
 */

import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Receipt } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/empty-state";
import { apiRequest, ApiError, queryClient } from "@/lib/queryClient";

export interface BillbackPad {
  id: string;
  label: string;
}

interface PadStatement {
  unitId: string;
  label: string | null;
  text: string | null;
}

interface GenerateResult {
  posted: false;
  statementMarkdown: string;
  padStatements: PadStatement[];
  frozenCount: number;
}

type Method = "equal" | "submeter" | "fixed_share";

const UTILITIES = ["water", "sewer", "trash", "electric", "gas"];
const SELECT =
  "mt-1 h-9 w-full rounded-lg border border-input bg-background px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * "12.50" → 1250 — dollars to cents, or a percent to basis points (12.5% → 1250).
 * Anything that is not a number with at most two decimals is null — never a guess.
 */
function toHundredths(raw: string): number | null {
  const t = raw.trim();
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const [whole, frac = ""] = t.split(".");
  return Number(whole) * 100 + Number(frac.padEnd(2, "0"));
}

/**
 * "0.125" → 12.5 — a dollar rate to cents, keeping the part of a cent. Moved by
 * its digits, not multiplied, so what is sent is exactly what was typed. Up to
 * six decimals; anything else is null.
 */
function rateToCents(raw: string): number | null {
  const m = /^(\d*)(?:\.(\d{1,6}))?$/.exec(raw.trim());
  if (!m || (!m[1] && !m[2])) return null;
  const frac = (m[2] ?? "").padEnd(2, "0");
  return Number(`${m[1]}${frac.slice(0, 2)}.${frac.slice(2)}`);
}

/** The server's own words for a refusal; the generic message only when it said nothing. */
function serverWords(e: unknown): string {
  if (e instanceof ApiError && typeof e.body?.message === "string" && e.body.message) return e.body.message;
  return e instanceof Error ? e.message : "That didn't work. Try again.";
}

export function UtilityBillbackDialog({
  propertyId,
  pads,
  onClose,
}: {
  propertyId: number;
  pads: BillbackPad[];
  onClose: () => void;
}) {
  const [utility, setUtility] = useState("");
  const [periodStart, setPeriodStart] = useState("");
  const [periodEnd, setPeriodEnd] = useState("");
  const [method, setMethod] = useState<Method>("equal");
  const [bill, setBill] = useState("");
  const [rate, setRate] = useState("");
  const [shares, setShares] = useState<Record<string, string>>({});

  const billCents = toHundredths(bill);
  const rateCents = rateToCents(rate);
  const shareBps = pads.map((p) => toHundredths(shares[p.id] ?? ""));
  const allShares = shareBps.every((b) => b != null);
  const shareTotal = shareBps.reduce<number>((s, b) => s + (b ?? 0), 0);

  /** The first thing still missing or unreadable, or null when the split can be worked out. */
  const notReady = (): string | null => {
    if (utility === "") return "Choose the utility.";
    if (periodStart === "" || periodEnd === "") return "Enter the period's start and end dates.";
    if (periodEnd < periodStart) return "The period ends before it starts.";
    if (method === "submeter") {
      if (rate.trim() === "") return "Enter your rate per meter unit.";
      return rateCents == null ? "Enter the rate in dollars with six decimals or fewer, like 0.125." : null;
    }
    if (bill.trim() === "") return "Enter the master bill.";
    if (billCents == null) return "Enter the master bill as dollars and cents, like 1480.75.";
    if (method === "fixed_share" && !allShares) {
      const missing = pads.filter((_, i) => shareBps[i] == null).map((p) => p.label);
      return `Enter a share for ${missing[0]}${missing.length > 1 ? ` and ${missing.length - 1} more` : ""}, with two decimals or fewer.`;
    }
    return null;
  };
  const why = notReady();

  const common = { utilityKind: utility, periodStart, periodEnd };
  /** What the form asks for right now. */
  const asked = JSON.stringify(
    method === "submeter"
      ? { ...common, method: "submeter", ratePerUnitCents: rateCents }
      : method === "fixed_share"
        ? {
            ...common,
            method: "fixed_share",
            masterBillCents: billCents,
            fixedShareBpsByUnitId: Object.fromEntries(pads.map((p, i) => [p.id, shareBps[i]])),
          }
        : { ...common, method: "rubs", basis: "equal", masterBillCents: billCents },
  );
  const generate = useMutation({
    mutationFn: async (request: string): Promise<GenerateResult> =>
      (await apiRequest("POST", `/api/properties/${propertyId}/utility-billback/generate`, JSON.parse(request))).json(),
    // Generating freezes a statement per billed pad: the property's saved bills are stale now.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: [`/api/properties/${propertyId}/utility-bills`] }),
  });

  // An answer belongs to what was asked. Once the form says something else, the
  // split and its statements are off the screen, so they can't be printed for it.
  const outOfDate = generate.variables !== undefined && generate.variables !== asked;
  const result = outOfDate ? undefined : generate.data;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="max-w-2xl max-h-[90vh] overflow-y-auto print:max-h-none print:overflow-visible" data-testid="utility-billback-dialog">
        <DialogHeader className="print:hidden">
          <DialogTitle>Split a utility bill</DialogTitle>
          <DialogDescription>
            Enter the park's bill and how to split it. You get each pad's share and a statement to print.
            Nothing is charged and no money moves — you bill each pad on your own account, outside RangeMeridian.
          </DialogDescription>
        </DialogHeader>

        {pads.length === 0 ? (
          <EmptyState
            icon={Receipt}
            headline="No pads on this property"
            subtitle="Add the park's pads first; a bill is split across them."
            /* TODO(cta): the Add buttons sit on the Units tab behind this dialog. */
            cta={{ label: "", _noOp: true }}
            testId="billback-no-pads"
          />
        ) : (
          <div className="space-y-4 print:hidden">
            <section className="grid gap-3 sm:grid-cols-3">
              <div>
                <Label htmlFor="billback-utility" className="text-xs">Utility</Label>
                <select id="billback-utility" className={SELECT} value={utility} onChange={(e) => setUtility(e.target.value)}>
                  <option value="">Choose…</option>
                  {UTILITIES.map((u) => (
                    <option key={u} value={u}>{cap(u)}</option>
                  ))}
                </select>
              </div>
              <div>
                <Label htmlFor="billback-start" className="text-xs">Period start</Label>
                <Input id="billback-start" type="date" value={periodStart} onChange={(e) => setPeriodStart(e.target.value)} className="h-9 mt-1" />
              </div>
              <div>
                <Label htmlFor="billback-end" className="text-xs">Period end</Label>
                <Input id="billback-end" type="date" value={periodEnd} onChange={(e) => setPeriodEnd(e.target.value)} className="h-9 mt-1" />
              </div>
              <div className="sm:col-span-3">
                <Label htmlFor="billback-method" className="text-xs">How to split it</Label>
                <select id="billback-method" className={SELECT} value={method} onChange={(e) => setMethod(e.target.value as Method)}>
                  <option value="equal">Equal share per occupied pad</option>
                  <option value="submeter">By each pad's sub-meter reading</option>
                  <option value="fixed_share">A fixed share per pad</option>
                </select>
                <p className="mt-1 text-micro text-muted-foreground">
                  {method === "equal" && "The bill is split equally among pads with an active lease. Vacant pads are not billed — you absorb them."}
                  {method === "submeter" && "Each occupied pad pays its metered use at your rate. A pad with no usable meter reads is left out and named — nothing is estimated."}
                  {method === "fixed_share" && "Each pad has a share you set; the shares must total 100%. A vacant pad's share is yours to absorb."}
                </p>
              </div>
              {method === "submeter" ? (
                <div>
                  <Label htmlFor="billback-rate" className="text-xs">Your rate per meter unit ($)</Label>
                  <Input id="billback-rate" inputMode="decimal" value={rate} onChange={(e) => setRate(e.target.value)} className="h-9 mt-1" placeholder="e.g. 0.125" aria-describedby="billback-rate-help" />
                  <p id="billback-rate-help" className="mt-1 text-micro text-muted-foreground">
                    Up to six decimals. Each pad's amount is rounded to the cent once.
                  </p>
                </div>
              ) : (
                <div>
                  <Label htmlFor="billback-bill" className="text-xs">Master bill ($)</Label>
                  <Input id="billback-bill" inputMode="decimal" value={bill} onChange={(e) => setBill(e.target.value)} className="h-9 mt-1" placeholder="e.g. 1480.75" />
                </div>
              )}
            </section>

            {method === "fixed_share" && (
              <section data-testid="billback-shares">
                <h3 className="text-sm font-medium">Each pad's share (%)</h3>
                <div className="mt-2 grid gap-2 sm:grid-cols-3">
                  {pads.map((p) => (
                    <div key={p.id}>
                      <Label htmlFor={`billback-share-${p.id}`} className="text-xs">{p.label}</Label>
                      <Input
                        id={`billback-share-${p.id}`}
                        inputMode="decimal"
                        value={shares[p.id] ?? ""}
                        onChange={(e) => setShares((s) => ({ ...s, [p.id]: e.target.value }))}
                        className="h-9 mt-1"
                      />
                    </div>
                  ))}
                </div>
                <p className="mt-2 text-micro text-muted-foreground" data-testid="billback-share-total">
                  Total {(shareTotal / 100).toFixed(2)}% — must be exactly 100%.
                </p>
              </section>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <p id="billback-why" role="status" className="text-micro text-muted-foreground" data-testid="billback-why">
                {why ?? "A statement is saved for each billed pad. Nothing is posted."}
              </p>
              <Button size="sm" disabled={why !== null || generate.isPending} onClick={() => generate.mutate(asked)} aria-describedby="billback-why" data-testid="billback-generate">
                Work out the split
              </Button>
            </div>

            {outOfDate && generate.data && (
              <p role="status" className="text-xs text-acr-warning" data-testid="billback-out-of-date">
                You changed something after working out the split, so it was taken off the screen. Work it out again to
                see and print it. The statements saved before stay saved until you do.
              </p>
            )}

            {generate.isError && !outOfDate && (
              <div role="alert" className="rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm" data-testid="billback-refusal">
                <p className="font-medium">This split can't be produced</p>
                <p className="mt-1">{serverWords(generate.error)}</p>
              </div>
            )}
          </div>
        )}

        {result && (
          <section className="space-y-3 border-t border-border pt-4 print:border-0" data-testid="billback-result">
            <div className="flex items-center justify-between gap-2 print:hidden">
              <h3 className="text-sm font-medium">The split</h3>
              <Button size="sm" variant="outline" onClick={() => window.print()} data-testid="billback-print">
                Print statements
              </Button>
            </div>
            <pre className="whitespace-pre-wrap text-sm font-sans print:hidden" data-testid="billback-summary">{result.statementMarkdown}</pre>
            <div className="space-y-4" data-testid="billback-pad-statements">
              {result.padStatements.filter((s) => s.text).map((s) => (
                <article key={s.unitId} className="whitespace-pre-wrap rounded-lg border border-border p-3 text-sm print:break-after-page print:border-0" data-testid={`billback-pad-${s.unitId}`}>
                  {s.text}
                </article>
              ))}
            </div>
          </section>
        )}
      </DialogContent>
    </Dialog>
  );
}
