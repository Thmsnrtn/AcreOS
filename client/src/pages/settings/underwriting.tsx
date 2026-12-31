/**
 * Settings → Underwriting — org-level owner-finance defaults (Hank fix).
 *
 * blindOfferCalculator hardcoded 9% APR / 84 months. Texas land standard
 * — and the actual book of any operator writing notes today — is 9.9%
 * APR / 120 months / 20% down / no balloon. Hardcoding meant every
 * projected cash-flow on the wizard was ~30% off for the operators who
 * actually owner-finance their flips.
 *
 * This surface lets the operator persist their underwriting defaults
 * once. The calculator reads them via /api/me/underwriting-defaults on
 * every blind-offer build; missing defaults fall back to the legacy
 * hardcode for backward compat.
 *
 * Save fires on commit (Save button), not on every keystroke. We avoid
 * client-side computed previews here — the operator-facing preview lives
 * in the blind-offer report itself once they run a parcel through it.
 */

import { useEffect, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { PageShell } from "@/components/page-shell";
import { QueryErrorFor } from "@/components/query-error-state";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Skeleton } from "@/components/ui/skeleton";
import { useToast } from "@/hooks/use-toast";
import { useDocumentTitle } from "@/hooks/use-document-title";

interface OwnerFinanceDefaults {
  apr: number;
  termMonths: number;
  downPaymentPct: number;
  balloon: boolean;
}

/**
 * What is in the form. Text, so a cleared box is empty: as numbers, clearing
 * the rate put a 0 there, and saving stored 0% interest.
 */
interface TermsDraft {
  apr: string;
  termMonths: string;
  downPaymentPct: string;
  balloon: boolean;
}

const toDraft = (t: OwnerFinanceDefaults): TermsDraft => ({
  apr: String(t.apr),
  termMonths: String(t.termMonths),
  downPaymentPct: String(t.downPaymentPct),
  balloon: t.balloon,
});

/** The terms, or null when a box is empty or outside what can be saved. */
function readDraft(d: TermsDraft): OwnerFinanceDefaults | null {
  const num = (s: string) => (s.trim() === "" ? NaN : Number(s));
  const apr = num(d.apr);
  const termMonths = num(d.termMonths);
  const downPaymentPct = num(d.downPaymentPct);
  const ok =
    apr >= 0 && apr <= 36 &&
    Number.isInteger(termMonths) && termMonths >= 12 && termMonths <= 480 &&
    downPaymentPct >= 0 && downPaymentPct <= 100;
  return ok ? { apr, termMonths, downPaymentPct, balloon: d.balloon } : null;
}

interface UnderwritingResponse {
  ownerFinance: OwnerFinanceDefaults;
  isCustomised: boolean;
  suggested: OwnerFinanceDefaults;
  /** The profit a suggested land offer leaves room for, and whose number it is. */
  targetProfit: { pct: number; source: "org_rule" | "platform_default" };
}

/** Its own card and its own Save: it is a different setting from the note terms. */
function TargetProfitCard({ saved }: { saved: UnderwritingResponse["targetProfit"] }) {
  const { toast } = useToast();
  const [draft, setDraft] = useState(String(saved.pct));
  const pct = draft.trim() === "" ? NaN : Number(draft);
  const valid = Number.isFinite(pct) && pct >= 0 && pct <= 90;

  const save = useMutation({
    mutationFn: async () => {
      const res = await apiRequest("PATCH", "/api/me/underwriting-defaults", { targetProfitPct: pct });
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/me/underwriting-defaults"] });
      toast({ title: "Target profit saved" });
    },
    onError: (err: Error) => {
      toast({ title: "Couldn't save your target profit", description: err.message || "Try again.", variant: "destructive" });
    },
  });

  return (
    <Card className="mt-6" data-testid="target-profit-card">
      <CardHeader>
        <CardTitle className="text-section-h2">Target profit on land</CardTitle>
      </CardHeader>
      <CardContent>
        <form
          className="space-y-4"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) save.mutate();
          }}
        >
          <p id="uw-profit-help" className="text-sm text-muted-foreground max-w-2xl">
            Suggested offers start from what the land is worth, then take off your costs and this profit.
            {saved.source === "platform_default" && ` ${saved.pct}% is a starting figure. Change it to what you aim for.`}
          </p>
          <div className="space-y-1.5 max-w-xs">
            <Label htmlFor="uw-profit">Profit (% of resale price)</Label>
            <Input
              id="uw-profit"
              type="number"
              inputMode="decimal"
              step="1"
              min={0}
              max={90}
              className="tabular-nums"
              aria-describedby="uw-profit-help"
              value={draft}
              onChange={(e) => setDraft(e.target.value)}
              data-testid="underwriting-target-profit"
            />
          </div>
          <div className="flex justify-end">
            <Button
              type="submit"
              disabled={!valid || save.isPending || (pct === saved.pct && saved.source === "org_rule")}
              data-testid="target-profit-save"
            >
              {save.isPending ? "Saving…" : "Save target profit"}
            </Button>
          </div>
        </form>
      </CardContent>
    </Card>
  );
}

export default function UnderwritingSettingsPage() {
  useDocumentTitle("Underwriting defaults");
  const { toast } = useToast();

  const { data, isLoading, isError, error, refetch, isRefetching } = useQuery<UnderwritingResponse>({
    queryKey: ["/api/me/underwriting-defaults"],
    queryFn: async () => {
      const res = await apiRequest("GET", "/api/me/underwriting-defaults");
      return res.json();
    },
  });

  const [draft, setDraft] = useState<TermsDraft | null>(null);

  useEffect(() => {
    if (data?.ownerFinance && !draft) {
      setDraft(toDraft(data.ownerFinance));
    }
  }, [data, draft]);

  const save = useMutation({
    mutationFn: async (next: OwnerFinanceDefaults) => {
      const res = await apiRequest(
        "PATCH",
        "/api/me/underwriting-defaults",
        { ownerFinance: next },
      );
      return res.json();
    },
    onSuccess: () => {
      queryClient.invalidateQueries({
        queryKey: ["/api/me/underwriting-defaults"],
      });
      toast({ title: "Underwriting defaults saved" });
    },
    onError: (err: any) => {
      toast({
        title: "Couldn't save defaults",
        description: err?.message ?? "Try again.",
        variant: "destructive",
      });
    },
  });

  if (isError) {
    return (
      <PageShell label="Underwriting defaults">
        <QueryErrorFor q={{ error, refetch, isRefetching }} what="your underwriting defaults" />
      </PageShell>
    );
  }

  if (isLoading || !draft) {
    return (
      <PageShell label="Underwriting defaults">
        <Card>
          <CardContent className="p-6 space-y-3">
            <Skeleton className="h-8 w-1/2" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </CardContent>
        </Card>
      </PageShell>
    );
  }

  const terms = readDraft(draft);
  const dirty = !!data && JSON.stringify(toDraft(data.ownerFinance)) !== JSON.stringify(draft);
  // Suggested terms aren't in use until they are saved, so they can be saved as they are.
  const canSave = terms !== null && (dirty || !data?.isCustomised);

  return (
    <PageShell label="Underwriting defaults">
      <header className="mb-6">
        <h1 className="text-hero">
          Underwriting defaults
        </h1>
        <p className="text-sm text-muted-foreground mt-1 max-w-2xl">
          The owner-finance terms the blind-offer wizard uses, and the
          profit suggested offers leave room for.
        </p>
      </header>
      <Card data-testid="underwriting-defaults-card">
        <CardHeader>
          <CardTitle className="text-section-h2">Owner-finance defaults</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          {!data?.isCustomised && (
            <div className="text-sm text-muted-foreground border border-dashed border-border rounded-md p-3">
              Nothing saved yet, so the blind-offer wizard uses 9% interest over
              84 months, with the cost of the land as the down payment. The terms
              below are a suggestion. Change them to match the notes you write,
              then save.
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="space-y-1.5">
              <Label htmlFor="uw-apr">APR (%)</Label>
              <Input
                id="uw-apr"
                type="number"
                inputMode="decimal"
                step="0.1"
                min={0}
                max={36}
                className="tabular-nums"
                value={draft.apr}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    apr: e.target.value,
                  })
                }
                data-testid="underwriting-apr"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="uw-term">Term (months)</Label>
              <Input
                id="uw-term"
                type="number"
                inputMode="numeric"
                step="1"
                min={12}
                max={480}
                className="tabular-nums"
                value={draft.termMonths}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    termMonths: e.target.value,
                  })
                }
                data-testid="underwriting-term"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="uw-down">Down payment (%)</Label>
              <Input
                id="uw-down"
                type="number"
                inputMode="decimal"
                step="0.5"
                min={0}
                max={100}
                className="tabular-nums"
                value={draft.downPaymentPct}
                onChange={(e) =>
                  setDraft({
                    ...draft,
                    downPaymentPct: e.target.value,
                  })
                }
                data-testid="underwriting-down"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="uw-balloon" className="block">
                Balloon
              </Label>
              <p className="text-xs text-muted-foreground">
                On: each payment covers interest only, and the whole loan comes due
                in one lump at the end of the term. Off: payments fully pay the note off.
              </p>
              <div className="flex items-center gap-3 h-10">
                <Switch
                  id="uw-balloon"
                  checked={draft.balloon}
                  onCheckedChange={(checked) =>
                    setDraft({ ...draft, balloon: !!checked })
                  }
                  aria-describedby="uw-balloon-state"
                  data-testid="underwriting-balloon"
                />
                <span id="uw-balloon-state" className="text-sm text-muted-foreground">
                  {draft.balloon
                    ? "Interest only, balloon at term end"
                    : "Payments pay it off"}
                </span>
              </div>
            </div>
          </div>

          {terms === null && (
            <p role="alert" className="text-sm text-destructive" data-testid="underwriting-invalid">
              Enter an APR from 0 to 36, a term of 12 to 480 whole months and a down payment from 0 to 100%.
            </p>
          )}

          <div className="flex items-center justify-end gap-2 pt-2">
            <Button
              variant="outline"
              onClick={() => data?.ownerFinance && setDraft(toDraft(data.ownerFinance))}
              disabled={!dirty || save.isPending}
              data-testid="underwriting-reset"
            >
              Reset
            </Button>
            <Button
              onClick={() => terms && save.mutate(terms)}
              disabled={!canSave || save.isPending}
              data-testid="underwriting-save"
            >
              {save.isPending ? "Saving…" : "Save defaults"}
            </Button>
          </div>
        </CardContent>
      </Card>
      {data && <TargetProfitCard saved={data.targetProfit} />}
    </PageShell>
  );
}
