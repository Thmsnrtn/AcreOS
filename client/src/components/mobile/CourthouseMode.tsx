/**
 * CourthouseMode — Tax-Delinquent persona leapfrog.
 *
 * Per the 12-agent audit (2026-05-26), Tax-Delinquent is the persona
 * with the weakest competitive field and clearest missing journey:
 *   "Make the Tax-Delinquent buyer the mobile-first power user:
 *    live redemption countdown alerts + courthouse-mode auction
 *    worksheet (one column, big buttons) + 3-click quiet-title case
 *    dashboard, all synced offline so courthouse runs require zero
 *    connectivity."
 *
 * This component is the courthouse-mode auction surface — designed for
 * one-handed use while you're standing in front of an auctioneer with
 * spotty 2G. Single-listing card at a time, four giant action buttons,
 * tap to next, no scrolling required. Replaces the `dayOfMode` table
 * row in `auction-worksheet.tsx` when on mobile.
 *
 * Offline strategy: actions POST to the real bid log,
 * /api/tax-researcher/listings/:id/bid-log, which the service worker queues
 * when the network is down (OFFLINE_QUEUEABLE_PATTERNS in client/public/sw.js)
 * and answers 202 { queued: true }. Only a recorded or queued action advances
 * the card; a refusal (bidding locked, a discarded lot, over your max without
 * a reason) stays on screen with the server's reason. V-Tax-1 T3a: this used
 * to POST to /api/auction-listings/:id/log-bid, a route that never existed,
 * toast "Action queued — we'll sync" on every failure and advance anyway, so
 * nothing tapped here was ever recorded.
 *
 * Future: prefetch comp data for each listing on entry so the comp
 * lookup is offline-available. Out of scope for v1 scaffold.
 */

import { useState, useMemo, useEffect } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { AnimatePresence } from "framer-motion";
import { motion } from "@/lib/motion-features";
import {
  ChevronLeft,
  ChevronRight,
  Check,
  X,
  HandIcon,
  SkipForward,
  WifiOff,
  Wifi,
} from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ApiError, apiRequest } from "@/lib/queryClient";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import { MaxBidLine, OverMaxFlag, overMaxBlocks } from "@/components/tax/BidDiscipline";
import { isDiscarded, type DiscardRecord, type MaxBidRecord } from "@shared/tax/maxBid";
import { useToast } from "@/hooks/use-toast";
import { cn } from "@/lib/utils";

interface CourthouseListing {
  id: number;
  apn: string;
  address?: string | null;
  county: string;
  state: string;
  minimumBid?: string | number | null;
  assessedValue?: string | number | null;
  marketValue?: string | null;
  maxBidCents?: number | null;
  maxBidBasis?: MaxBidRecord | null;
  discard?: DiscardRecord | null;
  walkAwayAboveCents?: number | null;
  status: "available" | "watching" | "won" | "lost" | "passed" | string;
}

interface CourthouseModeProps {
  listings: CourthouseListing[];
  /** Called after a status-changing action so the parent can refetch / advance. */
  onAdvance?: () => void;
}

type BidAction = "won" | "outbid" | "pass" | "skip";

function fmtUsd(v: number | string | null | undefined): string {
  if (v == null) return "—";
  const n = typeof v === "string" ? Number(v) : v;
  if (!Number.isFinite(n)) return "—";
  return `$${Math.round(n).toLocaleString()}`;
}

function fmtCentsUsd(cents: number | null | undefined): string {
  if (cents == null) return "—";
  return `$${Math.round(cents / 100).toLocaleString()}`;
}

export function CourthouseMode({ listings, onAdvance }: CourthouseModeProps) {
  const qc = useQueryClient();
  const { toast } = useToast();
  const [online, setOnline] = useState(
    typeof navigator !== "undefined" ? navigator.onLine : true,
  );

  // Track online state so the user knows when actions are queued vs sent.
  // Lens 6 (Marcus, 2026-05-27): this was `useMemo`, which doesn't run
  // for side effects and never attached the listeners — so the offline
  // banner was frozen at the value `navigator.onLine` happened to have
  // at mount time. The whole point of CourthouseMode is to be useful
  // when the cell signal drops mid-auction; without a real listener,
  // we couldn't tell the user their bid log was queued vs. sent.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener("online", on);
    window.addEventListener("offline", off);
    return () => {
      window.removeEventListener("online", on);
      window.removeEventListener("offline", off);
    };
  }, []);

  const actionable = useMemo(
    () => listings.filter((l) => l.status !== "won" && l.status !== "lost" && !isDiscarded(l.discard)),
    [listings],
  );

  // The running order is fixed when a lot is first offered and only ever grows,
  // and `position` points into it. It used to be an index into `actionable`,
  // which shrinks when a recorded tap refetches: the list moved left while the
  // index moved right, so every recorded tap hid the next lot (2026-12-21).
  const [order, setOrder] = useState<number[]>(() => actionable.map((l) => l.id));
  const [position, setPosition] = useState(0);
  const added = useMemo(() => {
    const seen = new Set(order);
    return actionable.filter((l) => !seen.has(l.id)).map((l) => l.id);
  }, [actionable, order]);
  if (added.length > 0) setOrder([...order, ...added]);

  const lotById = useMemo(() => new Map(actionable.map((l) => [l.id, l])), [actionable]);
  // The lot on screen: the first one at or after `position` still open to act on.
  let currentPosition = position;
  while (currentPosition < order.length && !lotById.has(order[currentPosition])) currentPosition++;
  const current = lotById.get(order[currentPosition]);
  let previousPosition = currentPosition - 1;
  while (previousPosition >= 0 && !lotById.has(order[previousPosition])) previousPosition--;

  // The win sheet belongs to ONE lot: if the card changes under it, it closes
  // rather than recording that amount against the next parcel.
  const [wonLotId, setWonLotId] = useState<number | null>(null);
  const [paid, setPaid] = useState("");
  const [overMaxReason, setOverMaxReason] = useState("");
  const [ownerOccupied, setOwnerOccupied] = useState(false);
  const paidCents = (() => {
    const t = paid.trim().replace(/[$,]/g, "");
    const n = Number(t);
    return t !== "" && Number.isFinite(n) && n > 0 ? Math.round(n * 100) : null;
  })();

  const goTo = (next: number) => {
    setWonLotId(null);
    setPaid("");
    setOverMaxReason("");
    setOwnerOccupied(false);
    setPosition(next);
  };
  // Past the lot that was acted on, wherever the refetch has left the list.
  const advancePast = (listingId: number) => goTo(order.indexOf(listingId) + 1);

  const mutation = useMutation({
    // The default mode PAUSES a mutation while the phone knows it is offline, so
    // the request never reached the service worker that queues it and the
    // screen stuck on the tapped lot. Send it; the worker keeps it.
    networkMode: "always",
    mutationFn: async (vars: { listingId: number; action: "won" | "outbid" | "passed"; amountCents?: number; overMaxReason?: string; ownerOccupiedAtSale?: true }) => {
      const res = await apiRequest("POST", `/api/tax-researcher/listings/${vars.listingId}/bid-log`, {
        action: vars.action,
        ...(vars.amountCents ? { amountCents: vars.amountCents } : {}),
        ...(vars.overMaxReason ? { overMaxReason: vars.overMaxReason } : {}),
        ...(vars.ownerOccupiedAtSale ? { ownerOccupiedAtSale: true } : {}),
      });
      const body = (await res.json().catch(() => null)) as { queued?: boolean; certificate?: { status?: string } | null } | null;
      return { queued: res.status === 202 && body?.queued === true, certificate: body?.certificate ?? null };
    },
    onSuccess: (r, vars) => {
      if (r.queued) {
        toast({ title: "Kept on this phone — not recorded yet", description: "Reopen Eighty Chains with signal to send it. If it's refused then, you'll be told." });
      } else if (vars.action === "won" && r.certificate?.status === "blocked") {
        toast({ title: "Win recorded", description: "The certificate needs one more detail — tap Finish the certificate on the auction worksheet." });
      }
      qc.invalidateQueries({ queryKey: ["/api/tax-researcher/auction-worksheet"] });
      // The capital left in this session, shown above the card, moves with a win.
      if (vars.action === "won") qc.invalidateQueries({ queryKey: ["/api/tax-researcher/auctions"] });
      onAdvance?.();
      advancePast(vars.listingId);
    },
    onError: (err: unknown) => {
      // Not recorded, and not queued: say so and stay on this lot.
      const msg = err instanceof ApiError ? (err.body?.message ?? err.message) : err instanceof Error ? err.message : "Network issue";
      toast({ title: "Not recorded", description: msg, variant: "destructive" });
    },
  });

  const commit = (action: BidAction) => {
    if (!current || mutation.isPending) return;
    if (action === "skip") {
      // Skipping is navigation: nothing is written for this lot.
      advancePast(current.id);
      return;
    }
    if (action === "won") {
      setWonLotId(current.id);
      return;
    }
    mutation.mutate({ listingId: current.id, action: action === "pass" ? "passed" : "outbid" });
  };

  if (actionable.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center text-center py-20 px-6">
        <div className="rounded-full bg-acr-pos-soft text-acr-pos-soft-ink p-4 mb-4">
          <Check className="h-8 w-8" />
        </div>
        <h2 className="text-base font-semibold mb-1">Auction complete</h2>
        <p className="text-sm text-muted-foreground max-w-xs">
          Every listing on the worksheet is won, lost or discarded.
        </p>
      </div>
    );
  }

  if (!current) {
    return (
      <div className="flex flex-col items-center justify-center text-center py-20 px-6">
        <div className="rounded-full bg-acr-pos-soft text-acr-pos-soft-ink p-4 mb-4">
          <Check className="h-8 w-8" />
        </div>
        <h2 className="text-base font-semibold mb-1">Worksheet cleared</h2>
        <p className="text-sm text-muted-foreground max-w-xs">
          You've worked through all {order.length} listings (skipped ones have nothing recorded). {!online && "Actions kept on this phone are sent when you reconnect with Eighty Chains open."}
        </p>
        <Button
          variant="outline"
          size="sm"
          className="mt-6"
          onClick={() => {
            setOrder(actionable.map((l) => l.id));
            goTo(0);
          }}
        >
          Review again
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      {/* Status header — connection state + progress */}
      <div className="flex items-center justify-between text-caption uppercase tracking-wide">
        <span
          className={cn(
            "flex items-center gap-1.5",
            online ? "text-acr-pos" : "text-acr-warn",
          )}
        >
          {online ? <Wifi className="h-3.5 w-3.5" /> : <WifiOff className="h-3.5 w-3.5" />}
          {online ? "Online" : "Offline — actions are kept on this phone until you reconnect"}
        </span>
        <span className="text-muted-foreground tabular-nums">
          {currentPosition + 1} / {order.length}
        </span>
      </div>

      {/* Single-listing card with prev/next */}
      <AnimatePresence mode="wait" initial={false}>
        <motion.div
          key={current.id}
          initial={{ opacity: 0, x: 24 }}
          animate={{ opacity: 1, x: 0 }}
          exit={{ opacity: 0, x: -24 }}
          transition={{ duration: 0.18 }}
        >
          <Card className="p-5 space-y-4">
            <div>
              <div className="font-mono text-2xl font-semibold leading-tight">
                {current.apn}
              </div>
              <div className="text-sm text-muted-foreground mt-1">
                {current.county}, {current.state}
              </div>
              {current.address && (
                <div className="text-sm mt-1">{current.address}</div>
              )}
            </div>

            <div className="grid grid-cols-2 gap-3 text-sm">
              <Kv label="Min bid" value={fmtUsd(current.minimumBid)} />
              <Kv label="Assessed" value={fmtUsd(current.assessedValue)} />
              <Kv
                label="My max"
                value={fmtCentsUsd(current.maxBidCents)}
                highlight={!!current.maxBidCents}
              />
              <Kv
                label="Walk-away >"
                value={fmtCentsUsd(current.walkAwayAboveCents)}
              />
            </div>
            <MaxBidLine listing={{ id: current.id, apn: current.apn, marketValue: current.marketValue ?? null, maxBidCents: current.maxBidCents ?? null, maxBidBasis: current.maxBidBasis ?? null }} />
          </Card>
        </motion.div>
      </AnimatePresence>

      {wonLotId === current.id && (
        <Card className="p-4 space-y-3" data-testid="courthouse-won-sheet">
          <Label htmlFor="courthouse-paid" className="text-base">What you paid ($)</Label>
          <Input id="courthouse-paid" inputMode="decimal" value={paid} onChange={(e) => setPaid(e.target.value)} className="h-12 text-lg" autoFocus />
          <OverMaxFlag
            listing={{ id: current.id, apn: current.apn, marketValue: current.marketValue ?? null, maxBidCents: current.maxBidCents ?? null, maxBidBasis: current.maxBidBasis ?? null }}
            amountCents={paidCents}
            reason={overMaxReason}
            onReason={setOverMaxReason}
          />
          <div className="flex items-start gap-3">
            <Checkbox
              id="courthouse-owner-occupied"
              checked={ownerOccupied}
              onCheckedChange={(v) => setOwnerOccupied(v === true)}
              className="mt-0.5"
              data-testid="courthouse-owner-occupied"
            />
            <Label htmlFor="courthouse-owner-occupied" className="text-sm font-normal text-muted-foreground">
              Owner-occupied at the sale (some states give those owners longer to redeem)
            </Label>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Button variant="outline" className="h-12" onClick={() => setWonLotId(null)}>Back</Button>
            <Button
              className="h-12"
              disabled={
                mutation.isPending ||
                paidCents === null ||
                overMaxBlocks({ id: current.id, apn: current.apn, marketValue: null, maxBidCents: current.maxBidCents ?? null, maxBidBasis: current.maxBidBasis ?? null }, paidCents, overMaxReason)
              }
              onClick={() => mutation.mutate({ listingId: current.id, action: "won", amountCents: paidCents!, overMaxReason: overMaxReason.trim() || undefined, ...(ownerOccupied ? { ownerOccupiedAtSale: true as const } : {}) })}
              data-testid="courthouse-confirm-won"
            >
              {mutation.isPending ? "Recording…" : "Record win"}
            </Button>
          </div>
        </Card>
      )}

      {/* Four giant action buttons — thumb-zone optimized */}
      <div className="grid grid-cols-2 gap-3 mt-2">
        <ActionButton
          tone="positive"
          icon={<Check className="h-6 w-6" aria-hidden />}
          label="Won"
          onClick={() => commit("won")}
        />
        <ActionButton
          tone="negative"
          icon={<X className="h-6 w-6" aria-hidden />}
          label="Outbid"
          onClick={() => commit("outbid")}
        />
        <ActionButton
          tone="muted"
          icon={<HandIcon className="h-6 w-6" aria-hidden />}
          label="Pass"
          onClick={() => commit("pass")}
        />
        <ActionButton
          tone="muted"
          icon={<SkipForward className="h-6 w-6" aria-hidden />}
          label="Skip"
          onClick={() => commit("skip")}
        />
      </div>

      {/* Prev / Next nav — small links for reviewing earlier listings */}
      <div className="flex items-center justify-between mt-1">
        <Button
          variant="ghost"
          size="sm"
          onClick={() => goTo(previousPosition)}
          disabled={previousPosition < 0 || mutation.isPending}
          aria-label="Previous listing"
        >
          <ChevronLeft className="h-4 w-4" />
          Prev
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => goTo(currentPosition + 1)}
          disabled={mutation.isPending}
          aria-label="Next listing"
        >
          Next
          <ChevronRight className="h-4 w-4" />
        </Button>
      </div>
    </div>
  );
}

function Kv({
  label,
  value,
  highlight,
}: {
  label: string;
  value: string;
  highlight?: boolean;
}) {
  return (
    <div>
      <div className="text-micro uppercase tracking-wide text-muted-foreground">
        {label}
      </div>
      <div
        className={cn(
          "text-base tabular-nums mt-0.5",
          highlight && "text-primary font-semibold",
        )}
      >
        {value}
      </div>
    </div>
  );
}

function ActionButton({
  tone,
  icon,
  label,
  onClick,
}: {
  tone: "positive" | "negative" | "muted";
  icon: React.ReactNode;
  label: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid={`courthouse-action-${label.toLowerCase()}`}
      aria-label={label}
      className={cn(
        "min-h-[88px] rounded-2xl flex flex-col items-center justify-center gap-1.5 font-semibold text-base active:scale-95 transition-transform",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        tone === "positive" && "bg-acr-pos-soft text-acr-pos-soft-ink",
        tone === "negative" && "bg-acr-neg-soft text-acr-neg-soft-ink",
        tone === "muted" && "bg-muted text-foreground hover:bg-muted/80",
      )}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

export default CourthouseMode;
