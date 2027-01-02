/**
 * Construction draw schedule on /rehabs/:id (FF-6).
 *
 * Devon §3.5: "Draws taken, draws remaining, inspection dates, lender
 * contact, % complete per draw."
 */

import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Banknote, PlusCircle, Sparkles } from "lucide-react";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { QueryErrorState } from "@/components/query-error-state";
import {
  Select, SelectContent, SelectItem, SelectTrigger, SelectValue,
} from "@/components/ui/select";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/hooks/use-toast";
import { parseDollarsInput } from "@/lib/dollars-input";
import { refusalMessage } from "@/lib/error-utils";
import { Verbs } from "@/lib/labels";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { TableScroll } from "@/components/ui/table";
import { centsToInput, fmtUsd } from "./rehab-money";

interface Draw {
  id: string;
  sequence: number;
  label: string;
  pctOfLoan: string;
  amountCents: number;
  status: string;
  requestedAt: string | null;
  inspectionAt: string | null;
  fundedAt: string | null;
  inspectorName: string | null;
  inspectorContact: string | null;
}

interface DrawsResponse {
  rehab: {
    lenderName: string | null;
    lenderLoanCents: number | null;
    lenderRateBps: number | null;
  };
  draws: Draw[];
  summary: {
    drawCount: number;
    fundedCents: number;
    /** null when no loan amount is recorded. */
    remainingCents: number | null;
    fundedPct: number;
    dailyInterestCents: number | null;
  };
}

const STATUSES = ["planned", "requested", "inspected", "funded", "rejected"] as const;

/** "11.5" or "11.5%" as basis points. Blank is an answer (null); undefined is text we can't read. */
function parseRate(raw: string): number | null | undefined {
  const text = raw.trim();
  if (text === "") return null;
  return /^\d{1,2}(\.\d{1,2})?\s*%?$/.test(text) ? Math.round(parseFloat(text) * 100) : undefined;
}

/** The rehab's loan as the customer records it. A blank box saves as "not recorded", never $0. */
function LoanForm({ rehabId, loan, onDone }: { rehabId: string; loan: DrawsResponse["rehab"]; onDone: () => void }) {
  const [name, setName] = useState(loan.lenderName ?? "");
  const [amount, setAmount] = useState(centsToInput(loan.lenderLoanCents));
  const [rate, setRate] = useState(loan.lenderRateBps === null ? "" : String(loan.lenderRateBps / 100));
  const parsedAmount = parseDollarsInput(amount);
  const amountBad = parsedAmount.kind === "invalid" || (parsedAmount.kind === "amount" && parsedAmount.cents === 0);
  const rateBps = parseRate(rate);

  const save = useMutation({
    mutationFn: () =>
      apiRequest("PATCH", `/api/rehabs/${rehabId}`, {
        lenderName: name.trim() || null,
        lenderLoanCents: parsedAmount.kind === "amount" ? parsedAmount.cents : null,
        lenderRateBps: rateBps,
      }),
    onSuccess: () => {
      // The rehab's own key covers its draws too.
      void queryClient.invalidateQueries({ queryKey: ["/api/rehabs", rehabId] });
      onDone();
    },
  });

  return (
    <form
      className="space-y-3 rounded border border-dashed border-border p-3"
      data-testid="rehab-loan-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (!amountBad && rateBps !== undefined && !save.isPending) save.mutate();
      }}
    >
      <div className="grid gap-3 sm:grid-cols-3">
        <div>
          <Label htmlFor="rehab-lender-name" className="text-xs">Lender name</Label>
          <Input id="rehab-lender-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="rehab-loan-amount" className="text-xs">Loan amount ($)</Label>
          <Input
            id="rehab-loan-amount" inputMode="decimal" value={amount} placeholder="180,000"
            aria-invalid={amountBad} aria-describedby={amountBad ? "rehab-loan-amount-error" : undefined}
            onChange={(e) => setAmount(e.target.value)}
          />
          {amountBad && (
            <p id="rehab-loan-amount-error" className="mt-1 text-xs text-destructive">
              Enter a dollar amount above $0, like 180,000, or leave it blank.
            </p>
          )}
        </div>
        <div>
          <Label htmlFor="rehab-loan-rate" className="text-xs">Yearly interest rate (%)</Label>
          <Input
            id="rehab-loan-rate" inputMode="decimal" value={rate} placeholder="11.5"
            aria-invalid={rateBps === undefined} aria-describedby={rateBps === undefined ? "rehab-loan-rate-error" : undefined}
            onChange={(e) => setRate(e.target.value)}
          />
          {rateBps === undefined && (
            <p id="rehab-loan-rate-error" className="mt-1 text-xs text-destructive">
              Enter a rate like 11.5, with no more than two decimals, or leave it blank.
            </p>
          )}
        </div>
      </div>
      <p className="text-xs text-muted-foreground">Anything left blank shows as not recorded.</p>
      {save.isError && <p role="alert" className="text-sm text-destructive">Not saved. {refusalMessage(save.error)}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={amountBad || rateBps === undefined || save.isPending}>{Verbs.SAVE}</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>{Verbs.CANCEL}</Button>
      </div>
    </form>
  );
}

/** One draw, for a lender whose schedule isn't 25/50/25. */
function AddDrawForm({ rehabId, loanCents, onDone }: { rehabId: string; loanCents: number; onDone: () => void }) {
  const [label, setLabel] = useState("");
  const [amount, setAmount] = useState("");
  const parsed = parseDollarsInput(amount);
  const cents = parsed.kind === "amount" ? parsed.cents : 0;
  const problem =
    parsed.kind === "invalid" || (parsed.kind === "amount" && cents === 0) ? "Enter a dollar amount above $0, like 45,000."
    : cents > loanCents ? `That is more than the ${fmtUsd(loanCents)} loan.`
    : null;

  const add = useMutation({
    mutationFn: () =>
      apiRequest("POST", `/api/rehabs/${rehabId}/draws`, { label: label.trim(), amountCents: cents, pctOfLoan: cents / loanCents }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["/api/rehabs", rehabId, "draws"] });
      onDone();
    },
  });
  const ready = label.trim() !== "" && cents > 0 && problem === null && !add.isPending;

  return (
    <form
      className="space-y-3 rounded border border-dashed border-border p-3 text-left"
      data-testid="add-draw-form"
      onSubmit={(e) => { e.preventDefault(); if (ready) add.mutate(); }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <Label htmlFor="new-draw-label" className="text-xs">What the draw is for</Label>
          <Input id="new-draw-label" value={label} maxLength={120} placeholder="Framing complete" onChange={(e) => setLabel(e.target.value)} />
        </div>
        <div>
          <Label htmlFor="new-draw-amount" className="text-xs">Amount ($)</Label>
          <Input
            id="new-draw-amount" inputMode="decimal" value={amount} placeholder="45,000"
            aria-invalid={problem !== null} aria-describedby={problem ? "new-draw-amount-error" : undefined}
            onChange={(e) => setAmount(e.target.value)}
          />
          {problem && <p id="new-draw-amount-error" className="mt-1 text-xs text-destructive">{problem}</p>}
        </div>
      </div>
      {add.isError && <p role="alert" className="text-sm text-destructive">Not saved. {refusalMessage(add.error)}</p>}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={!ready}>Save draw</Button>
        <Button type="button" size="sm" variant="ghost" onClick={onDone}>{Verbs.CANCEL}</Button>
      </div>
    </form>
  );
}

/**
 * A table box that saves when left, and only if it changed. When the save
 * fails (or `onSave` turns the text down) it goes back to what is saved, so the
 * table never shows a value the server doesn't have.
 */
function SavedInput({ label, saved, onSave, ...props }: {
  label: string;
  saved: string;
  onSave: (text: string) => Promise<unknown>;
} & Omit<React.ComponentProps<typeof Input>, "aria-label" | "value" | "defaultValue" | "onChange" | "onBlur">) {
  const [text, setText] = useState(saved);
  useEffect(() => setText(saved), [saved]);
  return (
    <Input
      {...props}
      aria-label={label}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onBlur={(e) => {
        // A half-typed date reads as "", which must not clear the saved one.
        if (e.target.validity.badInput) return setText(saved);
        const next = text.trim();
        if (next !== saved) onSave(next).catch(() => setText(saved));
      }}
      className="h-7 text-xs"
    />
  );
}

export function DrawsSection({ rehabId }: { rehabId: string }) {
  const { toast } = useToast();
  const [form, setForm] = useState<"loan" | "draw" | null>(null);

  const draws = useQuery<DrawsResponse>({
    queryKey: ["/api/rehabs", rehabId, "draws"],
    queryFn: async () => {
      const res = await fetch(`/api/rehabs/${rehabId}/draws`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed (${res.status})`);
      return res.json();
    },
  });

  const seed = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", `/api/rehabs/${rehabId}/draws/seed`, { splits: [0.25, 0.5, 0.25] });
      return res.json();
    },
    onSuccess: () => {
      toast({ title: "Added three draws: 25%, 50% and 25%" });
      queryClient.invalidateQueries({ queryKey: ["/api/rehabs", rehabId, "draws"] });
    },
    onError: (err) => toast({ title: "The draws were not added", description: refusalMessage(err), variant: "destructive" }),
  });

  const updateDraw = useMutation({
    mutationFn: async (vars: { draw: Draw; updates: Partial<Draw> }) => {
      const res = await apiRequest("PATCH", `/api/draws/${vars.draw.id}`, vars.updates);
      return (await res.json()) as { draw: Draw };
    },
    onSuccess: ({ draw }, { draw: before, updates }) => {
      // The server keeps the status and the funded date in step; say what it moved.
      if (updates.status === undefined && draw.status !== before.status) {
        toast({ title: `Draw ${draw.sequence} is now marked ${draw.status}` });
      } else if (updates.fundedAt === undefined && before.fundedAt && !draw.fundedAt) {
        toast({ title: `Draw ${draw.sequence} is no longer funded, so its funded date was cleared` });
      }
      return queryClient.invalidateQueries({ queryKey: ["/api/rehabs", rehabId, "draws"] });
    },
    onError: (err, { draw }) =>
      toast({ title: `Draw ${draw.sequence} was not saved`, description: refusalMessage(err), variant: "destructive" }),
  });

  const saveAmount = (draw: Draw, text: string): Promise<unknown> => {
    const parsed = parseDollarsInput(text);
    if (parsed.kind === "amount") return updateDraw.mutateAsync({ draw, updates: { amountCents: parsed.cents } });
    toast({ title: `Draw ${draw.sequence} was not saved`, description: "Enter a dollar amount, like 45,000.", variant: "destructive" });
    return Promise.reject(new Error("unreadable amount"));
  };

  if (draws.isLoading) return <Skeleton className="h-32" />;
  const data = draws.data;
  if (!data) {
    return <QueryErrorState error={draws.error} onRetry={() => void draws.refetch()} title="Couldn't load the draws" compact />;
  }

  const { lenderName, lenderLoanCents: loanCents, lenderRateBps } = data.rehab;
  const hasLoanDetails = !!lenderName || loanCents !== null || lenderRateBps !== null;
  const closeForm = () => setForm(null);
  // A rejected draw isn't money the customer is getting. Splitting a loan three
  // ways can round a cent per draw, which isn't a difference worth showing.
  const live = data.draws.filter((d) => d.status !== "rejected");
  const drawsTotal = live.reduce((sum, d) => sum + d.amountCents, 0);
  const drawsDiffer = loanCents !== null && Math.abs(drawsTotal - loanCents) > live.length;

  return (
    <Card>
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base flex items-center gap-2">
            <Banknote className="w-4 h-4" aria-hidden="true" /> Construction draws
          </CardTitle>
          {form !== "loan" && (
            <Button size="sm" variant="outline" onClick={() => setForm("loan")} data-testid="button-rehab-loan">
              {hasLoanDetails ? `${Verbs.EDIT} loan details` : "Add loan details"}
            </Button>
          )}
        </div>
        <CardDescription data-testid="rehab-loan-summary">
          {lenderName || "Lender not recorded"}
          {" · "}
          {loanCents !== null ? `${fmtUsd(loanCents)} loan` : "loan amount not recorded"}
          {" · "}
          {lenderRateBps !== null ? `${(lenderRateBps / 100).toFixed(2)}% a year` : "rate not recorded"}
        </CardDescription>
        <p className="text-xs text-muted-foreground">
          This schedule is your record of the draws under your loan — requests,
          inspections, and funding as you enter them. RangeMeridian does not fund,
          hold, release, or verify draw money; funding happens between you and
          your lender.
        </p>
      </CardHeader>
      <CardContent className="space-y-3">
        {form === "loan" && <LoanForm rehabId={rehabId} loan={data.rehab} onDone={closeForm} />}
        {form === "draw" && loanCents ? <AddDrawForm rehabId={rehabId} loanCents={loanCents} onDone={closeForm} /> : null}
        {data.draws.length === 0 ? (
          <div className="text-center py-3">
            <p className="text-sm text-muted-foreground mb-2">No draw schedule yet.</p>
            <div className="flex flex-wrap justify-center gap-2">
              <Button size="sm" variant="outline" onClick={() => seed.mutate()} disabled={seed.isPending || !loanCents}>
                <Sparkles className="w-4 h-4 mr-1" aria-hidden="true" /> Split 25/50/25
              </Button>
              <Button size="sm" variant="outline" onClick={() => setForm("draw")} disabled={!loanCents} data-testid="button-add-draw">
                <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" /> Add a draw
              </Button>
            </div>
            {!loanCents && (
              <p className="text-xs text-muted-foreground mt-1">Add the loan amount first.</p>
            )}
          </div>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-3">
              <div>
                <div className="text-xs text-muted-foreground">Funded</div>
                <div className="text-lg font-semibold">{fmtUsd(data.summary.fundedCents)}</div>
                <Progress value={data.summary.fundedPct} className="mt-1 h-2" />
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Remaining</div>
                <div className="text-lg font-semibold">{fmtUsd(data.summary.remainingCents)}</div>
              </div>
              <div>
                <div className="text-xs text-muted-foreground">Daily interest</div>
                <div className="text-lg font-semibold">{fmtUsd(data.summary.dailyInterestCents)}</div>
                {lenderRateBps === null && <div className="text-xs text-muted-foreground">Needs the loan's rate</div>}
              </div>
            </div>
            {drawsDiffer && (
              <p className="text-xs text-acr-warning" data-testid="draws-differ-from-loan">
                These draws add up to {fmtUsd(drawsTotal)} and the loan is {fmtUsd(loanCents)}. Change the draw amounts or the
                loan amount if one of them is wrong.
              </p>
            )}

            <TableScroll>
            <table className="w-full text-sm mt-2">
              <thead>
                <tr className="text-xs text-muted-foreground border-b border-border">
                  <th className="px-2 py-2 text-left font-medium">#</th>
                  <th className="px-2 py-2 text-left font-medium">Label</th>
                  <th className="px-2 py-2 text-right font-medium">%</th>
                  <th className="px-2 py-2 text-right font-medium">Amount</th>
                  <th className="px-2 py-2 text-left font-medium">Status</th>
                  <th className="px-2 py-2 text-left font-medium">Inspection</th>
                  <th className="px-2 py-2 text-left font-medium">Funded</th>
                  <th className="px-2 py-2 text-left font-medium">Inspector</th>
                </tr>
              </thead>
              <tbody>
                {data.draws.map((d) => (
                  <tr key={d.id} className="border-b border-border/40">
                    <td className="px-2 py-1 text-xs text-muted-foreground">{d.sequence}</td>
                    <td className="px-2 py-1 font-medium">{d.label}</td>
                    <td className="px-2 py-1 text-right">{loanCents ? `${Math.round((d.amountCents / loanCents) * 100)}%` : "—"}</td>
                    <td className="px-2 py-1">
                      <SavedInput
                        label={`Amount for draw ${d.sequence}`}
                        inputMode="decimal"
                        saved={centsToInput(d.amountCents)}
                        onSave={(text) => saveAmount(d, text)}
                      />
                    </td>
                    <td className="px-2 py-1">
                      <Select value={d.status} onValueChange={(v) => updateDraw.mutate({ draw: d, updates: { status: v } })}>
                        <SelectTrigger className="h-7 w-[110px] text-xs" aria-label={`Status of draw ${d.sequence}`}>
                          <SelectValue><Badge variant="outline" className="text-xs">{d.status}</Badge></SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          {STATUSES.map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}
                        </SelectContent>
                      </Select>
                    </td>
                    <td className="px-2 py-1">
                      <SavedInput
                        label={`Inspection date for draw ${d.sequence}`}
                        type="date"
                        saved={d.inspectionAt ?? ""}
                        onSave={(text) => updateDraw.mutateAsync({ draw: d, updates: { inspectionAt: text || null } })}
                      />
                    </td>
                    <td className="px-2 py-1">
                      <SavedInput
                        label={`Funded date for draw ${d.sequence}`}
                        type="date"
                        saved={d.fundedAt ?? ""}
                        onSave={(text) => updateDraw.mutateAsync({ draw: d, updates: { fundedAt: text || null } })}
                      />
                    </td>
                    <td className="px-2 py-1">
                      <SavedInput
                        label={`Inspector for draw ${d.sequence}`}
                        placeholder="Inspector name"
                        saved={d.inspectorName ?? ""}
                        onSave={(text) => updateDraw.mutateAsync({ draw: d, updates: { inspectorName: text || null } })}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            </TableScroll>
            {form !== "draw" && (
              <Button size="sm" variant="outline" onClick={() => setForm("draw")} disabled={!loanCents} data-testid="button-add-draw">
                <PlusCircle className="w-4 h-4 mr-1" aria-hidden="true" /> Add a draw
              </Button>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
