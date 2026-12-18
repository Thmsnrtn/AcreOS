/**
 * Decisions door → Defaults + Away (self-operation, 2026-12-18).
 *
 * Two founder controls that let AcreOS keep running without the founder:
 *   - per decision class, "apply the recommendation automatically after N days
 *     if I haven't acted" — OFF for every class until the founder turns it on. Only
 *     classes the server derives as ELIGIBLE can be switched on (never a hard
 *     stop: pricing, legal signing, spends over $500, customer-data deletion);
 *   - the away posture: after N days without founder activity the system holds
 *     consequential actions for the founder instead of applying them, and lists what
 *     it held here (the Letter shows the same line).
 *
 * The server is the authority for eligibility (server/services/decisionDefaults.ts);
 * this view renders its verdicts and never decides one itself.
 */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { QueryErrorState } from "@/components/query-error-state";
import { EmptyState } from "@/components/empty-state";
import { apiRequest } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";
import { relative } from "@/lib/format";
import { Hourglass, PauseCircle } from "lucide-react";
import {
  DEFAULT_APPLY_MAX_DAYS,
  DEFAULT_APPLY_MIN_DAYS,
  type DefaultApplyPolicy,
} from "@shared/decisions/defaultApply";
import {
  FOUNDER_AWAY_AFTER_DAYS_MAX,
  FOUNDER_AWAY_AFTER_DAYS_MIN,
  type AwayStatus,
} from "@shared/decisions/awayPosture";

export const DECISION_DEFAULTS_KEY = ["/api/founder/intelligence/decision-defaults"] as const;

export interface DecisionClassDefault {
  itemType: string;
  eligible: boolean;
  reason: "eligible" | "founder_tap_only" | "hard_stop" | "no_executable_recommendation";
  explanation: string;
  recommendedAction: string | null;
  policy: DefaultApplyPolicy;
}

export interface DecisionDefaultsResponse {
  classes: DecisionClassDefault[];
  away: AwayStatus;
  held: {
    count: number;
    items: Array<{ id: number; itemType: string; recommendedActionLabel: string; heldAt: string; heldBy: string }>;
  } | null;
}

export function useDecisionDefaults() {
  return useQuery<DecisionDefaultsResponse>({ queryKey: DECISION_DEFAULTS_KEY });
}

function humanize(type: string): string {
  return type
    .split("_")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function DaysInput({
  id,
  label,
  value,
  min,
  max,
  disabled,
  onCommit,
}: {
  id: string;
  label: string;
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  onCommit: (n: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const commit = () => {
    const n = Math.floor(Number(draft));
    if (!Number.isFinite(n) || n < min || n > max) {
      setDraft(String(value));
      return;
    }
    if (n !== value) onCommit(n);
  };
  return (
    <div className="flex items-center gap-1.5">
      <Label htmlFor={id} className="text-xs text-muted-foreground whitespace-nowrap">
        {label}
      </Label>
      <Input
        id={id}
        type="number"
        min={min}
        max={max}
        value={draft}
        disabled={disabled}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
        }}
        className="h-8 w-16 text-sm"
        data-testid={`${id}-input`}
      />
    </div>
  );
}

export function DecisionDefaultsSection() {
  const qc = useQueryClient();
  const { toast } = useToast();
  const { data, isLoading, isError, error, refetch, isRefetching } = useDecisionDefaults();

  const onError = (err: Error) =>
    toast({ title: "Couldn't save that", description: err.message, variant: "destructive" });

  const setPolicy = useMutation({
    mutationFn: async ({ itemType, patch }: { itemType: string; patch: Partial<DefaultApplyPolicy> }) =>
      apiRequest("PUT", `/api/founder/intelligence/decision-defaults/${itemType}`, patch),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: DECISION_DEFAULTS_KEY });
    },
    onError,
  });
  const enableAll = useMutation({
    mutationFn: async () => apiRequest("POST", "/api/founder/intelligence/decision-defaults/enable-all-eligible", {}),
    onSuccess: () => {
      toast({ title: "Defaults on", description: "Every eligible kind of card now applies its recommendation after its wait." });
      qc.invalidateQueries({ queryKey: DECISION_DEFAULTS_KEY });
    },
    onError,
  });
  const setAway = useMutation({
    mutationFn: async (awayAfterDays: number) =>
      apiRequest("PUT", "/api/founder/intelligence/away-posture", { awayAfterDays }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: DECISION_DEFAULTS_KEY });
    },
    onError,
  });

  if (isLoading) {
    return (
      <Card>
        <CardContent className="p-4 space-y-2">
          <Skeleton className="h-5 w-48" />
          <Skeleton className="h-10" />
          <Skeleton className="h-10" />
        </CardContent>
      </Card>
    );
  }
  if (isError || !data) {
    return (
      <QueryErrorState
        error={error}
        onRetry={() => refetch()}
        isRetrying={isRefetching}
        title="Couldn't load your decision defaults"
        testId="decision-defaults-error"
      />
    );
  }

  const eligible = data.classes.filter((c) => c.eligible);
  const ineligible = data.classes.filter((c) => !c.eligible);
  const allOn = eligible.length > 0 && eligible.every((c) => c.policy.enabled);

  return (
    <div className="space-y-3" data-testid="decision-defaults-section">
      {data.away.away && (
        <Card className="border-acr-warn/40" data-testid="away-banner">
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center gap-2">
              <PauseCircle className="w-4 h-4 text-acr-warn" />
              {data.away.daysAway != null
                ? `You've been away ${data.away.daysAway} day${data.away.daysAway === 1 ? "" : "s"} — ${
                    data.held ? `${data.held.count} item${data.held.count === 1 ? "" : "s"} held for you` : "held items not measured"
                  }`
                : data.away.summary}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2 text-sm">
            <p className="text-muted-foreground">
              Customers are still being served. Anything that would normally need your sign-off is waiting for you
              instead of being applied by default.
            </p>
            {data.held && data.held.items.length > 0 && (
              <ul className="space-y-1" data-testid="held-queue">
                {data.held.items.map((h) => (
                  <li key={h.id} className="flex items-center justify-between gap-2 text-xs">
                    <span>
                      <span className="font-medium">{humanize(h.itemType)}</span> — {h.recommendedActionLabel}
                    </span>
                    <span className="text-muted-foreground whitespace-nowrap">held {relative(h.heldAt)}</span>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="text-base flex items-center gap-2">
            <Hourglass className="w-4 h-4 text-primary" />
            Defaults — apply my recommendation if I don't answer
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Off for every kind of card until you turn it on. When on, a card of that kind that you haven't answered gets
            its recommendation applied after the wait, through the same path as your approve tap. Hard stops — pricing,
            legal signing, spends over $500, customer-data deletion — can never be turned on.
          </p>

          <div className="flex flex-wrap items-center gap-3">
            <Button
              size="sm"
              disabled={eligible.length === 0 || allOn || enableAll.isPending}
              onClick={() => enableAll.mutate()}
              data-testid="enable-all-eligible"
            >
              {allOn ? "All eligible kinds are on" : "Turn on for all eligible kinds"}
            </Button>
            <DaysInput
              id="away-after-days"
              label="Hold for me after this many days without activity"
              value={data.away.awayAfterDays}
              min={FOUNDER_AWAY_AFTER_DAYS_MIN}
              max={FOUNDER_AWAY_AFTER_DAYS_MAX}
              disabled={setAway.isPending}
              onCommit={(n) => setAway.mutate(n)}
            />
          </div>

          {eligible.length === 0 ? (
            <EmptyState
              icon={Hourglass}
              headline="No kind of card can be applied by default yet"
              subtitle="A kind of card becomes eligible once its recommendation is something the system can carry out on its own, and it is not a hard stop."
              testId="decision-defaults-empty"
              // TODO(cta): eligibility is structural — it changes only when an
              // executor is registered for a class's recommendation, so there is
              // no founder action that makes a kind of card eligible.
              cta={{ label: "", _noOp: true }}
            />
          ) : (
            <ul className="divide-y rounded-md border" data-testid="decision-defaults-eligible">
              {eligible.map((c) => (
                <li key={c.itemType} className="p-3 flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="font-medium">{humanize(c.itemType)}</div>
                    <div className="text-xs text-muted-foreground">{c.explanation}</div>
                  </div>
                  <div className="flex flex-wrap items-center gap-3">
                    <DaysInput
                      id={`default-days-${c.itemType}`}
                      label="after days"
                      value={c.policy.afterDays}
                      min={DEFAULT_APPLY_MIN_DAYS}
                      max={DEFAULT_APPLY_MAX_DAYS}
                      disabled={setPolicy.isPending}
                      onCommit={(n) => setPolicy.mutate({ itemType: c.itemType, patch: { afterDays: n } })}
                    />
                    <div className="flex items-center gap-1.5">
                      <Switch
                        id={`default-away-${c.itemType}`}
                        checked={c.policy.okWhileAway}
                        disabled={setPolicy.isPending}
                        onCheckedChange={(v) => setPolicy.mutate({ itemType: c.itemType, patch: { okWhileAway: v } })}
                        data-testid={`default-away-${c.itemType}`}
                      />
                      <Label htmlFor={`default-away-${c.itemType}`} className="text-xs">
                        OK while I'm away
                      </Label>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <Switch
                        id={`default-on-${c.itemType}`}
                        checked={c.policy.enabled}
                        disabled={setPolicy.isPending}
                        onCheckedChange={(v) => setPolicy.mutate({ itemType: c.itemType, patch: { enabled: v } })}
                        data-testid={`default-on-${c.itemType}`}
                      />
                      <Label htmlFor={`default-on-${c.itemType}`} className="text-xs">
                        {c.policy.enabled ? "On" : "Off"}
                      </Label>
                    </div>
                  </div>
                </li>
              ))}
            </ul>
          )}

          {ineligible.length > 0 && (
            <details className="text-xs" data-testid="decision-defaults-ineligible">
              <summary className="cursor-pointer text-muted-foreground">
                {ineligible.length} kind{ineligible.length === 1 ? "" : "s"} of card always wait for you
              </summary>
              <ul className="mt-2 space-y-1">
                {ineligible.map((c) => (
                  <li key={c.itemType} className="flex flex-wrap items-center gap-2">
                    <span className="font-medium">{humanize(c.itemType)}</span>
                    {c.reason === "hard_stop" && <Badge variant="destructive">Hard stop</Badge>}
                    <span className="text-muted-foreground">{c.explanation}</span>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
