/**
 * "This state has a rule about that. Have you read it?"
 *
 * Offering land held under contract is checked against the state's rule on
 * advertising assignments. Where the rule only warns, the server refuses until
 * the person says they have read it, and records that they did. This runs a
 * save, shows the rule when the server names one, and sends it again with the
 * answer. A state that blocks it outright is an ordinary refusal.
 */
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";

interface StateRule {
  message: string;
  recommendation?: string;
  citation?: string;
  attorneyReviewed: boolean;
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v : undefined);

/** The rule a refusal is asking about; null when it was refused for any other reason. */
function ruleIn(error: unknown): StateRule | null {
  const body = (error as { body?: { error?: unknown; message?: unknown; details?: Record<string, unknown> } | null } | null)?.body;
  if (body?.error !== "wholesaler_compliance_warn") return null;
  return {
    message: text(body.message) ?? "This state has a rule about advertising a contract you hold.",
    recommendation: text(body.details?.recommendation),
    citation: text(body.details?.citation),
    attorneyReviewed: body.details?.attorneyReviewed === true,
  };
}

export function useStateRuleQuestion() {
  const [asking, setAsking] = useState<{ rule: StateRule; answer: (goOn: boolean) => void } | null>(null);

  /** What the save answered, or null when they read the rule and stopped. */
  async function sendAsking<T>(send: (readTheRule: boolean) => Promise<T>): Promise<T | null> {
    try {
      return await send(false);
    } catch (error) {
      const rule = ruleIn(error);
      if (!rule) throw error;
      const goOn = await new Promise<boolean>((answer) => setAsking({ rule, answer }));
      setAsking(null);
      return goOn ? send(true) : null;
    }
  }

  const question = (
    <ConfirmDialog
      open={!!asking}
      onOpenChange={(open) => { if (!open) asking?.answer(false); }}
      title="Read this state's rule first"
      description={asking?.rule.message ?? ""}
      confirmLabel="I've read it, go ahead"
      variant="default"
      onConfirm={() => asking?.answer(true)}
    >
      <div className="space-y-2 text-sm text-muted-foreground" data-testid="state-rule">
        {asking?.rule.recommendation && <p>{asking.rule.recommendation}</p>}
        {asking?.rule.citation && <p className="text-xs">{asking.rule.citation}</p>}
        {asking && !asking.rule.attorneyReviewed && <p>This rule is preliminary: no attorney has reviewed it.</p>}
        <p>Going ahead records that you read it.</p>
      </div>
    </ConfirmDialog>
  );

  return { sendAsking, question };
}
