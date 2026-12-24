/**
 * A member who sees only their own assigned leads is told about those leads
 * only (founder ruling 2026-12-22, issue #1043).
 *
 * Before: a workflow's Send Notification step wrote one row per active member,
 * so a VA who cannot open a colleague's lead read its name in the bell. Pax's
 * "waiting for your tap" went to everyone too, by bell, live toast and email.
 *
 * Real database, real engine, real dispatcher, real reads. `sendEmail` and the
 * socket are stand-ins. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("limitedMembersGetTheirOwnNotices.realdb.test.ts");

const H = vi.hoisted(() => ({
  sendEmail: vi.fn(async (_m: { to: string }) => ({ success: true, messageId: "m" })),
  toOrg: vi.fn(),
  toUser: vi.fn(),
}));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", async (importActual) => {
  const actual = await importActual<typeof import("../../server/services/emailService")>();
  return { ...actual, sendEmail: H.sendEmail, emailService: { ...actual.emailService, sendEmail: H.sendEmail } };
});
vi.mock("../../server/websocket", () => ({ wsServer: { broadcastToOrg: H.toOrg, sendToUser: H.toUser, broadcast: vi.fn() } }));

const tag = `ownnotice${randomUUID().slice(0, 8)}`;
const OWNER = `${tag}-owner`;
const ANA = `${tag}-ana`; // va: limited by role
const BEN = `${tag}-ben`; // va: limited by role
const LIFTED = `${tag}-lifted`; // va whose owner gave them the full pool
const NARROWED = `${tag}-narrowed`; // plain member whose owner limited them
const PEOPLE = [OWNER, ANA, BEN, LIFTED, NARROWED];
const FULL = [LIFTED, OWNER];

describe.runIf(realDbAvailable)("limited members get their own notices (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let users: typeof import("../../shared/models/auth").users;
  let storage: typeof import("../../server/storage").storage;
  let engine: typeof import("../../server/services/workflow-engine").workflowEngine;
  let orgId = 0;
  const memberId: Record<string, number> = {};
  const lead: Record<"ana" | "ben" | "nobody", number> = { ana: 0, ben: 0, nobody: 0 };

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ users } = await import("../../shared/models/auth"));
    ({ storage } = await import("../../server/storage"));
    ({ workflowEngine: engine } = await import("../../server/services/workflow-engine"));
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: OWNER }).returning();
    orgId = org.id;
    const emailOn = { overrides: { "pax.needs_you": { email: true } } };
    await db.insert(users).values(PEOPLE.map((id) => ({ id, email: `${id}@example.test`, notificationPrefs: emailOn })));
    const role: Record<string, [string, boolean | null]> = {
      [OWNER]: ["owner", null], [ANA]: ["va", null], [BEN]: ["va", null], [LIFTED]: ["va", false], [NARROWED]: ["member", true],
    };
    for (const userId of PEOPLE) {
      const [m] = await db
        .insert(s.teamMembers)
        .values({ organizationId: orgId, userId, email: `${userId}@example.test`, role: role[userId][0], viewOnlyAssignedLeads: role[userId][1] })
        .returning();
      memberId[userId] = m.id;
    }
    lead.ana = await newLead(memberId[ANA], { email: `seller-ana-${tag}@example.test`, phone: "+15125550141" });
    lead.ben = await newLead(memberId[BEN], { email: `seller-ben-${tag}@example.test`, phone: "+15125550142" });
    lead.nobody = await newLead(null);
  });

  afterAll(async () => {
    const mine = <T extends { organizationId: import("drizzle-orm").AnyColumn }>(t: T) => orm.eq(t.organizationId, orgId);
    await db.delete(s.workflowRuns).where(orm.inArray(s.workflowRuns.workflowId, db.select({ id: s.workflows.id }).from(s.workflows).where(mine(s.workflows))));
    for (const t of [
      s.workflows, s.notifications, s.activityLog, s.pendingActions, s.contractAssignments, s.payments, s.notes, s.acquiredNotes,
      s.parcelAlerts, s.rentalLeases, s.buyerProfiles, s.deals, s.properties, s.leads, s.teamMembers,
    ]) await db.delete(t).where(mine(t));
    await db.delete(s.organizations).where(orm.eq(s.organizations.id, orgId));
    await db.delete(users).where(orm.inArray(users.id, PEOPLE));
  });

  beforeEach(async () => {
    await db.delete(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
    H.sendEmail.mockClear();
    H.toOrg.mockClear();
    H.toUser.mockClear();
  });

  const newLead = async (assignedTo: number | null, over: Record<string, unknown> = {}) =>
    (await db.insert(s.leads).values({ organizationId: orgId, firstName: "Sel", lastName: "Ler", type: "seller", assignedTo, ...over }).returning())[0].id;
  const newProperty = async (over: Partial<typeof s.properties.$inferInsert> = {}) =>
    (await db.insert(s.properties).values({ organizationId: orgId, apn: `A-${randomUUID().slice(0, 8)}`, county: "Mohave", state: "AZ", sizeAcres: "1", ...over }).returning())[0].id;
  const newDeal = async (propertyId: number) => (await db.insert(s.deals).values({ organizationId: orgId, propertyId, type: "acquisition" }).returning())[0].id;
  const newBuyer = async (leadId: number | null) => (await db.insert(s.buyerProfiles).values({ organizationId: orgId, leadId }).returning())[0].id;
  const newNote = async (over: Partial<typeof s.notes.$inferInsert> = {}) =>
    (await db.insert(s.notes).values({
      organizationId: orgId, atrExemptionCode: "raw_land", originalPrincipal: "1000", currentBalance: "900", interestRate: "9", termMonths: 12, monthlyPayment: "90",
      startDate: new Date("2026-01-01"), firstPaymentDate: new Date("2026-02-01"), ...over,
    }).returning())[0].id;

  type Trigger = { entityType?: string; entityId?: number; data?: Record<string, unknown> };
  const run = async (t: Trigger, before: Array<Record<string, unknown>> = []) => {
    const workflow = await storage.createWorkflow({
      organizationId: orgId,
      name: tag,
      trigger: { event: "lead.updated" },
      actions: [...before, { id: "n", type: "send_notification", config: { message: "Something happened" } }] as never,
      isActive: true,
    });
    return engine.executeWorkflow(workflow, { event: "lead.updated", data: {}, ...t });
  };
  const told = async () =>
    [...new Set((await db.select({ u: s.notifications.userId }).from(s.notifications).where(orm.eq(s.notifications.organizationId, orgId))).map((r) => r.u))].sort();
  const toldAbout = async (t: Trigger) => {
    await run(t);
    return told();
  };

  it("about a lead: its own assignee and everyone with full access, nobody else", async () => {
    expect(await toldAbout({ entityType: "lead", entityId: lead.ana })).toEqual([ANA, ...FULL].sort());
    await db.delete(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
    expect(await toldAbout({ entityType: "lead", entityId: lead.nobody })).toEqual(FULL);
  });

  it("about nothing in particular: everyone", async () => {
    expect(await toldAbout({ data: { trigger: "scheduled_run" } })).toEqual([...PEOPLE].sort());
  });

  /** One row per way a record can lead back to Ana's lead. Ben and the narrowed member must be left out of each. */
  const LINKED: Array<[string, (leadId: number) => Promise<Trigger>]> = [
    ["a property bought from the lead", async (l) => ({ entityType: "property", entityId: await newProperty({ sellerId: l }) })],
    ["a property sold to the lead", async (l) => ({ entityType: "property", entityId: await newProperty({ buyerId: l }) })],
    ["a rehab, by its property", async (l) => ({ entityType: "rehab", entityId: await newProperty({ sellerId: l }) })],
    ["a tax certificate, by its property", async (l) => ({ entityType: "cert", entityId: await newProperty({ sellerId: l }) })],
    ["a deal, by its property", async (l) => ({ entityType: "deal", entityId: await newDeal(await newProperty({ sellerId: l })) })],
    ["an assignment, by its end buyer", async (l) => {
      const dealId = await newDeal(await newProperty());
      const [a] = await db.insert(s.contractAssignments).values({ organizationId: orgId, dealId, endBuyerProfileId: await newBuyer(l) }).returning();
      return { entityType: "deal", entityId: dealId, data: { assignmentId: a.id } };
    }],
    ["a buyer", async (l) => ({ entityType: "buyer", entityId: await newBuyer(l), data: { propertyId: await newProperty() } })],
    ["a buyer with no lead, by the property matched", async (l) => ({ entityType: "buyer", entityId: await newBuyer(null), data: { propertyId: await newProperty({ sellerId: l }) } })],
    ["a note, whose event id is the property's", async (l) => {
      const propertyId = await newProperty({ sellerId: lead.ben });
      return { entityType: "note", entityId: propertyId, data: { noteId: await newNote({ borrowerId: l, propertyId }) } };
    }],
    ["a note with no borrower, by its property", async (l) => ({ entityType: "note", entityId: await newNote({ propertyId: await newProperty({ buyerId: l }) }) })],
    ["a payment, by its own row", async (l) => {
      const [p] = await db.insert(s.payments).values({
        organizationId: orgId, noteId: await newNote({ borrowerId: l }), amount: "90", principalAmount: "80", interestAmount: "10",
        paymentDate: new Date("2026-02-01"), dueDate: new Date("2026-02-01"),
      }).returning();
      return { entityType: "payment", entityId: p.id };
    }],
    ["a missed payment on a note we bought", async (l) => {
      const [n] = await db.insert(s.acquiredNotes).values({
        organizationId: orgId, noteNumber: tag + randomUUID().slice(0, 6), payerName: "P", borrowerId: l, acquisitionDate: "2026-01-01", originationDate: "2025-01-01",
        maturityDate: "2030-01-01", acquisitionPriceCents: 1, originalPrincipalCents: 1, currentBalanceCents: 1, paymentAmountCents: 1,
        interestRateBps: 900, paymentDueDay: 1, termMonths: 60,
      }).returning();
      return { entityType: "payment", entityId: 0, data: { noteId: n.id } };
    }],
    ["rent, by the lease's property", async (l) => {
      const [lease] = await db.insert(s.rentalLeases).values({
        organizationId: orgId, propertyId: await newProperty({ sellerId: l }), monthlyRentCents: 100, startDate: "2026-01-01", state: "AZ",
      }).returning();
      return { entityType: "payment", entityId: 0, data: { leaseId: lease.id } };
    }],
    ["a watched parcel", async (l) => {
      const [a] = await db.insert(s.parcelAlerts).values({
        organizationId: orgId, alertType: "owner_changed", apn: "1", county: "Mohave", state: "AZ", field: "owner", dedupeKey: randomUUID(), leadId: l,
      }).returning();
      return { entityType: "parcel", entityId: a.id };
    }],
  ];
  it.each(LINKED)("%s follows that lead's rule", async (_what, make) => {
    expect(await toldAbout(await make(lead.ana))).toEqual([ANA, ...FULL].sort());
  });

  it("a record that leads to no lead goes to everyone", async () => {
    const propertyId = await newProperty();
    for (const t of [
      { entityType: "property", entityId: propertyId },
      { entityType: "deal", entityId: await newDeal(propertyId) },
      { entityType: "note", entityId: await newNote() },
      { entityType: "cert", entityId: 0 },
    ]) {
      await db.delete(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
      expect(await toldAbout(t), t.entityType).toEqual([...PEOPLE].sort());
    }
  });

  it("two leads, one of them someone else's: neither limited member is told", async () => {
    expect(await toldAbout({ entityType: "property", entityId: await newProperty({ sellerId: lead.ana, buyerId: lead.ben }) })).toEqual(FULL);
  });

  it("a deleted lead is in no limited member's list, so its old assignee is not told", async () => {
    const id = await newLead(memberId[ANA]);
    await db.update(s.leads).set({ deletedAt: new Date() }).where(orm.eq(s.leads.id, id));
    expect(await toldAbout({ entityType: "lead", entityId: id })).toEqual(FULL);
  });

  it("a lead reassigned in the middle of the run follows the new assignee", async () => {
    const id = await newLead(memberId[ANA]);
    const r = await run({ entityType: "lead", entityId: id }, [
      { id: "u", type: "update_record", config: { entityType: "lead", updates: { assignedTo: memberId[BEN] } } },
    ]);
    expect(r.executionLog?.map((l) => l.status)).toEqual(["completed", "completed"]);
    expect(await told()).toEqual([BEN, ...FULL].sort());
  });

  it("when the lead cannot be worked out, limited members are left out and nobody else is", async () => {
    for (const t of [
      { entityType: "property", entityId: 2_000_000_000 },
      { entityType: "lead", entityId: 0 },
      { entityType: "something_new", entityId: 1 },
    ]) {
      await db.delete(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
      expect(await toldAbout(t), t.entityType).toEqual(FULL);
    }
    await db.delete(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
    // The database itself failing on the lead read.
    const real = db.select.bind(db);
    const spy = vi.spyOn(db, "select").mockImplementation(((fields?: Record<string, unknown>) => {
      if (fields && Object.keys(fields).join() === "id,assignedTo") throw new Error("database down");
      return fields ? real(fields as never) : real();
    }) as never);
    try {
      expect(await toldAbout({ entityType: "lead", entityId: lead.ana })).toEqual(FULL);
    } finally {
      spy.mockRestore();
    }
  });

  it("when only limited members are left, the step says why nothing was posted", async () => {
    await db.update(s.teamMembers).set({ isActive: false }).where(orm.inArray(s.teamMembers.userId, FULL));
    try {
      const r = await run({ entityType: "lead", entityId: lead.nobody });
      expect(await told()).toEqual([]);
      expect(r.executionLog?.[0]).toMatchObject({ status: "unavailable", result: { notificationSent: false } });
      expect(JSON.stringify(r.executionLog)).toMatch(/just their own assigned leads/);
    } finally {
      await db.update(s.teamMembers).set({ isActive: true }).where(orm.inArray(s.teamMembers.userId, FULL));
    }
  });

  describe("Pax's asks, on every channel", () => {
    const ask = async (args: Record<string, unknown>, sourceRef: Record<string, number> | null = null) => {
      const { proposePendingAction } = await import("../../server/services/approvalKernel");
      await proposePendingAction({ organizationId: orgId, toolName: `t_${randomUUID().slice(0, 6)}`, args, sourceRef });
      // 2026-12-21: sendToUser takes the organization first.
      const toasts = H.toUser.mock.calls.filter((c) => c[0] === orgId && c[2] === "notification").map((c) => String(c[1]));
      return {
        bell: await told(),
        email: H.sendEmail.mock.calls.map((c) => c[0].to.replace("@example.test", "")).sort(),
        toast: H.toOrg.mock.calls.some((c) => c[1] === "notification") ? "everyone" : [...new Set(toasts)].sort(),
      };
    };
    const ANA_AND_FULL = [ANA, ...FULL].sort();

    it.each<[string, () => Promise<[Record<string, unknown>, Record<string, number> | null]>]>([
      ["naming the lead", async () => [{ lead_id: lead.ana, message: "hi" }, { leadId: lead.ana }]],
      ["on a task about the lead", async () => [{ entityType: "Lead", entityId: lead.ana, title: "Call" }, null]],
      ["on the lead's property", async () => [{ property_id: await newProperty({ sellerId: lead.ana }) }, null]],
      ["on the lead's note, named only by where it came from", async () => [{ reminderId: 1 }, { noteId: await newNote({ borrowerId: lead.ana }) }]],
      ["to the lead's bare email", async () => [{ to: `Sel Ler <SELLER-ana-${tag}@example.test>`, body: "hi" }, null]],
      ["to the lead's bare phone", async () => [{ phone_number: "(512) 555-0141", message: "hi" }, null]],
    ])("an ask %s reaches its assignee and the full members only", async (_what, make) => {
      expect(await ask(...(await make()))).toEqual({ bell: ANA_AND_FULL, email: ANA_AND_FULL, toast: ANA_AND_FULL });
    });

    it("an ask about no lead still reaches everyone", async () => {
      const all = [...PEOPLE].sort();
      expect(await ask({ message: "Post this", channel: "#general", to: `nobody-${tag}@example.test` })).toEqual({ bell: all, email: all, toast: "everyone" });
    });

    it("with the member list unreadable, a toast about a record goes to nobody", async () => {
      const spy = vi.spyOn(storage, "getTeamMembers").mockRejectedValue(new Error("database down"));
      try {
        expect(await ask({ lead_id: lead.ana, n: 2 })).toEqual({ bell: [], email: [], toast: [] });
      } finally {
        spy.mockRestore();
      }
    });
  });
});
