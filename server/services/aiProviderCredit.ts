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
  /** The refused call was speech to text, which has its own account: Pax keeps answering typed messages. */
  speech?: boolean;
}

/** Whose account a client bills. Embeddings use the chat client, so OpenRouter, unless it points elsewhere. */
export function accountOf(client: unknown): "openrouter" | "openai" {
  const baseURL = (client as { baseURL?: unknown } | null | undefined)?.baseURL;
  return typeof baseURL === "string" && /^https:\/\/api\.openai\.com(?:\/|$)/.test(baseURL) ? "openai" : "openrouter";
}

/**
 * A refusal for lack of credit: OpenRouter's 402, OpenAI's 429
 * `insufficient_quota`, or Anthropic's 400, which only its sentence tells apart
 * from a malformed request ("Your credit balance is too low to access…").
 */
function isOutOfProviderCredit(err: unknown): boolean {
  const e = err as { status?: unknown; code?: unknown; message?: unknown; response?: { status?: unknown }; error?: { code?: unknown } } | null | undefined;
  const status = e?.status ?? e?.response?.status;
  return (
    status === 402 ||
    (status === 429 && (e?.code === "insufficient_quota" || e?.error?.code === "insufficient_quota")) ||
    (status === 400 && typeof e?.message === "string" && /credit balance is too low/i.test(e.message))
  );
}

/** Pages the founder when `err` says our own account is out of credit. Never throws, never waits. */
export function reportAiCreditRefusal(err: unknown, call: RefusedAiCall): void {
  if (call.byok || !isOutOfProviderCredit(err)) return;
  void raise(call).catch((alertErr) => {
    logger.error("[ai-credit] the out-of-credit alert could not be raised", alertErr instanceof Error ? alertErr : undefined, {
      metadata: { provider: call.provider },
    });
  });
}

async function raise({ provider, speech }: RefusedAiCall): Promise<void> {
  const { raiseAlert } = await import("./alertSpine");
  await raiseAlert({
    severity: "critical",
    source: AI_CREDIT_ALERT_SOURCE,
    // One condition per account: the alert layer pages at most hourly for it.
    dedupeKey: provider,
    title: speech
      ? "The speech-to-text account is out of credit, so voice input is stopping"
      : "The AI account is out of credit, so Pax is stopping",
    detail:
      `${provider} refused an AI call on ${appOrigin()} because the account does not have enough credit left. ` +
      (speech
        ? "Voice input and call transcripts stop for every customer until credit is added at the provider. "
        : "Pax and the other AI features stop for every customer until credit is added at the provider. ") +
      "Turning on auto top-up there prevents a repeat.",
    citedReason: "Customers are told we have been notified when the AI account runs out, so somebody must be.",
    metadata: { provider },
  });
}
