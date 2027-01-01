/**
 * Business goals: the one goal form and list. Settings → Organization and the
 * /goals page both render it, so they cannot collect or show different things.
 */
import { useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { ApiError, apiRequest, queryClient } from "@/lib/queryClient";
import { getErrorMessage } from "@/lib/error-utils";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { Progress } from "@/components/ui/progress";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { QueryErrorState } from "@/components/query-error-state";
import { EmptyState } from "@/components/empty-state";
import { useToast } from "@/hooks/use-toast";
import { usd } from "@/lib/format";
import { Target, Calendar, Plus, X, Loader2 } from "lucide-react";
import { dayForInput, formatCalendarDate, todayForInput } from "@/lib/calendar-date";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { GOAL_TYPES, goalProblem, isGoalType, type GoalType } from "@shared/goals/goalTypes";

interface GoalPayload {
  label: string;
  goalType: GoalType;
  targetValue: string;
  periodStart: string;
  periodEnd: string;
}

interface GoalRow extends Omit<GoalPayload, "goalType"> {
  id: number;
  goalType: string;
  currentValue: number | null;
  progressPct: number;
  period: "upcoming" | "running" | "ended";
}

const blankGoal = (): GoalPayload => ({
  label: "",
  goalType: "deals_closed",
  targetValue: "",
  periodStart: todayForInput(),
  periodEnd: dayForInput(90),
});

/** The server's own sentence when it sent one, without the status code in front. */
const whyNot = (err: unknown): string => (err instanceof ApiError && err.body?.message) || getErrorMessage(err);

export function GoalsSettings() {
  const { toast } = useToast();
  const [showForm, setShowForm] = useState(false);
  const [form, setForm] = useState<GoalPayload>(blankGoal);
  const [problem, setProblem] = useState<string | null>(null);
  const [goalToDelete, setGoalToDelete] = useState<GoalRow | null>(null);

  const { data: goals = [], isLoading, isError, error, refetch, isRefetching } = useQuery<GoalRow[]>({
    queryKey: ["/api/goals"],
    queryFn: () => apiRequest("GET", "/api/goals").then(r => r.json()),
    staleTime: 0, // Closing a deal elsewhere moves these.
  });

  const createGoal = useMutation({
    mutationFn: (payload: GoalPayload) => apiRequest("POST", "/api/goals", payload).then(r => r.json()),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/goals"] });
      setShowForm(false);
      setForm(blankGoal());
      toast({ title: "Goal created", description: "Your new goal has been saved." });
    },
    onError: (err: unknown) =>
      toast({
        title: "Couldn't create goal",
        description: whyNot(err),
        variant: "destructive",
      }),
  });

  const deleteGoal = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/goals/${id}`),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/goals"] });
      setGoalToDelete(null);
      toast({ title: "Goal deleted" });
    },
    onError: (err: unknown) =>
      toast({
        title: "Couldn't delete goal",
        description: whyNot(err),
        variant: "destructive",
      }),
  });

  const save = () => {
    const found = goalProblem(form);
    setProblem(found);
    if (!found) createGoal.mutate(form);
  };

  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <div className="flex items-center justify-between">
            <div>
              <CardTitle className="flex items-center gap-2">
                <Target className="w-5 h-5" aria-hidden="true" />
                Business goals
              </CardTitle>
              <CardDescription>Set a target for deals, notes, payments or leads, and see how far along you are.</CardDescription>
            </div>
            <Button
              size="sm"
              className="min-h-11 shrink-0 pointer-fine:sm:min-h-9"
              onClick={() => setShowForm(v => !v)}
              variant={showForm ? "outline" : "default"}
              data-testid="button-toggle-new-goal"
            >
              {showForm ? <X className="w-4 h-4 mr-2" aria-hidden="true" /> : <Plus className="w-4 h-4 mr-2" aria-hidden="true" />}
              {showForm ? "Cancel" : "New goal"}
            </Button>
          </div>
        </CardHeader>

        {showForm && (
          <CardContent className="border-t pt-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="sm:col-span-2 space-y-1">
                <Label htmlFor="input-goal-label">
                  Goal label <span className="text-destructive" aria-label="required">*</span>
                </Label>
                <Input
                  id="input-goal-label"
                  placeholder="e.g. Q2 deal target"
                  value={form.label}
                  onChange={e => setForm(f => ({ ...f, label: e.target.value }))}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="select-goal-type">Type</Label>
                <Select value={form.goalType} onValueChange={v => setForm(f => ({ ...f, goalType: v as GoalType }))}>
                  <SelectTrigger id="select-goal-type" aria-describedby="goal-type-counts"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {Object.entries(GOAL_TYPES).map(([v, t]) => (
                      <SelectItem key={v} value={v}>{t.label}</SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p id="goal-type-counts" className="text-xs text-muted-foreground">{GOAL_TYPES[form.goalType].counts}</p>
              </div>
              <div className="space-y-1">
                <Label htmlFor="input-goal-target">
                  Target <span className="text-destructive" aria-label="required">*</span>
                </Label>
                <Input
                  id="input-goal-target"
                  type="number"
                  min="0"
                  inputMode="decimal"
                  placeholder="e.g. 10"
                  value={form.targetValue}
                  onChange={e => setForm(f => ({ ...f, targetValue: e.target.value }))}
                  className="tabular-nums"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="input-goal-start" className="flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5" aria-hidden="true" />Start date
                </Label>
                <Input
                  id="input-goal-start"
                  type="date"
                  value={form.periodStart}
                  onChange={e => setForm(f => ({ ...f, periodStart: e.target.value }))}
                  className="tabular-nums"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="input-goal-end" className="flex items-center gap-1">
                  <Calendar className="w-3.5 h-3.5" aria-hidden="true" />End date
                </Label>
                <Input
                  id="input-goal-end"
                  type="date"
                  value={form.periodEnd}
                  onChange={e => setForm(f => ({ ...f, periodEnd: e.target.value }))}
                  className="tabular-nums"
                />
              </div>
              <div className="sm:col-span-2 space-y-2">
                {problem && (
                  <p role="alert" className="text-sm text-destructive" data-testid="goal-problem">{problem}</p>
                )}
                <Button
                  onClick={save}
                  disabled={!form.label || !form.targetValue || createGoal.isPending}
                  className="min-h-11 pointer-fine:sm:min-h-9"
                  data-testid="button-save-goal"
                >
                  {createGoal.isPending && <Loader2 className="w-4 h-4 mr-2 animate-spin" aria-hidden="true" />}
                  Save goal
                </Button>
              </div>
            </div>
          </CardContent>
        )}

        <CardContent className={showForm ? "pt-4 border-t" : ""}>
          {isLoading ? (
            <div className="space-y-3" aria-busy="true">
              {[1, 2, 3].map(i => (
                <Skeleton
                  key={i}
                  className="h-16 w-full"
                  announce={i === 1}
                  announceText="Loading your goals"
                />
              ))}
            </div>
          ) : isError ? (
            <QueryErrorState
              error={error as Error}
              onRetry={() => refetch()}
              isRetrying={isRefetching}
              compact
              title="Couldn't load your goals"
              description="Your goals are intact — this is just a display issue."
              testId="error-goals"
            />
          ) : goals.length === 0 ? (
            <EmptyState
              icon={Target}
              headline="No goals yet"
              subtitle="Set a target, like 10 deals closed this quarter, and RangeMeridian counts toward it as you work."
              cta={{
                label: "New goal",
                onClick: () => setShowForm(true),
                "data-testid": "empty-new-goal",
              }}
              className="py-6"
              testId="empty-goals"
            />
          ) : (
            <div className="space-y-4">
              {goals.map((goal) => {
                const type = isGoalType(goal.goalType) ? GOAL_TYPES[goal.goalType] : null;
                const target = Number(goal.targetValue);
                const pct = goal.progressPct;
                const isComplete = pct >= 100;
                const valueFormat = (n: number) =>
                  type?.money ? usd(n, { noCents: Number.isInteger(n) }) : n.toLocaleString();
                const current = goal.currentValue === null ? "Not measured" : valueFormat(goal.currentValue);
                return (
                  <div key={goal.id} className="rounded-card border p-4 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="font-medium truncate">{goal.label}</p>
                        <p className="text-xs text-muted-foreground tabular-nums">
                          {type?.label ?? goal.goalType}
                          {" · "}
                          {formatCalendarDate(goal.periodStart)} &ndash; {formatCalendarDate(goal.periodEnd)}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        {isComplete && (
                          <Badge variant="default" className="bg-acr-pos text-white text-xs">Complete</Badge>
                        )}
                        {!isComplete && goal.period !== "running" && (
                          <Badge variant="outline" className="text-xs">{goal.period === "ended" ? "Ended" : "Not started"}</Badge>
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          className="h-11 w-11 pointer-fine:sm:h-7 pointer-fine:sm:w-7 text-muted-foreground hover:text-destructive active:text-destructive"
                          onClick={() => setGoalToDelete(goal)}
                          disabled={deleteGoal.isPending}
                          aria-label={`Delete goal: ${goal.label}`}
                        >
                          <X className="w-3.5 h-3.5" aria-hidden="true" />
                        </Button>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Progress
                        value={pct}
                        className="h-2"
                        aria-label={`${goal.label}: ${pct}% complete (${current} of ${valueFormat(target)})`}
                      />
                      <div className="flex justify-between text-xs text-muted-foreground tabular-nums">
                        <span>{current} / {valueFormat(target)}</span>
                        <span className={isComplete ? "text-acr-pos font-semibold" : ""}>{pct}%</span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
      <ConfirmDialog
        open={!!goalToDelete}
        onOpenChange={(open) => !open && setGoalToDelete(null)}
        title={`Delete "${goalToDelete?.label ?? ""}"?`}
        description="This removes the goal. Your deals, notes, payments and leads stay as they are."
        confirmLabel="Delete goal"
        isLoading={deleteGoal.isPending}
        onConfirm={() => {
          if (goalToDelete) deleteGoal.mutate(goalToDelete.id);
        }}
      />
    </div>
  );
}
