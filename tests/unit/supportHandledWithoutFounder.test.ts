/**
 * "Handled without you" — support tickets Pax resolved with no escalation to
 * the founder, versus tickets that reached the founder, per week
 * (shared/outcomes/founderWeek.ts projectSupportHandled + supportHandledLines).
 *
 * It replaces customerSupportAutoResolver.getResolutionStats, which had no
 * production caller and returned `escalatedToFounder: 0` for every period. The
 * count now comes from ticket and decision-card rows and is served to the
 * Letter by computeFounderWeek() (GET /api/founder/letter/week).
 *
 * What is pinned:
 *   - handled = resolved in the week, stamped by Pax's own settlement writer,
 *     with no escalation on record at ANY date (human queue, a decision card
 *     that reached the founder, or a founder resolution);
 *   - escalated = distinct tickets that reached the founder in the week;
 *   - a suppressed card or a card the machine absorbed never reached the
 *     founder, so it is not an escalation;
 *   - a week with no tickets is "no data yet" — never 0%, never 100%;
 *   - an unreadable source is "not measured" — never zeros.
 */
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  projectFounderWeek,
  supportHandledLines,
  type FounderWeekFacts,
} from "../../shared/outcomes/founderWeek";
import { stripComments } from "../helpers/stripComments";

/**
 * The stamp Pax's settlement writer ACTUALLY puts on a ticket it resolves,
 * read from the writer (comments stripped) so the fixtures below cannot drift
 * from production.
 */
function settlementStamp(): string {
  const src = stripComments(
    fs.readFileSync(path.resolve(__dirname, "../../server/services/support/ticketResolutionSettlement.ts"), "utf8"),
  );
  const m = /status:\s*"resolved"[\s\S]{0,400}?resolvedBy:\s*"([^"]+)"/.exec(src);
  if (!m) throw new Error('resolvedBy literal next to status: "resolved" not found in the settlement writer');
  return m[1];
}
const PAX_TICKET_RESOLVER = settlementStamp();

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const ago = (days: number) => new Date(NOW - days * DAY);

function facts(over: Partial<FounderWeekFacts> = {}): FounderWeekFacts {
  return {
    nowMs: NOW,
    asks: [],
    decisions: [],
    sends: [],
    supportEscalations: [],
    appeals: [],
    supportResolved: [],
    supportEscalationCards: [],
    subscriptionEvents: [],
    mrrNow: { cents: 0, payingOrgs: 0, basis: "list_price" },
    mrrSnapshots: [],
    dealsClosed: [],
    notePayments: [],
    ...over,
  };
}

const pax = (ticketId: number, daysAgo: number, resolutionType: string | null = "auto_fixed") => ({
  ticketId,
  resolvedAt: ago(daysAgo),
  resolutionType,
  resolvedBy: PAX_TICKET_RESOLVER,
});
const card = (sourceTicketId: number, daysAgo: number, status = "pending", resolvedBy: string | null = null) => ({
  sourceTicketId,
  createdAt: ago(daysAgo),
  status,
  resolvedBy,
});

describe("handled without the founder vs escalated to the founder", () => {
  it("counts each kind of escalation and the Pax resolutions that had none", () => {
    const r = projectFounderWeek(
      facts({
        supportResolved: [
          pax(1, 1),
          pax(2, 2),
          pax(3, 3),
          { ticketId: 4, resolvedAt: ago(1), resolutionType: null, resolvedBy: "founder" },
        ],
        supportEscalations: [{ ticketId: 5, createdAt: ago(2), category: "technical" }],
        supportEscalationCards: [card(6, 1)],
      }),
    );
    expect(r.load.supportHandled).toEqual({
      thisWeek: { handledWithoutFounder: 3, escalatedToFounder: 3, handledPercent: 50 },
      lastWeek: { handledWithoutFounder: 0, escalatedToFounder: 0, handledPercent: null },
    });
  });

  it("a ticket whose card reached the founder at ANY date is not handled without them", () => {
    const r = projectFounderWeek(
      facts({
        supportResolved: [pax(1, 1), pax(2, 1)],
        // Card raised three weeks ago, outside both weeks: still an escalation on record.
        supportEscalationCards: [card(2, 21, "approved", "founder")],
      }),
    );
    expect(r.load.supportHandled!.thisWeek).toEqual({ handledWithoutFounder: 1, escalatedToFounder: 0, handledPercent: 100 });
  });

  it("a suppressed card or a card the machine absorbed never reached the founder", () => {
    const r = projectFounderWeek(
      facts({
        supportResolved: [pax(1, 1), pax(2, 1), pax(3, 1)],
        supportEscalationCards: [
          card(1, 2, "suppressed"),
          card(2, 2, "auto_resolved"),
          card(3, 2, "approved", "autonomous_executor"),
        ],
      }),
    );
    expect(r.load.supportHandled!.thisWeek).toEqual({ handledWithoutFounder: 3, escalatedToFounder: 0, handledPercent: 100 });
  });

  it("only Pax's settlement stamp counts as handled: a person, the customer or a witnessed-send hand does not", () => {
    const r = projectFounderWeek(
      facts({
        supportResolved: [
          pax(1, 1),
          { ticketId: 2, resolvedAt: ago(1), resolutionType: "human", resolvedBy: "user_abc" },
          { ticketId: 3, resolvedAt: ago(1), resolutionType: "manual", resolvedBy: "solene-support" },
          { ticketId: 4, resolvedAt: ago(1), resolutionType: null, resolvedBy: null },
        ],
      }),
    );
    expect(r.load.supportHandled!.thisWeek.handledWithoutFounder).toBe(1);
    expect(r.load.supportHandled!.thisWeek.escalatedToFounder).toBe(0);
  });

  it("the stamp the settlement writer puts on a resolved ticket counts as handled", () => {
    expect(PAX_TICKET_RESOLVER.length).toBeGreaterThan(0);
    const r = projectFounderWeek(facts({ supportResolved: [pax(1, 1)] }));
    expect(r.load.supportHandled!.thisWeek.handledWithoutFounder).toBe(1);
  });

  it("a ticket that went through the human queue is not handled without the founder, whoever closed it", () => {
    const r = projectFounderWeek(facts({ supportResolved: [pax(1, 1, "escalated_resolved"), pax(2, 1, "escalated")] }));
    expect(r.load.supportHandled!.thisWeek.handledWithoutFounder).toBe(0);
  });

  it("splits weeks on the row's own timestamp and counts a ticket once per week", () => {
    const r = projectFounderWeek(
      facts({
        supportResolved: [pax(1, 1), pax(2, 8), pax(3, 20)],
        supportEscalationCards: [card(9, 1), card(9, 2), card(10, 9)],
      }),
    );
    expect(r.load.supportHandled).toEqual({
      thisWeek: { handledWithoutFounder: 1, escalatedToFounder: 1, handledPercent: 50 },
      lastWeek: { handledWithoutFounder: 1, escalatedToFounder: 1, handledPercent: 50 },
    });
  });
});

describe("what the Letter says", () => {
  it("a week with no tickets is \"no data yet\", never 0%", () => {
    const r = projectFounderWeek(facts());
    expect(r.load.supportHandled!.thisWeek.handledPercent).toBeNull();
    const lines = supportHandledLines(r);
    expect(lines).toEqual(["Support tickets this week: no data yet.", "Support tickets last week: no data yet."]);
    expect(lines.join(" ")).not.toMatch(/\d+%/);
  });

  it("states the counts and the share handled without the founder", () => {
    const r = projectFounderWeek(
      facts({ supportResolved: [pax(1, 1), pax(2, 1), pax(3, 1)], supportEscalationCards: [card(4, 1)] }),
    );
    expect(supportHandledLines(r)[0]).toBe(
      "Support tickets this week: Pax resolved 3 tickets without you and 1 ticket reached you (75% handled without you).",
    );
  });

  it("every escalation and no Pax resolution is 0% — a measured zero, not a missing one", () => {
    const r = projectFounderWeek(facts({ supportEscalationCards: [card(4, 1)] }));
    expect(supportHandledLines(r)[0]).toContain("(0% handled without you)");
  });

  it.each([
    ["supportResolved"],
    ["supportEscalationCards"],
    ["supportEscalations"],
  ] as const)("an unreadable %s is \"not measured\", never zeros", (source) => {
    const r = projectFounderWeek(facts({ [source]: null }));
    expect(r.load.supportHandled).toBeNull();
    const lines = supportHandledLines(r);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("not measured");
    expect(lines[0]).not.toMatch(/\d/);
  });
});
