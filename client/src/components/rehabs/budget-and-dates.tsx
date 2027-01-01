/**
 * The project figures typed when it was created, which no screen could change
 * afterwards: the budget total, the monthly holding cost, and the day it
 * started, which the holding cost is counted from.
 */
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { parseDollarsInput } from "@/lib/dollars-input";
import type { RehabBudget } from "@shared/rehab/budget";
import { centsToInput, fmtUsd } from "./rehab-money";

interface ProjectFigures {
  budgetTotalCents: number | null;
  holdingCostMonthlyCents: number | null;
  startedAt: string | null;
}

export function BudgetAndDates({ rehab, budget, saving, onSave }: {
  rehab: ProjectFigures;
  budget: RehabBudget;
  saving: boolean;
  onSave: (updates: Partial<ProjectFigures>) => void;
}) {
  const saved = {
    budget: centsToInput(rehab.budgetTotalCents),
    monthly: centsToInput(rehab.holdingCostMonthlyCents),
    start: rehab.startedAt ?? "",
  };
  const [typed, setTyped] = useState(saved.budget);
  const [monthly, setMonthly] = useState(saved.monthly);
  const [start, setStart] = useState(saved.start);

  const typedAmount = parseDollarsInput(typed);
  const monthlyAmount = parseDollarsInput(monthly);
  const unreadable = typedAmount.kind === "invalid" || monthlyAmount.kind === "invalid";
  // Blank is "not recorded" and 0 is an answer.
  const changes: Partial<ProjectFigures> = {};
  if (typed !== saved.budget && typedAmount.kind !== "invalid") {
    changes.budgetTotalCents = typedAmount.kind === "amount" ? typedAmount.cents : null;
  }
  if (monthly !== saved.monthly && monthlyAmount.kind !== "invalid") {
    changes.holdingCostMonthlyCents = monthlyAmount.kind === "amount" ? monthlyAmount.cents : null;
  }
  if (start !== saved.start) changes.startedAt = start || null;

  return (
    <Card className="mb-6" data-testid="rehab-budget-and-dates">
      <CardHeader>
        <CardTitle className="text-base">Budget and holding cost</CardTitle>
        <CardDescription data-testid="rehab-budget-source">
          {budget.source === "lines"
            ? `Your priced line items add up to ${fmtUsd(budget.cents)}, and that is this project's budget.${
                rehab.budgetTotalCents !== null ? ` The ${fmtUsd(rehab.budgetTotalCents)} you typed is no longer used.` : ""
              }`
            : "Until a line item is priced, the total you type here is this project's budget."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => { e.preventDefault(); if (!unreadable) onSave(changes); }}
        >
          {budget.source !== "lines" && (
            <div>
              <Label htmlFor="rehab-typed-budget" className="text-xs">Budget total, your estimate ($)</Label>
              <Input id="rehab-typed-budget" inputMode="decimal" value={typed} aria-invalid={typedAmount.kind === "invalid"} onChange={(e) => setTyped(e.target.value)} placeholder="Not recorded" className="h-9 w-40" />
            </div>
          )}
          <div>
            <Label htmlFor="rehab-monthly-holding" className="text-xs">Holding cost a month ($)</Label>
            <Input id="rehab-monthly-holding" inputMode="decimal" value={monthly} aria-invalid={monthlyAmount.kind === "invalid"} onChange={(e) => setMonthly(e.target.value)} placeholder="Not recorded" className="h-9 w-40" />
          </div>
          <div>
            <Label htmlFor="rehab-start-date" className="text-xs">Start date</Label>
            <Input id="rehab-start-date" type="date" value={start} onChange={(e) => setStart(e.target.value)} className="h-9 w-40" />
          </div>
          <Button type="submit" size="sm" disabled={saving || unreadable || Object.keys(changes).length === 0}>
            Save budget and holding cost
          </Button>
        </form>
        {unreadable && <p className="mt-2 text-xs text-destructive">Enter dollar amounts like 1,150, or leave them blank.</p>}
        <p className="mt-2 text-xs text-muted-foreground">
          Holding cost is counted from the start date. If you leave it blank, it is filled in when the project leaves planning.
        </p>
      </CardContent>
    </Card>
  );
}
