/**
 * The platform data budget — the cap on PAID data lookups AcreOS makes on its
 * OWN vendor keys with no organization paying (today: the nightly county
 * market job's vendor lane).
 *
 * Spend is a founder hard-stop, so the cap is the founder's, set as
 * PLATFORM_DATA_MONTHLY_BUDGET_CENTS. Unset, malformed or 0 means OFF: no
 * platform-funded paid lookup runs. Nothing in code supplies a default above 0.
 *
 * The counter is a monthly envelope in agent_budget_envelopes (codename
 * "platform_data_purchases", the same table the financial authority gate keeps
 * its agent envelopes in, so it shows wherever those are read). A lookup
 * RESERVES its list price before the vendor is called; the reservation is one
 * conditional UPDATE, so two callers can never both fit under the cap. A
 * lookup that billed nothing releases its reservation.
 *
 * Organization lookups never come here: they run on the org's own key or are
 * paid from the org's credit pool (server/services/countyLandSales.ts).
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "../../db";
import { agentBudgetEnvelopes } from "@shared/schema";
import { logger } from "../../utils/logger";
import { clock } from "../../utils/clock";

const PLATFORM_DATA_BUDGET_ENV = "PLATFORM_DATA_MONTHLY_BUDGET_CENTS";
const PLATFORM_DATA_ENVELOPE = "platform_data_purchases";

/** The founder's monthly cap in cents. 0 (off) unless explicitly set. */
function platformDataBudgetCents(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env[PLATFORM_DATA_BUDGET_ENV] ?? "").trim();
  if (!/^\d+$/.test(raw)) return 0;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : 0;
}

function monthKey(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

export type PlatformSpendReservation =
  | { ok: true; cents: number; monthKey: string; spentCents: number; budgetCents: number }
  | { ok: false; reason: "budget_off" | "budget_exhausted"; monthKey: string; spentCents: number; budgetCents: number };

/**
 * Reserve `cents` of this month's platform data budget, or refuse. A refusal
 * is logged; the caller must not call the vendor.
 */
export async function reservePlatformDataSpend(cents: number, purpose: string): Promise<PlatformSpendReservation> {
  const budgetCents = platformDataBudgetCents();
  const key = monthKey(clock.now());
  if (!Number.isSafeInteger(cents) || cents <= 0) throw new Error(`platform data spend must be a positive whole number of cents, got ${cents}`);
  if (budgetCents === 0) {
    logger.warn("[platformDataBudget] refused: no platform data budget is set", {
      metadata: { purpose, cents, env: PLATFORM_DATA_BUDGET_ENV },
    });
    return { ok: false, reason: "budget_off", monthKey: key, spentCents: 0, budgetCents };
  }

  const envelope = and(eq(agentBudgetEnvelopes.agentCodename, PLATFORM_DATA_ENVELOPE), eq(agentBudgetEnvelopes.monthKey, key));
  // Create this month's envelope once. agent_budget_envelopes has no unique
  // (codename, month) index, so the select-then-insert runs under a
  // transaction-scoped advisory lock: concurrent first-of-month reservations
  // queue here and only the first one inserts.
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${`${PLATFORM_DATA_ENVELOPE}:${key}`}))`);
    const [existing] = await tx.select({ id: agentBudgetEnvelopes.id }).from(agentBudgetEnvelopes).where(envelope).limit(1);
    if (!existing) {
      await tx.insert(agentBudgetEnvelopes).values({
        agentCodename: PLATFORM_DATA_ENVELOPE,
        monthKey: key,
        budgetCents,
        spentCents: 0,
        category: "data",
        autoApproveUnderCents: 0,
      });
    }
  });

  // One statement: the cap check and the increment cannot interleave. The
  // envelope's budget follows the current cap, so a lowered cap binds now.
  const [row] = await db
    .update(agentBudgetEnvelopes)
    .set({
      spentCents: sql`${agentBudgetEnvelopes.spentCents} + ${cents}`,
      budgetCents,
      updatedAt: clock.now(),
    })
    .where(and(envelope, sql`${agentBudgetEnvelopes.spentCents} + ${cents} <= ${budgetCents}`))
    .returning({ spentCents: agentBudgetEnvelopes.spentCents });

  if (!row) {
    const [cur] = await db.select({ spentCents: agentBudgetEnvelopes.spentCents }).from(agentBudgetEnvelopes).where(envelope).limit(1);
    logger.warn("[platformDataBudget] refused: monthly platform data budget exhausted", {
      metadata: { purpose, cents, spentCents: cur?.spentCents ?? null, budgetCents, monthKey: key },
    });
    return { ok: false, reason: "budget_exhausted", monthKey: key, spentCents: cur?.spentCents ?? 0, budgetCents };
  }
  return { ok: true, cents, monthKey: key, spentCents: row.spentCents, budgetCents };
}

/** Give back a reservation whose lookup billed nothing (no data, cache hit, error). */
export async function releasePlatformDataSpend(r: { cents: number; monthKey: string }): Promise<void> {
  await db
    .update(agentBudgetEnvelopes)
    .set({ spentCents: sql`GREATEST(0, ${agentBudgetEnvelopes.spentCents} - ${r.cents})`, updatedAt: clock.now() })
    .where(and(eq(agentBudgetEnvelopes.agentCodename, PLATFORM_DATA_ENVELOPE), eq(agentBudgetEnvelopes.monthKey, r.monthKey)));
}
