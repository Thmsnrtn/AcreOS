/**
 * Owner opt-out: STOP is honoured as given, ERASURE needs proof
 * (authorization audit AUTH-4, #1099).
 *
 * The public opt-out form takes an email, a phone and a mailing address, and
 * verifies ONE of them: the emailed link proves the email, the mailed code
 * proves the address. A stranger could confirm their own inbox beside a
 * victim's phone, and the founder's "Erase records" tap then deleted the
 * victim's lead in a customer's org on that stranger's say-so.
 *
 * Against a real database, end to end through submit → verify → the
 * founder's view → the founder's decision:
 *   - every identifier submitted is still suppressed, and every matched lead
 *     is still do-not-contact (a stop request is honoured as given);
 *   - the org is told which records matched only on an unproven detail;
 *   - the founder's view counts proven vs unproven per org;
 *   - an approved erasure deletes only the records carrying the proven
 *     identifier, keeps the rest suppressed, and refuses outright when none
 *     carries it;
 *   - the mailed-code path proves the ADDRESS, not the email or phone.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("ownerOptOutErasesOnlyWhatWasProven.realdb.test.ts");
// The mail-code path holds the mailing address encrypted until the code is mailed.
vi.stubEnv("FIELD_ENCRYPTION_KEY", "a1".repeat(32));

const sent: Array<{ to: string; html: string }> = [];
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/emailService", () => ({
  emailService: {
    sendEmail: vi.fn(async (a: { to: string; html: string }) => {
      sent.push({ to: a.to, html: a.html });
      return { success: true };
    }),
  },
}));

const tag = `oop-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const digits = () => String(Math.floor(1_000_000 + Math.random() * 8_999_999));
const EMAIL = `${tag}@owner.example`;
const VICTIM_PHONE = `555${digits()}`;
const MAIL_PHONE = `555${digits()}`;
const MAIL_EMAIL = `${tag}-m@owner.example`;
const STREET = `${Math.floor(100 + Math.random() * 800)} ${tag} Road`;
const ZIP = "73301";

const ids = { a: 0, b: 0, c: 0, d: 0 };
const leadIds = { victimA: 0, ownerB: 0, provenC: 0, unprovenC: 0, addrD: 0, emailOnlyD: 0 };
const requestIds: number[] = [];

describe.runIf(realDbAvailable)("owner opt-out erases only what the requester proved (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations, leads } = await import("@shared/schema");
    for (const k of ["a", "b", "c", "d"] as const) {
      ids[k] = (await db.insert(organizations).values({ name: `${tag}-${k}`, slug: `${tag}-${k}`, ownerId: `${tag}-owner-${k}` } as any).returning())[0].id;
    }
    const lead = async (organizationId: number, v: Record<string, string | null>) =>
      (await db.insert(leads).values({ organizationId, firstName: "L", lastName: tag, ...v } as any).returning())[0].id;
    // Org A: a customer's lead carrying ONLY the phone the stranger typed.
    leadIds.victimA = await lead(ids.a, { phone: VICTIM_PHONE, email: null });
    // Org B: the requester's own record (the proven email).
    leadIds.ownerB = await lead(ids.b, { email: EMAIL, phone: null });
    // Org C: one of each.
    leadIds.provenC = await lead(ids.c, { email: EMAIL.toUpperCase(), phone: null });
    leadIds.unprovenC = await lead(ids.c, { phone: `(${VICTIM_PHONE.slice(0, 3)}) ${VICTIM_PHONE.slice(3, 6)}-${VICTIM_PHONE.slice(6)}`, email: null });
    // Org D (mail-code request): the address is proven; the email beside it is not.
    leadIds.addrD = await lead(ids.d, { address: STREET, zip: ZIP, email: null, phone: null });
    leadIds.emailOnlyD = await lead(ids.d, { email: MAIL_EMAIL, phone: MAIL_PHONE });
    // Skip-trace results are erased with a lead; one on each of org C's records.
    const { skipTraces } = await import("@shared/schema");
    for (const leadId of [leadIds.provenC, leadIds.unprovenC]) {
      await db.insert(skipTraces).values({ organizationId: ids.c, leadId, status: "completed" } as any);
    }
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { inArray } = await import("drizzle-orm");
    const { organizations, leads, notifications, ownerOptOutRequests, ownerSuppressions, skipTraces } = await import("@shared/schema");
    const orgs = Object.values(ids).filter(Boolean);
    if (requestIds.length) {
      await db.delete(ownerSuppressions).where(inArray(ownerSuppressions.requestId, requestIds)).catch(() => undefined);
      await db.delete(ownerOptOutRequests).where(inArray(ownerOptOutRequests.id, requestIds)).catch(() => undefined);
    }
    if (orgs.length) {
      await db.delete(notifications).where(inArray(notifications.organizationId, orgs)).catch(() => undefined);
      await db.delete(skipTraces).where(inArray(skipTraces.organizationId, orgs)).catch(() => undefined);
      await db.delete(leads).where(inArray(leads.organizationId, orgs)).catch(() => undefined);
      await db.delete(organizations).where(inArray(organizations.id, orgs)).catch(() => undefined);
    }
  });

  const reloadLead = async (id: number) => {
    const { db } = await import("../../server/db");
    const { leads } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    return (await db.select().from(leads).where(eq(leads.id, id)))[0];
  };
  const requestIdFor = async (ref: string) => {
    const { db } = await import("../../server/db");
    const { ownerOptOutRequests } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const id = (await db.select({ id: ownerOptOutRequests.id }).from(ownerOptOutRequests).where(eq(ownerOptOutRequests.publicRef, ref)))[0].id;
    requestIds.push(id);
    return id;
  };
  const orgNotice = async (organizationId: number) => {
    const { db } = await import("../../server/db");
    const { notifications } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    return (await db.select().from(notifications).where(eq(notifications.organizationId, organizationId)))[0];
  };
  /** The newest notice for an org (an org can be told about more than one request). */
  const latestOrgNotice = async (organizationId: number) => {
    const { db } = await import("../../server/db");
    const { notifications } = await import("@shared/schema");
    const { eq, desc } = await import("drizzle-orm");
    return (await db.select().from(notifications).where(eq(notifications.organizationId, organizationId)).orderBy(desc(notifications.id)).limit(1))[0];
  };

  it("email-verified request: stop honoured on every identifier; erasure only where the email matches", async () => {
    const svc = await import("../../server/services/trust/ownerOptOut");
    const sub = await svc.submitOwnerOptOut({ email: EMAIL, phone: VICTIM_PHONE, wantsDeletion: true, verification: "email" });
    expect(sub.ok, JSON.stringify(sub)).toBe(true);
    if (!sub.ok) return;
    const reqId = await requestIdFor(sub.ref);
    const mail = sent.find((s) => s.to === EMAIL);
    expect(mail, "the verification link was emailed to the address given").toBeTruthy();
    const token = decodeURIComponent(/token=([^"&<\s]+)/.exec(mail!.html)![1]);
    const ver = await svc.verifyOwnerOptOut(sub.ref, token);
    expect(ver.ok, JSON.stringify(ver)).toBe(true);

    // STOP honoured as given: both identifiers suppressed, every matched lead do-not-contact.
    const { db } = await import("../../server/db");
    const { ownerSuppressions } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const kinds = (await db.select().from(ownerSuppressions).where(eq(ownerSuppressions.requestId, reqId))).map((r) => r.kind).sort();
    expect(kinds).toEqual(["email", "phone"]);
    for (const id of [leadIds.victimA, leadIds.ownerB, leadIds.provenC, leadIds.unprovenC]) {
      expect((await reloadLead(id)).doNotContact, `lead ${id}`).toBe(true);
    }

    // The org whose record matched only on the unproven phone is told so.
    const noticeA = await orgNotice(ids.a);
    // Email was proven and a phone was typed beside it: the phone is the only
    // detail an unproven record can have matched, and the notice says exactly that.
    expect(noticeA.message).toMatch(/matched only on a phone number the requester did not prove is theirs \(they proved their email address\)/);
    expect(noticeA.message).not.toMatch(/matched only on[^.]*(email|mailing) address the requester/);
    expect(noticeA.message).toMatch(/will not be deleted on this request/);
    expect((noticeA.metadata as any).unprovenCount).toBe(1);
    const noticeB = await orgNotice(ids.b);
    expect((noticeB.metadata as any).unprovenCount).toBe(0);
    expect(noticeB.message).not.toMatch(/did not prove/);
    expect((await orgNotice(ids.c)).message).toMatch(/1 of them matched only on/);

    // The founder sees the split before the tap.
    const view = (await svc.listOwnerOptOutsForFounder()).find((r) => r.id === reqId)!;
    expect(view.provenKind).toBe("email");
    const byOrg = new Map(view.orgMatches.map((m) => [m.organizationId, m]));
    expect([byOrg.get(ids.a)!.provenCount, byOrg.get(ids.a)!.unprovenCount]).toEqual([0, 1]);
    expect([byOrg.get(ids.b)!.provenCount, byOrg.get(ids.b)!.unprovenCount]).toEqual([1, 0]);
    expect([byOrg.get(ids.c)!.provenCount, byOrg.get(ids.c)!.unprovenCount]).toEqual([1, 1]);

    // Org A: nothing proven → refused, the customer's record untouched.
    const a = await svc.decideOwnerDeletion(reqId, ids.a, true, null);
    expect(a.ok).toBe(false);
    const victim = await reloadLead(leadIds.victimA);
    expect(victim.deletedAt).toBeNull();
    expect(victim.phone).toBe(VICTIM_PHONE);
    expect(victim.doNotContact).toBe(true);

    // Org C: the proven record is erased; the phone-only record is kept, suppressed.
    const c = await svc.decideOwnerDeletion(reqId, ids.c, true, null);
    expect(c).toEqual({ ok: true, rowsErased: 1, keptUnproven: 1 });
    expect((await reloadLead(leadIds.provenC)).deletedAt).not.toBeNull();
    const keptC = await reloadLead(leadIds.unprovenC);
    expect(keptC.deletedAt).toBeNull();
    expect(keptC.doNotContact).toBe(true);
    const { skipTraces } = await import("@shared/schema");
    const traced = (await db.select({ leadId: skipTraces.leadId }).from(skipTraces).where(eq(skipTraces.organizationId, ids.c))).map((r) => r.leadId);
    expect(traced, "only the proven record's skip trace is deleted").toEqual([leadIds.unprovenC]);
    const afterC = (await svc.listOwnerOptOutsForFounder()).find((r) => r.id === reqId)!;
    expect(afterC.orgMatches.find((m) => m.organizationId === ids.c)!.deletion.keptUnproven).toBe(1);

    // Org B: the requester's own record goes.
    const b = await svc.decideOwnerDeletion(reqId, ids.b, true, null);
    expect(b).toEqual({ ok: true, rowsErased: 1, keptUnproven: 0 });
    expect((await reloadLead(leadIds.ownerB)).email).toBeNull();
  });

  it("mail-code request proves the ADDRESS, not the email or phone typed beside it", async () => {
    const svc = await import("../../server/services/trust/ownerOptOut");
    const sub = await svc.submitOwnerOptOut({
      email: MAIL_EMAIL,
      phone: MAIL_PHONE,
      addressLine1: STREET,
      zip: ZIP,
      city: "Austin",
      state: "TX",
      wantsDeletion: true,
      verification: "mail_code",
    });
    expect(sub.ok, JSON.stringify(sub)).toBe(true);
    if (!sub.ok) return;
    const reqId = await requestIdFor(sub.ref);
    const pending = (await svc.listOwnerOptOutsForFounder()).find((r) => r.id === reqId)!;
    expect(pending.provenKind).toBe("address");
    const ver = await svc.verifyOwnerOptOut(sub.ref, pending.mailCode!.code);
    expect(ver.ok, JSON.stringify(ver)).toBe(true);

    // Audit D1 (#1157): the address is the PROVEN detail here, so the unproven
    // record matched on the email or phone typed beside it. The notice must
    // name those, never the address.
    const noticeD = await latestOrgNotice(ids.d);
    expect(noticeD.message).toMatch(/matched only on an email address or a phone number the requester did not prove is theirs \(they proved their mailing address\)/);
    expect(noticeD.message).not.toMatch(/matched only on[^.(]*address the requester/);

    const view = (await svc.listOwnerOptOutsForFounder()).find((r) => r.id === reqId)!;
    const d = view.orgMatches.find((m) => m.organizationId === ids.d)!;
    expect([d.provenCount, d.unprovenCount]).toEqual([1, 1]);
    const res = await svc.decideOwnerDeletion(reqId, ids.d, true, null);
    expect(res).toEqual({ ok: true, rowsErased: 1, keptUnproven: 1 });
    expect((await reloadLead(leadIds.addrD)).deletedAt).not.toBeNull();
    const kept = await reloadLead(leadIds.emailOnlyD);
    expect(kept.deletedAt).toBeNull();
    expect(kept.email).toBe(MAIL_EMAIL);
    expect(kept.doNotContact).toBe(true);
  });

  it("declining still records no erasure and needs no proof", async () => {
    const svc = await import("../../server/services/trust/ownerOptOut");
    const reqId = requestIds[0];
    const declined = await svc.decideOwnerDeletion(reqId, ids.a, false, "stranger's phone");
    expect(declined).toEqual({ ok: true, rowsErased: 0, keptUnproven: 0 });
    expect((await reloadLead(leadIds.victimA)).deletedAt).toBeNull();
  });

  it("the decision and the founder's view read no contact details: proof is what was recorded at matching", async () => {
    // A match recorded before proof was tracked carries no provenLeadIds. The
    // lead below DOES carry the proven email today, so a decision that re-read
    // the lead's contact details would erase it. Recorded proof is the only
    // proof: nothing on such a match is erased.
    const svc = await import("../../server/services/trust/ownerOptOut");
    const { db } = await import("../../server/db");
    const { leads, ownerOptOutRequests } = await import("@shared/schema");
    const { eq } = await import("drizzle-orm");
    const legacyEmail = `${tag}-legacy@owner.example`;
    const legacyLead = (await db.insert(leads).values({ organizationId: ids.b, firstName: "L", lastName: tag, email: legacyEmail } as any).returning())[0].id;
    const sub = await svc.submitOwnerOptOut({ email: legacyEmail, wantsDeletion: true, verification: "email" });
    expect(sub.ok, JSON.stringify(sub)).toBe(true);
    if (!sub.ok) return;
    const reqId = await requestIdFor(sub.ref);
    const [stored] = await db.select().from(ownerOptOutRequests).where(eq(ownerOptOutRequests.id, reqId));
    expect(stored.orgMatches.map((m) => [m.organizationId, m.provenLeadIds])).toEqual([[ids.b, [legacyLead]]]);
    await db
      .update(ownerOptOutRequests)
      .set({ orgMatches: stored.orgMatches.map(({ provenLeadIds: _dropped, ...m }) => m) })
      .where(eq(ownerOptOutRequests.id, reqId));

    const mail = sent.find((s) => s.to === legacyEmail)!;
    const ver = await svc.verifyOwnerOptOut(sub.ref, decodeURIComponent(/token=([^"&<\s]+)/.exec(mail.html)![1]));
    expect(ver.ok, JSON.stringify(ver)).toBe(true);
    const view = (await svc.listOwnerOptOutsForFounder()).find((r) => r.id === reqId)!;
    const m = view.orgMatches.find((x) => x.organizationId === ids.b)!;
    expect([m.provenCount, m.unprovenCount]).toEqual([0, 1]);
    // With no recorded proof the org is not told the record "matched only on"
    // an unproven detail (it may well carry the proven email); it is told the
    // match cannot be confirmed and nothing will be deleted.
    const legacyNotice = await latestOrgNotice(ids.b);
    expect(legacyNotice.message).toMatch(/did not record which detail this record matched/);
    expect(legacyNotice.message).toMatch(/nothing will be deleted on this request/);
    expect(legacyNotice.message).not.toMatch(/matched only on/);
    const refused = await svc.decideOwnerDeletion(reqId, ids.b, true, null);
    expect(refused.ok).toBe(false);
    const kept = await reloadLead(legacyLead);
    expect(kept.deletedAt).toBeNull();
    expect(kept.doNotContact).toBe(true);
  });
});
