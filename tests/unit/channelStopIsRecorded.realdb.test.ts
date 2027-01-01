/**
 * A seller answers an email with "stop calling me" or "stop mailing me letters"
 * (founder decision 2026-12-28: record it for the channel they named). Before,
 * the reply was stored and the next letter, call or text still went out.
 *
 * Real database, the real webhook with its real signature check, and every real
 * path that addresses a letter to a lead. The printer is a stand-in.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import express, { type Express } from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
useRealDb("channelStopIsRecorded.realdb.test.ts");

const H = vi.hoisted(() => {
  process.env.INBOUND_EMAIL_WEBHOOK_SECRET = "inbound-test-secret";
  return { printed: [] as string[], orgId: 0 };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_q: unknown, _s: unknown, next: () => void) => next() }));
vi.mock("../../server/services/settlementRail/delivery", () => ({
  deliverRailLetterByMail: vi.fn(async () => { H.printed.push("offer letter"); return { providerId: "x" }; }),
}));
vi.mock("../../server/services/mail/router", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  MailRouter: class { async route() { H.printed.push("shipment"); throw new Error("a test must never print"); } },
}));
vi.mock("../../server/services/teamNotices", async (importActual) => ({ ...(await importActual<Record<string, unknown>>()), tellTeamSellerReplied: vi.fn(async () => undefined) }));
vi.mock("../../server/services/outreachStopLoss", () => ({ getOutreachStopLossStatus: async () => ({ paused: false }), notifyOutreachPausedOnce: vi.fn() }));

const tag = `chstop${randomUUID().slice(0, 8)}`;

describe.runIf(realDbAvailable)("a request to stop calls, texts or letters (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("@shared/schema");
  let orm: typeof import("drizzle-orm");
  let storage: typeof import("../../server/storage").storage;
  let app: Express;
  let orgId = 0;
  let otherOrgId = 0;

  const newLead = async (over: Partial<typeof s.leads.$inferInsert> = {}) =>
    (await db.insert(s.leads).values({
      organizationId: orgId, firstName: "Pat", lastName: "Seller", type: "seller", email: `pat-${tag}@example.test`, phone: "(512) 555-0171",
      address: "12 Oak St", city: "Llano", state: "TX", zip: "78643", tcpaConsent: true, consentSource: "website", ...over,
    }).returning())[0];
  const now = async (id: number) => (await db.select().from(s.leads).where(orm.eq(s.leads.id, id)))[0];
  const reply = async (leadId: number, textBody: string, messageId = `<${randomUUID()}@x.test>`) => {
    const { generateReplyToAddress } = await import("../../server/services/inboundEmailService");
    const body = JSON.stringify({ from: `pat-${tag}@example.test`, to: generateReplyToAddress(leadId, orgId), subject: "Re: your land", messageId, textBody });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", "inbound-test-secret").update(`${ts}.`).update(body).digest("hex");
    const res = await request(app).post("/api/webhooks/inbound-email").set({ "content-type": "application/json", "x-acreos-timestamp": ts, "x-acreos-signature": signature }).send(body);
    expect(res.body, JSON.stringify(res.body)).toEqual({ success: true, leadId });
  };
  const lines = async (leadId: number) =>
    (await db.select().from(s.activityEvents).where(orm.and(orm.eq(s.activityEvents.entityId, leadId), orm.eq(s.activityEvents.eventType, "channel_opted_out")))).map((e) => e.description);
  const revoked = (leadId: number) => db.select().from(s.leadConsentEvents).where(orm.eq(s.leadConsentEvents.leadId, leadId));

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("@shared/schema");
    orm = await import("drizzle-orm");
    ({ storage } = await import("../../server/storage"));
    [orgId, otherOrgId] = (await db.insert(s.organizations).values([1, 2].map((n) => ({ name: `${tag}-${n}`, slug: `${tag}-${n}`, ownerId: `${tag}-${n}` }))).returning()).map((o) => o.id);
    app = express();
    app.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
    app.use((req, _res, next) => {
      Object.assign(req, { organization: { id: orgId, name: tag, settings: {} }, organizationId: orgId, user: { id: `${tag}-1` } });
      next();
    });
    (await import("../../server/routes-inbound-email")).registerInboundEmailWebhookRoute(app);
    (await import("../../server/routes-outreach-mail")).registerOutreachMailRoutes(app);
  });
  afterAll(async () => {
    if (orgId) await deleteOrgRows(db, [orgId, otherOrgId]);
    await db.delete(s.emailSuppressions).where(orm.eq(s.emailSuppressions.email, `pat-${tag}@example.test`));
  });
  beforeEach(async () => {
    H.printed.length = 0;
    const orgs = [orgId, otherOrgId];
    await db.delete(s.activityEvents).where(orm.inArray(s.activityEvents.organizationId, orgs));
    await db.delete(s.mailShipmentPieces).where(orm.inArray(s.mailShipmentPieces.organizationId, orgs));
    await db.delete(s.offerLetters).where(orm.inArray(s.offerLetters.organizationId, orgs));
    await db.update(s.leads).set({ deletedAt: new Date(), phone: null, address: null }).where(orm.inArray(s.leads.organizationId, orgs));
  });

  it("\"stop calling me\" withdraws the consent calls and texts share, on every lead of theirs, and nothing else", async () => {
    const lead = await newLead();
    const again = await newLead({ phone: "+15125550171", address: "9 Elm St" });
    const neighbour = await newLead({ phone: "512-555-0172" });
    const elsewhere = await newLead({ organizationId: otherOrgId });
    await reply(lead.id, "Please stop calling me. I'm not selling.");

    const { canSendViaChannel } = await import("../../server/services/tcpaCompliance");
    for (const id of [lead.id, again.id]) {
      const l = await now(id);
      expect(l).toMatchObject({ tcpaConsent: false, doNotContact: false, optOutDate: null, mailOptOutDate: null });
      expect(["phone", "sms", "email", "direct_mail"].map((c) => canSendViaChannel(l, c as "phone").allowed)).toEqual([false, false, true, true]);
      expect(await lines(id)).toEqual(['They replied by email: "Please stop calling me". Their consent to calls and texts is withdrawn: one consent covers both. A text about a loan they already have, or a reply within 24 hours of their own text, can still go. Email and letters are not affected.']);
      expect(await revoked(id)).toEqual([expect.objectContaining({ eventType: "revoked", channels: ["phone", "sms"], source: "inbound_email_stop", inboundMessageText: "Please stop calling me" })]);
    }
    expect((await now(neighbour.id)).tcpaConsent).toBe(true);
    expect((await now(elsewhere.id)).tcpaConsent).toBe(true);
    expect(await db.select().from(s.emailSuppressions).where(orm.eq(s.emailSuppressions.email, lead.email!))).toEqual([]);
  });

  it("\"stop mailing me letters\" stops every path that addresses a letter to them, and each one took them before", async () => {
    const lead = await newLead();
    const household = await newLead({ firstName: "Sam", phone: null, address: " 12 OAK ST ", zip: "78643-1200" });
    const neighbour = await newLead({ firstName: "Lee", phone: null, address: "14 Oak St" });
    const { runPreMailDedupe } = await import("../../server/services/preMailDedupe");
    const { flushDueMailShipments } = await import("../../server/services/mail/mailFlusher");
    const { drainQueuedOfferLetters } = await import("../../server/services/settlementRail/offerMailTransport");
    const { communicationsService } = await import("../../server/services/communications");

    const audience = async () => (await request(app).post("/api/outreach/mail/quote").send({ audienceFilter: { states: ["TX"] }, pieceType: "postcard_4x6", speed: "standard" })).body.pieceCount;
    const dedupe = async () => (await runPreMailDedupe({ organizationId: orgId, leadIds: [lead.id, household.id, neighbour.id] })).acceptedLeads.map((l) => l.id).sort((a, b) => a - b);
    const offer = async () => {
      await db.insert(s.offerLetters).values({ organizationId: orgId, leadId: lead.id, offerAmount: "1000", deliveryMethod: "direct_mail", status: "queued", letterContent: "x", createdAt: new Date(Date.UTC(1990, 0, 1)) } as never);
      return drainQueuedOfferLetters(1);
    };
    // 2026-12-31: with a message; one without is refused rather than printed.
    // Held letters go out at their hour. Dated 1990 so no other queued row is touched.
    const held = async () => {
      const [ship] = await db.insert(s.mailShipments).values({ organizationId: orgId, pieceType: "letter_10", speed: "standard", status: "queued", pieceCount: 1, perPieceCents: 0, totalCents: 0, copySnapshot: "Hi", leavesAt: new Date(Date.UTC(1990, 0, 1)) } as never).returning();
      await db.insert(s.mailShipmentPieces).values({ organizationId: orgId, shipmentId: ship.id, leadId: lead.id, recipientName: "Pat", addressLine1: "12 Oak St", city: "Llano", state: "TX", zip: "78643", status: "pending" } as never);
      await flushDueMailShipments(new Date(Date.UTC(1990, 0, 2)), 1);
      const [piece] = await db.select().from(s.mailShipmentPieces).where(orm.eq(s.mailShipmentPieces.shipmentId, ship.id));
      return piece.status;
    };
    const typed = async () => communicationsService.sendDirectMailToLead(lead.id, orgId, { type: "letter", content: "Hi" } as never);

    expect(await audience()).toBe(3);
    expect(await dedupe()).toHaveLength(3);
    expect(await offer()).toMatchObject({ sent: 1 });
    expect(await held()).not.toBe("suppressed");
    expect(H.printed).toEqual(["offer letter", "shipment"]);
    expect((await typed()).tcpaBlocked).toBeFalsy();

    await reply(lead.id, "Stop mailing me letters.\n\nOn Mon, Dec 21, 2026 Land Co <a@b.test> wrote:\n> Hi");
    H.printed.length = 0;
    expect(await audience()).toBe(1);
    expect(await dedupe()).toEqual([neighbour.id]);
    expect(await offer()).toMatchObject({ sent: 0, failed: 1 });
    expect(await held()).toBe("suppressed");
    expect(await typed()).toMatchObject({ tcpaBlocked: true, error: "They asked for no more letters" });
    expect(H.printed).toEqual([]);

    expect(await now(lead.id)).toMatchObject({ tcpaConsent: true, doNotContact: false, optOutDate: null, mailOptOutDate: expect.any(Date) });
    expect(await lines(lead.id)).toEqual(['They replied by email: "Stop mailing me letters". No more letters go to this lead. Email, texts and calls are not affected.']);
    expect(await lines(household.id)).toHaveLength(1);
    expect(await lines(neighbour.id)).toEqual([]);
  });

  it("the team is still told: someone who wants no calls or letters still reads email", async () => {
    const { tellTeamSellerReplied } = await import("../../server/services/teamNotices");
    const lead = await newLead();
    vi.mocked(tellTeamSellerReplied).mockClear();
    await reply(lead.id, "Please stop calling me.");
    expect(tellTeamSellerReplied).toHaveBeenCalledTimes(1);
    expect(vi.mocked(tellTeamSellerReplied).mock.calls[0][0]).toMatchObject({ orgId, lead: { id: lead.id } });
    vi.mocked(tellTeamSellerReplied).mockClear();
    await reply(lead.id, "Stop emailing me and stop calling me.");
    expect(tellTeamSellerReplied).not.toHaveBeenCalled();
  });

  it("the same email delivered twice is recorded once, and a later request keeps the first date", async () => {
    const lead = await newLead();
    await reply(lead.id, "Do not call or mail me.", "<same@x.test>");
    const { mailOptOutDate } = await now(lead.id);
    // Consent given again in between is not taken away by the old email.
    await db.update(s.leads).set({ tcpaConsent: true }).where(orm.eq(s.leads.id, lead.id));
    // The webhook drops a repeat it knows about; a delivery it failed half way comes through.
    const { processInboundEmail, generateReplyToAddress } = await import("../../server/services/inboundEmailService");
    await processInboundEmail({ from: lead.email!, to: generateReplyToAddress(lead.id, orgId), subject: "Re: your land", textBody: "Do not call or mail me.", messageId: "<same@x.test>" });
    expect(await lines(lead.id)).toHaveLength(2);
    expect((await now(lead.id)).tcpaConsent).toBe(true);
    await reply(lead.id, "No more letters please");
    expect((await now(lead.id)).mailOptOutDate).toEqual(mailOptOutDate);
    expect(await lines(lead.id)).toHaveLength(3);
  });

  it("a lead with no phone or address stops alone, and an ordinary reply records nothing", async () => {
    const lead = await newLead({ phone: null, address: null, zip: null });
    // Empty text, not NULL: "" would match another "".
    const blank = await newLead({ phone: "", address: "", zip: "" });
    await reply(lead.id, "Do not call or mail me.");
    expect((await now(lead.id)).mailOptOutDate).not.toBeNull();
    expect(await now(blank.id)).toMatchObject({ mailOptOutDate: null, tcpaConsent: true });
    await reply(blank.id, "Call me tomorrow, I got your letter.");
    expect(await lines(blank.id)).toEqual([]);
  });

  it("no lead edit sets or clears it, and a merge keeps it", async () => {
    expect(Object.keys(s.insertLeadSchema.shape)).not.toContain("mailOptOutDate");
    const planted = { mailOptOutDate: new Date(), firstName: "A" } as never;
    const made = await storage.createLead({ ...(planted as object), organizationId: orgId, lastName: "Seller", type: "seller" } as never);
    expect((await now(made.id)).mailOptOutDate).toBeNull();
    const stopped = await newLead({ phone: null, address: "5 Pine St" });
    await reply(stopped.id, "No more letters please");
    // A workflow's update, a lead edit and a bulk edit all come through these two.
    await storage.updateLead(stopped.id, { mailOptOutDate: null, firstName: "B" } as never, orgId);
    await storage.bulkUpdateLeads(orgId, [stopped.id], { mailOptOutDate: null, status: "contacted" } as never);
    expect(await now(stopped.id)).toMatchObject({ firstName: "B", status: "contacted", mailOptOutDate: expect.any(Date) });
    const keep = await newLead();
    const copy = await newLead({ phone: null, address: "77 Far Rd" });
    await reply(copy.id, "No more letters please");
    expect((await now(keep.id)).mailOptOutDate).toBeNull();
    const merged = await storage.mergeLeads(orgId, keep.id, copy.id);
    expect(merged.mailOptOutDate).not.toBeNull();
    expect((await now(keep.id)).mailOptOutDate).not.toBeNull();
  });
});
