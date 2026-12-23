/**
 * The shared monthly AI allowance — enforcement for EVERY customer-triggered
 * AI feature (founder decision 2026-10-08,
 * docs/company/founder-decisions-2026-10-08.md).
 *
 * Each plan includes one monthly allowance of platform AI cost, in cents
 * (TIER_LIMITS[*].aiAllowanceCents = turn threshold × 1.5¢). Chat, document
 * intelligence, due diligence, negotiation, valuation, agent skills — every
 * call the org triggers — draws from it. Past it, the org runs on its OWN AI
 * key, exactly as chat does: never a hard wall with no way forward, never
 * silent metered overage.
 *
 *   under the allowance            → platform key (returns null)
 *   past it, org has an AI key     → the org's key serves the call (returns
 *                                    the BYOK routing; recorded at $0)
 *   past it, no key                → AiAllowanceExhaustedError — a recoverable
 *                                    429 byok_required pointing at
 *                                    /settings/byok (Errors.internal maps it)
 *
 * WHAT COUNTS (and the rule for work the org did not trigger): spend recorded
 * with origin = 'customer', plus background work the org pays for in credits
 * past its allowance, recorded as 'background_metered' (founder decision
 * 2026-10-17; aiAllowanceRule.ALLOWANCE_COUNTED_ORIGINS). Background work that serves the org but that it
 * did not trigger (origin = 'background') is NOT counted and is never gated
 * here — it cannot quietly drain the allowance and wall the customer off; it is
 * bounded by the per-org tier ceilings (aiCostCeiling.ts) and shows on the
 * founder's cost-to-serve view instead. Platform-internal and founder AI has no
 * org and is never anyone's allowance.
 *
 * The decision is checkAiTurnGate()'s — the SAME function the chat route gate
 * uses — so chat and every other feature agree on one number.
 *
 * Read errors fail OPEN (a metering hiccup must not break a customer's call);
 * the per-org cost ceiling still bounds spend in that window.
 */
import { logger } from "../utils/logger";
import { clock } from "../utils/clock";
import type { AiByokRouting } from "./byok/aiByok";
import { isAiAllowanceSpent } from "./aiAllowanceRule";
import { paxTurnMarkFor } from "./paxTurnContext";

/**
 * The refusal sentence past the allowance. It names only what really works:
 * credits only for a Pax turn (the one AI call a purchased-credit meter pays
 * for), the org's own key only where the plan allows one.
 */
export function allowanceExhaustedMessage(byokAvailable: boolean, creditsFund: boolean, onTrial = false): string {
  // A trial's AI is for the whole trial (founder ruling 20): next month does
  // not bring more, a plan does.
  const lead = onTrial
    ? "You've used the AI included in your trial. A paid plan comes with its own, from the day you choose one."
    : "You've used this month's included AI.";
  const tail = "— your data and drafts stay fully accessible.";
  if (creditsFund && byokAvailable) {
    return `${lead} Add credits, or connect your own Anthropic, OpenRouter, or OpenAI key in Settings → Your provider keys, to keep going ${tail}`;
  }
  if (creditsFund) return `${lead} Add credits to keep going ${tail}`;
  if (byokAvailable) {
    return `${lead} Add your own Anthropic, OpenRouter, or OpenAI key in Settings → Your provider keys to keep going ${tail}`;
  }
  return `${lead} Upgrade your plan to unlock bring-your-own-key ${tail}`;
}

export class AiAllowanceExhaustedError extends Error {
  readonly code = "AI_ALLOWANCE_BYOK_REQUIRED" as const;
  readonly reason = "byok_required" as const;
  readonly byokSettingsUrl = "/settings/byok";
  /** Set when this call was a Pax turn, which purchased credits can fund. */
  readonly addCreditsUrl: string | undefined;
  constructor(
    public readonly organizationId: number,
    public readonly spentCents: number,
    public readonly allowanceCents: number,
    public readonly byokAvailable: boolean,
    /** A Pax turn: purchased credits are a way forward too (decision 2026-10-17). */
    public readonly creditsFundThisCall: boolean = false,
    onTrial = false,
  ) {
    super(allowanceExhaustedMessage(byokAvailable, creditsFundThisCall, onTrial));
    this.addCreditsUrl = creditsFundThisCall ? "/settings#account" : undefined;
    this.name = "AiAllowanceExhaustedError";
  }
}

const GATE_TTL_MS = 30_000;
const MAX_CACHED_ORGS = 5_000;
const gateCache = new Map<number, { at: number; exhausted: boolean; spent: number; allowance: number; byokAvailable: boolean; onTrial: boolean }>();

/** Test seam. */
export function __resetAiAllowanceCacheForTests(): void {
  gateCache.clear();
}

async function readGate(orgId: number) {
  const hit = gateCache.get(orgId);
  if (hit && clock.nowMs() - hit.at <= GATE_TTL_MS) return hit;
  const { checkAiTurnGate } = await import("./usageLimits");
  const g = await checkAiTurnGate(orgId);
  const exhausted = isAiAllowanceSpent(g);
  const entry = {
    at: clock.nowMs(),
    exhausted,
    spent: g.current,
    allowance: g.threshold ?? 0,
    byokAvailable: g.byokAvailable,
    onTrial: g.onTrial === true,
  };
  // The trial's allowance is a hard ceiling: a half-minute-old answer would let
  // calls past it, so a trial is read every time.
  if (entry.onTrial) return entry;
  if (gateCache.size >= MAX_CACHED_ORGS) {
    const oldest = gateCache.keys().next().value;
    if (oldest !== undefined) gateCache.delete(oldest);
  }
  gateCache.set(orgId, entry);
  return entry;
}

/**
 * Enforce the allowance for one customer-triggered call by `orgId`.
 * Returns the org's BYOK routing when the call must run on their key, null
 * when the platform key serves it; throws AiAllowanceExhaustedError when the
 * allowance is spent and the org has no key.
 */
export async function enforceAiAllowance(orgId: number): Promise<AiByokRouting | null> {
  let gate: Awaited<ReturnType<typeof readGate>>;
  try {
    gate = await readGate(orgId);
  } catch (err) {
    logger.warn("[ai-allowance] allowance unreadable — allowing on the platform key", {
      metadata: { orgId, detail: err instanceof Error ? err.message : String(err) },
    });
    return null;
  }
  if (!gate.exhausted) return null;
  let byok: AiByokRouting | null = null;
  try {
    const { resolveAiByokClient } = await import("./byok/aiByok");
    byok = await resolveAiByokClient(orgId);
  } catch {
    byok = null;
  }
  if (byok) return byok;
  // Founder decision 2026-10-17: past the allowance, purchased credits fund a
  // Pax turn whose site has already passed its credit check on the org's own
  // balance (and will charge the turn). It runs on the platform key, still
  // bounded by the per-org and platform AI cost ceilings (aiCostCeiling).
  const turn = paxTurnMarkFor(orgId);
  if (turn?.creditFunded) return null;
  throw new AiAllowanceExhaustedError(orgId, gate.spent, gate.allowance, gate.byokAvailable, turn !== null, gate.onTrial);
}
