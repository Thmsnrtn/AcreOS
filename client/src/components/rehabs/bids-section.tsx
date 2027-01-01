/**
 * Bids comparison section on /rehabs/:id (FF-5).
 *
 * Devon §2.2: "I want to put them side-by-side: line by line, where does
 * Marcus go cheaper than Tony on flooring; where does Carlos pad the
 * demolition. That's the bid-management workflow I do today on a yellow
 * legal pad and I hate it."
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { CheckCircle2, PlusCircle, Sparkles, AlertTriangle, Upload } from "lucide-react";
import { useRef } from "react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Badge } from "@/components/ui/badge";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { useToast } from "@/hooks/use-toast";
import { parseDollarsInput } from "@/lib/dollars-input";
import { refusalMessage } from "@/lib/error-utils";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Verbs } from "@/lib/labels";
import { DataProvenanceChip } from "@/components/data-provenance-chip";
import { QueryErrorState } from "@/components/query-error-state";
import { bidTotal, missingCategories, savedBidGapCents, type BidTotalChoice } from "./bid-total";
import { centsToInput, fmtUsd } from "./rehab-money";

const CATEGORIES = [
  "demolition", "framing", "roof", "siding", "windows",
  "exterior_paint", "interior_paint", "flooring", "kitchen", "bathroom",
  "hvac", "plumbing", "electrical", "drywall", "trim_doors",
  "appliances", "landscaping", "permits", "dumpster", "cleaning",
  "punch_list", "contingency", "other",
] as const;

interface Bid {
  id: string;
  /** Null when the contractor was removed since. */
  contractorId: string | null;
  contractorName: string;
  totalCents: number;
  submittedAt: string | null;
  validUntil: string | null;
  categoryBreakdown: Record<string, number>;
  isAccepted: boolean;
  rejectedAt: string | null;
  /** This bid's category amounts beside the project's own estimates — arithmetic, not a verdict. */
  vsEstimate: Array<{ category: string; bidCents: number; estimateCents: number; deltaCents: number; deltaPct: number | null }>;
}

interface MatrixRow {
  category: string;
  cells: Array<{ bidId: string; contractorName: string; cents: number | null }>;
  minCents: number | null;
  maxCents: number | null;
  spreadCents: number | null;
}

interface BidsResponse {
  bids: Bid[];
  /** Lines still holding another bid's amount instead of the accepted bid's. */
  committedFromOtherBids: Array<{ lineId: string; category: string; committedCents: number; acceptedCents: number | null; contractorName: string }>;
  categories: string[];
  matrix: MatrixRow[];
}

interface Contractor {
  id: string;
  name: string;
  businessName: string | null;
  ytdPaidCents: number;
}

const categoryLabel = (category: string) => category.replace(/_/g, " ");

/** What the server read out of an estimate. A null total means the estimate states none. */
interface ExtractedBid {
  totalCents: number | null;
  categoryBreakdown: Record<string, number>;
  notes?: string;
  confidence: number;
  warnings: string[];
}

function csrf(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return { "Content-Type": "application/json", "x-csrf-token": decodeURIComponent(m?.[1] ?? "") };
}

export function BidsSection({ rehabId }: { rehabId: string }) {
  const { toast } = useToast();
  const [showAdd, setShowAdd] = useState(false);
  /** The saved bid the form is changing; null when it is adding one. */
  const [editing, setEditing] = useState<Bid | null>(null);
  const [removing, setRemoving] = useState<Bid | null>(null);
  const [contractorId, setContractorId] = useState("");
  const [breakdown, setBreakdown] = useState<Record<string, string>>({});
  const [extractText, setExtractText] = useState("");
  const [extractWarnings, setExtractWarnings] = useState<string[]>([]);
  const [extractConfidence, setExtractConfidence] = useState<number | null>(null);
  const [extractNotes, setExtractNotes] = useState<string | null>(null);
  /** The start of an uploaded PDF, to show it was read. Never put in the text box: extracting from it would read only this part. */
  const [pdfPreview, setPdfPreview] = useState<{ filename: string; text: string; cut: boolean } | null>(null);
  /** The contractor's own total, as typed or as read from the estimate. */
  const [statedTotal, setStatedTotal] = useState("");
  /** Which figure to save when the stated total is below the categories. Any edit to either asks again. */
  const [choice, setChoice] = useState<BidTotalChoice | null>(null);

  const bidsQuery = useQuery<BidsResponse>({
    queryKey: ["/api/rehabs", rehabId, "bids"],
    queryFn: async () => {
      const res = await fetch(`/api/rehabs/${rehabId}/bids`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const contractorsQuery = useQuery<{ contractors: Contractor[] }>({
    queryKey: ["/api/contractors"],
    queryFn: async () => {
      const res = await fetch("/api/contractors", { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const amounts = Object.entries(breakdown).map(([category, text]) => ({ category, parsed: parseDollarsInput(text) }));
  const unreadable = new Set(amounts.filter((a) => a.parsed.kind === "invalid").map((a) => a.category));
  const priced = amounts.flatMap(({ category, parsed }) =>
    parsed.kind === "amount" && parsed.cents > 0 ? [[category, parsed.cents] as const] : [],
  );
  const categoriesCents = priced.reduce((sum, [, cents]) => sum + cents, 0);
  const stated = parseDollarsInput(statedTotal);
  // A $0 total is not a price, so it is asked for again rather than saved.
  const statedBad = stated.kind === "invalid" || (stated.kind === "amount" && stated.cents === 0);
  const total = bidTotal(stated.kind === "amount" ? stated.cents : null, categoriesCents, choice);
  const canSave = !!contractorId && !statedBad && unreadable.size === 0 && !!total.totalCents;

  const clearForm = () => {
    setEditing(null);
    setContractorId(""); setBreakdown({}); setStatedTotal(""); setChoice(null);
    setExtractText(""); setExtractWarnings([]); setExtractConfidence(null); setExtractNotes(null); setPdfPreview(null);
  };

  const fillFromExtraction = (e: ExtractedBid) => {
    setBreakdown(Object.fromEntries(Object.entries(e.categoryBreakdown ?? {}).map(([k, cents]) => [k, centsToInput(cents)])));
    setStatedTotal(centsToInput(e.totalCents));
    setChoice(null);
    setExtractWarnings(e.warnings ?? []);
    setExtractConfidence(e.confidence ?? null);
    setExtractNotes(e.notes ?? null);
  };

  /** Puts a saved bid in the form as it was saved. */
  const startEdit = (b: Bid) => {
    const gap = savedBidGapCents(b);
    clearForm();
    setEditing(b);
    setContractorId(b.contractorId ?? "");
    setBreakdown(Object.fromEntries(Object.entries(b.categoryBreakdown ?? {}).map(([k, cents]) => [k, centsToInput(cents)])));
    // A total that is the sum of its categories follows them as they change.
    setStatedTotal(gap === 0 ? "" : centsToInput(b.totalCents));
    setChoice(gap < 0 ? "stated" : null);
    setShowAdd(true);
  };

  const saveBid = useMutation({
    mutationFn: () => {
      const body = { contractorId, totalCents: total.totalCents, categoryBreakdown: Object.fromEntries(priced) };
      return editing
        ? apiRequest("PATCH", `/api/bids/${editing.id}`, body)
        : apiRequest("POST", `/api/rehabs/${rehabId}/bids`, body);
    },
    onSuccess: () => {
      toast({ title: editing ? "Bid changed" : "Bid added" });
      queryClient.invalidateQueries({ queryKey: ["/api/rehabs", rehabId, "bids"] });
      setShowAdd(false);
      clearForm();
    },
    onError: (err) => toast({ title: "The bid was not saved", description: refusalMessage(err), variant: "destructive" }),
  });

  const removeBid = useMutation({
    mutationFn: (bidId: string) => apiRequest("DELETE", `/api/bids/${bidId}`),
    onSuccess: (_res, bidId) => {
      toast({ title: "Bid removed" });
      queryClient.invalidateQueries({ queryKey: ["/api/rehabs", rehabId, "bids"] });
      if (editing?.id === bidId) { setShowAdd(false); clearForm(); }
    },
    onError: (err) => toast({ title: "The bid was not removed", description: refusalMessage(err), variant: "destructive" }),
    onSettled: () => setRemoving(null),
  });

  const fileInputRef = useRef<HTMLInputElement>(null);

  // allow-no-invalidation: extraction fills the add-bid form's local state — nothing persisted yet
  const extractPdf = useMutation({
    mutationFn: async (file: File) => {
      const fd = new FormData();
      fd.append("pdf", file);
      const csrfHeaderOnly: Record<string, string> = {};
      const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
      if (m) csrfHeaderOnly["x-csrf-token"] = decodeURIComponent(m[1]);
      const res = await fetch(`/api/rehabs/${rehabId}/bids/extract-pdf`, {
        method: "POST",
        credentials: "include",
        headers: csrfHeaderOnly,
        body: fd,
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: (r: { extracted: ExtractedBid; sourceText?: string; sourceCharCount: number; filename: string }) => {
      fillFromExtraction(r.extracted);
      setExtractText("");
      const text = r.sourceText ?? "";
      setPdfPreview({ filename: r.filename, text, cut: r.sourceCharCount > text.length });
      toast({
        title: `Read ${r.filename}`,
        description: "Check the total and the amounts before you save.",
      });
    },
    onError: (err: any) => toast({ title: "PDF extraction failed", description: err.message, variant: "destructive" }),
  });

  // allow-no-invalidation: extraction fills the add-bid form's local state — nothing persisted yet
  const extract = useMutation({
    mutationFn: async () => {
      const res = await fetch(`/api/rehabs/${rehabId}/bids/extract`, {
        method: "POST", credentials: "include", headers: csrf(),
        body: JSON.stringify({ text: extractText }),
      });
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        throw new Error(detail.message ?? `Failed (${res.status})`);
      }
      return res.json();
    },
    onSuccess: (r: { extracted: ExtractedBid }) => {
      fillFromExtraction(r.extracted);
      setPdfPreview(null);
      toast({ title: "Estimate read", description: "Check the total and the amounts before you save." });
    },
    onError: (err: any) => toast({ title: "Extraction failed", description: err.message, variant: "destructive" }),
  });

  const accept = useMutation({
    mutationFn: (bidId: string) => apiRequest("POST", `/api/bids/${bidId}/accept`),
    onError: (err) => toast({ title: "The bid was not accepted", description: refusalMessage(err), variant: "destructive" }),
    onSuccess: () => {
      toast({ title: "Bid accepted (others marked rejected)" });
      queryClient.invalidateQueries({ queryKey: ["/api/rehabs", rehabId, "bids"] });
    },
  });

  // Accepting a bid writes nothing to the lines. Applying it is a separate,
  // explicit act: each category's amount becomes that line's committed figure,
  // and only where exactly one line carries the category (the server refuses
  // the whole request otherwise, naming why).
  const [applyChosen, setApplyChosen] = useState<string[] | null>(null);
  const [replaceCommitted, setReplaceCommitted] = useState(false);
  const applyToLines = useMutation({
    mutationFn: async (vars: { bidId: string; categories: string[]; replaceCommitted: boolean }) => {
      const res = await fetch(`/api/bids/${vars.bidId}/apply-to-lines`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", ...csrf() },
        body: JSON.stringify({ categories: vars.categories, replaceCommitted: vars.replaceCommitted }),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(body?.message ?? `Failed (${res.status})`);
      return body as { applied: Array<{ category: string }> };
    },
    onSuccess: (d) => {
      toast({ title: `Committed amounts set on ${d.applied.length} line${d.applied.length === 1 ? "" : "s"}` });
      queryClient.invalidateQueries({ queryKey: ["/api/rehabs", rehabId] });
      queryClient.invalidateQueries({ queryKey: ["/api/rehabs", rehabId, "bids"] });
    },
    onError: (err: Error) => toast({ title: "Nothing was applied", description: err.message, variant: "destructive" }),
  });

  if (bidsQuery.isLoading) return <Skeleton className="h-32" />;
  const data = bidsQuery.data;
  const accepted = data?.bids.find((b) => b.isAccepted) ?? null;
  // The project's estimate for a category is the same whichever bid reports
  // it; read it from any bid that covers the category, never just the first.
  const estimateFor = (category: string) =>
    data?.bids.flatMap((b) => b.vsEstimate).find((d) => d.category === category)?.estimateCents ?? 0;
  const nameOf = (bidId: string) => data?.bids.find((b) => b.id === bidId)?.contractorName ?? "This bid";
  const uneven = missingCategories(data?.bids ?? []);
  const anyUnallocated = (data?.bids ?? []).some((b) => savedBidGapCents(b) > 0);
  const deltaFor = (bid: Bid, category: string) => bid.vsEstimate.find((d) => d.category === category) ?? null;

  return (
    <Card>
      <CardHeader className="flex flex-row items-center justify-between">
        <div>
          <CardTitle className="text-base">Contractor bids</CardTitle>
          <CardDescription>
            Side-by-side comparison. Cells highlight cheapest & most expensive per category.
          </CardDescription>
        </div>
        <Button size="sm" variant="outline" onClick={() => { if (editing) clearForm(); setShowAdd((v) => !v); }}>
          <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" />
          {showAdd ? "Cancel" : "Add bid"}
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {showAdd && (
          <div className="border border-dashed rounded p-3 space-y-3">
            {editing && (
              <div className="text-sm" data-testid="bid-editing">
                <p className="font-medium">Change {editing.contractorName}'s bid</p>
                {editing.isAccepted && (
                  <p className="text-xs text-muted-foreground">
                    You accepted this bid. Committed amounts already on your lines stay as they are until you apply the bid again.
                  </p>
                )}
              </div>
            )}
            {/* CT-3: paste-and-extract */}
            {!editing && <div className="space-y-2 pb-3 border-b border-border/40">
              <Label className="text-xs flex items-center gap-1" htmlFor="bid-extract-text">
                <Sparkles className="w-3 h-3 text-primary" aria-hidden="true" />
                Paste contractor estimate text (PDF body, email, OCR…)
              </Label>
              <Textarea
                id="bid-extract-text"
                value={extractText}
                onChange={(e) => setExtractText(e.target.value)}
                placeholder="Paste the contractor's full estimate here. The LLM will extract a category breakdown that you can review and edit before saving."
                className="text-xs h-32 font-mono"
              />
              <div className="flex items-center justify-between gap-2">
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="outline"
                    className="text-xs"
                    disabled={extractText.trim().length < 30 || extract.isPending}
                    onClick={() => extract.mutate()}
                  >
                    <Sparkles className="w-3 h-3 mr-1" aria-hidden="true" />
                    {extract.isPending ? "Extracting…" : "Extract from text"}
                  </Button>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="application/pdf"
                    className="hidden"
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) extractPdf.mutate(file);
                      // Reset input so re-uploading the same file works.
                      if (e.target) e.target.value = "";
                    }}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    className="text-xs"
                    disabled={extractPdf.isPending}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <Upload className="w-3 h-3 mr-1" aria-hidden="true" />
                    {extractPdf.isPending ? "Parsing PDF…" : "Upload PDF"}
                  </Button>
                </div>
                {extractConfidence !== null && (
                  <DataProvenanceChip
                    source="LLM extraction"
                    classification="modeled"
                    confidence={Math.round(extractConfidence * 100)}
                  />
                )}
              </div>
              {pdfPreview && (
                <p className="text-xs text-muted-foreground" data-testid="bid-pdf-preview">
                  {pdfPreview.cut ? `Read ${pdfPreview.filename}. It starts: ` : `Read ${pdfPreview.filename}: `}
                  “{pdfPreview.text.slice(0, 200)}{pdfPreview.cut || pdfPreview.text.length > 200 ? "…" : ""}”
                </p>
              )}
              {extractNotes && (
                <p className="text-xs text-muted-foreground italic">{extractNotes}</p>
              )}
              {extractWarnings.length > 0 && (
                <ul className="space-y-1">
                  {extractWarnings.map((w, i) => (
                    <li key={i} className="text-xs text-acr-warning flex items-start gap-1">
                      <AlertTriangle className="w-3 h-3 mt-0.5 shrink-0" aria-hidden="true" />
                      {w}
                    </li>
                  ))}
                </ul>
              )}
            </div>}

            <div>
              <Label className="text-xs" htmlFor="bid-contractor">Contractor</Label>
              <Select value={contractorId} onValueChange={setContractorId}>
                <SelectTrigger id="bid-contractor" className="h-9 text-xs"><SelectValue placeholder="Pick contractor…" /></SelectTrigger>
                <SelectContent>
                  {contractorsQuery.data?.contractors.map((c) => (
                    <SelectItem key={c.id} value={c.id}>{c.businessName ?? c.name}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label className="text-xs" htmlFor="bid-stated-total">Contractor's total ($)</Label>
              <Input
                id="bid-stated-total"
                inputMode="decimal"
                value={statedTotal}
                placeholder="58,420"
                aria-invalid={statedBad}
                aria-describedby="bid-total-summary"
                onChange={(e) => { setStatedTotal(e.target.value); setChoice(null); }}
                className="h-9 max-w-[12rem]"
              />
              {statedBad && <p className="mt-1 text-xs text-destructive">Enter a dollar amount above $0, or leave it blank.</p>}
            </div>
            <div>
              <p className="text-xs font-medium">Amounts by category ($, leave blank to skip)</p>
              <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-2 mt-1">
                {CATEGORIES.map((cat) => (
                  <div key={cat}>
                    <span className="text-xs text-muted-foreground">{categoryLabel(cat)}</span>
                    <Input
                      aria-label={`${categoryLabel(cat)} amount`}
                      inputMode="decimal"
                      value={breakdown[cat] ?? ""}
                      aria-invalid={unreadable.has(cat)}
                      onChange={(e) => { setBreakdown({ ...breakdown, [cat]: e.target.value }); setChoice(null); }}
                      className="h-8 text-xs"
                    />
                    {unreadable.has(cat) && <span className="text-xs text-destructive">Enter an amount like 1,150.</span>}
                  </div>
                ))}
              </div>
              <div id="bid-total-summary" className="mt-3 space-y-1 text-sm" data-testid="bid-total-summary">
                <p>Categories add up to {fmtUsd(categoriesCents)}.</p>
                {total.kind === "categories" && categoriesCents > 0 && (
                  <p className="text-muted-foreground">
                    {extractConfidence !== null
                      ? "There is no contractor's total from the estimate, so the bid will be saved as the sum of the categories."
                      : "No contractor's total entered, so the bid will be saved as the sum of the categories."}
                  </p>
                )}
                {total.kind === "unallocated" && (
                  <p className="text-acr-warning" data-testid="bid-unallocated">
                    Other / unallocated: {fmtUsd(total.unallocatedCents)}. The contractor's total is that much more than the
                    categories, so check the estimate for anything missing.
                  </p>
                )}
                {total.kind === "below" && stated.kind === "amount" && (
                  <fieldset className="space-y-1" data-testid="bid-total-choice">
                    <legend className="text-acr-warning">
                      The contractor's total is {fmtUsd(total.overCents)} less than the categories. There may be a discount, or one of
                      the amounts may be wrong. Which should the bid be saved at?
                    </legend>
                    {([
                      ["stated", `The contractor's total, ${fmtUsd(stated.cents)}`],
                      ["categories", `The sum of the categories, ${fmtUsd(categoriesCents)}`],
                    ] as const).map(([value, text]) => (
                      <label key={value} className="flex items-center gap-2">
                        <input
                          type="radio"
                          name="bid-total-choice"
                          checked={choice === value}
                          onChange={() => setChoice(value)}
                          data-testid={`bid-total-choice-${value}`}
                        />
                        {text}
                      </label>
                    ))}
                  </fieldset>
                )}
                {!!total.totalCents && !statedBad && unreadable.size === 0 && (
                  <p className="font-medium" data-testid="bid-saved-total">Bid total: {fmtUsd(total.totalCents)}</p>
                )}
              </div>
            </div>
            <Button size="sm" disabled={!canSave || saveBid.isPending} onClick={() => saveBid.mutate()} data-testid="button-save-bid">
              {editing ? "Save changes" : "Save bid"}
            </Button>
          </div>
        )}

        {!data ? (
          <QueryErrorState error={bidsQuery.error} onRetry={() => void bidsQuery.refetch()} title="Couldn't load the bids" compact />
        ) : data.bids.length === 0 ? (
          <p className="text-sm text-muted-foreground py-3">No bids yet.</p>
        ) : (
          <div className="overflow-x-auto">
            {uneven.length > 0 && (
              <div className="mb-3 text-sm text-acr-warning" data-testid="bids-cover-different-work">
                <p>These bids don't price the same categories, so their totals may not cover the same work.</p>
                <ul className="list-disc pl-5 text-xs">
                  {uneven.map((u) => (
                    <li key={u.bidId}>
                      {nameOf(u.bidId)}{" "}
                      {u.pricesNone ? "gives one total with no category amounts" : `has no amount for ${u.missing.map(categoryLabel).join(", ")}`}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <table className="w-full text-sm">
              <thead>
                <tr className="text-xs text-muted-foreground border-b border-border">
                  <th className="px-2 py-2 text-left font-medium">Category</th>
                  <th className="px-2 py-2 text-right font-medium">Your estimate</th>
                  {data.bids.map((b) => (
                    <th key={b.id} className="px-2 py-2 text-right font-medium">
                      <div className="flex flex-col items-end gap-1">
                        <span className="text-xs">{b.contractorName}</span>
                        {b.isAccepted ? (
                          <Badge variant="default" className="text-xs"><CheckCircle2 className="w-3 h-3 mr-1" /> accepted</Badge>
                        ) : b.rejectedAt ? (
                          <Badge variant="outline" className="text-xs">rejected</Badge>
                        ) : (
                          <Button size="sm" variant="ghost" className="h-6 text-xs px-2" disabled={accept.isPending} onClick={() => accept.mutate(b.id)}>Accept</Button>
                        )}
                        <span className="flex">
                          <Button size="sm" variant="ghost" className="h-6 text-xs px-2" aria-label={`Edit ${b.contractorName}'s bid`} onClick={() => startEdit(b)}>{Verbs.EDIT}</Button>
                          <Button size="sm" variant="ghost" className="h-6 text-xs px-2" aria-label={`Remove ${b.contractorName}'s bid`} onClick={() => setRemoving(b)}>Remove</Button>
                        </span>
                      </div>
                    </th>
                  ))}
                  <th className="px-2 py-2 text-right font-medium">Spread</th>
                </tr>
              </thead>
              <tbody>
                {data.matrix.map((row) => (
                  <tr key={row.category} className="border-b border-border/40">
                    <td className="px-2 py-1 font-medium">{categoryLabel(row.category)}</td>
                    <td className="px-2 py-1 text-right text-muted-foreground" data-testid={`bid-estimate-${row.category}`}>
                      {estimateFor(row.category) > 0 ? fmtUsd(estimateFor(row.category)) : "no estimate"}
                    </td>
                    {row.cells.map((c) => {
                      const isMin = c.cents !== null && c.cents === row.minCents;
                      const isMax = c.cents !== null && c.cents === row.maxCents && row.minCents !== row.maxCents;
                      return (
                        <td key={c.bidId} className={`px-2 py-1 text-right ${isMin ? "text-acr-pos font-semibold" : isMax ? "text-acr-warning" : ""}`}>
                          {fmtUsd(c.cents)}
                          {(() => {
                            const bid = data.bids.find((b) => b.id === c.bidId);
                            const d = bid ? deltaFor(bid, row.category) : null;
                            if (!d || d.deltaPct === null) return null;
                            return (
                              <span className="block text-[11px] font-normal text-muted-foreground" data-testid={`bid-delta-${c.bidId}-${row.category}`}>
                                {d.deltaPct > 0 ? "+" : d.deltaPct < 0 ? "−" : ""}
                                {Math.abs(d.deltaPct)}% vs your estimate
                                {d.deltaPct < 0 ? " — check it covers the same scope" : ""}
                              </span>
                            );
                          })()}
                        </td>
                      );
                    })}
                    <td className="px-2 py-1 text-right text-muted-foreground">{fmtUsd(row.spreadCents)}</td>
                  </tr>
                ))}
                {anyUnallocated && (
                  <tr className="border-b border-border/40" data-testid="bids-unallocated-row">
                    <td className="px-2 py-1 font-medium">Other / unallocated</td>
                    <td></td>
                    {data.bids.map((b) => (
                      <td key={b.id} className="px-2 py-1 text-right">{savedBidGapCents(b) > 0 ? fmtUsd(savedBidGapCents(b)) : "—"}</td>
                    ))}
                    <td></td>
                  </tr>
                )}
                <tr className="border-t-2 border-border font-semibold">
                  <td className="px-2 py-2">Total</td>
                  <td></td>
                  {data.bids.map((b) => (
                    <td key={b.id} className="px-2 py-2 text-right" data-testid={`bid-total-${b.id}`}>
                      {fmtUsd(b.totalCents)}
                      {savedBidGapCents(b) < 0 && (
                        <span className="block text-[11px] font-normal text-muted-foreground">
                          its categories add up to {fmtUsd(b.totalCents - savedBidGapCents(b))}
                        </span>
                      )}
                    </td>
                  ))}
                  <td></td>
                </tr>
              </tbody>
            </table>
            {accepted && (data?.committedFromOtherBids ?? []).length > 0 && (
              <div className="mt-3 rounded-card border border-border p-3 text-sm" data-testid="bid-lines-from-another">
                <p className="font-medium">Your lines still hold another bid's amounts</p>
                <ul className="mt-1 list-disc pl-5 text-muted-foreground">
                  {(data?.committedFromOtherBids ?? []).map((l) => (
                    <li key={l.lineId}>
                      {categoryLabel(l.category)}: {fmtUsd(l.committedCents)} committed, the amount in {l.contractorName}'s bid.{" "}
                      {l.acceptedCents === null
                        ? `${accepted.contractorName}'s bid has no amount for it, so change that line yourself.`
                        : `${accepted.contractorName}'s bid says ${fmtUsd(l.acceptedCents)}.`}
                    </li>
                  ))}
                </ul>
                {(data?.committedFromOtherBids ?? []).some((l) => l.acceptedCents !== null) && (
                  <p className="mt-1 text-xs text-muted-foreground">
                    To use {accepted.contractorName}'s amounts, tick "Replace committed amounts" below, then apply the bid.
                  </p>
                )}
              </div>
            )}
            {accepted && Object.keys(accepted.categoryBreakdown ?? {}).length > 0 ? (
              <fieldset className="mt-3 space-y-2 rounded-card border border-border p-3" data-testid="bid-apply-to-lines">
                <legend className="px-1 text-sm font-medium">
                  Set what's committed on your lines from {accepted.contractorName}'s accepted bid
                </legend>
                <p className="text-xs text-muted-foreground">
                  Each category you tick becomes the committed amount on the one line in that category. Your estimates are
                  not changed.
                </p>
                {savedBidGapCents(accepted) !== 0 && (
                  <p className="text-xs text-acr-warning" data-testid="bid-apply-gap">
                    {savedBidGapCents(accepted) > 0
                      ? `${fmtUsd(savedBidGapCents(accepted))} of this bid isn't in any category, so it won't be committed here. Add it to a line yourself.`
                      : `These amounts add up to ${fmtUsd(-savedBidGapCents(accepted))} more than the bid's total. Lower a line yourself if the contractor gave a discount.`}
                  </p>
                )}
                <div className="flex flex-wrap gap-3">
                  {Object.entries(accepted.categoryBreakdown).map(([cat, cents]) => {
                    const chosen = (applyChosen ?? Object.keys(accepted.categoryBreakdown)).includes(cat);
                    return (
                      <label key={cat} className="flex items-center gap-2 text-sm">
                        <input
                          type="checkbox"
                          checked={chosen}
                          onChange={(e) => {
                            const cur = applyChosen ?? Object.keys(accepted.categoryBreakdown);
                            setApplyChosen(e.target.checked ? [...cur, cat] : cur.filter((c) => c !== cat));
                          }}
                          data-testid={`bid-apply-category-${cat}`}
                        />
                        {categoryLabel(cat)} {fmtUsd(cents)}
                      </label>
                    );
                  })}
                </div>
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={replaceCommitted}
                    onChange={(e) => setReplaceCommitted(e.target.checked)}
                    data-testid="bid-apply-replace"
                  />
                  Replace committed amounts already entered on those lines
                </label>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={applyToLines.isPending || (applyChosen ?? Object.keys(accepted.categoryBreakdown)).length === 0}
                  onClick={() =>
                    applyToLines.mutate({
                      bidId: accepted.id,
                      categories: applyChosen ?? Object.keys(accepted.categoryBreakdown),
                      replaceCommitted,
                    })
                  }
                  data-testid="button-apply-bid-to-lines"
                >
                  {applyToLines.isPending ? "Applying…" : "Apply as committed"}
                </Button>
              </fieldset>
            ) : null}
          </div>
        )}
      </CardContent>
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => { if (!o) setRemoving(null); }}
        title={`Remove ${removing?.contractorName ?? "this"}'s bid?`}
        description={
          removing?.isAccepted
            ? `This is the bid you accepted, at ${fmtUsd(removing.totalCents)}. Removing it can't be undone. The other bids open up again so you can accept one.`
            : `Their bid of ${fmtUsd(removing?.totalCents ?? null)} leaves the comparison. This can't be undone.`
        }
        confirmLabel="Remove bid"
        isLoading={removeBid.isPending}
        onConfirm={() => { if (removing) removeBid.mutate(removing.id); }}
      />
    </Card>
  );
}
