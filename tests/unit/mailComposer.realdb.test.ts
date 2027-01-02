/**
 * The mail composer and return addresses, through the real routes, the real
 * send worker and a real database. Five defects found on 2026-12-30:
 *
 *   1. Editing a verified return address left it "verified", and the browser
 *      could send `status: "verified"` itself.
 *   2. "States" matched the owner's mailing state, so an out-of-state owner of
 *      land in the chosen county was left out; buyers were mailed.
 *   3. A mailing with no message could be queued and paid for.
 *   4. "Mailed recently" read the last contact of any kind, and a campaign did
 *      not see what the composer had mailed.
 *   5. A failed mailing vanished from the list, and nobody was told.
 *
 * Nothing leaves the machine: the mail provider is a stand-in registered in
 * the real router, the address check and the SES client are stubs.
 */
import { randomUUID } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("mailComposer.realdb.test.ts");
vi.setConfig({ testTimeout: 120_000, hookTimeout: 200_000 });

const H = vi.hoisted(() => {
  process.env.AWS_ACCESS_KEY_ID = "test-only";
  process.env.AWS_SECRET_ACCESS_KEY = "test-only";
  process.env.AWS_SES_FROM_EMAIL = "no-reply@example.test";
  process.env.APP_URL = "https://app.example.test";
  return {
    emails: [] as string[],
    /** What the address check answers, and what happens while it runs. */
    check: { valid: true, during: async () => undefined as unknown },
    /** Names of who each provider call was for. */
    sends: [] as string[][],
    providerSays: null as null | Error,
  };
});
vi.mock("@aws-sdk/client-ses", () => {
  class Command {
    constructor(public input: { RawMessage: { Data: Uint8Array } }) {}
  }
  return {
    SESClient: class {
      async send(cmd: Command) {
        H.emails.push(Buffer.from(cmd.input.RawMessage.Data).toString("utf8"));
        return { MessageId: randomUUID() };
      }
    },
    SendEmailCommand: Command, SendRawEmailCommand: Command, GetSendQuotaCommand: Command,
  };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: Request, res: Response, next: NextFunction) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    Object.assign(req, { user: { id, email: `${id}@example.test` } });
    next();
  },
}));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));
vi.mock("../../server/services/outreachStopLoss", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getOutreachStopLossStatus: async () => ({ paused: false }),
}));
vi.mock("../../server/services/directMailService", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  verifyAddress: async () => {
    await H.check.during();
    return { isValid: H.check.valid, deliverability: H.check.valid ? "deliverable" : "undeliverable", details: { lobAddressId: "adr_test" } };
  },
}));

const tag = `mcomp${randomUUID().slice(0, 8)}`;
const OWNER = `${tag}-owner`;
const DAY = 86_400_000;
/** Before any real mailing, so the worker claims this file's mailings only. */
const LONG_AGO = new Date("2001-01-01T00:00:00Z");
const JUST_AFTER = new Date("2001-01-02T00:00:00Z");

describe.runIf(realDbAvailable)("mail composer (real DB)", () => {
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let flush: typeof import("../../server/services/mail/mailFlusher").flushDueMailShipments;
  let app: import("express").Express;
  let orgId = 0;
  const lead: Record<string, number> = {};
  const as = { "x-test-user": OWNER };

  const post = (path: string, body: object = {}, key = randomUUID()) =>
    request(app).post(path).set(as).set("Idempotency-Key", key).send(body);
  const base = { pieceType: "postcard_4x6", speed: "standard" };
  const HIDALGO = { states: ["TX"], counties: ["Hidalgo"] };
  const quote = async (audienceFilter: object, copy = "Hi {firstName}") => {
    const r = await post("/api/outreach/mail/quote", { ...base, audienceFilter, copy });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    return r.body;
  };
  const queue = async (audienceFilter: object, copy: string | undefined = "Hi {firstName}") => {
    const q = await post("/api/outreach/mail/quote", { ...base, audienceFilter, copy });
    return post("/api/outreach/mail/queue", { ...base, audienceFilter, copy, label: "June owners", expectedAudienceDigest: q.body.audienceDigest });
  };
  /** Who a filter would mail, by the names given below. */
  const who = async (audienceFilter: object) => {
    const r = await post("/api/outreach/mail/preview", { ...base, audienceFilter, limit: 200 });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    const ids = new Set(r.body.recipients.map((x: { leadId: number }) => x.leadId));
    return Object.keys(lead).filter((k) => ids.has(lead[k])).sort();
  };
  const mailing = async (id: number) => (await db.select().from(s.mailShipments).where(orm.eq(s.mailShipments.id, id)))[0];
  const listed = async (id: number) => {
    const r = await request(app).get("/api/outreach/mail/shipments").set(as);
    expect(r.status).toBe(200);
    return r.body.shipments.find((x: { id: number }) => x.id === id);
  };
  const bell = () =>
    db.select().from(s.notifications).where(orm.and(orm.eq(s.notifications.organizationId, orgId), orm.eq(s.notifications.type, "campaign.mail_failed")));
  const endHold = (id: number) => db.update(s.mailShipments).set({ leavesAt: LONG_AGO }).where(orm.eq(s.mailShipments.id, id));
  /** A mailing straight in the table, for one lead each. `debit`: what it was charged. */
  const mailingRow = async (o: { leads?: string[]; pieces?: string; at?: Date; debit?: number; values?: Record<string, unknown> }) => {
    const key = `mail:queue:${orgId}:op:${randomUUID()}`;
    const names = o.leads ?? ["local"];
    if (o.debit) {
      await db.insert(s.financialLedger).values({
        organizationId: orgId, bucket: "opex_available", category: "opex_spent", amountCents: -o.debit, feature: "postcard",
        provider: "lob", externalEventId: key, postedAt: new Date(), postedBy: "system:house-mail:postcard_4x6:purchased-overflow",
      });
    }
    const [row] = await db.insert(s.mailShipments).values({
      organizationId: orgId, createdByUserId: OWNER, status: "queued", pieceType: "postcard_4x6", speed: "standard", provider: "lob",
      pieceCount: names.length, perPieceCents: 75, totalCents: 75 * names.length, copySnapshot: "Hello", leavesAt: LONG_AGO,
      fundingLane: o.debit ? "house_prepaid" : "own_account", debitEventKey: key, debitedCents: o.debit ?? 0, ...o.values,
    } as never).returning();
    await db.insert(s.mailShipmentPieces).values(names.map((n) => ({
      shipmentId: row.id, organizationId: orgId, leadId: lead[n], recipientName: n, addressLine1: `${n} ${tag} Rd`, city: "Llano",
      state: "TX", zip: "78643", status: o.pieces ?? "pending", ...(o.at ? { createdAt: o.at } : {}),
    })));
    return row.id;
  };
  const clearMailings = async () => {
    await db.delete(s.mailShipmentPieces).where(orm.eq(s.mailShipmentPieces.organizationId, orgId));
    await db.delete(s.mailShipments).where(orm.eq(s.mailShipments.organizationId, orgId));
    await db.delete(s.notifications).where(orm.eq(s.notifications.organizationId, orgId));
  };
  /** The one return address, verified, as the check leaves it. */
  const verifiedAddress = async () => {
    await db.delete(s.mailSenderIdentities).where(orm.eq(s.mailSenderIdentities.organizationId, orgId));
    const [row] = await db.insert(s.mailSenderIdentities).values({
      organizationId: orgId, name: "Main", companyName: "Mesa Land LLC", addressLine1: "PO Box 100", city: "Tucson", state: "AZ", zipCode: "85701",
      status: "verified", verifiedAt: new Date(), verificationDetails: { deliverability: "deliverable" }, lobAddressId: "adr_old", isDefault: true,
    }).returning();
    return row.id;
  };
  const address = async (id: number) => (await db.select().from(s.mailSenderIdentities).where(orm.eq(s.mailSenderIdentities.id, id)))[0];
  const patch = (id: number, body: object) => request(app).patch(`/api/mail-identities/${id}`).set(as).send(body);

  beforeAll(async () => {
    process.env.FIELD_ENCRYPTION_KEY ||= "ab".repeat(32);
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ flushDueMailShipments: flush } = await import("../../server/services/mail/mailFlusher"));
    const { __setMailRouterRegistry, PartialMailSendError } = await import("../../server/services/mail/router");
    __setMailRouterRegistry([{
      name: "lob",
      isConfigured: () => true,
      quote: async () => ({ provider: "lob", costPerPieceCents: 75, deliveryEtaDays: 5, minVolume: 1, meetsConstraints: true }),
      send: async (m) => {
        H.sends.push(m.pieces.map((p) => `${p.recipient.firstName ?? ""}`));
        if (H.providerSays instanceof PartialMailSendError || H.providerSays) throw H.providerSays;
        const pieces = m.pieces.map((_, i) => ({ providerPieceId: `psc_${tag}_${H.sends.length}_${i}`, recipientRef: "x" }));
        return { provider: "lob", providerEventId: pieces[0].providerPieceId, pieces, totalCostCents: 75 * pieces.length };
      },
    }]);

    const { users } = await import("../../shared/models/auth");
    const [org] = await db.insert(s.organizations).values({ name: tag, slug: tag, ownerId: OWNER, subscriptionTier: "pro" } as never).returning();
    orgId = org.id;
    await db.insert(users).values({ id: OWNER, email: `${OWNER}@example.test` });
    await db.insert(s.teamMembers).values({ organizationId: orgId, userId: OWNER, role: "owner", isActive: true } as never);
    // The org's own Lob account pays, so queueing charges no credits. The provider is the stand-in above.
    const { encrypt } = await import("../../server/services/fieldEncryption");
    await db.insert(s.byokCredentials).values({
      organizationId: orgId, channel: "lob", credentialKeyFingerprint: "_key", credentialKeyEncrypted: Buffer.from(encrypt("test_mail_composer"), "utf8"),
    });
    const people: Record<string, Record<string, unknown>> = {
      // Lives where the land is.
      local: { state: "TX", county: "Hidalgo" },
      // Lives in California; the land is in Hidalgo County, Texas, said two ways, and a column holding the full name.
      absentee: { state: "CA", county: "Hidalgo", propertyAddress: "Lot 7 CR 210, TX" },
      noted: { state: "CA", county: "Hidalgo", notes: "Owes 2 years\nProperty State: TX" },
      spelled: { state: "Texas", county: "Hidalgo County" },
      // 2026-12-31: the address spells the state out.
      written: { state: "NV", county: "Starr", propertyAddress: "Lot 9, Roma, Texas" },
      // Lives in Texas; the land is in Hidalgo County, New Mexico.
      elsewhere: { state: "TX", county: "Hidalgo", propertyAddress: "Off Hwy 9, NM" },
      // The import said the list did not name the land's state.
      unknown: { state: "TX", county: "Hidalgo", notes: "Property State: not on the list" },
      // "TX" inside a word is not a state.
      lookalike: { state: "CA", county: "Hidalgo", propertyAddress: "12 Hamtxon Way, CA" },
      buyer: { state: "TX", county: "Hidalgo", type: "buyer" },
    };
    for (const [name, v] of Object.entries(people)) {
      const [row] = await db.insert(s.leads)
        .values({ organizationId: orgId, firstName: name, lastName: tag, address: `${name} ${tag} Rd`, city: "Town", zip: "78643", type: "seller", ...v } as never)
        .returning();
      lead[name] = row.id;
    }

    const express = (await import("express")).default;
    app = express();
    app.use(express.json());
    (await import("../../server/routes-outreach-mail")).registerOutreachMailRoutes(app);
    (await import("../../server/routes-communications")).registerCommunicationRoutes(app);
  });

  beforeEach(async () => {
    H.emails.length = 0;
    H.sends.length = 0;
    H.providerSays = null;
    H.check = { valid: true, during: async () => undefined };
    await clearMailings();
  });

  afterAll(async () => {
    const { __resetMailRouterRegistry } = await import("../../server/services/mail/router");
    __resetMailRouterRegistry();
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    if (orgId) await deleteOrgRows(db, [orgId]).catch(() => undefined);
    const { users } = await import("../../shared/models/auth");
    await db.delete(users).where(orm.eq(users.id, OWNER));
  });

  describe("a return address is verified only for the words that were checked", () => {
    it.each([
      ["company", { companyName: "Someone Else LLC" }],
      ["street", { addressLine1: "1 New St" }],
      ["second line", { addressLine2: "Suite 9" }],
      ["city", { city: "Mesa" }],
      ["state", { state: "NM" }],
      ["ZIP", { zipCode: "85210" }],
      ["country", { country: "CA" }],
    ])("changing the %s takes it away, with what the check found", async (_what, body) => {
      const id = await verifiedAddress();
      const r = await patch(id, body);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ ...body, status: "draft", verifiedAt: null, verificationDetails: null, lobAddressId: null });
    });

    it("a nickname, the default tick, and saving the same address again keep it", async () => {
      const id = await verifiedAddress();
      const same = { name: "Head office", companyName: "Mesa Land LLC ", addressLine1: "PO Box 100", addressLine2: "", city: "Tucson", state: "AZ", zipCode: "85701", country: "US" };
      for (const body of [{ name: "Office" }, { isDefault: true }, same]) {
        expect((await patch(id, body)).status).toBe(200);
        expect(await address(id)).toMatchObject({ status: "verified", lobAddressId: "adr_old", verificationDetails: { deliverability: "deliverable" } });
      }
      expect((await address(id)).name).toBe("Head office");
      expect((await address(id)).verifiedAt).not.toBeNull();
    });

    it("the browser cannot say it is verified, when adding one or editing one", async () => {
      const claim = { status: "verified", verifiedAt: new Date().toISOString(), verificationDetails: { deliverability: "deliverable" }, lobAddressId: "adr_x" };
      const id = await verifiedAddress();
      await patch(id, { ...claim, companyName: "Someone Else LLC" });
      expect(await address(id)).toMatchObject({ companyName: "Someone Else LLC", status: "draft", verifiedAt: null, verificationDetails: null, lobAddressId: null });
      await patch(id, claim);
      expect((await address(id)).status).toBe("draft");
      const made = await post("/api/mail-identities", { name: "Two", companyName: "Two LLC", addressLine1: "2 St", city: "Mesa", state: "AZ", zipCode: "85210", ...claim });
      expect(made.status).toBe(201);
      expect(await address(made.body.id)).toMatchObject({ status: "draft", verifiedAt: null, verificationDetails: null, lobAddressId: null });
    });

    it("the check verifies the address it was asked about, not one saved while it ran", async () => {
      const id = await verifiedAddress();
      await patch(id, { addressLine1: "1 New St" });
      const ok = await post(`/api/mail-identities/${id}/verify`);
      expect(ok.body).toMatchObject({ status: "verified", addressLine1: "1 New St", lobAddressId: "adr_test" });
      await patch(id, { addressLine1: "2 New St" });
      H.check.during = () => patch(id, { addressLine1: "666 Elsewhere" });
      const late = await post(`/api/mail-identities/${id}/verify`);
      expect(late.status).toBe(409);
      expect(await address(id)).toMatchObject({ addressLine1: "666 Elsewhere", status: "draft", verifiedAt: null });
    });

    it("a mailing queued under it does not leave under a changed one nobody checked; checked again, it does", async () => {
      const id = await verifiedAddress();
      const first = await queue(HIDALGO);
      expect(first.status, JSON.stringify(first.body)).toBe(201);
      await patch(id, { companyName: "Someone Else LLC" });
      await endHold(first.body.shipmentId);
      await flush(JUST_AFTER);
      expect(H.sends).toEqual([]);
      expect(await mailing(first.body.shipmentId)).toMatchObject({ status: "failed", cancellationReason: expect.stringContaining("return address changed") });

      await verifiedAddress();
      const second = await queue(HIDALGO);
      const again = await verifiedAddress();
      await patch(again, { companyName: "Someone Else LLC" });
      await post(`/api/mail-identities/${again}/verify`);
      await endHold(second.body.shipmentId);
      await flush(JUST_AFTER);
      expect(H.sends).toHaveLength(1);
      expect((await mailing(second.body.shipmentId)).status).toBe("sent");
    });

    it("an own-account mailing under an address that was never checked still goes, if it was not changed", async () => {
      const id = await verifiedAddress();
      await patch(id, { companyName: "Never Checked LLC" });
      const q = await queue(HIDALGO);
      await patch(id, { name: "Just a nickname" });
      await endHold(q.body.shipmentId);
      await flush(JUST_AFTER);
      expect((await mailing(q.body.shipmentId)).status).toBe("sent");
    });
  });

  describe("who is mailed", () => {
    it("'land is in' reads the parcel: owners who live elsewhere are in, land elsewhere or unknown is out, buyers are out", async () => {
      expect(await who(HIDALGO)).toEqual(["absentee", "local", "noted", "spelled"]);
      expect(await who({ states: ["TX"], counties: ["Starr"] })).toEqual(["written"]);
      expect(await who({ states: ["NM"] })).toEqual(["elsewhere"]);
      expect(await who({ states: ["NV"] })).toEqual([]);
    });

    it("'owner lives in' is its own filter, alone or with the land's", async () => {
      expect(await who({ ownerStates: ["CA"] })).toEqual(["absentee", "lookalike", "noted"]);
      expect(await who({ ...HIDALGO, ownerStates: ["TX"] })).toEqual(["local", "spelled"]);
    });

    it("buyers are mailed only when asked for", async () => {
      expect(await who({ ...HIDALGO, includeBuyers: true })).toContain("buyer");
    });

    it("the count shown, the list previewed and the pieces queued are the same people", async () => {
      await verifiedAddress();
      const q = await quote(HIDALGO);
      const queued = await queue(HIDALGO);
      const pieces = await db.select().from(s.mailShipmentPieces).where(orm.eq(s.mailShipmentPieces.shipmentId, queued.body.shipmentId));
      expect(q.pieceCount).toBe(4);
      expect(pieces.map((p) => p.leadId).sort()).toEqual((await who(HIDALGO)).map((n) => lead[n]).sort());
    });
  });

  describe("a mailing needs a message", () => {
    it.each([["none", undefined], ["only spaces", "  \n "]])("%s: refused, nothing queued", async (_n, copy) => {
      await verifiedAddress();
      const q = await post("/api/outreach/mail/quote", { ...base, audienceFilter: HIDALGO, copy });
      const r = await post("/api/outreach/mail/queue", { ...base, audienceFilter: HIDALGO, copy, expectedAudienceDigest: q.body.audienceDigest });
      expect(r.status).toBe(400);
      expect(r.body.message).toContain("Write your message first");
      expect(await db.select().from(s.mailShipments).where(orm.eq(s.mailShipments.organizationId, orgId))).toEqual([]);
    });

    it("one already queued without a message is not printed, and its credits come back", async () => {
      const id = await mailingRow({ debit: 75, values: { copySnapshot: null } });
      await flush(JUST_AFTER);
      expect(H.sends).toEqual([]);
      expect((await listed(id)).problem).toEqual({ reason: expect.stringContaining("no message"), creditsReturned: "all" });
    });

    it("a template carries its text, the latest one used", async () => {
      await mailingRow({ values: { templateId: 5, copySnapshot: "Old words", status: "sent", queuedAt: new Date(Date.now() - DAY) } });
      await mailingRow({ values: { templateId: 5, copySnapshot: "New words", status: "sent", label: "Spring" } });
      const r = await request(app).get("/api/outreach/mail/templates").set(as);
      expect(r.body).toEqual([expect.objectContaining({ id: 5, name: "Spring", copy: "New words" })]);
    });
  });

  describe("mailed recently: one rule for the composer and the campaigns", () => {
    const campaignPiece = async (name: string, status: string, at = new Date()) => {
      const [order] = await db.insert(s.mailingOrders)
        .values({ organizationId: orgId, mailType: "letter_1_page", totalPieces: 1, costPerPiece: 0, totalCost: 0 } as never).returning();
      await db.insert(s.mailingOrderPieces).values({
        mailingOrderId: order.id, leadId: lead[name], recipientName: name, recipientAddressLine1: `${name} ${tag} Rd`, recipientCity: "T",
        recipientState: "TX", recipientZipCode: "78643", status, createdAt: at,
      });
    };
    const clearOrders = async () => {
      const orders = await db.select({ id: s.mailingOrders.id }).from(s.mailingOrders).where(orm.eq(s.mailingOrders.organizationId, orgId));
      for (const o of orders) await db.delete(s.mailingOrderPieces).where(orm.eq(s.mailingOrderPieces.mailingOrderId, o.id));
      await db.delete(s.mailingOrders).where(orm.eq(s.mailingOrders.organizationId, orgId));
    };
    const campaignSkips = async (name: string) => {
      const { runPreMailDedupe } = await import("../../server/services/preMailDedupe");
      const r = await runPreMailDedupe({ organizationId: orgId, leadIds: [lead[name]] });
      return { recent: r.skipped.recentlyMailed.length === 1, returned: r.skipped.returnedMail.length === 1 };
    };
    beforeEach(clearOrders);

    it.each([
      // piece status, mailing status, counts
      ["sent", "sent", true],
      ["delivered", "sent", true],
      ["returned", "sent", true],
      ["pending", "queued", true],
      ["failed", "sent", false],
      ["failed", "failed", false],
      ["suppressed", "sent", false],
      ["pending", "cancelled", false],
    ])("composer piece %s in a %s mailing: counts = %s, for both", async (pieces, status, counts) => {
      await mailingRow({ leads: ["local"], pieces, values: { status } });
      expect((await quote(HIDALGO)).recentlyMailedCount).toBe(counts ? 1 : 0);
      const c = await campaignSkips("local");
      expect(c.recent || c.returned).toBe(counts);
      expect(c.returned).toBe(pieces === "returned");
    });

    it.each([["sent", true], ["unconfirmed", true], ["failed", false], ["test", false]])("campaign piece %s: counts = %s in the composer", async (status, counts) => {
      await campaignPiece("local", status);
      expect((await quote(HIDALGO)).recentlyMailedCount).toBe(counts ? 1 : 0);
    });

    it("a call or an email last week is not a mailing, and mail 31 days ago is not recent", async () => {
      await db.update(s.leads).set({ lastContactedAt: new Date(Date.now() - 7 * DAY) }).where(orm.eq(s.leads.organizationId, orgId));
      await campaignPiece("local", "sent", new Date(Date.now() - 31 * DAY));
      await mailingRow({ leads: ["absentee"], pieces: "sent", at: new Date(Date.now() - 31 * DAY), values: { status: "sent" } });
      expect((await quote(HIDALGO)).recentlyMailedCount).toBe(0);
    });

    it("they can be left out, in the count, the preview and the mailing alike", async () => {
      await verifiedAddress();
      await campaignPiece("local", "sent");
      await mailingRow({ leads: ["absentee"], pieces: "sent", values: { status: "sent" } });
      const q = await quote({ ...HIDALGO, skipRecentlyMailed: true });
      expect(q).toMatchObject({ pieceCount: 2, recentlyMailedCount: 0, recentlyMailedLeftOut: 2 });
      expect(await who({ ...HIDALGO, skipRecentlyMailed: true })).toEqual(["noted", "spelled"]);
      const queued = await queue({ ...HIDALGO, skipRecentlyMailed: true });
      expect((await mailing(queued.body.shipmentId)).pieceCount).toBe(2);
    });
  });

  describe("a mailing that did not go out", () => {
    it("is listed as failed with the reason, says its credits came back, and the owner is told", async () => {
      const id = await mailingRow({ leads: ["local", "absentee"], debit: 150, values: { label: "June owners" } });
      H.providerSays = Object.assign(new Error("The address is not deliverable"), { providerNotBilled: true });
      await flush(JUST_AFTER);
      expect(await listed(id)).toMatchObject({ status: "failed", problem: { reason: "The mail provider refused an address in this mailing.", creditsReturned: "all" } });
      const rows = await bell();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: OWNER,
        title: "A mailing did not go out",
        message: `"June owners": 2 pieces not mailed. The mail provider refused an address in this mailing. The credits it cost came back.`,
        metadata: expect.objectContaining({ actionUrl: "/outreach/mail#in-flight" }),
      });
      expect(H.emails).toHaveLength(1);
      expect(H.emails[0]).toContain("A mailing did not go out");
    });

    it("says credits came back only when the ledger shows it", async () => {
      // An answer that never came: the first piece may be printed, so its share is kept.
      const unsure = await mailingRow({ leads: ["local", "absentee"], debit: 150 });
      H.providerSays = new Error("timeout");
      await flush(JUST_AFTER);
      expect((await listed(unsure)).problem.creditsReturned).toBe("some");
      // The debit is not in the ledger, so no refund could be written.
      const lost = await mailingRow({ values: { debitedCents: 75 } });
      await flush(JUST_AFTER);
      expect((await listed(lost)).problem.creditsReturned).toBe("none");
      // The customer's own provider account: nothing was charged here.
      const own = await mailingRow({});
      await flush(JUST_AFTER);
      expect((await listed(own)).problem.creditsReturned).toBeNull();
      expect((await bell()).filter((r) => /credits/i.test(r.message ?? ""))).toHaveLength(2);
    });

    it("a refund written for a month that has closed gave nothing back to spend, so it is not called returned", async () => {
      const { creditsReturnedFor } = await import("../../server/services/mail/mailRefundState");
      const { PRIOR_PERIOD_POOL_REFUND_FEATURE } = await import("../../server/services/creditPool");
      const refund = (key: string, feature: string) => ({
        organizationId: orgId, bucket: "opex_available", category: "opex_spent", amountCents: 75, feature, provider: "lob",
        externalEventId: `${key}:refund`, postedAt: new Date(), postedBy: "system:credit-pool:refund",
      });
      const [closed, open] = [`${tag}-closed`, `${tag}-open`];
      await db.insert(s.financialLedger).values([refund(closed, PRIOR_PERIOD_POOL_REFUND_FEATURE), refund(open, "postcard")] as never);
      const answer = await creditsReturnedFor(orgId, [{ id: 1, debitEventKey: closed, debitedCents: 75 }, { id: 2, debitEventKey: open, debitedCents: 75 }]);
      expect([answer.get(1), answer.get(2)]).toEqual(["none", "all"]);
    });

    it("part of it: still sent, with what did not go and why, and the owner is told", async () => {
      const { PartialMailSendError } = await import("../../server/services/mail/router");
      const id = await mailingRow({ leads: ["local", "absentee"], debit: 150 });
      H.providerSays = new PartialMailSendError("lob", [{ providerPieceId: `psc_${tag}_p`, recipientRef: "x" }], 2, "Bad ZIP", true);
      await flush(JUST_AFTER);
      expect(await listed(id)).toMatchObject({ status: "sent", problem: { reason: "1 of 2 pieces were mailed. Something went wrong while handing it to the mail provider.", creditsReturned: "some" } });
      expect(await bell()).toEqual([expect.objectContaining({ title: "Part of a mailing did not go out", message: expect.stringContaining("1 piece not mailed, 1 mailed.") })]);
    });

    it("a mailing that went out says nothing", async () => {
      const id = await mailingRow({});
      await flush(JUST_AFTER);
      expect(await listed(id)).toMatchObject({ status: "sent", problem: null });
      expect(await bell()).toEqual([]);
    });

    it("cancel works while it is held; once the worker has it, it is refused and nothing is refunded", async () => {
      const held = await mailingRow({ debit: 75, values: { leavesAt: new Date(Date.now() + DAY) } });
      expect((await post(`/api/outreach/mail/cancel/${held}`)).status).toBe(200);
      expect((await mailing(held)).status).toBe("cancelled");
      expect(await listed(held)).toBeUndefined();

      const taken = await mailingRow({ debit: 75, values: { leavesAt: new Date(Date.now() + DAY) } });
      // The worker claims it between the cancel's read and its write.
      const real = db.update.bind(db);
      const spy = vi.spyOn(db, "update").mockImplementationOnce(((table: never) => {
        const builder = real(table);
        const set = builder.set.bind(builder);
        builder.set = ((v: never) => {
          const q = set(v);
          const where = q.where.bind(q);
          q.where = ((c: never) => {
            const w = where(c);
            const returning = w.returning.bind(w) as (...a: unknown[]) => Promise<unknown>;
            w.returning = (async () => {
              await db.execute(orm.sql`UPDATE mail_shipments SET status = 'sending' WHERE id = ${taken}`);
              return returning();
            }) as never;
            return w;
          }) as never;
          return q;
        }) as never;
        return builder;
      }) as never);
      const r = await post(`/api/outreach/mail/cancel/${taken}`);
      spy.mockRestore();
      expect(r.status, JSON.stringify(r.body)).toBe(409);
      expect((await mailing(taken)).status).toBe("sending");
      const { creditsReturnedFor } = await import("../../server/services/mail/mailRefundState");
      expect((await creditsReturnedFor(orgId, [await mailing(taken)])).get(taken)).toBe("none");
    });
  });
});
