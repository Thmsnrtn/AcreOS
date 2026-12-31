/**
 * The small form kit the Commercial tab's cards share (client/src/components/
 * rentals/commercial-panel.tsx and commercial-fees-cards.tsx): labelled inputs,
 * the not-recorded → null / cents conversions, and the way a server refusal is
 * shown. Pulled out of the panel so the two files can share it without an
 * import cycle; nothing here fetches or computes.
 */

import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { usd } from "@/lib/format";

export type CommercialLeaseType = "gross" | "nnn" | "modified_gross";

/** The lease columns the Commercial tab reads from GET /api/leases. */
export interface CommercialLease {
  id: string;
  propertyId: number;
  unitLabel: string | null;
  /** Property, unit and tenants, named by the server. */
  label?: string;
  status: string;
  monthlyRentCents: number;
  rentableSqft: number | null;
  leaseType: CommercialLeaseType | null;
  camProRataBps: number | null;
  camEstimateMonthlyCents: number | null;
  camBaseYearStopCents: number | null;
  pctRentBps?: number | null;
  pctRentBreakpointType?: "natural" | "artificial" | null;
  pctRentArtificialBreakpointCents?: number | null;
  pctRentFrequency?: "monthly" | "quarterly" | "annual" | null;
  lateFeeType?: "flat" | "pct_of_overdue" | "per_diem" | "none" | null;
  lateFeeFlatCents?: number | null;
  lateFeePctBps?: number | null;
  lateFeeGraceDays?: number | null;
  lateFeeMaxCents?: number | null;
  lateFeePerDayCents?: number | null;
}

/** "" → null (not recorded), else the number scaled by `k` and rounded. */
export function parse(v: string, k = 1): number | null {
  return v.trim() === "" ? null : Math.round(Number(v) * k);
}
/** A stored integer shown in its input's unit (÷ k); null → "". */
export function show(n: number | null | undefined, k = 1): string {
  return n == null ? "" : String(n / k);
}
export const $ = (cents: number | null | undefined) => (cents == null ? "—" : usd(cents / 100));

/**
 * A server refusal as a plain sentence for the operator. The server's own words
 * are kept; only the developer residue is dropped — apiRequest's "400: " status
 * prefix, and any parenthetical that names an API path or a column
 * ("(POST /api/…)", "(lateFeeFlatCents)"), which means nothing on this screen.
 */
export function plainSentence(raw: string): string {
  return raw
    .replace(/^\d{3}:\s*/, "")
    .replace(/\s*\((?:[A-Z]+\s+)?\/api\/[^)]*\)/g, "")
    .replace(/\s*\([a-z]+(?:[A-Z][a-z0-9]*)+\)/g, "")
    .replace(/\s+([,.;])/g, "$1")
    .trim();
}
export const msg = (e: unknown) => plainSentence(e instanceof Error ? e.message : String(e));

/** A labelled input — every input on this tab has its own label. */
export function Field(p: { id: string; label: string; value: string; onChange: (v: string) => void; type?: string; describedBy?: string }) {
  return (
    <div>
      <Label htmlFor={p.id} className="text-xs">{p.label}</Label>
      <Input id={p.id} type={p.type ?? "number"} value={p.value} onChange={(e) => p.onChange(e.target.value)} className="h-9 mt-1" aria-describedby={p.describedBy} />
    </div>
  );
}

export function Pick<T extends string>(p: { id: string; label: string; value: T | ""; options: Array<[T, string]>; onChange: (v: T) => void }) {
  return (
    <div>
      <Label htmlFor={p.id} className="text-xs">{p.label}</Label>
      <Select value={p.value} onValueChange={(v) => p.onChange(v as T)}>
        <SelectTrigger id={p.id} className="h-9 mt-1"><SelectValue placeholder="Not recorded" /></SelectTrigger>
        <SelectContent>
          {p.options.map(([v, l]) => <SelectItem key={v} value={v}>{l}</SelectItem>)}
        </SelectContent>
      </Select>
    </div>
  );
}

export function Loading() {
  return <div className="space-y-2"><Skeleton className="h-9" /><Skeleton className="h-9" /></div>;
}
