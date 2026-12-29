/**
 * What it costs to run the platform: THE one total, read by the runway model
 * and by the warning that costs have passed subscription income.
 *
 *   AI        every call on our own provider keys, from ai_telemetry_events:
 *             the table the platform's daily AI ceiling adds up, where a call
 *             on a customer's own key is recorded as $0. Agent runs post only
 *             to solene_capital_events, so those are added. Founder chat posts
 *             to both, so its copy there is not counted again.
 *   vendors   what the plans' included credits paid out (data lookups, messages,
 *             skip traces), by the rule cost-to-serve uses, plus generated
 *             voice. Work a customer paid for with purchased credits is not a
 *             running cost: the customer covered it.
 *   card fees what the card processor kept from subscription charges.
 *   fixed     hosting and other monthly bills, as entered in the environment.
 *
 * Before 2026-12-28 the runway read only the ledger category 'opex_spent'.
 * Real AI bills and card fees are posted under their own categories, so
 * neither was in the total; purchased-credit work, which customers pay for, was.
 *
 * Bills that never pass through the app are not known here. `fixedIsAssumed`
 * says when nobody has entered the hosting bill.
 */
import { and, eq, gte, inArray, lt, ne, sql } from "drizzle-orm";
import { aiTelemetryEvents, financialLedger } from "@shared/schema";
import { soleneCapitalEvents } from "@shared/schema/solene-capital";
import { db } from "../../db";
import { unscopedForPlatformOps } from "../../utils/orgScopedDb";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const DAYS_PER_MONTH = 30;

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}

/**
 * What the plans' included credits paid out, from grouped ledger rows: not the
 * purchased-credit overflow lane (the customer paid), not the pool's own AI
 * estimate (the real AI bills are counted elsewhere), refunds taken off. One
 * rule for one organization's cost to serve and for the whole platform's costs.
 */
export function poolCostOfRows(
  rows: ReadonlyArray<{ category: string; feature: string | null; postedBy: string | null; totalCents: string | number | null }>,
): { usd: number; byFeature: Record<string, number> } {
  const byFeature: Record<string, number> = {};
  let cents = 0;
  for (const r of rows) {
    // Re-check in code: a grouped row from any other category is not pool cost.
    if (r.category !== "opex_spent") continue;
    if (r.feature === "ai_tokens") continue;
    if (typeof r.postedBy === "string" && r.postedBy.includes("purchased-overflow")) continue;
    if (typeof r.postedBy === "string" && r.postedBy.includes(":refund")) {
      cents -= Math.abs(Number(r.totalCents ?? 0));
      continue;
    }
    const c = Math.abs(Number(r.totalCents ?? 0));
    cents += c;
    const key = r.feature ?? "unknown";
    byFeature[key] = round6((byFeature[key] ?? 0) + c / 100);
  }
  return { usd: round6(Math.max(0, cents) / 100), byFeature };
}

/** The hosting bill used until the real one is entered as FLY_INFRA_MONTHLY_USD. */
const ASSUMED_HOSTING_USD = 24;

/** Each figure is US dollars per 30 days. */
export interface PlatformCosts {
  aiUsd: number;
  vendorUsd: number;
  cardFeesUsd: number;
  fixedUsd: number;
  /** True when the hosting bill is our assumption, not a figure somebody entered. */
  fixedIsAssumed: boolean;
  totalUsd: number;
}

/** A monthly bill from the environment; null when it is not entered, or not a usable amount. */
function enteredUsd(name: string): number | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

const REASON = "founder finance: what the whole platform cost, as totals across every organization";

/** What the platform cost over [start, end), as a 30-day figure. */
export async function platformCostsBetween(start: Date, end: Date): Promise<PlatformCosts> {
  const [[calls], [agents], ledger] = await Promise.all([
    unscopedForPlatformOps(REASON)
      .select({ cents: sql<number>`COALESCE(SUM(${aiTelemetryEvents.estimatedCostCents}), 0)`.mapWith(Number) })
      .from(aiTelemetryEvents)
      .where(and(gte(aiTelemetryEvents.createdAt, start), lt(aiTelemetryEvents.createdAt, end))),
    db
      .select({ usd: sql<number>`COALESCE(SUM(${soleneCapitalEvents.costUsd}), 0)`.mapWith(Number) })
      .from(soleneCapitalEvents)
      .where(and(
        gte(soleneCapitalEvents.occurredAt, start),
        lt(soleneCapitalEvents.occurredAt, end),
        ne(soleneCapitalEvents.eventType, "anthropic_api"),
      )),
    unscopedForPlatformOps(REASON)
      .select({
        category: financialLedger.category,
        feature: financialLedger.feature,
        postedBy: financialLedger.postedBy,
        totalCents: sql<number>`COALESCE(SUM(${financialLedger.amountCents}), 0)`.mapWith(Number),
      })
      .from(financialLedger)
      .where(and(
        eq(financialLedger.book, "platform"),
        inArray(financialLedger.category, ["opex_spent", "voice", "stripe_fee"]),
        gte(financialLedger.postedAt, start),
        lt(financialLedger.postedAt, end),
      ))
      .groupBy(financialLedger.category, financialLedger.feature, financialLedger.postedBy),
  ]);

  // Money out is stored negative.
  const spentOn = (category: string) =>
    ledger.filter((r) => r.category === category).reduce((sum, r) => sum - r.totalCents, 0) / 100;
  const perMonth = DAYS_PER_MONTH / Math.max(1, (end.getTime() - start.getTime()) / ONE_DAY_MS);

  const hosting = enteredUsd("FLY_INFRA_MONTHLY_USD");
  const aiUsd = ((calls?.cents ?? 0) / 100 + (agents?.usd ?? 0)) * perMonth;
  const vendorUsd = (poolCostOfRows(ledger).usd + spentOn("voice")) * perMonth;
  const cardFeesUsd = spentOn("stripe_fee") * perMonth;
  const fixedUsd = (hosting ?? ASSUMED_HOSTING_USD) + (enteredUsd("OTHER_INFRA_MONTHLY_USD") ?? 0);
  return {
    aiUsd,
    vendorUsd,
    cardFeesUsd,
    fixedUsd,
    fixedIsAssumed: hosting === null,
    totalUsd: aiUsd + vendorUsd + cardFeesUsd + fixedUsd,
  };
}
