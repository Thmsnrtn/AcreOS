/**
 * "Handled without you" on the Letter, read from a real PostgreSQL.
 *
 * The projection is pinned in supportHandledWithoutFounder.test.ts; this pins
 * the reads that feed it in gatherFounderWeekFacts (server/services/founder/
 * founderWeek.ts): resolved tickets, escalation cards (including a card raised
 * long before the window, found by the resolved ticket's id), the human-queue
 * tickets, and the customer-org filter. A mock cannot evaluate those WHERE
 * clauses or joins, so this seeds rows and calls the real computeFounderWeek.
 *
 * Every row sits in 2099 so nothing else in the database falls in the window.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("supportHandledCount.realdb.test.ts");

const tag = `handled-count-${randomUUID().slice(0, 8)}`;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date(Date.UTC(2099, 5, 15, 12, 0, 0));
const ago = (d: number) => new Date(NOW.getTime() - d * DAY);

describe.runIf(realDbAvailable)("support handled without the founder, from real rows", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
  const orgIds: number[] = [];
  const ticketIds: number[] = [];

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, supportTickets, decisionsInboxItems } = await import("@shared/schema");
    const [customer] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` } as never).returning();
    const [founder] = await db
      .insert(organizations)
      .values({ name: `${tag}-f`, slug: `${tag}-f`, ownerId: `${tag}-f-o`, isFounder: true } as never)
      .returning();
    orgIds.push(customer.id, founder.id);

    const ticket = async (
      orgId: number,
      t: { status: string; createdAt: Date; resolvedAt?: Date; resolvedBy?: string; resolutionType?: string },
    ) => {
      const [row] = await db
        .insert(supportTickets)
        .values({
          organizationId: orgId,
          userId: `${tag}-u`,
          subject: tag,
          description: tag,
          status: t.status,
          createdAt: t.createdAt,
          resolvedAt: t.resolvedAt ?? null,
          resolvedBy: t.resolvedBy ?? null,
          resolutionType: t.resolutionType ?? null,
        } as never)
        .returning({ id: supportTickets.id });
      ticketIds.push(row.id);
      return row.id;
    };
    const card = async (
      ticketId: number,
      createdAt: Date,
      status: string,
      resolvedBy: string | null = null,
      itemType = "support_escalation",
    ) => {
      await db.insert(decisionsInboxItems).values({
        itemType,
        sophieAnalysis: tag,
        recommendedAction: tag,
        recommendedActionLabel: tag,
        sourceTicketId: ticketId,
        organizationId: orgIds[0],
        status,
        resolvedBy,
        createdAt,
      } as never);
    };
    const pax = { status: "resolved", resolvedBy: "pax", resolutionType: "auto_fixed" };

    // A: Pax resolved it this week, no escalation anywhere → handled.
    await ticket(customer.id, { ...pax, createdAt: ago(2), resolvedAt: ago(1) });
    // B: Pax resolved it this week, but its card reached the founder 20 days ago → neither this week.
    const b = await ticket(customer.id, { ...pax, createdAt: ago(21), resolvedAt: ago(1) });
    await card(b, ago(20), "approved", "founder");
    // C: open ticket whose card is waiting on the founder → escalated.
    const c = await ticket(customer.id, { status: "open", createdAt: ago(2) });
    await card(c, ago(2), "pending");
    // D: the founder resolved it this week → escalated.
    await ticket(customer.id, { status: "resolved", resolvedBy: "founder", createdAt: ago(3), resolvedAt: ago(2) });
    // E: Pax resolved it a month ago → outside both weeks.
    await ticket(customer.id, { ...pax, createdAt: ago(31), resolvedAt: ago(30) });
    // F: the founder's own org → excluded.
    await ticket(founder.id, { ...pax, createdAt: ago(2), resolvedAt: ago(1) });
    // G: a suppressed card never reached the founder; Pax resolved it → handled.
    const g = await ticket(customer.id, { ...pax, createdAt: ago(3), resolvedAt: ago(2) });
    await card(g, ago(3), "suppressed");
    // H: went to the human queue this week → escalated.
    await ticket(customer.id, { status: "open", resolutionType: "escalated", createdAt: ago(1) });
    // I: Pax resolved it; the only card naming it is not a support escalation → handled.
    const i = await ticket(customer.id, { ...pax, createdAt: ago(2), resolvedAt: ago(1) });
    await card(i, ago(1), "pending", null, "critical_alert");
    // J: reopened — it still carries Pax's old resolution stamp but is open again → not handled.
    await ticket(customer.id, { ...pax, status: "open", createdAt: ago(4), resolvedAt: ago(3) });
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, supportTickets, decisionsInboxItems } = await import("@shared/schema");
    const { inArray } = await import("drizzle-orm");
    if (ticketIds.length) await db.delete(decisionsInboxItems).where(inArray(decisionsInboxItems.sourceTicketId, ticketIds));
    if (ticketIds.length) await db.delete(supportTickets).where(inArray(supportTickets.id, ticketIds));
    if (orgIds.length) await db.delete(organizations).where(inArray(organizations.id, orgIds));
  });

  it("counts handled and escalated tickets from the rows, and serves the Letter's sentence", async () => {
    const { computeFounderWeek } = await import("../../server/services/founder/founderWeek");
    const { supportHandledLines } = await import("../../shared/outcomes/founderWeek");
    const report = await computeFounderWeek(NOW);
    expect(report.load.supportHandled?.thisWeek).toEqual({ handledWithoutFounder: 3, escalatedToFounder: 3, handledPercent: 50 });
    expect(supportHandledLines(report)[0]).toBe(
      "Support tickets this week: Pax resolved 3 tickets without you and 3 tickets reached you (50% handled without you).",
    );
  });
});
