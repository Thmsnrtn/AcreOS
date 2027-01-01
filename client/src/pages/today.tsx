import React from "react";
import { PageShell } from "@/components/page-shell";
import { useTerm, usePersona } from "@/hooks/use-persona";
import { GettingStartedChecklist } from "@/components/getting-started-checklist";
import { classifyError } from "@/lib/error-utils";
import { useOrganization, useDashboardStats } from "@/hooks/use-organization";
import { useAuth } from "@/hooks/use-auth";
import { useLeads } from "@/hooks/use-leads";
import { useProperties } from "@/hooks/use-properties";
import { useQuery, useMutation } from "@tanstack/react-query";
import { queryClient, apiRequest } from "@/lib/queryClient";
import { Link } from "wouter";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { QueryErrorState } from "@/components/query-error-state";
import { PullToRefresh } from "@/components/mobile/PullToRefresh";
import { AnimatedCounter } from "@/components/ui/animated-counter";
import {
  Users,
  Map,
  ArrowRight,
  Sun,
  Target,
  Sparkles,
  RefreshCw,
  Car,
  X as XIcon,
} from "lucide-react";
import { format } from "date-fns";
import { plural } from "@/lib/format";
import { headlineDecisionCount } from "@/lib/today-headline-count";
import { VerticalBadge } from "@/components/ui/vertical-badge";
import { useDocumentTitle } from "@/hooks/use-document-title";
import { useToast } from "@/hooks/use-toast";
import { getErrorMessage, getErrorTitle } from "@/lib/error-utils";
import { DecisionQueue, type DecisionItem, type ResolveAction } from "@/components/today/DecisionQueue";
import { useHiddenRoutes } from "@/hooks/use-hidden-routes";
import { VerticalSurfaces } from "@/components/today/VerticalSurfaces";
import { usePaxNeedsYou } from "@/hooks/usePaxNeedsYou";
import { ReceiptsStrip, type ReceiptItem } from "@/components/today/ReceiptsStrip";
import { trackEvent } from "@/lib/telemetry";
import { CashStrip, type AcquiredBookToday } from "@/components/today/CashStrip";
import type { RentSnapshot } from "@shared/rental/rentSnapshot";
import { TodayActivityFeed } from "@/components/today/ActivityFeed";
import { MorningBrief, type BriefCard } from "@/components/today/MorningBrief";
import { ParcelAlerts } from "@/components/today/ParcelAlerts";
import { OvernightMatches } from "@/components/today/OvernightMatches";
import { OutcomePrompt } from "@/components/today/OutcomePrompt";
import { FirstDealCard } from "@/components/today/FirstDealCard";
import { FirstValueCta } from "@/components/today/FirstValueCta";
import { getTodayLayout } from "@/components/today/TodayLayout";
import "./today.css";

// Consolidated /api/today payload (server/routes-today.ts).
interface TodayPayload {
  queue: DecisionItem[];
  brief: string | null;
  // E2 slice 1 leg 2: the sectioned brief (what changed / what needs you /
  // what Pax prepared), its archive id and dismissal. Absent on an older
  // server; the one-line `brief` above still renders then.
  briefCard?: BriefCard | null;
  // Finishability (Tier 3C): real completions today (today_queue_state
  // "done" rows since the user's local midnight) + the day's total.
  progress?: { cleared: number; total: number };
  // Receipts (Tier 3C): completed events since last visit, each traceable
  // to real rows (pax_sends, completed payments, successful scheduled-task
  // runs). Empty → render nothing.
  receipts?: ReceiptItem[];
  // null when the server could not tell the real book from the sample one
  // (cashUnavailable): the money is withheld, never shown as zeros.
  cashUnavailable?: boolean;
  cash: null | {
    cashOnHand: number;
    openDealsValue: number;
    openDealsCount: number;
    pendingPayments30: number;
    lateCount: number;
    acquired?: AcquiredBookToday | null;
    agreedDealsCount?: number;
    openNotesCount?: number;
    rent?: RentSnapshot | null;
    rentUnavailable?: boolean;
    /** 90-day weekly series for the cash strip's sparklines (may be absent). */
    cashHistory?: number[];
    openDealsValueHistory?: number[];
    pendingPayments30History?: number[];
  };
  activity: unknown[];
  meta: {
    pendingDecisionCount: number;
    hasAnyData: boolean;
    generatedAt: string;
  };
}

const LAST_VISIT_KEY = "acreos_last_visit_ts";
const WELCOME_BACK_THRESHOLD_DAYS = 7;

// ── "Heading out?" affordance (Hank) ─────────────────────────────────────
// The two days a week the operator is driving Bastrop and Caldwell, Today
// already has the data to know it. This affordance surfaces Drive Mode at
// the moment of need rather than waiting for the operator to remember the
// feature exists. Triggers when:
//   (a) at least one DriveMode capture lives in /api/leads from the last
//       14 days (source === "driving_for_dollars"), AND
//   (b) it's currently a weekday morning (local time 6am–11am).
// Dismissible per-day via the localStorage key below — the prefix is
// stable, the suffix is YYYY-MM-DD so a new day un-dismisses it.
const HEADING_OUT_DISMISS_KEY_PREFIX = "acreos-today-heading-out-dismissed-";
const HEADING_OUT_LOOKBACK_DAYS = 14;
const HEADING_OUT_MORNING_START_HOUR = 6;
const HEADING_OUT_MORNING_END_HOUR = 11; // exclusive
const DRIVE_MODE_LEAD_SOURCE = "driving_for_dollars";
const DRIVE_MODE_ROUTE = "/drivemode";

// ── Referral nudge (Tier 2C) ─────────────────────────────────────────────
// The referral program existed (settings → Account → refer & earn) but had
// zero surfacing post-first-value, so nobody found it. This is the single
// in-product touch: a quiet, permanently-dismissible card on Today that
// only renders once the org has real data (hasAnyData — the "it's working"
// proxy). Lives behind the Today door per the five-doors rule; the CTA
// deep-links to the existing referral section in Settings.
const REFERRAL_NUDGE_DISMISS_KEY = "acreos-today-referral-nudge-dismissed";

function isHeadingOutMorning(now: Date): boolean {
  const day = now.getDay(); // 0=Sun, 6=Sat
  if (day === 0 || day === 6) return false;
  const hour = now.getHours();
  return hour >= HEADING_OUT_MORNING_START_HOUR && hour < HEADING_OUT_MORNING_END_HOUR;
}

function headingOutDismissKey(now: Date): string {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${HEADING_OUT_DISMISS_KEY_PREFIX}${y}-${m}-${d}`;
}

// A DriveMode capture is "recent" if its createdAt is within the lookback
// window. We use the leads cache the page already has — no extra fetch.
function hasRecentDriveModeCapture(
  leads: ReadonlyArray<{ source?: string | null; createdAt?: string | Date | null }>,
  now: Date,
  lookbackDays: number = HEADING_OUT_LOOKBACK_DAYS,
): boolean {
  const cutoff = now.getTime() - lookbackDays * 24 * 60 * 60 * 1000;
  for (const l of leads) {
    if (l.source !== DRIVE_MODE_LEAD_SOURCE) continue;
    const created = l.createdAt ? new Date(l.createdAt).getTime() : NaN;
    if (Number.isFinite(created) && created >= cutoff) return true;
  }
  return false;
}

export default function TodayPage() {
  useDocumentTitle("Today — RangeMeridian");
  const propertyLabelPlural = useTerm("entity.property.plural");
  const { toast } = useToast();
  const { data: organization } = useOrganization();
  const { user } = useAuth();
  // Queue rows that open a route this persona hides are dropped (DecisionQueue).
  const hiddenRoutes = useHiddenRoutes();
  const { data: stats, isLoading: statsLoading, isError: statsError, error: statsErrorObj, refetch: refetchStats } = useDashboardStats();
  const { data: leadsRaw = [], isError: leadsError, error: leadsErrorObj, refetch: refetchLeads } = useLeads();
  const leads = Array.isArray(leadsRaw) ? leadsRaw : [];
  const { data: propertiesRaw = [], isError: propertiesError, error: propertiesErrorObj, refetch: refetchProperties } = useProperties();
  const properties = Array.isArray(propertiesRaw) ? propertiesRaw : [];

  // ── Consolidated Today payload — one round-trip ────────────────────────
  // Replaces the former ~6 parallel fetches (today-priorities, tasks,
  // alerts/active, dashboard/intelligence, pax/insights, pax/pax-suggestions)
  // plus the deals/notes pulls used for the cash strip. The server now merges
  // + ranks all of those (server/routes-today.ts) so the screen paints from a
  // single query. The Activity feed stays a separate component (it owns its
  // own infinite-scroll pagination) — see TodayActivityFeed below.
  // Last-visit timestamp (read BEFORE the effect below overwrites it) — feeds
  // both the welcome-back card and the server's receipts window.
  const lastVisitTs = React.useMemo(() => {
    try {
      const stored = localStorage.getItem(LAST_VISIT_KEY);
      return stored ? parseInt(stored, 10) : null;
    } catch {
      return null;
    }
  }, []);

  // Tier 3C: the consolidated fetch carries `since` (receipts window, server-
  // clamped to [7d, 12h] ago) and `tz` (user-local midnight for the "N of M
  // cleared" progress). The key stays ["/api/today", "?..."] so prefix
  // invalidation on ["/api/today"] keeps working; values are stable per
  // mount, so refetches reuse the same cache entry.
  const todayQueryKey = React.useMemo(() => {
    const tz = new Date().getTimezoneOffset();
    const since = lastVisitTs ?? Date.now() - 24 * 60 * 60 * 1000;
    return ["/api/today", `?since=${since}&tz=${tz}`] as const;
  }, [lastVisitTs]);

  const {
    data: today,
    isLoading: todayLoading,
    isError: todayError,
    error: todayErrorObj,
    refetch: refetchToday,
    isRefetching: todayRefetching,
  } = useQuery<TodayPayload>({
    queryKey: todayQueryKey,
    staleTime: 2 * 60 * 1000,
    // Perceived speed (Tier 3C): the key embeds since/tz, which change
    // between visits — without this, every return to Today would paint a
    // cold skeleton even though the previous payload is still cached. Paint
    // the door from the most recent /api/today entry while the fresh fetch
    // runs; the receipts/progress refresh in place when it lands.
    placeholderData: () => {
      const cached = queryClient
        .getQueryCache()
        .findAll({ queryKey: ["/api/today"] })
        .filter((q) => q.state.data !== undefined)
        .sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0];
      return cached?.state.data as TodayPayload | undefined;
    },
  });

  // ── Waiting for your tap (the Pax controls spec §3c) ─────────────────────────
  // Today's queue is host 3 of 4 for PaxAskCard: every pending ask from the
  // ONE queue read (GET /api/pax/needs-you, server-formatted, live on
  // `pax.needs_you`) leads the list as source "pax-ask" — the tap that
  // sends is the highest-leverage decision on the page. Expired asks stay
  // on /ai; they are not decisions any more.
  const { pending: paxAsks, isError: paxAsksFailed, error: paxAsksErrorObj, refetch: refetchPaxAsks } = usePaxNeedsYou();
  const paxAskItems: DecisionItem[] = paxAsks.map((ask): DecisionItem => ({
    id: `pax-ask-${ask.id}`,
    source: "pax-ask",
    priority: "high",
    title: ask.verb,
    description: ask.text ?? ask.originPhrase ?? "",
    actionLabel: "Open Pax",
    actionUrl: "/ai",
    rank: -1,
    inlineAction: { kind: "navigate" },
    ask,
  }));
  const decisionItems: DecisionItem[] = [...paxAskItems, ...(today?.queue ?? [])];
  const decisionQueueLoading = todayLoading;
  // THE BADGE IS THE LENGTH OF THE LIST IT SITS ABOVE.
  //
  // It used to be `today.meta.pendingDecisionCount` — a SERVER count of
  // stalledLeads + waitingCounters + stuckDeals (routes-today.ts), a set
  // disjoint from `decisionItems` rendered 200px below. Three definitions of
  // "what needs your attention" shipped at once: for an org with 400 leads the
  // hero said 34, the queue showed 6, and the "Review now" chip opened a third
  // page that re-derived the buckets from a bare `fetch("/api/leads")` — which
  // defaults to pageSize 25 and so could only ever see 25 (2026-09-04 review).
  //
  // DecisionQueue owns the snooze filter, so it is the only thing that can
  // know the visible number; it reports it here and nothing recomputes it.
  // Seeded from the items so the first paint is not a flash of zero — but
  // only while the list is actually on the page (see `pendingDecisionCount`
  // below, next to the condition that mounts it).
  const [visibleDecisionCount, setVisibleDecisionCount] = React.useState<number | null>(null);

  // ── Inline queue resolution (Maren CPO #2) ─────────────────────────────
  // The habit-loop core: resolve a Decision Queue item in place (Done /
  // Snooze 3d / Dismiss) so the queue shrinks toward the rewarding "you're
  // clear for today" zero-state. We optimistically drop the row from the
  // cached /api/today payload, then PATCH; on error we restore + toast. The
  // server's resolution ledger keeps the item hidden on the next fetch.
  const [resolvingIds, setResolvingIds] = React.useState<Set<string>>(() => new Set());
  const resolveItem = useMutation<
    unknown,
    Error,
    { itemId: string; action: ResolveAction },
    { previous?: TodayPayload }
  >({
    mutationFn: async ({ itemId, action }) => {
      const res = await apiRequest("PATCH", `/api/today/queue/${encodeURIComponent(itemId)}`, { action });
      if (!res.ok) throw new Error("Failed to resolve item");
      return res.json();
    },
    onMutate: async ({ itemId, action }) => {
      setResolvingIds((prev) => new Set(prev).add(itemId));
      await queryClient.cancelQueries({ queryKey: ["/api/today"] });
      const previous = queryClient.getQueryData<TodayPayload>(todayQueryKey);
      if (previous) {
        queryClient.setQueryData<TodayPayload>(todayQueryKey, {
          ...previous,
          queue: previous.queue.filter((q) => q.id !== itemId),
          // Optimistic finishability: a "done" counts toward today's cleared
          // tally immediately; the server recomputes on the next fetch.
          progress:
            action === "done" && previous.progress
              ? { cleared: previous.progress.cleared + 1, total: previous.progress.total }
              : action !== "done" && previous.progress
                ? { cleared: previous.progress.cleared, total: Math.max(previous.progress.cleared, previous.progress.total - 1) }
                : previous.progress,
        });
      }
      return { previous };
    },
    onError: (_err, _vars, context) => {
      if (context?.previous) {
        queryClient.setQueryData(todayQueryKey, context.previous);
      }
      toast({
        variant: "destructive",
        title: "Couldn't update that item",
        description: "It's back in your queue — try again in a moment.",
      });
    },
    onSettled: (_data, _err, vars) => {
      setResolvingIds((prev) => {
        const next = new Set(prev);
        next.delete(vars.itemId);
        return next;
      });
      queryClient.invalidateQueries({ queryKey: ["/api/today"] });
    },
  });

  const handleResolve = React.useCallback(
    (itemId: string, action: ResolveAction) => {
      resolveItem.mutate({ itemId, action });
    },
    [resolveItem],
  );

  // ── Permanent clear-all (Founder ask) ──────────────────────────────────
  // POST /api/today/queue/clear server-side dismisses the ENTIRE active queue
  // (server-computes-all — independent of what the client paginated). On
  // success we invalidate /api/today so the queue refetches empty. The
  // DecisionQueue's confirm dialog gates this destructive action.
  const clearQueue = useMutation<{ cleared: number }, Error, void>({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/today/queue/clear", {});
      if (!res.ok) throw new Error("Failed to clear queue");
      return res.json();
    },
    onSuccess: (data) => {
      const cleared = data?.cleared ?? 0;
      toast({
        title: "Queue cleared",
        description:
          cleared > 0
            ? `${cleared} decision${cleared === 1 ? "" : "s"} cleared.`
            : "Your queue was already clear.",
      });
      queryClient.invalidateQueries({ queryKey: ["/api/today"] });
    },
    onError: () => {
      toast({
        variant: "destructive",
        title: "Couldn't clear the queue",
        description: "Nothing was changed — try again in a moment.",
      });
    },
  });

  const handleClearAll = React.useCallback(() => {
    clearQueue.mutate();
  }, [clearQueue]);

  // ── Pull-to-refresh (mobile only) ──────────────────────────────────────
  // A pull gesture at the top re-pulls the consolidated /api/today payload
  // and invalidates the sibling caches Today renders (parcel alerts, the
  // dashboard stats lede). No-ops on pointer/desktop (PullToRefresh gates on
  // useIsMobile). Haptic fires inside PullToRefresh at the threshold commit.
  const handlePullRefresh = React.useCallback(async () => {
    await Promise.all([
      refetchToday(),
      queryClient.invalidateQueries({ queryKey: ["/api/parcel-alerts"] }),
      queryClient.invalidateQueries({ queryKey: ["/api/dashboard/stats"] }),
    ]);
  }, [refetchToday]);

  // Dismiss mutation retained for /alerts surface; no longer wired into
  // /today JSX (decision queue handles the high-level fan-out). Keeping
  // the hook means we can re-introduce inline dismiss without re-fetching.
  void useMutation({
    mutationFn: async (alertId: number) => {
      await apiRequest("DELETE", `/api/alerts/${alertId}/dismiss`);
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/alerts/active"] });
    },
    onError: (error) => {
      const title = getErrorTitle(error);
      const description = getErrorMessage(error);
      toast({ title, description, variant: "destructive" });
    },
  });

  const greeting = () => {
    const hour = new Date().getHours();
    if (hour < 12) return "Good morning";
    if (hour < 17) return "Good afternoon";
    return "Good evening";
  };

  // Cash strip + pipeline aggregates now arrive pre-computed from /api/today.
  const cash = today?.cash;

  // ── Measured (Tier 3C) ─────────────────────────────────────────────────
  // One event when the queue first paints with data, through the existing
  // trackEvent pipeline (/api/telemetry) — no new telemetry system.
  const mountedAtRef = React.useRef(typeof performance !== "undefined" ? performance.now() : 0);
  const paintTrackedRef = React.useRef(false);
  React.useEffect(() => {
    if (paintTrackedRef.current || !today) return;
    paintTrackedRef.current = true;
    trackEvent("today_queue_rendered", {
      items: today.queue.length,
      cleared: today.progress?.cleared ?? 0,
      total: today.progress?.total ?? 0,
      receipts: today.receipts?.length ?? 0,
      msToData: Math.round(
        (typeof performance !== "undefined" ? performance.now() : 0) - mountedAtRef.current,
      ),
    });
  }, [today]);

  // ── Persona Today (Maren CPO #3 / Krieger UX) ──────────────────────────
  // Each persona's actual JOB leads the day, not a relabeled clone: land
  // investors see sourcing/offer momentum, note investors the tape they own,
  // note originators the origination pipeline, note servicers the servicing
  // queue, tax-lien operators the redemption clock. Generic stays the default.
  // The lede composes data the page already has — no extra fetch — and is
  // rendered above the Decision Queue.
  const persona = usePersona();
  const todayLayout = getTodayLayout(persona);

  // W2.3 — the brand-new-org empty state speaks the persona's language:
  // note investors don't have "parcels", subdividers start from acreage,
  // wholesalers from contracts. Copy + CTA targets only; layout is shared.
  const emptyStateContent = (() => {
    switch (persona) {
      case "note_investor":
      case "note_originator":
      case "note_servicer":
        return {
          headline: "Ready to build your note book?",
          subtitle:
            "Import your note portfolio, add your first note, or explore with a realistic sample dataset — originated notes get their amortization schedule automatically.",
          // One door: /notes?action=new opens the note-tape import (there is
          // no separate add-a-note form), so it is named for what it does. The
          // old second button, "Import your portfolio", went to /finance, which
          // has no import.
          primaryLabel: "Import your note portfolio",
          primaryHref: "/notes?action=new",
          secondaryLabel: null,
          secondaryHref: null,
        };
      case "subdivider":
        return {
          headline: "Ready to split your first parcel?",
          subtitle:
            "Add the parent acreage, or import a lead list of land owners — lots, permits, and county timelines light up from there.",
          primaryLabel: "Add your acreage",
          primaryHref: "/properties?action=new",
          secondaryLabel: "Import leads",
          secondaryHref: "/leads?import=1",
        };
      case "wholesaler":
        return {
          headline: "Ready to lock your first contract?",
          subtitle:
            "Import a seller list or add your first property — outreach, offers, and assignment tracking start from here.",
          primaryLabel: "Add your first property",
          primaryHref: "/properties?action=new",
          secondaryLabel: "Import sellers",
          secondaryHref: "/leads?import=1",
        };
      default:
        return {
          headline: "Ready to find your first deal?",
          subtitle:
            "Add a parcel, import a lead list, or explore with a realistic sample dataset — your workspace is yours to shape.",
          primaryLabel: "Add your first parcel",
          primaryHref: "/properties?action=new",
          secondaryLabel: "Import leads",
          secondaryHref: "/leads?import=1",
        };
    }
  })();

  // ── Empty-state / welcome-back state machine (single pathway) ──────────
  const hasAnyData =
    (stats?.activeLeads ?? leads.length) > 0 ||
    (stats?.activeProperties ?? properties.length) > 0 ||
    (today?.meta?.hasAnyData ?? false);

  const [welcomeBackDismissed, setWelcomeBackDismissed] = React.useState(false);
  // lastVisitTs is read once near the top of the component (it also feeds
  // the /api/today receipts window) — see todayQueryKey above.
  const daysSinceLastVisit = lastVisitTs
    ? Math.floor((Date.now() - lastVisitTs) / (1000 * 60 * 60 * 24))
    : null;
  const showWelcomeBack =
    hasAnyData &&
    !welcomeBackDismissed &&
    daysSinceLastVisit !== null &&
    daysSinceLastVisit >= WELCOME_BACK_THRESHOLD_DAYS;

  React.useEffect(() => {
    try {
      localStorage.setItem(LAST_VISIT_KEY, Date.now().toString());
    } catch {
      // ignore
    }
  }, []);

  const dismissWelcomeBack = React.useCallback(() => {
    setWelcomeBackDismissed(true);
    try {
      localStorage.setItem(LAST_VISIT_KEY, Date.now().toString());
    } catch {
      // ignore
    }
  }, []);

  // ── "Heading out?" affordance state (Hank) ───────────────────────────
  // Surfaces Drive Mode at the moment of need: weekday morning AND the
  // org has captured at least one drive-mode lead in the last 14 days.
  // Re-computed every render off the same `leads` cache the page already
  // holds — no extra fetch, no extra round-trip.
  const now = React.useMemo(() => new Date(), []);
  const headingOutDismissKey_ = React.useMemo(() => headingOutDismissKey(now), [now]);
  const [headingOutDismissed, setHeadingOutDismissed] = React.useState<boolean>(() => {
    try {
      return localStorage.getItem(headingOutDismissKey_) === "1";
    } catch {
      return false;
    }
  });
  const dismissHeadingOut = React.useCallback(() => {
    setHeadingOutDismissed(true);
    try {
      localStorage.setItem(headingOutDismissKey_, "1");
    } catch {
      // ignore — best-effort dismiss persistence
    }
  }, [headingOutDismissKey_]);
  const showHeadingOut =
    !headingOutDismissed &&
    isHeadingOutMorning(now) &&
    hasRecentDriveModeCapture(leads, now);

  // ── Referral nudge state (Tier 2C) ───────────────────────────────────
  // Permanent dismiss (no date suffix) — a growth nudge the user closed
  // should stay closed; re-surfacing it would erode trust in dismissal.
  const [referralNudgeDismissed, setReferralNudgeDismissed] = React.useState<boolean>(() => {
    try {
      return localStorage.getItem(REFERRAL_NUDGE_DISMISS_KEY) === "1";
    } catch {
      return false;
    }
  });
  const dismissReferralNudge = React.useCallback(() => {
    setReferralNudgeDismissed(true);
    try {
      localStorage.setItem(REFERRAL_NUDGE_DISMISS_KEY, "1");
    } catch {
      // ignore — best-effort dismiss persistence
    }
  }, []);

  // Sample-data CTA: seed a realistic dataset directly from /today's
  // empty state without forcing the user into the onboarding wizard.
  const loadSampleDataMutation = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("POST", "/api/onboarding/sample-data", {});
      if (!res.ok) throw new Error("Failed to load sample data");
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries();
      toast({
        title: "Sample data loaded",
        description: "Take a look around — this is a realistic snapshot you can safely explore.",
      });
    },
    onError: (error: any) => {
      toast({
        variant: "destructive",
        title: "Couldn't load sample data",
        description: `${error?.message ?? "Try again in a moment"} — your workspace is unchanged.`,
      });
    },
  });

  // FAILED IS NOT EMPTY. `hasAnyData` is false both when the account really
  // has nothing AND when every read that would have said otherwise failed. The
  // first-run "find your first deal" card is only true in the first case, so it
  // is only shown when no read failed; if reads failed and nothing else proves
  // there is data, the page says it could not load and offers a retry.
  const readsFailed = statsError || leadsError || propertiesError || todayError || paxAsksFailed;
  const cannotTell = readsFailed && !hasAnyData && !showWelcomeBack;
  const showEmptyState = !statsLoading && !hasAnyData && !showWelcomeBack && !readsFailed;
  // The banner explains the read that actually failed, not only /api/today: a
  // rate-limited read must say it has not loaded yet, never "can't reach us".
  const failedReadErrors = [
    todayError ? todayErrorObj : null,
    statsError ? statsErrorObj : null,
    leadsError ? leadsErrorObj : null,
    propertiesError ? propertiesErrorObj : null,
    paxAsksFailed ? paxAsksErrorObj : null,
  ].filter((e): e is Error => e instanceof Error);
  const failedReadError =
    failedReadErrors.find((e) => classifyError(e) === "rate_limited") ?? failedReadErrors[0] ?? null;
  const retryFailedReads = () => {
    if (statsError) void refetchStats();
    if (leadsError) void refetchLeads();
    if (propertiesError) void refetchProperties();
    if (todayError) void refetchToday();
    if (paxAsksFailed) void refetchPaxAsks();
  };
  // One flag decides both whether the decision list is on the page and
  // whether the headline may count it. A new workspace and a failed load show
  // something else in its place, so there is no list and the count is zero.
  const decisionQueueShown = !showEmptyState && !todayError && !cannotTell;
  const pendingDecisionCount = headlineDecisionCount({
    queueShown: decisionQueueShown,
    reported: visibleDecisionCount,
    seeded: decisionItems.length,
  });

  return (
    <PageShell label="Today">
      <PullToRefresh onRefresh={handlePullRefresh} className="space-y-6 md:space-y-8">
      {/* ── Section 1: Hero greeting ─────────────────────────────────── */}
      <div className="acr-cc-hero">
        <div>
          <div className="acr-eyebrow flex items-center gap-2">
            <Sun className="w-3 h-3" aria-hidden="true" />
            <span className="tabular-nums">{format(new Date(), "EEEE, MMMM d")}</span>
            <VerticalBadge className="ml-1" />
          </div>
          <h1 className="acr-cc-greeting text-hero" data-testid="text-today-title">
            {greeting()}{user?.firstName ? `, ${user.firstName}` : ""}.
          </h1>
          {/* The count reads as a calm Inter subline under the editorial
              heading (Fieldstone redesign) rather than a second display-size
              sentence — on an iPhone the old run-on heading filled half the
              first screen before any decision appeared. */}
          <p className="acr-cc-subline" data-testid="text-today-subline">
            {pendingDecisionCount > 0 ? (
              <>
                {/* "decision", not "deal": the queue mixes leads, deals,
                    properties and Pax asks, and the old label counted stalled
                    LEADS as deals. The word matches the list's own name. */}
                {plural(pendingDecisionCount, "decision")} need your attention today.
              </>
            ) : (
              <>Here's what's on the horizon.</>
            )}
          </p>
          <div className="flex flex-wrap gap-x-2">
          {pendingDecisionCount > 0 && (
            <button
              type="button"
              // The queue is on THIS page, ~200px down. The chip used to open
              // /decision-queue → /admin/decisions, a third derivation of the
              // same question that re-fetched leads unpaginated and so
              // under-reported for any org above 25. Scrolling to the list the
              // badge counts is both the honest destination and the faster one.
              onClick={() => {
                const queue = document.querySelector<HTMLElement>(
                  '[data-testid="section-decision-queue"]',
                );
                queue?.scrollIntoView({ behavior: "smooth", block: "start" });
                queue?.querySelector<HTMLElement>("h2")?.focus?.();
              }}
              // The one dominant next action on Today: a primary button, not
              // the destructive pill it used to be — a pending decision is
              // attention, not an overdue/failed state (Fieldstone redesign).
              className="inline-flex items-center gap-2 mt-4 min-h-11 pointer-fine:sm:min-h-10 px-4 rounded-md bg-primary text-primary-foreground text-sm font-medium shadow-acr-1 hover:opacity-90 active:opacity-80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background"
              data-testid="button-review-decisions"
            >
              <span>
                Review <span className="tabular-nums"><AnimatedCounter value={pendingDecisionCount} /></span>{" "}
                {pendingDecisionCount === 1 ? "decision" : "decisions"}
              </span>
              <ArrowRight className="w-4 h-4" aria-hidden="true" />
            </button>
          )}
          {/* First-value CTA (D11 fix 2) — in the hero, beside the greeting,
              so a fresh user meets it on the first screen. Renders only while
              the user's persona has not made its first object (tape, offer,
              certificate, lease, underwritten deal); see FirstValueCta.tsx. */}
          <FirstValueCta secondary={showEmptyState} />
          </div>
        </div>
      </div>

      {/* ── First deal in 90 days (W5b) ─────────────────────────────────── */}
      {/* The one next concrete step toward the org's first closed deal, from
          its real records (shared/growth/firstDeal.ts). Shown in the empty
          state too — "import a list" IS the step there. Renders nothing once
          a deal has closed. An attention item, so a card on Today. */}
      {!todayError && <FirstDealCard />}

      {/* ── Empty-state: single pathway, persona-branched (W2.3) ─────── */}
      {showEmptyState && (
        <div className="space-y-4">
          <Card className="rounded-card border-primary/20 bg-gradient-to-br from-primary/5 to-accent/5 shadow-acr-2">
            <CardContent className="p-6 md:p-5 text-center space-y-3 md:space-y-2.5">
              <div className="inline-flex items-center justify-center w-12 h-12 md:w-10 md:h-10 rounded-full bg-primary/10">
                <Target className="w-6 h-6 md:w-5 md:h-5 text-primary" aria-hidden="true" />
              </div>
              <h2 className="text-xl md:text-lg font-bold md:font-semibold">{emptyStateContent.headline}</h2>
              <p className="text-muted-foreground md:text-sm max-w-md mx-auto leading-relaxed">
                {emptyStateContent.subtitle}
              </p>
              <div className="flex flex-wrap gap-2 justify-center pt-2">
                <Button asChild size="sm" className="min-h-11 pointer-fine:sm:min-h-9">
                  <Link href={emptyStateContent.primaryHref}>
                    <Map className="w-4 h-4 mr-1.5" aria-hidden="true" />
                    {emptyStateContent.primaryLabel}
                  </Link>
                </Button>
                {emptyStateContent.secondaryHref && emptyStateContent.secondaryLabel && (
                  <Button asChild size="sm" variant="outline" className="min-h-11 pointer-fine:sm:min-h-9">
                    <Link href={emptyStateContent.secondaryHref}>
                      <Users className="w-4 h-4 mr-1.5" aria-hidden="true" />
                      {emptyStateContent.secondaryLabel}
                    </Link>
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  className="min-h-11 pointer-fine:sm:min-h-9"
                  onClick={() => loadSampleDataMutation.mutate()}
                  disabled={loadSampleDataMutation.isPending}
                  data-testid="button-try-sample-data"
                >
                  <Sparkles className="w-4 h-4 mr-1.5" aria-hidden="true" />
                  {loadSampleDataMutation.isPending ? "Loading…" : "Try with sample data"}
                </Button>
              </div>
            </CardContent>
          </Card>
        </div>
      )}

      {/* ── Getting-started checklist (onboarding rebuild, 2026-07-29) ── */}
      {/* Mounted UNCONDITIONALLY — not inside the empty-state branch. The
          old mount made the checklist unreachable for any org with data,
          so it never functioned as onboarding. The component self-hides
          (returns null) once dismissed or genuinely complete, and shows
          for skipped-onboarding users as their gentle path in. */}
      <GettingStartedChecklist startCollapsed={showEmptyState} />

      {/* ── Welcome back (returning user, single card) ───────────────── */}
      {showWelcomeBack && (
        <Card className="rounded-card border-acr-brand/30 bg-acr-brand-soft shadow-acr-2" data-testid="welcome-back-card">
          <CardContent className="p-6 md:p-5 flex items-start justify-between gap-4 md:gap-3">
            <div className="flex items-center gap-3 md:gap-2.5">
              <div className="p-2.5 md:p-2 rounded-card bg-acr-brand-soft shrink-0">
                <RefreshCw className="w-5 h-5 md:w-4 md:h-4 text-acr-brand" aria-hidden="true" />
              </div>
              <div>
                <h3 className="font-semibold text-base md:text-sm">
                  Welcome back{user?.firstName ? `, ${user.firstName}` : ""}.
                </h3>
                <p className="text-sm md:text-xs text-muted-foreground">
                  It's been <span className="tabular-nums">{plural(daysSinceLastVisit, "day")}</span> since you stopped by. Here's where things stand.
                </p>
              </div>
            </div>
            <Button
              variant="ghost"
              size="sm"
              className="shrink-0"
              onClick={dismissWelcomeBack}
              aria-label="Dismiss welcome back card"
            >
              Dismiss
            </Button>
          </CardContent>
        </Card>
      )}

      {/* ── /api/today error: one merged fetch, one retry surface ────── */}
      {!showEmptyState && (todayError || paxAsksFailed || cannotTell) && (
        <QueryErrorState
          error={failedReadError}
          onRetry={retryFailedReads}
          isRetrying={todayRefetching}
          compact
          title="Couldn't load Today"
          description={
            todayError || paxAsksFailed
              ? "We hit a snag pulling your decision queue. Your data is safe — try again."
              : "We couldn't read your account just now, so we can't tell what's here. Your data is safe — try again."
          }
          testId="today-query-error"
        />
      )}

      {/* ── "Heading out?" affordance (Hank) ──────────────────────────
          Surfaces Drive Mode at the moment of need rather than waiting
          for the operator to remember the feature exists. Renders ABOVE
          the morning brief because it's about the *next two hours*, not
          the *last twelve*. Conditions: weekday 6am–11am local AND at
          least one drive-mode lead captured in the last 14 days. */}
      {!showEmptyState && !todayError && showHeadingOut && (
        <Card
          className="rounded-card border-acr-brand/30 bg-acr-brand-soft shadow-acr-1 mb-4"
          data-testid="card-heading-out"
        >
          <CardContent className="p-4 md:p-3 flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 md:gap-2.5 min-w-0">
              <div className="p-2 rounded-card bg-background/60 shrink-0">
                <Car className="w-5 h-5 md:w-4 md:h-4 text-acr-brand" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h3 className="font-semibold text-sm md:text-[13px] leading-snug">
                  Heading out?
                </h3>
                <p className="text-xs md:text-[11px] text-muted-foreground leading-snug">
                  Open Drive Mode — Pax saves curbside leads to the county
                  the moment you tap the wheel.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <Button
                asChild
                size="sm"
                className="min-h-11 pointer-fine:sm:min-h-9 pointer-fine:md:h-8"
                data-testid="button-heading-out-open"
              >
                <Link href={DRIVE_MODE_ROUTE}>Open Drive Mode</Link>
              </Button>
              <button
                type="button"
                onClick={dismissHeadingOut}
                aria-label="Dismiss Heading out card for today"
                className="min-h-11 min-w-11 pointer-fine:sm:min-h-9 pointer-fine:sm:min-w-9 pointer-fine:md:h-8 pointer-fine:md:w-8 -mr-1 flex items-center justify-center rounded-full text-muted-foreground hover:bg-background/60 active:bg-background/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="button-heading-out-dismiss"
              >
                <XIcon className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── Morning brief — collapsed queue preamble (Tier 3C) ───────── */}
      {/* One-line disclosure directly above the queue, not a separate
          destination. Expands in place; Pax controls live behind it. */}
      {!showEmptyState && !todayError && <MorningBrief brief={today?.brief ?? null} card={today?.briefCard ?? null} />}

      {/* ── Receipts strip (Tier 3C) ─────────────────────────────────── */}
      {/* Completed events since the last visit, each traceable to real
          rows (pax_sends, completed payments). Renders nothing when there
          are none — no padding. */}
      {!showEmptyState && !todayError && (
        <ReceiptsStrip receipts={today?.receipts ?? []} />
      )}

      {/* ── Persona lede (Maren CPO #3 / Krieger UX) ─────────────────── */}
      {/* Each persona's own job, surfaced first: sourcing momentum (land),
          the owned tape (note investor), the origination pipeline (note
          originator), the servicing queue (note servicer), the redemption
          clock (tax-lien). Generic verticals render nothing here. */}
      {!showEmptyState && !todayError && todayLayout.Lede && cash && (
        <todayLayout.Lede
          data={{
            pendingPayments30: cash?.pendingPayments30 ?? 0,
            lateCount: cash?.lateCount ?? 0,
            acquired: cash?.acquired,
            openDealsCount: cash?.openDealsCount ?? 0,
            openDealsValue: cash?.openDealsValue ?? 0,
            agreedDealsCount: cash?.agreedDealsCount ?? 0,
            openNotesCount: cash?.openNotesCount,
            rent: cash?.rent,
            rentUnavailable: cash?.rentUnavailable,
          }}
        />
      )}

      {/* ── Section 2: Decision queue (merged) ───────────────────────── */}
      {decisionQueueShown && (
        <DecisionQueue
          items={decisionItems}
          hiddenRoutes={hiddenRoutes}
          isLoading={decisionQueueLoading}
          onResolve={handleResolve}
          resolvingIds={resolvingIds}
          clearedToday={today?.progress?.cleared ?? 0}
          totalToday={today?.progress?.total ?? 0}
          onClearAll={handleClearAll}
          isClearing={clearQueue.isPending}
          onVisibleCountChange={setVisibleDecisionCount}
        />
      )}

      {/* ── Section 3: Cash strip ────────────────────────────────────── */}
      {!showEmptyState && !todayError && (
        <CashStrip
          isLoading={todayLoading}
          unavailable={!!today && !cash}
          cashOnHand={cash?.cashOnHand ?? 0}
          openDealsValue={cash?.openDealsValue ?? 0}
          openDealsCount={cash?.openDealsCount ?? 0}
          pendingPayments30={cash?.pendingPayments30 ?? 0}
          lateCount={cash?.lateCount ?? 0}
          acquired={cash?.acquired}
          history={cash ?? undefined}
        />
      )}

      {/* ── Section 4: Parcel alerts (Iyari #5) ──────────────────────── */}
      {/* Owner-change / tax-status deltas detected on parcels in the
          pipeline, derived free from county records. Owns its own query
          + mark-read; behind the Today door per the five-doors rule. */}
      {!showEmptyState && !todayError && <ParcelAlerts />}

      {/* ── Section 4a: Overnight matches ────────────────────────────── */}
      {/* Last night's tax-sale matches against the org's buy box — the
          deal machine's per-org slice, read back through
          GET /api/today/overnight-matches. The machine creates no leads, so
          this is where the landing card's "matches wait for you on Today"
          is kept. Owns its own query; behind the Today door per the
          five-doors rule, a card and not a new entry. */}
      {!showEmptyState && !todayError && <OvernightMatches />}

      {/* ── Section 4b: What happened? (the canonical loop's last end) ── */}
      {/* Decisions that reached the date the operator said they'd know by,
          and have no resolved outcome. This is the ASKING half of the
          learning loop: everything below it worked and nothing ever
          requested an outcome, so the record filled only with the deals
          people happened to remember — which are the extreme ones, and a
          calibration built on them measures memory rather than judgement.
          Owns its own query + record mutation. Behind the Today door per
          the five-doors rule; Today is the ATTENTION door and this is an
          attention item, so it is a card and not a sixth entry. */}
      {!showEmptyState && !todayError && <OutcomePrompt />}

      {/* ── Your vertical's tools (phones only) ──────────────────────── */}
      {/* The vertical's nav module lives in the sidebar, which phones do
          not render; this is their path to those pages. Links only, after
          the day's attention sections. Renders nothing on desktop. */}
      {!showEmptyState && !todayError && <VerticalSurfaces />}

      {/* ── Referral nudge (Tier 2C) ─────────────────────────────────── */}
      {/* Post-first-value only (hasAnyData) and permanently dismissible.
          Sits low on the page on purpose — it's a quiet suggestion, not
          a banner competing with the operator's actual work. */}
      {!showEmptyState && !todayError && hasAnyData && !referralNudgeDismissed && (
        <Card className="rounded-card shadow-acr-1" data-testid="card-referral-nudge">
          <CardContent className="p-4 md:p-3 flex items-start justify-between gap-3">
            <div className="flex items-center gap-3 md:gap-2.5 min-w-0">
              <div className="p-2 rounded-card bg-primary/10 shrink-0">
                <Sparkles className="w-5 h-5 md:w-4 md:h-4 text-primary" aria-hidden="true" />
              </div>
              <div className="min-w-0">
                <h3 className="font-semibold text-sm md:text-[13px] leading-snug">
                  Working well?
                </h3>
                <p className="text-xs md:text-[11px] text-muted-foreground leading-snug">
                  Refer another Land Investor — you both earn a $49 credit:
                  theirs at their first paid invoice, yours after they&apos;ve
                  stayed a subscriber for 30 days.
                </p>
              </div>
            </div>
            <div className="flex items-center gap-1 shrink-0">
              <Button
                asChild
                size="sm"
                variant="outline"
                className="min-h-11 pointer-fine:sm:min-h-9 pointer-fine:md:h-8"
                data-testid="button-referral-nudge-open"
              >
                <Link href="/settings?tab=account">Get your link</Link>
              </Button>
              <button
                type="button"
                onClick={dismissReferralNudge}
                aria-label="Dismiss referral suggestion"
                className="min-h-11 min-w-11 pointer-fine:sm:min-h-9 pointer-fine:sm:min-w-9 pointer-fine:md:h-8 pointer-fine:md:w-8 -mr-1 flex items-center justify-center rounded-full text-muted-foreground hover:bg-muted active:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                data-testid="button-referral-nudge-dismiss"
              >
                <XIcon className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </CardContent>
        </Card>
      )}

      {/* ── Section 5: Activity feed ─────────────────────────────────── */}
      {/* Kept as a standalone component — it owns its own infinite-scroll
          pagination, so it is intentionally not merged into /api/today. */}
      {!showEmptyState && !todayError && <TodayActivityFeed />}
      </PullToRefresh>
    </PageShell>
  );
}
