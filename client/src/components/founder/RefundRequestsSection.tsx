/**
 * Decisions door → Refund requests: the refunds that wait for the founder.
 * The server sends the sentences and the buttons (services/refunds/refundWords.ts),
 * so what a request says and what can be done about it come from the same record.
 *
 * Not the "Refunds to check on Stripe" list beside it: that one holds the
 * autopilot's own refunds.
 */
import { useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { QueryErrorState } from "@/components/query-error-state";
import { apiRequest } from "@/lib/queryClient";
import { relative, usd } from "@/lib/format";
import { Verbs } from "@/lib/labels";
import { useToast } from "@/hooks/use-toast";

interface Choice {
  post: string;
  outcome?: string;
  label: string;
  ask: string;
  yes: string;
  done: string;
  reason?: string;
}

interface RefundItem {
  id: number;
  organizationName: string;
  amountCents: number;
  stripeChargeId: string | null;
  createdAt: string | null;
  overdue: boolean;
  words: { why: string; said: string | null; waiting: string; error: string | null; choices: Choice[] };
}

const KEY = "/api/founder/refund-requests";

export function RefundRequestsSection() {
  const { toast } = useToast();
  const qc = useQueryClient();
  const { data, isError, refetch } = useQuery<{ requests: RefundItem[] }>({ queryKey: [KEY], staleTime: 30_000 });
  const [open, setOpen] = useState(""); // "<request id> <button label>"
  const [reason, setReason] = useState("");
  const [problem, setProblem] = useState<{ id: number; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const sending = useRef(false); // state is a render behind; a double click must send once

  const send = async (id: number, c: Choice) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setProblem(null);
    try {
      const res = await apiRequest("POST", `${KEY}/${id}/${c.post}`, { outcome: c.outcome, reason: reason.trim() });
      const { bundleErrors = [], followUpErrors = [] }: Record<string, string[] | undefined> = await res.json();
      const failed = [...bundleErrors, ...followUpErrors];
      if (failed.length) setProblem({ id, text: `${c.done}, but what follows it didn't all work: ${failed.join("; ")}` });
      else toast({ title: c.done });
      setOpen("");
    } catch (err) {
      setProblem({ id, text: (err as { body?: { message?: string } }).body?.message || "We didn't hear back, so this may have gone through. Reload the page before you try again." });
    }
    await qc.invalidateQueries({ queryKey: [KEY] });
    sending.current = false;
    setBusy(false);
  };

  const items = data?.requests ?? [];
  const alert = problem && (
    <p role="alert" className="text-sm text-destructive">
      {problem.text}
    </p>
  );
  // What went wrong stays on screen when its request has left the list.
  const loose = !items.some((r) => r.id === problem?.id) && alert;
  if (isError) {
    return (
      <div>
        {alert}
        <QueryErrorState error={new Error("Refund requests could not be loaded")} title="Refund requests" onRetry={() => void refetch()} />
      </div>
    );
  }
  if (!items.length && !loose) return null;

  return (
    <Card className="border-l-4 border-l-destructive" data-testid="decisions-refund-requests">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Refund requests ({items.length})</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {loose}
        {items.map((r) => {
          const w = r.words;
          const who = `${usd(r.amountCents / 100)} · ${r.organizationName}`;
          const c = w.choices.find((x) => open === `${r.id} ${x.label}`);
          return (
            <div key={r.id} className="space-y-2 text-sm" data-testid={`refund-request-${r.id}`}>
              <div>
                <span className="font-medium">{who}</span> {r.overdue && <Badge variant="destructive">Overdue</Badge>}
                <span className="block text-xs text-muted-foreground">
                  Request #{r.id}, opened {relative(r.createdAt)}
                  {r.stripeChargeId && <span className="break-all">, Stripe charge {r.stripeChargeId}</span>}
                </span>
              </div>
              <p>
                {w.why}
                {w.said && ` They wrote: “${w.said}”`}
              </p>
              <p>{w.waiting}</p>
              {w.error && <p className="text-xs text-muted-foreground">Last error: {w.error}</p>}
              {problem?.id === r.id && alert}
              <div className="flex flex-wrap gap-2">
                {w.choices.map((x) => (
                  <Button
                    key={x.label}
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    aria-expanded={x === c}
                    aria-label={`${x.label}: ${who}`}
                    onClick={() => {
                      setOpen(`${r.id} ${x.label}`);
                      setReason("");
                    }}
                  >
                    {x.label}
                  </Button>
                ))}
              </div>
              {c && (
                <div className="space-y-2 rounded-md bg-muted p-3">
                  <p>{c.ask}</p>
                  {c.reason && (
                    <>
                      <Label htmlFor="refund-reason">{c.reason}</Label>
                      <Textarea id="refund-reason" value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} />
                    </>
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" disabled={busy || (!!c.reason && !reason.trim())} onClick={() => void send(r.id, c)}>
                      {busy ? "Working…" : c.yes}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={busy} onClick={() => setOpen("")}>
                      {Verbs.CANCEL}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}
