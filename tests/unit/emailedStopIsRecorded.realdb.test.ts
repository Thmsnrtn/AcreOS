/**
 * A seller answers an organization's email with "take me off your list".
 *
 * Before: the reply was stored, their drip sequence was paused, and the next
 * campaign, sequence or typed email still went out. A texted STOP was recorded;
 * an emailed one was not.
 *
 * Real database, the real webhook route with its real signature check, the real
 * unsubscribe link and the real senders. Stand-ins: the SES client, the mailbox
 * token, the provider's network, and the organization's verified sending
 * identity. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomUUID } from "node:crypto";
import express, { type Express } from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
useRealDb("emailedStopIsRecorded.realdb.test.ts");

const H = vi.hoisted(() => {
  process.env.AWS_ACCESS_KEY_ID = "test-only";
  process.env.AWS_SECRET_ACCESS_KEY = "test-only";
  process.env.AWS_SES_FROM_EMAIL = "no-reply@example.test";
  process.env.INBOUND_EMAIL_WEBHOOK_SECRET = "inbound-test-secret";
  return { mailed: [] as string[], raw: [] as string[], suppressFails: false };
});
vi.mock("@aws-sdk/client-ses", () => {
  class Command { constructor(public input: unknown) {} }
  return {
    SESClient: class {
      async send(cmd: { input: { Destinations?: string[]; RawMessage?: { Data: Buffer } } }) {
        H.mailed.push(...(cmd.input.Destinations ?? []));
        H.raw.push(String(cmd.input.RawMessage?.Data ?? ""));
        return { MessageId: randomUUID() };
      }
    },
    SendEmailCommand: Command, SendRawEmailCommand: Command, GetSendQuotaCommand: Command,
  };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/orgEmailIdentity", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getIdentityForSend: async () => ({ fromAddress: "deals@land.example.test", dkimDomain: "land.example.test", dkimSelector: "s", dkimPrivateKey: "k" }),
}));
vi.mock("../../server/services/mailbox/clerkMailbox", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getMailboxAccessToken: async () => "tok",
}));
vi.mock("../../server/services/emailSuppressions", async (importActual) => {
  const actual = await importActual<typeof import("../../server/services/emailSuppressions")>();
  return {
    ...actual,
    suppress: (...args: Parameters<typeof actual.suppress>) =>
      H.suppressFails ? Promise.reject(new Error("database is down")) : actual.suppress(...args),
  };
});

const tag = `emailedstop${randomUUID().slice(0, 8)}`;
const at = (name: string) => `${name}-${tag}@example.test`;
const STOP = "Please take me off your list.\n\nOn Mon, Dec 21, 2026 at 3:04 PM Land Co <a@b.test> wrote:\n> Do you still own it?";

describe.runIf(realDbAvailable)("an emailed request to stop (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });
  let db: typeof import("../../server/db").db;
  let s: typeof import("../../shared/schema");
  let orm: typeof import("drizzle-orm");
  let users: typeof import("../../shared/models/auth").users;
  let app: Express;
  let orgId = 0;
  let otherOrgId = 0;

  const newLead = async (email: string | null, organizationId = orgId) =>
    (await db.insert(s.leads).values({
      organizationId, firstName: "Pat", lastName: "Seller", type: "seller", email, phone: "+15125550171",
      tcpaConsent: true, consentSource: "website", doNotContact: false,
    }).returning())[0];

  /** The email as the provider delivers it: signed, over HTTP. */
  const reply = async (lead: { id: number }, from: string, over: { textBody?: string; htmlBody?: string; subject?: string; messageId?: string; organizationId?: number; to?: string } = {}) => {
    const { generateReplyToAddress } = await import("../../server/services/inboundEmailService");
    const { organizationId = orgId, ...parts } = over;
    const body = JSON.stringify({ from, to: generateReplyToAddress(lead.id, organizationId), subject: "Re: your land", messageId: `<${randomUUID()}@x.test>`, ...parts });
    const ts = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", "inbound-test-secret").update(`${ts}.`).update(body).digest("hex");
    return request(app).post("/api/webhooks/inbound-email").set({ "content-type": "application/json", "x-acreos-timestamp": ts, "x-acreos-signature": signature }).send(body);
  };
  const listed = async (email: string) => (await db.select().from(s.emailSuppressions).where(orm.eq(s.emailSuppressions.email, email)))[0];
  const optOuts = async (leadId: number) =>
    (await db.select().from(s.activityEvents).where(orm.eq(s.activityEvents.entityId, leadId))).filter((e) => e.entityType === "lead" && e.eventType === "email_opted_out");
  const sendTo = async (to: string) => {
    const { emailService } = await import("../../server/services/emailService");
    return emailService.sendEmail({ to, subject: "Your land", html: "<p>Hello</p>", organizationId: orgId, purpose: "counterparty" });
  };

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    ({ users } = await import("../../shared/models/auth"));
    const orgs = await db.insert(s.organizations).values([1, 2].map((n) => ({ name: `${tag}-${n}`, slug: `${tag}-${n}`, ownerId: `${tag}-owner` }))).returning();
    [orgId, otherOrgId] = orgs.map((o) => o.id);
    await db.insert(users).values({ id: `${tag}-owner`, email: at("owner") });
    app = express();
    app.use(express.json({ verify: (req, _res, buf) => { (req as unknown as { rawBody: Buffer }).rawBody = buf; } }));
    (await import("../../server/routes-inbound-email")).registerInboundEmailWebhookRoute(app);
    (await import("../../server/routes-deliverability")).registerDeliverabilityRoutes(app);
  });
  afterAll(async () => {
    const orgs = [orgId, otherOrgId];
    for (const t of [
      s.notifications, s.activityLog, s.activityEvents, s.leadActivities, s.leadEmails, s.inboxMessages, s.outwardActions, s.emailWarmupState, s.unsubscribeTokens, s.leads,
    ]) await db.delete(t).where(orm.inArray(t.organizationId as import("drizzle-orm").AnyColumn, orgs));
    await db.delete(s.emailSuppressions).where(orm.like(s.emailSuppressions.email, `%${tag}@example.test`));
    await db.delete(s.organizations).where(orm.inArray(s.organizations.id, orgs));
    await db.delete(users).where(orm.eq(users.id, `${tag}-owner`));
  });
  beforeEach(() => {
    H.mailed.length = 0;
    H.suppressFails = false;
  });
  afterEach(() => vi.unstubAllGlobals());

  it("no send path reaches them afterwards, and each one did before", async () => {
    const lead = await newLead(at("pat"));
    const { sequenceProcessorService } = await import("../../server/services/sequenceProcessor");
    const { communicationsService } = await import("../../server/services/communications");
    const { sendGmail } = await import("../../server/services/connectors/executor");
    const { sendMessage } = await import("../../server/services/mailbox/mailboxClient");
    const [org] = await db.select().from(s.organizations).where(orm.eq(s.organizations.id, orgId));
    const network = vi.fn(async () => new Response(JSON.stringify({ id: "m1" }), { status: 200 }));
    const typed = () => sendMessage({ userId: "u", provider: "gmail", emailAddress: "me@land.example.test" }, { to: at("pat"), subject: "Hi", body: "Hi" });
    const viaGmail = () => sendGmail(org, { to: `Pat <${at("PAT")}>`, subject: "Hi", body: "Hi" });
    const lane = () => communicationsService.sendToLead({ leadId: lead.id, organizationId: orgId, channel: "email", subject: "Hi", message: "Hi" });

    expect((await sendTo(at("pat"))).success).toBe(true);
    expect((await sequenceProcessorService.sendEmail(lead, "Hi", "Hi")).status).toBe("sent");
    expect((await lane()).success).toBe(true);
    expect(H.mailed).toEqual([at("pat"), at("pat"), at("pat")]);
    vi.stubGlobal("fetch", network);
    expect((await typed()).outcome).toBe("accepted_by_provider");
    expect((await viaGmail()).error).toBe("Gmail is not connected.");
    vi.unstubAllGlobals();

    expect((await reply(lead, at("pat"), { textBody: STOP })).body).toEqual({ success: true, leadId: lead.id });

    H.mailed.length = 0;
    network.mockClear();
    const refused = await sendTo(at("pat"));
    expect(refused).toMatchObject({ success: false, errorType: "recipient_rejected" });
    expect(refused.error).toContain("suppression list");
    expect((await sequenceProcessorService.sendEmail(lead, "Hi", "Hi")).status).toBe("failed");
    expect((await lane()).success).toBe(false);
    expect(H.mailed).toEqual([]);
    vi.stubGlobal("fetch", network);
    await expect(typed()).rejects.toThrow("not to be emailed");
    expect((await viaGmail()).error).toContain("not to be emailed");
    expect(network).not.toHaveBeenCalled();
  });

  it("is on the lead with when and why, and changes nothing about texting", async () => {
    const lead = await newLead(at("kim"));
    await reply(lead, at("kim"), { textBody: STOP });
    expect(await listed(at("kim"))).toMatchObject({ reason: "emailed_stop_request", source: "unsubscribe", bounceCategory: "unsubscribe", organizationId: orgId });
    const [event] = await optOuts(lead.id);
    expect(event.description).toBe(`They replied by email: "Please take me off your list". No more email goes to ${at("kim")}. Texts, calls and letters are not affected.`);
    expect(Math.abs(event.eventDate.getTime() - Date.now())).toBeLessThan(60_000);
    const [after] = await db.select().from(s.leads).where(orm.eq(s.leads.id, lead.id));
    expect(after).toMatchObject({ tcpaConsent: true, consentSource: "website", doNotContact: false, optOutDate: null, optOutReason: null });
    // The reply itself is still in the inbox.
    expect((await db.select().from(s.inboxMessages).where(orm.eq(s.inboxMessages.leadId, lead.id))).length).toBe(1);
  });

  it("the unsubscribe link leaves the same record", async () => {
    const lead = await newLead(at("lee"));
    const { issueToken } = await import("../../server/services/unsubscribeTokens");
    const token = await issueToken({ email: at("lee"), organizationId: orgId });
    expect((await request(app).get(`/u/${token}`)).status).toBe(200);
    expect(await listed(at("lee"))).toMatchObject({ reason: "one_click_unsubscribe", source: "unsubscribe", organizationId: orgId });
    await request(app).post(`/u/${token}`);
    expect((await optOuts(lead.id)).map((e) => e.description)).toEqual([
      `They used the unsubscribe link in an email. No more email goes to ${at("lee")}. Texts, calls and letters are not affected.`,
    ]);
  });

  it("an email to the unsubscribe address in the header stops the person it was sent to", async () => {
    const lead = await newLead(at("mia"));
    H.raw.length = 0;
    expect((await sendTo(at("mia"))).success).toBe(true);
    // The header as the mail program reads it: address, then subject.
    const mailto = /List-Unsubscribe: <mailto:([^>]+)>/.exec(H.raw[0])![1];
    const to = mailto.split("?")[0];
    const subject = new URL(`mailto:${mailto}`).searchParams.get("subject")!;
    // The mail provider's rule may name only the "inbox+" addresses that replies go to.
    expect(to).toBe("inbox+unsubscribe@replies.acreos.io");
    const { generateReplyToAddress } = await import("../../server/services/inboundEmailService");
    expect(generateReplyToAddress(lead.id, orgId).split("+")[0]).toBe(to.split("+")[0]);
    const messageId = `<${randomUUID()}@x.test>`;

    H.suppressFails = true;
    // Forwarded to another mailbox of theirs, and answered from there.
    expect((await reply(lead, at("mia-other"), { to, subject, textBody: "", messageId })).status).toBe(500);
    H.suppressFails = false;
    const answer = await reply(lead, at("mia-other"), { to, subject: subject.toUpperCase(), textBody: "", messageId });
    expect([answer.status, answer.body]).toEqual([200, { success: true }]);

    expect(await listed(at("mia"))).toMatchObject({ reason: "unsubscribe_by_email", source: "unsubscribe", organizationId: orgId });
    expect(await listed(at("mia-other"))).toBeUndefined();
    expect((await sendTo(at("mia"))).success).toBe(false);
    // The program may press the link too. That adds nothing.
    await request(app).post(`/u/${/[a-f0-9]{64}/.exec(subject)![0]}`);
    expect((await optOuts(lead.id)).map((e) => e.description)).toEqual([
      `They sent an email to unsubscribe. No more email goes to ${at("mia")}. Texts, calls and letters are not affected.`,
    ]);
  });

  it.each([
    ["the space still encoded", "inbox+unsubscribe@replies.acreos.io", "unsubscribe%20"],
    ["two addresses run together", "someone@x.test,inbox+unsubscribe@replies.acreos.io", "unsubscribe "],
    ["mailto: left on the address", "mailto:inbox+unsubscribe@replies.acreos.io", "unsubscribe "],
    ["the address without inbox+", "unsubscribe@replies.acreos.io", "unsubscribe "],
    ["only the code", "Unsub <inbox+unsubscribe@replies.acreos.io>", ""],
  ])("an odd but clear request counts: %s", async (what, to, before) => {
    const email = at(`odd-${what.replace(/\W/g, "")}`);
    const lead = await newLead(email);
    const { issueToken } = await import("../../server/services/unsubscribeTokens");
    const token = await issueToken({ email, organizationId: orgId });
    expect((await reply(lead, email, { to, subject: before + token, textBody: "" })).status).toBe(200);
    expect(await listed(email)).toMatchObject({ reason: "unsubscribe_by_email" });
  });

  it("without a code we issued nobody is opted out: a sender line can be forged", async () => {
    const lead = await newLead(at("nia"));
    for (const subject of ["unsubscribe", `unsubscribe ${"ab".repeat(32)}`, `unsubscribe ${"ab".repeat(33)}`, ""]) {
      expect((await reply(lead, at("nia"), { to: "Unsub <unsubscribe@replies.acreos.io>", subject, textBody: "unsubscribe" })).status, subject).toBe(400);
    }
    expect(await listed(at("nia"))).toBeUndefined();
  });

  it("a code that could not be looked up is a failure, not \"this link is invalid\"", async () => {
    const { issueToken } = await import("../../server/services/unsubscribeTokens");
    const token = await issueToken({ email: at("ola"), organizationId: orgId });
    const down = vi.spyOn(db, "select").mockImplementation(() => { throw new Error("database is down"); });
    try {
      expect((await request(app).get(`/u/${token}`)).status).toBe(500);
    } finally {
      down.mockRestore();
    }
    expect((await request(app).get(`/u/${token}`)).status).toBe(200);
  });

  it("shows on every lead of the organization at that address, and on nobody else's", async () => {
    const lead = await newLead(at("shared"));
    const twin = await newLead(` ${at("Shared")} `);
    const elsewhere = await newLead(at("shared"), otherOrgId);
    await reply(lead, at("shared"), { textBody: "stop" });
    for (const l of [lead, twin]) expect((await optOuts(l.id)).length).toBe(1);
    expect(await optOuts(elsewhere.id)).toEqual([]);
  });

  it("written from another address: both stop", async () => {
    const lead = await newLead(at("office"));
    const alsoTheirs = await newLead(at("home"));
    await reply(lead, at("Home"), { textBody: "stop emailing me" });
    for (const name of ["office", "home"]) {
      expect((await listed(at(name)))?.source).toBe("unsubscribe");
      expect((await sendTo(at(name))).success).toBe(false);
    }
    expect((await optOuts(alsoTheirs.id)).length).toBe(1);
  });

  it("a sender address that is an AcreOS account's keeps its own mail; the lead's address still stops", async () => {
    const lead = await newLead(at("victim"));
    await reply(lead, at("owner"), { textBody: "stop" });
    expect(await listed(at("owner"))).toBeUndefined();
    expect((await listed(at("victim")))?.source).toBe("unsubscribe");
  });

  it("HTML alone is read, above the message it quotes", async () => {
    const quoted = `<div class="gmail_quote"><blockquote><p>Do you own it?</p><p>Unsubscribe</p></blockquote></div>`;
    const asks = await newLead(at("html1"));
    await reply(asks, at("html1"), { htmlBody: `<html><head><style>p{}</style></head><body><p>Please remove me from your list.</p>${quoted}</body></html>` });
    expect((await listed(at("html1")))?.source).toBe("unsubscribe");
    const answers = await newLead(at("html2"));
    await reply(answers, at("html2"), { htmlBody: `<body><p>Yes, I still own it.</p>${quoted}</body>` });
    expect(await listed(at("html2"))).toBeUndefined();
  });

  it("an ordinary answer, our own quoted footer and an automatic reply leave them reachable", async () => {
    const lead = await newLead(at("open"));
    await reply(lead, at("open"), { textBody: "I'm not going to stop you, make an offer.\n\n> Unsubscribe" });
    await reply(lead, at("open"), { textBody: "stop by the house Tuesday" });
    await reply(lead, at("open"), { subject: "Automatic reply: your land", textBody: "Please do not email me." });
    expect(await listed(at("open"))).toBeUndefined();
    expect(await optOuts(lead.id)).toEqual([]);
    expect((await sendTo(at("open"))).success).toBe(true);
  });

  it("a delivery that comes again, after a restart, is recorded once", async () => {
    const lead = await newLead(at("again"));
    const messageId = `<${randomUUID()}@x.test>`;
    await reply(lead, at("again"), { textBody: STOP, messageId });
    const first = await listed(at("again"));
    (await import("../../server/middleware/snsVerification"))._resetReplayCache();
    expect((await reply(lead, at("again"), { textBody: STOP, messageId })).status).toBe(200);
    expect((await listed(at("again"))).suppressedAt).toEqual(first.suppressedAt);
    expect((await optOuts(lead.id)).length).toBe(1);
  });

  it("when it cannot be written the webhook fails, and the retry records it", async () => {
    const lead = await newLead(at("retry"));
    const messageId = `<${randomUUID()}@x.test>`;
    H.suppressFails = true;
    expect((await reply(lead, at("retry"), { textBody: STOP, messageId })).status).toBe(500);
    H.suppressFails = false;
    expect((await reply(lead, at("retry"), { textBody: STOP, messageId })).body).toEqual({ success: true, leadId: lead.id });
    expect((await listed(at("retry")))?.source).toBe("unsubscribe");
    expect((await optOuts(lead.id)).length).toBe(1);
  });
});
