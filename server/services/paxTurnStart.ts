/**
 * The start of one Pax turn that counts as a message: the monthly message cap,
 * the message count, who pays, and the charge, in that order. Both chat routes
 * and the scheduled-prompt runner begin here, so a prompt that runs on its own
 * meets the same limits as one typed in the chat (until 2027-01-01 it met none).
 *
 * The caller settles what it is handed: `message.settle(…)` and
 * `settlePaxTurn(charge, …)`, on the way out and in its catch. Nothing is left
 * to settle when the turn is refused.
 *
 * Run it inside a Pax-turn scope (paxTurnContext.ts).
 */
import { checkUsageLimit, type AiTurnGateResult, type UsageLimitResult } from "./usageLimits";
import { countPaxMessage, type PaxMessage } from "./paxMessageCount";
import { paxTurnFunding, reservePaxTurn, type PaxTurnCharge, type PaxTurnReservation } from "./paxTurnFunding";

type CreditRefusal = Extract<PaxTurnReservation, { ok: false }>["refusal"];

type PaxTurnStart =
  | { ok: true; message: PaxMessage; charge: PaxTurnCharge }
  /** The plan's messages for this month are used up. */
  | { ok: false; usage: UsageLimitResult; refusal?: undefined }
  /** Nothing pays for the turn. */
  | { ok: false; refusal: CreditRefusal; usage?: undefined };

export async function startPaxTurn(
  organizationId: number,
  opts: {
    /** checkAiTurnGate's answer. Undefined when it could not be read. */
    gate?: AiTurnGateResult;
    /** E2E test traffic: not refused by the cap, and not counted against it. */
    exempt?: boolean;
  } = {},
): Promise<PaxTurnStart> {
  const usage = await checkUsageLimit(organizationId, "ai_requests");
  // Counted now, taken back if nothing is delivered (founder ruling 24).
  const counted = await countPaxMessage(organizationId, { usage, exempt: opts.exempt });
  if (!counted.ok) return { ok: false, usage: counted.usage };
  const { message } = counted;
  try {
    // Who pays (founder decision 2026-10-12): an included turn on a paid plan,
    // and a turn on the org's own key, never wait on purchased credits.
    const lane = await paxTurnFunding(organizationId, { gate: opts.gate, usage });
    // The credit lane's charge is taken HERE, atomically, before any AI call,
    // so turns sent together cannot all ride one balance. Past the allowance a
    // balance-paid turn runs on the platform key (founder decision 2026-10-17).
    const reservation = await reservePaxTurn(organizationId, lane, { description: "AI Chat Request x1", markTurn: true });
    if (reservation.ok) return { ok: true, message, charge: reservation.charge };
    await message.settle("no credits for the turn");
    return { ok: false, refusal: reservation.refusal };
  } catch (err) {
    await message.settle("error before the turn started");
    throw err;
  }
}
