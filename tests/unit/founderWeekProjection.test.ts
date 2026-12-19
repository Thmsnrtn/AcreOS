/**
 * The founder's week — FOUNDER LOAD and OUTCOMES — projection
 * (shared/outcomes/founderWeek.ts). Pure: rows in, counts out.
 *
 * What is pinned:
 *   - a touch is a recorded item that REACHED the founder and was not absorbed
 *     by the machine (suppressed cards, machine-resolved cards, grant-released
 *     sends and founder-started letter replies are not load);
 *   - this week vs last week split on the row's own timestamp;
 *   - per-paying-customer division, with zero or unreadable paying customers
 *     reported as NOT MEASURED — never 0, never Infinity;
 *   - a failed source read is "not measured" and turns the total into a floor;
 *   - outcomes come from the canonical subscription vocabulary and real rows;
 *   - no organization id ever leaves the projection.
 */
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  founderWeekLines,
  projectFounderWeek,
  sendReleasedWithoutFounderTap,
  type FounderWeekFacts,
} from "../../shared/outcomes/founderWeek";
import { stripComments } from "../helpers/stripComments";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const ago = (days: number) => new Date(NOW - days * DAY);

function empty(over: Partial<FounderWeekFacts> = {}): FounderWeekFacts {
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

describe("founder load — what counts as a founder touch", () => {
  it("counts each source this week vs last week on the row's own timestamp", () => {
    const r = projectFounderWeek(
      empty({
        asks: [
          { askedAt: ago(1), askingAgentRole: "cmo" },
          { askedAt: ago(2), askingAgentRole: "cmo" },
          { askedAt: ago(9), askingAgentRole: "cfo" },
          { askedAt: ago(20), askingAgentRole: "cfo" }, // outside both weeks
        ],
        decisions: [
          { createdAt: ago(3), itemType: "critical_alert", status: "pending", resolvedBy: null, sourceTicketId: null },
          { createdAt: ago(10), itemType: "critical_alert", status: "approved", resolvedBy: "founder", sourceTicketId: null },
        ],
        sends: [{ createdAt: ago(4), handName: "send_email", approvedBy: "user_founder" }],
        supportEscalations: [{ ticketId: 1, createdAt: ago(5), category: "billing" }],
        appeals: [{ createdAt: ago(8) }],
      }),
    );
    expect(r.load.bySource.ask).toEqual({ thisWeek: 2, lastWeek: 1 });
    expect(r.load.bySource.decision).toEqual({ thisWeek: 1, lastWeek: 1 });
    expect(r.load.bySource.send).toEqual({ thisWeek: 1, lastWeek: 0 });
    expect(r.load.bySource.support).toEqual({ thisWeek: 1, lastWeek: 0 });
    expect(r.load.bySource.appeal).toEqual({ thisWeek: 0, lastWeek: 1 });
    expect(r.load.touches).toEqual({ thisWeek: 5, lastWeek: 3 });
    expect(r.load.unmeasuredSources).toEqual([]);
    expect(r.load.timeSpent).toBe("not_measured");
  });

  it("the week boundary: just inside 7 days is this week, exactly 7 days is last week, the future and nulls are nothing", () => {
    const r = projectFounderWeek(
      empty({
        asks: [
          { askedAt: new Date(NOW - 7 * DAY + 1), askingAgentRole: "a" },
          { askedAt: new Date(NOW - 7 * DAY), askingAgentRole: "a" },
          { askedAt: new Date(NOW + DAY), askingAgentRole: "a" },
          { askedAt: null, askingAgentRole: "a" },
        ],
      }),
    );
    expect(r.load.bySource.ask).toEqual({ thisWeek: 1, lastWeek: 1 });
  });

  it("suppressed cards, machine-resolved cards and founder-started letter replies are NOT load", () => {
    const r = projectFounderWeek(
      empty({
        decisions: [
          { createdAt: ago(1), itemType: "support_escalation", status: "suppressed", resolvedBy: null, sourceTicketId: null },
          { createdAt: ago(1), itemType: "dunning_recovery", status: "approved", resolvedBy: "autonomous_executor", sourceTicketId: null },
          { createdAt: ago(1), itemType: "churn_risk_intervention", status: "auto_resolved", resolvedBy: null, sourceTicketId: null },
          { createdAt: ago(1), itemType: "letter_reply_confirm", status: "pending", resolvedBy: null, sourceTicketId: null },
          { createdAt: ago(1), itemType: "critical_alert", status: "rejected", resolvedBy: "founder", sourceTicketId: null },
        ],
      }),
    );
    expect(r.load.bySource.decision).toEqual({ thisWeek: 1, lastWeek: 0 });
    expect(r.load.absorbedByMachine).toEqual({ thisWeek: 2, lastWeek: 0 });
  });

  it("the letter-reply item type the server ACTUALLY writes is excluded as founder-started (behaviour, not a list)", () => {
    const src = stripComments(
      fs.readFileSync(path.resolve(__dirname, "../../server/services/solene/letterReply.ts"), "utf8"),
    );
    const m = /LETTER_REPLY_ITEM_TYPE\s*=\s*"([^"]+)"/.exec(src);
    expect(m, "LETTER_REPLY_ITEM_TYPE literal not found").not.toBeNull();
    const r = projectFounderWeek(
      empty({
        decisions: [{ createdAt: ago(1), itemType: m![1], status: "pending", resolvedBy: null, sourceTicketId: null }],
      }),
    );
    expect(r.load.bySource.decision).toEqual({ thisWeek: 0, lastWeek: 0 });
  });

  it("a send released by a witness grant or the routine-support policy needs no founder tap", () => {
    expect(sendReleasedWithoutFounderTap("solene (delegated by founder-tom via witness-grant #3)")).toBe(true);
    expect(sendReleasedWithoutFounderTap("solene (routine-support policy, founder decision 2026-10-09)")).toBe(true);
    expect(sendReleasedWithoutFounderTap("user_2abc")).toBe(false);
    expect(sendReleasedWithoutFounderTap(null)).toBe(false);
    const r = projectFounderWeek(
      empty({
        sends: [
          { createdAt: ago(1), handName: "send_email", approvedBy: "solene (delegated by founder-tom via witness-grant #3)" },
          { createdAt: ago(1), handName: "send_email", approvedBy: null }, // still waiting on the founder
          { createdAt: ago(1), handName: "send_email", approvedBy: "user_2abc" }, // founder tapped
        ],
      }),
    );
    expect(r.load.bySource.send).toEqual({ thisWeek: 2, lastWeek: 0 });
  });

  it("a support ticket counted in the human queue is not counted again through its decision card", () => {
    const r = projectFounderWeek(
      empty({
        supportEscalations: [{ ticketId: 42, createdAt: ago(1), category: "billing" }],
        decisions: [
          { createdAt: ago(1), itemType: "support_escalation", status: "pending", resolvedBy: null, sourceTicketId: 42 },
          { createdAt: ago(1), itemType: "support_escalation", status: "pending", resolvedBy: null, sourceTicketId: 43 },
        ],
      }),
    );
    expect(r.load.touches.thisWeek).toBe(2);
    expect(r.load.bySource.decision).toEqual({ thisWeek: 1, lastWeek: 0 });
  });

  it("breaks the load down by cause, biggest this week first, capped at five", () => {
    const asks = [
      ...Array.from({ length: 4 }, () => ({ askedAt: ago(1), askingAgentRole: "cmo" })),
      ...Array.from({ length: 2 }, () => ({ askedAt: ago(1), askingAgentRole: "cfo" })),
      { askedAt: ago(9), askingAgentRole: "cfo" },
      ...["a", "b", "c", "d"].map((role) => ({ askedAt: ago(1), askingAgentRole: role })),
    ];
    const r = projectFounderWeek(
      empty({
        asks,
        decisions: Array.from({ length: 3 }, () => ({
          createdAt: ago(2),
          itemType: "critical_alert",
          status: "pending",
          resolvedBy: null,
          sourceTicketId: null,
        })),
      }),
    );
    expect(r.load.topCauses).toHaveLength(5);
    expect(r.load.topCauses[0]).toMatchObject({ cause: "ask:cmo", thisWeek: 4, lastWeek: 0, source: "ask" });
    expect(r.load.topCauses[1]).toMatchObject({ cause: "decision:critical_alert", thisWeek: 3 });
    expect(r.load.topCauses[2]).toMatchObject({ cause: "ask:cfo", thisWeek: 2, lastWeek: 1 });
    expect(r.load.causeCount).toBe(7);
    const lines = founderWeekLines(r);
    expect(lines.causes[0]).toBe("Questions from the cmo agent: 4 this week (last week 0)");
  });
});

describe("founder load per paying customer", () => {
  it("divides this week's touches by paying customers now (two decimals)", () => {
    const r = projectFounderWeek(
      empty({
        asks: Array.from({ length: 5 }, () => ({ askedAt: ago(1), askingAgentRole: "cmo" })),
        mrrNow: { cents: 300_00, payingOrgs: 3, basis: "list_price" },
      }),
    );
    expect(r.load.perPayingCustomer.thisWeek).toEqual({ value: 1.67, payingCustomers: 3, notMeasuredReason: null });
  });

  it("ZERO paying customers is NOT MEASURED — never 0, never Infinity", () => {
    const r = projectFounderWeek(
      empty({
        asks: [{ askedAt: ago(1), askingAgentRole: "cmo" }],
        mrrNow: { cents: 0, payingOrgs: 0, basis: "list_price" },
      }),
    );
    const t = r.load.perPayingCustomer.thisWeek;
    expect(t.value).toBeNull();
    expect(t.payingCustomers).toBe(0);
    expect(t.notMeasuredReason).toMatch(/no paying customers/);
    expect(founderWeekLines(r).load.join(" ")).toMatch(/Per paying customer: not measured \(no paying customers to divide by\)/);
  });

  it("an unreadable paying count is NOT MEASURED, with the reason", () => {
    const r = projectFounderWeek(empty({ mrrNow: null }));
    expect(r.load.perPayingCustomer.thisWeek.value).toBeNull();
    expect(r.load.perPayingCustomer.thisWeek.payingCustomers).toBeNull();
    expect(r.outcomes.mrr.nowCents).toBeNull();
    expect(r.outcomes.mrr.payingCustomersNow).toBeNull();
  });

  it("last week divides by the paying count of the snapshot about a week ago; no snapshot → not measured", () => {
    const withSnap = projectFounderWeek(
      empty({
        asks: Array.from({ length: 4 }, () => ({ askedAt: ago(9), askingAgentRole: "cmo" })),
        mrrNow: { cents: 500_00, payingOrgs: 5, basis: "list_price" },
        mrrSnapshots: [{ capturedAt: ago(7), mrrCents: 400_00, payingOrgs: 2 }],
      }),
    );
    expect(withSnap.load.perPayingCustomer.lastWeek).toEqual({ value: 2, payingCustomers: 2, notMeasuredReason: null });
    const noSnap = projectFounderWeek(empty({ asks: [{ askedAt: ago(9), askingAgentRole: "cmo" }] }));
    expect(noSnap.load.perPayingCustomer.lastWeek.value).toBeNull();
    expect(noSnap.load.perPayingCustomer.lastWeek.notMeasuredReason).toMatch(/snapshot/);
  });
});

describe("a failed read is not measured, never zero", () => {
  it("each source independently: null in → null out, named, and the total becomes a floor", () => {
    const sources = Object.keys(projectFounderWeek(empty()).load.bySource) as Array<keyof ReturnType<typeof projectFounderWeek>["load"]["bySource"]>;
    expect(sources.length, "vacuity: the projection reports no sources").toBe(5);
    for (const s of sources) {
      const key = { ask: "asks", decision: "decisions", send: "sends", support: "supportEscalations", appeal: "appeals" }[s] as keyof FounderWeekFacts;
      const r = projectFounderWeek(empty({ asks: [{ askedAt: ago(1), askingAgentRole: "cmo" }], [key]: null } as Partial<FounderWeekFacts>));
      expect(r.load.bySource[s], s).toBeNull();
      expect(r.load.unmeasuredSources, s).toEqual([s]);
      const text = founderWeekLines(r).load.join(" ");
      expect(text, s).toMatch(/needed you at least/);
      expect(text, s).toMatch(/Not measured:/);
    }
  });

  it("outcomes: every unreadable source says not measured", () => {
    const r = projectFounderWeek(
      empty({ subscriptionEvents: null, mrrNow: null, mrrSnapshots: null, dealsClosed: null, notePayments: null }),
    );
    expect(r.outcomes.newPayingCustomers).toBeNull();
    expect(r.outcomes.churnedCustomers).toBeNull();
    expect(r.outcomes.dealsClosed).toBeNull();
    expect(r.outcomes.notePaymentsReceived).toBeNull();
    expect(r.outcomes.mrr.thisWeek.deltaCents).toBeNull();
    const lines = founderWeekLines(r).outcomes;
    expect(lines).toHaveLength(5);
    for (const l of lines) expect(l).toMatch(/not measured/);
  });
});

describe("outcomes", () => {
  it("new paying = a change from free to paid; lost = cancel; trial exits and upgrades are neither", () => {
    const r = projectFounderWeek(
      empty({
        subscriptionEvents: [
          { createdAt: ago(1), eventType: "change", fromTier: "free", toTier: "pro" },
          { createdAt: ago(2), eventType: "change", fromTier: null, toTier: "starter" },
          { createdAt: ago(2), eventType: "change", fromTier: "starter", toTier: "pro" }, // upgrade, not new
          { createdAt: ago(3), eventType: "trial_end", fromTier: "pro", toTier: null }, // not churn
          { createdAt: ago(3), eventType: "cancel", fromTier: "pro", toTier: null },
          { createdAt: ago(10), eventType: "cancel", fromTier: "scale", toTier: null },
          { createdAt: ago(10), eventType: "change", fromTier: "free", toTier: "scale" },
        ],
      }),
    );
    expect(r.outcomes.newPayingCustomers).toEqual({ thisWeek: 2, lastWeek: 1 });
    expect(r.outcomes.churnedCustomers).toEqual({ thisWeek: 1, lastWeek: 1 });
  });

  it("MRR change is measured against the newest snapshot 6–13 days old, over the span it actually covers", () => {
    const r = projectFounderWeek(
      empty({
        mrrNow: { cents: 1_000_00, payingOrgs: 10, basis: "list_price" },
        mrrSnapshots: [
          { capturedAt: ago(3), mrrCents: 990_00, payingOrgs: 10 }, // too recent for a week baseline
          { capturedAt: ago(8), mrrCents: 800_00, payingOrgs: 8 },
          { capturedAt: ago(15), mrrCents: 700_00, payingOrgs: 7 },
        ],
      }),
    );
    expect(r.outcomes.mrr.thisWeek.deltaCents).toBe(200_00);
    expect(r.outcomes.mrr.thisWeek.fromIso).toBe(ago(8).toISOString());
    expect(r.outcomes.mrr.lastWeek.deltaCents).toBe(100_00);
    expect(r.outcomes.mrr.lastWeek.fromIso).toBe(ago(15).toISOString());
    expect(r.outcomes.mrr.basisLabel).toMatch(/billed, not collected/);
    const line = founderWeekLines(r).outcomes.find((l) => l.startsWith("MRR change"))!;
    expect(line).toContain("+$200 since 2026-12-10");
    expect(line).toContain("the week before, +$100");
  });

  it("no snapshot in range → MRR change not measured (never a zero change)", () => {
    const r = projectFounderWeek(
      empty({ mrrNow: { cents: 500_00, payingOrgs: 5, basis: "list_price" }, mrrSnapshots: [{ capturedAt: ago(2), mrrCents: 1, payingOrgs: 1 }] }),
    );
    expect(r.outcomes.mrr.thisWeek.deltaCents).toBeNull();
    expect(founderWeekLines(r).outcomes.join(" ")).toMatch(/MRR change: not measured/);
  });

  it("customer-side outcomes count rows and distinct customers per week, and never carry an org id out", () => {
    const r = projectFounderWeek(
      empty({
        dealsClosed: [
          { closedAt: ago(1), organizationId: 987101 },
          { closedAt: ago(2), organizationId: 987101 },
          { closedAt: ago(3), organizationId: 987202 },
          { closedAt: ago(9), organizationId: 987303 },
        ],
        notePayments: [
          { paidAt: ago(1), organizationId: 987404 },
          { paidAt: ago(12), organizationId: 987404 },
          { paidAt: ago(13), organizationId: 987505 },
        ],
      }),
    );
    expect(r.outcomes.dealsClosed).toEqual({ count: { thisWeek: 3, lastWeek: 1 }, customers: { thisWeek: 2, lastWeek: 1 } });
    expect(r.outcomes.notePaymentsReceived).toEqual({ count: { thisWeek: 1, lastWeek: 2 }, customers: { thisWeek: 1, lastWeek: 2 } });
    const json = JSON.stringify(r) + JSON.stringify(founderWeekLines(r));
    for (const id of ["987101", "987202", "987303", "987404", "987505"]) expect(json).not.toContain(id);
  });

  it("every outcome sentence is about a result — no activity line", () => {
    const lines = founderWeekLines(projectFounderWeek(empty())).outcomes;
    for (const l of lines) expect(l).not.toMatch(/\b(jobs?|tasks?|ran|dispatch|logged)\b/i);
  });
});
