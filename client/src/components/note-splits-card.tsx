/**
 * Pool / fractional ownership card for the acquired-note detail page.
 *
 * Linnea: "Three of my LP investors share a $180K commercial note 50/30/20.
 * Without [pool ownership tracking] I'm back in the spreadsheet for those
 * four pool notes immediately."
 *
 * Renders the per-investor split + previews how each cash-flow dollar
 * splits across investors. Every share has a first day and, once it is over, a
 * last one: the year-end statement counts only the payments between them. An
 * investor who leaves is ended, not deleted, so their months still count.
 * Percentages are checked by the server, per day (≤100%).
 */

import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { CalendarDays, Users, Plus, Trash2 } from "lucide-react";
import { NO_START_DATE, WHOLE_NOTE_BPS, busiestDay, shareDates, shareDay } from "@shared/notes/investorShares";

import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Separator } from "@/components/ui/separator";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { QueryErrorState } from "@/components/query-error-state";
import { useToast } from "@/hooks/use-toast";
import { queryClient } from "@/lib/queryClient";
import { todayForInput } from "@/lib/calendar-date";
import { Verbs } from "@/lib/labels";

interface Split {
  id: string;
  noteId: string;
  investorLeadId: number | null;
  investorName: string;
  investorEmail: string | null;
  role: "org" | "lp";
  percentageBps: number;
  effectiveFrom: string | null;
  effectiveTo: string | null;
  notes: string | null;
  createdAt: string;
}

interface SplitsResponse {
  splits: Split[];
  /** The organization's own day, which decides what is current and what is over. */
  today: string;
  /** What the shares running today add up to. */
  totalBps: number;
  unallocatedBps: number;
}

type Open = { what: "dates" | "end" | "delete"; split: Split } | null;

function fmtPct(bps: number): string {
  return `${(bps / 100).toFixed(2)}%`;
}

function fmtUsdRound(cents: number): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: 0,
  }).format(Math.round(cents / 100));
}

type ShareWrite = { method: "POST" | "PATCH" | "DELETE"; url: string; body?: object };

/** The one way this card changes a share: send it, say so, and refresh what reads it. */
function useShareWrite(noteId: string, saved: { title: string; description?: string }, onClose: () => void) {
  const { toast } = useToast();
  return useMutation({
    mutationFn: async ({ method, url, body }: ShareWrite) => {
      const csrfToken = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/)?.[1] || "";
      const res = await fetch(url, {
        method,
        credentials: "include",
        headers: { ...(body && { "Content-Type": "application/json" }), "x-csrf-token": decodeURIComponent(csrfToken) },
        body: body && JSON.stringify(body),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => null);
        throw new Error(err?.message || "The change was not saved. Try again.");
      }
      return res.json();
    },
    onSuccess: () => {
      toast(saved);
      queryClient.invalidateQueries({ queryKey: ["/api/notes", noteId, "splits"] });
      // The year-end preview is worked out from these shares.
      queryClient.invalidateQueries({ queryKey: ["/api/accounting/investor-income"] });
      onClose();
    },
    onError: (err: Error) => {
      toast({ title: "Not saved", description: err.message, variant: "destructive" });
    },
  });
}

export function NoteSplitsCard({ noteId, currentBalanceCents }: {
  noteId: string;
  currentBalanceCents: number;
}) {
  const [addOpen, setAddOpen] = useState(false);
  const [open, setOpen] = useState<Open>(null);

  const { data, isLoading, error, refetch } = useQuery<SplitsResponse>({
    queryKey: ["/api/notes", noteId, "splits"],
    queryFn: async () => {
      const res = await fetch(`/api/notes/${noteId}/splits`, { credentials: "include" });
      if (!res.ok) throw new Error(`Failed to load splits (${res.status})`);
      return res.json();
    },
  });

  const splits = data?.splits ?? [];
  const today = data?.today ?? todayForInput();
  const totalBps = data?.totalBps ?? 0;
  const unallocatedBps = data?.unallocatedBps ?? WHOLE_NOTE_BPS;
  const ended = splits.filter((s) => s.effectiveTo && s.effectiveTo < today);
  const current = splits.filter((s) => !ended.includes(s));
  const close = () => setOpen(null);

  return (
    <Card className="mb-6">
      <div className="p-5">
        <div className="flex items-center justify-between mb-3">
          <div className="flex items-center gap-2">
            <Users className="w-4 h-4 text-primary" aria-hidden="true" />
            <h2 className="text-sm font-semibold">Ownership splits</h2>
          </div>
          <Button
            size="sm"
            variant="outline"
            onClick={() => setAddOpen(true)}
            disabled={!data}
            data-testid="add-split-button"
          >
            <Plus className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
            Add investor
          </Button>
        </div>
        <Separator className="mb-3" />

        {isLoading ? (
          <Skeleton className="h-16" />
        ) : error ? (
          <QueryErrorState error={error} title="The investors on this note didn't load" onRetry={() => refetch()} />
        ) : splits.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            No splits configured. By default, the org holds 100% of this note. Add
            an investor to track LP shares for cash-flow distribution and
            year-end investor statements.
          </p>
        ) : (
          <>
            {current.length === 0 && (
              <p className="text-sm text-muted-foreground">No investor has a share of this note today.</p>
            )}
            <ul className="space-y-3" data-testid="current-shares">
              {current.map((s) => (
                <ShareRow key={s.id} split={s} onOpen={setOpen}>
                  {(!s.effectiveFrom || s.effectiveFrom <= today) && (
                    <div className="text-micro text-muted-foreground">
                      ≈ {fmtUsdRound((currentBalanceCents * s.percentageBps) / WHOLE_NOTE_BPS)} of balance
                    </div>
                  )}
                </ShareRow>
              ))}
            </ul>

            {unallocatedBps !== 0 && current.length > 0 && (
              <p className={`text-xs mt-3 ${unallocatedBps > 0 ? "text-acr-warning" : "text-acr-neg"}`}>
                {unallocatedBps > 0
                  ? `${fmtPct(unallocatedBps)} unallocated today (${fmtPct(totalBps)} of 100%).`
                  : `${fmtPct(-unallocatedBps)} over-allocated — adjust before recording the next payment.`}
              </p>
            )}

            {ended.length > 0 && (
              <>
                <Separator className="my-3" />
                <h3 className="text-xs font-medium text-muted-foreground mb-2">Ended shares</h3>
                <ul className="space-y-3" data-testid="ended-shares">
                  {ended.map((s) => <ShareRow key={s.id} split={s} ended onOpen={setOpen} />)}
                </ul>
              </>
            )}
          </>
        )}
      </div>

      {addOpen && data && <AddSplitDialog onClose={() => setAddOpen(false)} noteId={noteId} splits={splits} today={today} />}
      {open?.what === "dates" && <DatesDialog split={open.split} onClose={close} />}
      {open?.what === "end" && (
        <EndShareDialog split={open.split} today={today} onClose={close} onMistake={() => setOpen({ what: "delete", split: open.split })} />
      )}
      {open?.what === "delete" && <DeleteShareDialog split={open.split} onClose={close} />}
    </Card>
  );
}

function ShareRow({ split: s, ended, onOpen, children }: {
  split: Split;
  ended?: boolean;
  onOpen: (open: Open) => void;
  children?: React.ReactNode;
}) {
  return (
    <li className="flex items-start gap-3" data-testid={`share-${s.id}`}>
      <div className="flex-1 min-w-0">
        <div className="text-sm font-medium truncate">
          {s.investorName}
          {s.role === "org" && <span className="text-xs text-muted-foreground ml-1.5">(org)</span>}
        </div>
        {s.investorEmail && (
          <div className="text-xs text-muted-foreground truncate">{s.investorEmail}</div>
        )}
        {(s.effectiveFrom || s.effectiveTo) && <div className="text-xs text-muted-foreground">{shareDates(s)}</div>}
        {!s.effectiveFrom && <div className="text-xs text-acr-warning">{NO_START_DATE}</div>}
        <div className="flex flex-wrap gap-x-3">
          <Button variant="ghost" size="sm" className="h-7 px-0 text-xs" onClick={() => onOpen({ what: "dates", split: s })} data-testid={`share-dates-${s.id}`}>
            <CalendarDays className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
            {s.effectiveFrom ? "Change dates" : "Set start date"}
          </Button>
          {ended ? (
            <Button variant="ghost" size="sm" className="h-7 px-0 text-xs" onClick={() => onOpen({ what: "delete", split: s })} data-testid={`delete-split-${s.id}`}>
              <Trash2 className="w-3.5 h-3.5 mr-1" aria-hidden="true" />
              Entered by mistake
            </Button>
          ) : (
            <Button variant="ghost" size="sm" className="h-7 px-0 text-xs" onClick={() => onOpen({ what: "end", split: s })} data-testid={`end-share-${s.id}`}>
              End share
            </Button>
          )}
        </div>
      </div>
      <div className="text-right">
        <div className="text-sm font-mono font-medium">{fmtPct(s.percentageBps)}</div>
        {children}
      </div>
    </li>
  );
}

function DayField({ id, label, help, value, min, onChange }: {
  id: string;
  label: string;
  help: string;
  value: string;
  min?: string;
  onChange: (day: string) => void;
}) {
  return (
    <div className="space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} type="date" value={value} min={min} onChange={(e) => onChange(e.target.value)} aria-describedby={`${id}-help`} />
      <p id={`${id}-help`} className="text-xs text-muted-foreground">{help}</p>
    </div>
  );
}

const ENDS_FIRST = "A share can't end before it starts.";

function EndShareDialog({ split, today, onClose, onMistake }: {
  split: Split;
  today: string;
  onClose: () => void;
  onMistake: () => void;
}) {
  const [lastDay, setLastDay] = useState(split.effectiveTo ?? today);
  const save = useShareWrite(split.noteId, { title: "Share ended" }, onClose);
  const wrong = !!split.effectiveFrom && !!lastDay && lastDay < split.effectiveFrom;
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>End {split.investorName}'s share</DialogTitle>
          <DialogDescription>
            They keep their part of the payments dated up to and including the last day.
            From the next day their {fmtPct(split.percentageBps)} is free for someone else.
            To change a percentage, end this share and add a new one that starts the next day.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <DayField id="share-last-day" label="Last day of the share *" help="It can be in the past." value={lastDay} min={split.effectiveFrom ?? undefined} onChange={setLastDay} />
          {wrong && <p role="alert" className="text-xs text-destructive">{ENDS_FIRST} It started {shareDay(split.effectiveFrom!)}.</p>}
          <Button variant="ghost" size="sm" className="h-auto px-0 text-xs whitespace-normal text-left" onClick={onMistake} data-testid="share-was-a-mistake">
            Entered by mistake? Delete it instead
          </Button>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button onClick={() => save.mutate({ method: "PATCH", url: `/api/note-splits/${split.id}`, body: { effectiveTo: lastDay } })} disabled={!lastDay || wrong || save.isPending} data-testid="confirm-end-share">
            {save.isPending ? "Saving…" : "End share"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DatesDialog({ split, onClose }: { split: Split; onClose: () => void }) {
  const [from, setFrom] = useState(split.effectiveFrom ?? "");
  const [to, setTo] = useState(split.effectiveTo ?? "");
  const save = useShareWrite(split.noteId, { title: "Dates saved" }, onClose);
  const wrong = !!from && !!to && to < from;
  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Dates of {split.investorName}'s share</DialogTitle>
          <DialogDescription>
            The year-end statement gives them their part of the payments dated between these days, both included.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <DayField id="share-from" label="First day of the share *" help="It can be in the past." value={from} onChange={setFrom} />
          <DayField id="share-to" label="Last day of the share" help="Leave empty while the share is still running." value={to} min={from || undefined} onChange={setTo} />
          {wrong && <p role="alert" className="text-xs text-destructive">{ENDS_FIRST}</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button onClick={() => save.mutate({ method: "PATCH", url: `/api/note-splits/${split.id}`, body: { effectiveFrom: from, effectiveTo: to || null } })} disabled={!from || wrong || save.isPending} data-testid="confirm-share-dates">
            {save.isPending ? "Saving…" : "Save dates"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DeleteShareDialog({ split, onClose }: { split: Split; onClose: () => void }) {
  const remove = useShareWrite(split.noteId, { title: "Share deleted" }, onClose);
  return (
    <AlertDialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {split.investorName}'s share?</AlertDialogTitle>
          <AlertDialogDescription>
            Only do this if the share was entered by mistake. It will be as if they never had it: no
            statement, for any year, will count it. If they had a share and it is over, keep it here
            with its last day instead.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{Verbs.CANCEL}</AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => { e.preventDefault(); remove.mutate({ method: "DELETE", url: `/api/note-splits/${split.id}` }); }}
            disabled={remove.isPending}
            data-testid="confirm-delete-share"
          >
            {remove.isPending ? "Deleting…" : "Delete, it was a mistake"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function AddSplitDialog({ onClose, noteId, splits, today }: {
  onClose: () => void;
  noteId: string;
  splits: Split[];
  today: string;
}) {
  const [investorName, setInvestorName] = useState("");
  const [investorEmail, setInvestorEmail] = useState("");
  const [percentage, setPercentage] = useState("");
  const [role, setRole] = useState<"lp" | "org">("lp");
  const [from, setFrom] = useState(today);
  const [to, setTo] = useState("");
  const wrong = !!from && !!to && to < from;
  // The 100% limit is per day, so what is free depends on the dates.
  const freeBps = Math.max(0, WHOLE_NOTE_BPS - busiestDay(splits, from, to).bps);

  const bps = Math.round(parseFloat(percentage) * 100);
  const add = useShareWrite(noteId, { title: "Investor added", description: `${investorName} added to the split.` }, onClose);

  return (
    <Dialog open onOpenChange={(o) => { if (!o) onClose(); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Add investor split</DialogTitle>
          <DialogDescription>
            The year-end statement gives them this percentage of the interest in the payments dated
            inside their share.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-2">
          <div className="space-y-1.5">
            <Label htmlFor="investor-name">Investor name *</Label>
            <Input id="investor-name" value={investorName} onChange={(e) => setInvestorName(e.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="investor-email">Email</Label>
            <Input id="investor-email" type="email" value={investorEmail} onChange={(e) => setInvestorEmail(e.target.value)} />
          </div>
          <DayField id="share-from" label="First day of the share *" help="They get their part of payments dated on or after this day. It can be in the past." value={from} onChange={setFrom} />
          <DayField id="share-to" label="Last day of the share" help="Leave empty while the share is still running." value={to} min={from || undefined} onChange={setTo} />
          {wrong && <p role="alert" className="text-xs text-destructive">{ENDS_FIRST}</p>}
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="role">Role</Label>
              <Select value={role} onValueChange={(v) => setRole(v as "lp" | "org")}>
                <SelectTrigger id="role"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="lp">LP investor</SelectItem>
                  <SelectItem value="org">Org (self-funded)</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="percentage">Percentage *</Label>
              <Input
                id="percentage"
                inputMode="decimal"
                value={percentage}
                onChange={(e) => setPercentage(e.target.value)}
                aria-describedby="percentage-help"
              />
              {from && !wrong && (
                <p id="percentage-help" className={`text-xs ${bps > freeBps ? "text-destructive" : "text-muted-foreground"}`} data-testid="share-free">
                  {fmtPct(freeBps)} is free for these dates.
                </p>
              )}
            </div>
          </div>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>{Verbs.CANCEL}</Button>
          <Button
            onClick={() => add.mutate({
              method: "POST",
              url: `/api/notes/${noteId}/splits`,
              body: {
                investorName: investorName.trim(),
                investorEmail: investorEmail.trim() || undefined,
                role,
                percentageBps: bps,
                effectiveFrom: from,
                effectiveTo: to || undefined,
              },
            })}
            disabled={!investorName.trim() || !(bps > 0) || bps > freeBps || !from || wrong || add.isPending}
            data-testid="confirm-add-split"
          >
            {add.isPending ? "Adding…" : "Add"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
