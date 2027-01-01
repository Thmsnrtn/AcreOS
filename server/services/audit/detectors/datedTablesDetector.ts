/**
 * Warns before a dated table of rates runs out.
 *
 * Some figures here are true only up to a date: a state's transfer-tax brackets,
 * the years the sales-tax estimate's rates were checked for, the founder's own
 * tax rules. Past that date the estimates refuse, or say they used another
 * year's rules. Both are honest, and until now nobody was told it was coming:
 * the Washington and Rhode Island brackets ran out on 2026-12-31 unannounced.
 *
 * Runs in the daily domain audit, and the founder's morning email carries the
 * same titles. The finding opens LEAD_DAYS before the last day, stays open after
 * it, and ages out by itself once the table is renewed. It never changes a figure.
 */
import { clock } from "../../../utils/clock";
import { datedTables } from "../../datedTables";
import type { DomainDetector, FindingInput } from "../domainAudit";

/** Long enough to read next year's official page before the old figures stop. */
const LEAD_DAYS = 45;

export const datedTablesDetector: DomainDetector = {
  id: "dated_tables",
  domain: "compliance",
  async run(): Promise<FindingInput[]> {
    const now = clock.nowMs();
    return (await datedTables()).flatMap((t) => {
      const daysLeft = Math.ceil((Date.parse(`${t.lastDay}T23:59:59.999Z`) - now) / 86_400_000);
      if (daysLeft > LEAD_DAYS) return [];
      const over = daysLeft <= 0;
      return [{
        domain: "compliance" as const,
        detector: "dated_tables",
        severity: "warn" as const,
        title: over ? `${t.name} ran out on ${t.lastDay}` : `${t.name} run out on ${t.lastDay}`,
        detail: `${over ? "Now" : "After that"}, ${t.after}. Read the new figures from the official source (${t.source}) and update ${t.file}. Nothing is estimated on old rates as if they were new.`,
        citedReason: "A figure that stops being true on a known date is renewed before that date, never guessed after it.",
        // The date is part of the key: a renewed table opens a new finding next time, even if this one was acknowledged.
        dedupeKey: `${t.key}:${t.lastDay}`,
        metadata: { lastDay: t.lastDay, daysLeft },
      }];
    });
  },
};

/** The founder's morning line, or null when nothing is running out. */
export async function datedTablesParagraph(): Promise<string | null> {
  const found = await datedTablesDetector.run();
  return found.length === 0 ? null : `Rates to renew: ${found.map((f) => f.title).join("; ")}. Until they are, the app gives no figure for those dates, or says which year's rules it used.`;
}
