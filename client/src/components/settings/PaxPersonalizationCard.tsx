/**
 * Settings → Pax: what Pax knows about you (P-13 slice 1b; desk spec
 * `p13-slice1-spec-2026-12.md` §5).
 *
 * The user's own Pax context — how much to explain, the goals they invest
 * for, what to call them, the area they focus on — entered, shown, paused and
 * deleted in one place. Entering it here, under copy that says plainly what
 * it is for, is the consent the spec requires before any of it reaches a
 * prompt (§5.3). The onboarding step that used to capture it was deleted
 * 2026-06-20; this card is now the only capture surface.
 *
 * Routes (server/routes-pax-context.ts, all scoped to the signed-in user):
 *   GET    /api/onboarding/pax-context          → { context }
 *   POST   /api/onboarding/pax-context          ← save (upsert)
 *   POST   /api/onboarding/pax-context/opt-out  ← { optOut } pause / resume
 *   DELETE /api/onboarding/pax-context          ← delete the row
 *
 * Copy discipline (§5.4): pausing keeps the answers, deleting removes them,
 * and neither touches what Pax remembers from conversations — a different
 * store. The copy says exactly that and promises nothing more. The vertical a
 * user once picked is shown read-only and sent back unchanged: Pax's
 * vocabulary follows the organization's business type, not this field.
 */
import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import {
  PAX_EXPERIENCE_LEVELS,
  PAX_INVESTMENT_GOALS,
  type PaxExperienceLevel,
  type PaxInvestmentGoal,
  type PaxVertical,
} from "@shared/schema/pax-verticals";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Skeleton } from "@/components/ui/skeleton";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { QueryErrorState } from "@/components/query-error-state";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { useToast } from "@/hooks/use-toast";

export const PAX_CONTEXT_URL = "/api/onboarding/pax-context";

/** The customer-visible copy, in one place so a test can read it. */
export const PAX_PERSONALIZATION_COPY = {
  title: "What Pax knows about you",
  intro:
    "Tell Pax how much to explain, the goals you invest for, what to call you, and the area you focus on. Pax uses these answers to tailor its replies in your own chats with it. They are stored with your account, and you can pause or delete them here at any time.",
  memoryNote: "This is separate from anything Pax remembers from your conversations; pausing or deleting these answers does not change that.",
  statusNone: "Nothing saved yet.",
  statusOn: "Pax is using these answers.",
  statusOff: "Paused: Pax is not using these answers. They are kept so you can turn them back on.",
  switchLabel: "Let Pax use these answers",
  save: "Save answers",
  saveWhilePaused: "Saving keeps them paused until you turn them back on.",
  delete: "Delete my answers",
  deleteTitle: "Delete your answers?",
  deleteBody:
    "This removes them from your account, and Pax stops using them right away. To stop Pax using them but keep them, pause them with the switch instead.",
  deleteConfirm: "Delete",
  pickedVertical: "When you signed up you picked:",
  pickedVerticalNote: "Pax's vocabulary follows your organization's business type, not this pick.",
} as const;

const EXPERIENCE_LABEL: Record<PaxExperienceLevel, string> = {
  beginner: "New to this",
  intermediate: "Some deals done",
  expert: "Experienced",
};
const GOAL_LABEL: Record<PaxInvestmentGoal, string> = {
  cash_flow: "Cash flow",
  appreciation: "Appreciation",
  passive_income: "Passive income",
  value_add: "Value-add",
  tax_advantages: "Tax advantages",
  learning: "Learning",
};
const VERTICAL_LABEL: Record<PaxVertical, string> = {
  land_investing: "Land",
  single_family_rentals: "Single-family rentals",
  notes: "Notes",
  multi_family: "Multifamily",
  mobile_homes: "Mobile homes",
  wholesaling: "Wholesaling",
};

interface PaxContextDto {
  vertical: PaxVertical | null;
  experienceLevel: PaxExperienceLevel | null;
  investmentGoals: PaxInvestmentGoal[];
  geographicFocus: string | null;
  displayedName: string | null;
  optedInPersonalization: boolean;
}

export function PaxPersonalizationCard() {
  const { toast } = useToast();
  const q = useQuery<{ context: PaxContextDto | null }>({ queryKey: [PAX_CONTEXT_URL] });
  const ctx = q.data?.context ?? null;

  const [experience, setExperience] = useState<PaxExperienceLevel | "">("");
  const [goals, setGoals] = useState<PaxInvestmentGoal[]>([]);
  const [name, setName] = useState("");
  const [area, setArea] = useState("");

  // Load the stored answers into the form whenever the server's copy changes.
  useEffect(() => {
    setExperience(ctx?.experienceLevel ?? "");
    setGoals(ctx?.investmentGoals ?? []);
    setName(ctx?.displayedName ?? "");
    setArea(ctx?.geographicFocus ?? "");
  }, [ctx]);

  const fail = (title: string) => (err: Error) => toast({ variant: "destructive", title, description: err.message });

  const save = useMutation({
    mutationFn: () =>
      apiRequest("POST", PAX_CONTEXT_URL, {
        // Sent back unchanged so saving never erases what was picked.
        ...(ctx?.vertical ? { vertical: ctx.vertical } : {}),
        ...(experience ? { experienceLevel: experience } : {}),
        investmentGoals: goals,
        displayedName: name,
        geographicFocus: area,
      }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [PAX_CONTEXT_URL] });
      toast({ title: "Saved" });
    },
    onError: fail("Couldn't save your answers"),
  });
  const pause = useMutation({
    mutationFn: (optOut: boolean) => apiRequest("POST", `${PAX_CONTEXT_URL}/opt-out`, { optOut }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [PAX_CONTEXT_URL] });
    },
    onError: fail("Couldn't change whether Pax uses your answers"),
  });
  const remove = useMutation({
    mutationFn: () => apiRequest("DELETE", PAX_CONTEXT_URL),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: [PAX_CONTEXT_URL] });
      toast({ title: "Deleted" });
    },
    onError: fail("Couldn't delete your answers"),
  });

  const C = PAX_PERSONALIZATION_COPY;
  const status = !ctx ? C.statusNone : ctx.optedInPersonalization ? C.statusOn : C.statusOff;

  return (
    <Card className="rounded-card mt-4" data-testid="pax-personalization-card">
      <CardHeader>
        <CardTitle className="text-section-h2">{C.title}</CardTitle>
        <CardDescription>{C.intro}</CardDescription>
        <p className="text-sm text-muted-foreground">{C.memoryNote}</p>
      </CardHeader>
      <CardContent className="space-y-5">
        {q.isLoading ? (
          <div className="space-y-3">
            <Skeleton className="h-5 w-56" />
            <Skeleton className="h-11 w-full" />
            <Skeleton className="h-11 w-full" />
          </div>
        ) : q.isError ? (
          <QueryErrorState
            error={q.error instanceof Error ? q.error : null}
            onRetry={() => q.refetch()}
            isRetrying={q.isRefetching}
            compact
            title="Couldn't load your Pax answers"
            testId="pax-personalization-error"
          />
        ) : (
          <>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <p className="text-sm" data-testid="pax-personalization-status">
                {status}
              </p>
              {ctx && (
                <div className="flex items-center gap-2">
                  <Switch
                    id="pax-personalization-on"
                    checked={ctx.optedInPersonalization}
                    disabled={pause.isPending}
                    onCheckedChange={(on) => pause.mutate(!on)}
                    data-testid="pax-personalization-switch"
                  />
                  <Label htmlFor="pax-personalization-on">{C.switchLabel}</Label>
                </div>
              )}
            </div>

            {ctx?.vertical && (
              <p className="text-sm text-muted-foreground" data-testid="pax-personalization-vertical">
                {C.pickedVertical} {VERTICAL_LABEL[ctx.vertical]}. {C.pickedVerticalNote}
              </p>
            )}

            <div className="space-y-2">
              <Label id="pax-experience-label">How much Pax should explain</Label>
              <ToggleGroup
                type="single"
                value={experience}
                onValueChange={(v) => setExperience((v as PaxExperienceLevel) || "")}
                aria-labelledby="pax-experience-label"
                className="justify-start flex-wrap"
              >
                {PAX_EXPERIENCE_LEVELS.map((l) => (
                  <ToggleGroupItem key={l} value={l} className="min-h-11" data-testid={`pax-experience-${l}`}>
                    {EXPERIENCE_LABEL[l]}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>

            <div className="space-y-2">
              <Label id="pax-goals-label">Goals you invest for</Label>
              <ToggleGroup
                type="multiple"
                value={goals}
                onValueChange={(v) => setGoals(v as PaxInvestmentGoal[])}
                aria-labelledby="pax-goals-label"
                className="justify-start flex-wrap"
              >
                {PAX_INVESTMENT_GOALS.map((g) => (
                  <ToggleGroupItem key={g} value={g} className="min-h-11" data-testid={`pax-goal-${g}`}>
                    {GOAL_LABEL[g]}
                  </ToggleGroupItem>
                ))}
              </ToggleGroup>
            </div>

            <div className="grid gap-4 md:grid-cols-2">
              <div className="space-y-2">
                <Label htmlFor="pax-displayed-name">What Pax should call you</Label>
                <Input
                  id="pax-displayed-name"
                  value={name}
                  maxLength={80}
                  onChange={(e) => setName(e.target.value)}
                  data-testid="pax-displayed-name"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="pax-geographic-focus">The area you focus on</Label>
                <Input
                  id="pax-geographic-focus"
                  value={area}
                  maxLength={200}
                  onChange={(e) => setArea(e.target.value)}
                  data-testid="pax-geographic-focus"
                />
              </div>
            </div>

            <div className="flex items-center gap-3 flex-wrap">
              <Button onClick={() => save.mutate()} disabled={save.isPending} data-testid="pax-personalization-save">
                {C.save}
              </Button>
              {ctx && (
                <AlertDialog>
                  <AlertDialogTrigger asChild>
                    <Button variant="outline" disabled={remove.isPending} data-testid="pax-personalization-delete">
                      {C.delete}
                    </Button>
                  </AlertDialogTrigger>
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>{C.deleteTitle}</AlertDialogTitle>
                      <AlertDialogDescription>{C.deleteBody}</AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Cancel</AlertDialogCancel>
                      <AlertDialogAction onClick={() => remove.mutate()} data-testid="pax-personalization-delete-confirm">
                        {C.deleteConfirm}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              )}
              {ctx && !ctx.optedInPersonalization && (
                <p className="text-sm text-muted-foreground">{C.saveWhilePaused}</p>
              )}
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
