/**
 * What a rent receipt tells the tenant, from the ledger to the email (real
 * database, the real emitter, planner, template and send step). SYNTHETIC data.
 *
 * Charges are posted only through today, so a tenant who was paid up got
 * "Next payment due ." And the year-to-date figure had no end, so December's
 * rent typed in after January's counted January as last year's.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("rentReceiptFacts.realdb.test.ts");

const H = vi.hoisted(() => ({ emitted: vi.fn(), sendEmail: vi.fn() }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({ emailService: { sendEmail: H.sendEmail } }));
vi.mock("../../server/services/workflow-engine", async (original) => ({
  ...(await original<typeof import("../../server/services/workflow-engine")>()),
  emitRentalEvent: H.emitted,
}));

const tag = `rcpt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

describe.runIf(realDbAvailable)("rent receipt facts", () => {
  let orgId = 0;
  let propertyId = 0;

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, properties } = await import("@shared/schema");
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(Date.parse("2027-01-10T12:00:00Z") - Date.now());
    [{ id: orgId }] = await db.insert(organizations).values({ name: tag, slug: tag, ownerId: `${tag}-o` }).returning();
    [{ id: propertyId }] = await db
      .insert(properties)
      .values({ organizationId: orgId, apn: tag, county: "Travis", state: "TX", sizeAcres: "0.2", status: "owned", address: `1 ${tag} St` })
      .returning();
  }, 60_000);

  beforeEach(() => {
    H.emitted.mockReset();
    H.sendEmail.mockReset().mockResolvedValue({ success: true, messageId: "m", attempts: 1 });
  });

  afterAll(async () => {
    const { db, pool } = await import("../../server/db");
    const { eq } = await import("drizzle-orm");
    const s = await import("@shared/schema");
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
    if (orgId) {
      for (const table of [s.activityLog, s.rentPaymentAllocations, s.rentPayments, s.rentCharges, s.rentalLeases, s.properties]) {
        await db.delete(table).where(eq(table.organizationId, orgId));
      }
      await db.delete(s.organizations).where(eq(s.organizations.id, orgId));
    }
    await pool.end();
  });

  /** A lease billed from December 2026 through January 2027, as the nightly job leaves it. */
  async function lease(endDate: string | null = null): Promise<string> {
    const { db } = await import("../../server/db");
    const { rentalLeases } = await import("@shared/schema");
    const { generateScheduledCharges } = await import("../../server/services/rental/rentChargeGenerator");
    const [row] = await db
      .insert(rentalLeases)
      .values({
        organizationId: orgId,
        propertyId,
        status: "active",
        startDate: "2026-12-01",
        endDate,
        monthlyRentCents: 100_000,
        rentDueDayOfMonth: 5,
        state: "TX",
      })
      .returning();
    await generateScheduledCharges({ organizationId: orgId, leaseId: row.id, throughDate: "2027-01-10" });
    return row.id;
  }

  /** Record a payment and return what its receipt was given. */
  async function pay(leaseId: string, amountCents: number, receivedAt: string) {
    const { db } = await import("../../server/db");
    const { recordRentPayment } = await import("../../server/services/rental/paymentPosting");
    const { emitRentReceived } = await import("../../server/services/rentalEvents");
    const posted = await db.transaction((tx) =>
      recordRentPayment(tx, {
        organizationId: orgId,
        leaseId,
        amountCents,
        receivedAt,
        method: "check",
        referenceNumber: null,
        payorType: "tenant",
        payorTenantId: null,
        acceptedDespitePartial: true,
        notes: null,
      }),
    );
    H.emitted.mockClear();
    emitRentReceived({
      organizationId: orgId,
      leaseId,
      paymentId: posted.payment.id,
      propertyId,
      amountCents,
      receivedAt,
      rentChargeId: posted.payment.rentChargeId,
      rentPeriodMonth: null,
    });
    await vi.waitFor(() => expect(H.emitted).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    return H.emitted.mock.calls[0][3];
  }

  /** The email the shipped template sends for these facts, through the real send step. */
  async function email(templateId: string, facts: Record<string, unknown>) {
    const { workflowEngine, LAND_INVESTING_WORKFLOW_TEMPLATES } = await import("../../server/services/workflow-engine");
    const step = LAND_INVESTING_WORKFLOW_TEMPLATES.find((t) => t.id === templateId)!.actions.find((a) => a.type === "send_email")!;
    await workflowEngine.executeAction(step as Parameters<typeof workflowEngine.executeAction>[0], {
      organizationId: orgId,
      workflowId: 0,
      runId: 0,
      triggerData: { event: "rent.received", entityType: "property", entityId: propertyId, data: facts },
      variables: facts,
    } as unknown as Parameters<typeof workflowEngine.executeAction>[1]);
    return H.sendEmail.mock.calls[0][0] as { subject: string; text: string };
  }

  it("a paid-up tenant is told the next rent date from the lease", async () => {
    const id = await lease();
    await pay(id, 100_000, "2026-12-05");
    expect((await pay(id, 100_000, "2027-01-05")).nextDueDate).toBe("2027-02-05");
  });

  it("rent already paid ahead moves the date on; part of a month does not", async () => {
    const id = await lease();
    // December, January, all of February and half of March.
    expect((await pay(id, 350_000, "2026-12-05")).nextDueDate).toBe("2027-03-05");
  });

  it("names no date while an earlier month is still owed, or when the lease bills no further month", async () => {
    const behind = await lease();
    expect((await pay(behind, 40_000, "2027-01-08")).nextDueDate).toBeNull();
    const ending = await lease("2027-01-31");
    expect((await pay(ending, 200_000, "2027-01-08")).nextDueDate).toBeNull();
    // A last part-month is owed but AcreOS holds no amount for it.
    const partial = await lease("2027-02-10");
    expect((await pay(partial, 200_000, "2027-01-08")).nextDueDate).toBeNull();
  });

  it("the year to date is the payment's own year, both ends", async () => {
    const id = await lease();
    await pay(id, 60_000, "2026-12-31");
    expect((await pay(id, 100_001, "2027-01-01")).ytdPaid).toBe(1000.01);
    // December's balance, typed in after January's rent.
    expect((await pay(id, 40_000, "2026-12-30")).ytdPaid).toBe(1000);
  });

  it.each(["tpl_landlord_rent_received_receipt", "tpl_mobile_home_lot_rent_receipt"])("%s leaves the sentence out when there is no date", async (template) => {
    const facts = { tenantName: "Maria", tenantEmail: "maria@example.test", propertyAddress: "12 Oak St", rentAmount: 1400, rentPeriodLabel: "May 2026", ytdPaid: 7000, orgName: "Cedar" };
    const known = await email(template, { ...facts, nextDueDate: "2026-06-01" });
    expect(known.text).toContain("$7000. Next payment due 2026-06-01.\n\nThank you");
    H.sendEmail.mockClear();
    const unknown = await email(template, { ...facts, nextDueDate: null });
    expect(unknown.text).toContain("$7000.\n\nThank you");
    expect(unknown.text).not.toContain("Next payment");
    H.sendEmail.mockClear();
    // Money held for a later month belongs to no period yet.
    const credit = await email(template, { ...facts, rentPeriodLabel: null, nextDueDate: null });
    expect(credit.text).toMatch(/rent of \$1400(\.| at 12 Oak St\.)/);
    expect(credit.subject).toMatch(/12 Oak St$/);
  });

  it("the last payment on a loan is not told of a next one", async () => {
    const sent = await email("tpl_note_payment_received_receipt", {
      // 2026-12-31: a name with no value now fails the step, so the facts here
      // include the note's id, as the real event does.
      noteId: "n-1",
      borrowerName: "Bo", borrowerEmail: "bo@example.test", amount: 800, periodLabel: "May 2026", remainingPrincipal: 0, nextAmount: null, nextDueDate: null, orgName: "Cedar",
    });
    expect(sent.text).toContain("after this payment: $0.\n\nThank you");
    expect(sent.text).not.toContain("Next payment");
  });

  // 2026-12-31: this pinned the placeholder being mailed to the tenant as typed.
  // A fact the event never sent is still not hidden: the step fails and names it.
  it("a variable the event never sent is named, and the tenant gets no email", async () => {
    const facts = { tenantName: "Maria", tenantEmail: "maria@example.test", propertyAddress: "12 Oak St", rentAmount: 1400, rentPeriodLabel: "May 2026", ytdPaid: 7000, orgName: "Cedar" };
    await expect(email("tpl_landlord_rent_received_receipt", facts)).rejects.toThrow("{{nextDueDate}}");
    expect(H.sendEmail).not.toHaveBeenCalled();
  });
});
