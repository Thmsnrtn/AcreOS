/**
 * Our own account at the AI provider is out of credit: Pax and every other AI
 * feature stop for every customer at once, and stay stopped until somebody
 * adds credit. The customer is told that we have been notified, so we must be.
 *
 * Measured 2026-12-23 on staging: every Pax turn ended in the provider's 402, and
 * the only record was a log line.
 */
import { logger } from "../utils/logger";
import { appOrigin } from "../utils/appOrigin";

const AI_CREDIT_ALERT_SOURCE = "ai_provider_credit";

interface RefusedAiCall {
  /** Whose account was refused: "openrouter", "openai", "anthropic". */
  provider: string;
  /** The call ran on the customer's own key, so the balance is theirs. */
  byok?: boolean;
}

/** A refusal for lack of credit: OpenRouter's 402, or OpenAI's 429 `insufficient_quota`. */
function isOutOfProviderCredit(err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown; response?: { status?: unknown }; error?: { code?: unknown } } | null | undefined;
  const status = e?.status ?? e?.response?.status;
  return status === 402 || (status === 429 && (e?.code === "insufficient_quota" || e?.error?.code === "insufficient_quota"));
}

/** Pages the founder when `err` says our own account is out of credit. Never throws, never waits. */
export function reportAiCreditRefusal(err: unknown, call: RefusedAiCall): void {
  if (call.byok || !isOutOfProviderCredit(err)) return;
  void raise(call.provider).catch((alertErr) => {
    logger.error("[ai-credit] the out-of-credit alert could not be raised", alertErr instanceof Error ? alertErr : undefined, {
      metadata: { provider: call.provider },
    });
  });
}

async function raise(provider: string): Promise<void> {
  const { raiseAlert } = await import("./alertSpine");
  await raiseAlert({
    severity: "critical",
    source: AI_CREDIT_ALERT_SOURCE,
    // One condition per account: the alert layer pages at most hourly for it.
    dedupeKey: provider,
    title: "The AI account is out of credit, so Pax is stopping",
    detail:
      `${provider} refused an AI call on ${appOrigin()} because the account does not have enough credit left. ` +
      "Pax and the other AI features stop for every customer until credit is added at the provider. " +
      "Turning on auto top-up there prevents a repeat.",
    citedReason: "Customers are told we have been notified when the AI account runs out, so somebody must be.",
    metadata: { provider },
  });
}
