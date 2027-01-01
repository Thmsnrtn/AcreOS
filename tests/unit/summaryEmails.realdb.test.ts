/**
 * The daily email and the monthly letter: who they are about, and how to stop them.
 *
 * Before: the morning email told a customer to call people who had said stop,
 * counted sample data, and had no off switch. Its unsubscribe link, like every
 * other, stopped ALL email to that person, receipts and payment notices
 * included. A worker restarted between 13:00 and 14:00 UTC sent it twice. The
 * monthly letter was never saved (its table had no unique index for the save to
 * use), so nobody got one; its text was titled with the month it was written in,
 * and could tell a customer their account "has early warning signals".
 *
 * Real database, the real email service, the real unsubscribe route, the real
 * stored choices. Stand-ins: the SES client, and the model that writes the
 * letter. Skips without ACREOS_REAL_DATABASE_URL.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, inArray, like } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
useRealDb("summaryEmails.realdb.test.ts");

const H = vi.hoisted(() => {
  process.env.AWS_ACCESS_KEY_ID = "test-only";
  process.env.AWS_SECRET_ACCESS_KEY = "test-only";
  process.env.AWS_SES_FROM_EMAIL = "no-reply@example.test";
  return { raw: [] as Array<{ to: string; text: string }>, asked: [] as string[], refuse: false };
});
vi.mock("@aws-sdk/client-ses", () => {
  class Command { constructor(public input: unknown) {} }
  return {
    SESClient: class {
      async send(cmd: { input: { Destinations?: string[]; RawMessage?: { Data: Buffer } } }) {
        if (H.refuse) throw Object.assign(new Error("Email address is not verified"), { name: "MessageRejected" });
        H.raw.push({ to: cmd.input.Destinations?.[0] ?? "", text: readable(String(cmd.input.RawMessage?.Data ?? "")) });
        return { MessageId: randomUUID() };
      }
    },
    SendEmailCommand: Command, SendRawEmailCommand: Command, GetSendQuotaCommand: Command,
  };
});
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
// The customer's own sending address. Our mail to them must not use it.
vi.mock("../../server/services/orgEmailIdentity", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  getIdentityForSend: async () => ({ fromAddress: "deals@customer.example.test", dkimDomain: "customer.example.test", dkimSelector: "s", dkimPrivateKey: "k" }),
}));
vi.mock("../../server/services/aiRouter", async (importActual) => ({
  ...(await importActual<Record<string, unknown>>()),
  routeCriticalTask: async (_task: string, system: string, context: string) => {
    H.asked.push(system, context);
    throw new Error("no model here");
  },
}));

/** The message with its transfer encodings undone, so words can be looked for. */
function readable(raw: string): string {
  const decoded = raw.replace(/Content-Transfer-Encoding: base64\r?\n\r?\n([A-Za-z0-9+/=\r\n]+)/g, (_m, b64: string) => Buffer.from(b64.replace(/\s/g, ""), "base64").toString("utf8"));
  const subject = decoded.replace(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/gi, (_m, b64: string) => Buffer.from(b64, "base64").toString("utf8"));
  return subject.replace(/=\r?\n/g, "").replace(/((?:=[0-9A-F]{2})+)/g, (hex: string) => Buffer.from(hex.replace(/=/g, ""), "hex").toString("utf8"));
}

const tag = `summary${randomUUID().slice(0, 8)}`;
const DAILY = "summary.daily_briefing";
const LETTER = "summary.monthly_letter";
const MORNING = new Date("2026-12-07T13:10:00Z");

describe.runIf(realDbAvailable)("the daily email and the monthly letter", () => {
  vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
  let db: typeof import("../../server/db").db;
  let S: typeof import("@shared/schema");
  let users: typeof import("@shared/models/auth").users;
  let clockAt: (at: Date) => void;
  const orgs: number[] = [];

  async function account(name: string) {
    const userId = randomUUID();
    const email = `${tag}-${name}@example.test`;
    await db.insert(users).values({ id: userId, email });
    const [org] = await db
      .insert(S.organizations)
      .values({ name: `${name} Land`, slug: `${tag}-${name}`, ownerId: userId, subscriptionStatus: "active", timezone: "America/Los_Angeles", createdAt: new Date("2026-06-01T00:00:00Z") })
      .returning();
    orgs.push(org.id);
    await db.insert(S.teamMembers).values({ organizationId: org.id, userId, email, displayName: "Ana", role: "owner", isActive: true });
    return { orgId: org.id, userId, email };
  }
  type Account = Awaited<ReturnType<typeof account>>;
  const lead = (orgId: number, firstName: string, more: Partial<typeof S.leads.$inferInsert> = {}) =>
    db.insert(S.leads).values({ organizationId: orgId, firstName, lastName: "Seller", score: 90, status: "new", state: "TX", ...more }).returning().then(([r]) => r);
  const parcel = (orgId: number, apn: string, more: Partial<typeof S.properties.$inferInsert> = {}) =>
    db.insert(S.properties).values({ organizationId: orgId, apn, county: "Travis", state: "TX", sizeAcres: "5", ...more }).returning().then(([r]) => r);
  const deal = (orgId: number, propertyId: number, more: Partial<typeof S.deals.$inferInsert> = {}) =>
    db.insert(S.deals).values({ organizationId: orgId, propertyId, type: "acquisition", status: "negotiating", ...more }).returning().then(([r]) => r);
  const mailTo = (email: string) => H.raw.filter((m) => m.to === email).map((m) => m.text);
  const morning = async () => (await import("../../server/jobs/autonomousDealMachine")).sendEnhancedMorningBriefings();
  const choose = async (a: Account, event: string, email: boolean) =>
    (await import("../../server/services/notificationPreferences")).notificationPrefsService.updatePreferences(a.userId, a.orgId, { overrides: { [event]: { email } } });
  const wants = async (a: Account, event: string) =>
    (await import("../../server/services/notificationPreferences")).notificationPrefsService.shouldNotify(a.userId, a.orgId, event, "email");
  const app = async () => {
    const e = express();
    (await import("../../server/routes-deliverability")).registerDeliverabilityRoutes(e);
    return e;
  };
  const linkIn = (mail: string) => /\/u\/([a-f0-9]{64})/.exec(mail)?.[1] ?? "";

  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    S = await import("@shared/schema");
    ({ users } = await import("@shared/models/auth"));
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    clockAt = (at) => setSimulatedClockOffset(at.getTime() - Date.now());
  });
  afterAll(async () => {
    if (!db) return;
    const { setSimulatedClockOffset } = await import("../../server/utils/clock");
    setSimulatedClockOffset(0);
    await db.delete(S.unsubscribeTokens).where(like(S.unsubscribeTokens.email, `${tag}-%`));
    await db.delete(S.emailSuppressions).where(like(S.emailSuppressions.email, `${tag}-%`));
    await deleteOrgRows(db, orgs);
    await db.delete(S.organizations).where(inArray(S.organizations.id, orgs));
    await db.delete(users).where(like(users.email, `${tag}-%`));
  });
  beforeEach(() => {
    H.raw.length = 0;
    H.asked.length = 0;
    H.refuse = false;
    clockAt(MORNING);
  });

  it("names the leads to call, and leaves out who said stop, sample data and the unscored", async () => {
    const a = await account("who");
    await lead(a.orgId, "Callable");
    await lead(a.orgId, "Stopped", { score: 99, doNotContact: true });
    await lead(a.orgId, "Revoked", { score: 98, optOutDate: new Date("2026-11-01T00:00:00Z") });
    await lead(a.orgId, "Demo", { score: 97, source: "sample_data" });
    await lead(a.orgId, "Removed", { score: 96, deletedAt: new Date("2026-11-01T00:00:00Z") });
    await lead(a.orgId, "Finished", { score: 95, status: "closed" });
    await lead(a.orgId, "Unscored", { score: null });
    await lead(a.orgId, "<b>Quoted</b>", { score: 70, state: null });
    // Warm and quiet since October: one who may be written to, one who may not.
    const quiet = { score: 60, lastContactedAt: new Date("2026-10-01T00:00:00Z") };
    await lead(a.orgId, "Quiet", quiet);
    await lead(a.orgId, "QuietStopped", { ...quiet, doNotContact: true });

    await morning();
    const [mail] = mailTo(a.email);
    expect(mail).toContain("Callable Seller");
    expect(mail).toContain("&lt;b&gt;Quoted&lt;/b&gt; Seller");
    // Highest score first, though the lower one was added later.
    expect(mail.indexOf("Callable Seller")).toBeLessThan(mail.indexOf("Quoted&lt;/b&gt; Seller"));
    for (const name of ["Stopped", "Revoked", "Demo", "Removed", "Finished", "Unscored", "QuietStopped"]) expect(mail, name).not.toContain(name);
    expect(mail).toContain("Re-engage 1 warm lead(s)");
    expect(mail).toMatch(/>1<\/div>\s*<div[^>]*>Hot Leads</);
    // No county is on file for a lead: the line starts with the state, or with why.
    expect(mail).not.toContain(">, TX");
    expect(mail).toContain(">TX · High score<");
    expect(mail).not.toContain("Touch #");
    expect(mail).not.toContain("Atlas");
  });

  it("counts open deals only, and a closing by the account's own day", async () => {
    const a = await account("deals");
    const real = await parcel(a.orgId, "R-1");
    const sample = await parcel(a.orgId, "SAMPLE-1");
    // Evening of December 7 in California is December 8 in UTC.
    clockAt(new Date("2026-12-08T04:00:00Z"));
    await deal(a.orgId, real.id, { closingDate: new Date("2026-12-07T00:00:00Z") });
    await deal(a.orgId, real.id, { closingDate: new Date("2026-12-14T00:00:00Z") });
    await deal(a.orgId, real.id, { closingDate: new Date("2026-12-15T00:00:00Z") });
    await deal(a.orgId, real.id, { status: "deleted" });
    await deal(a.orgId, real.id, { status: "closed" });
    await deal(a.orgId, sample.id);
    await morning();
    const [mail] = mailTo(a.email);
    expect(mail).toMatch(/>3<\/div>\s*<div[^>]*>Active Deals</);
    expect(mail).toContain("2 deal(s) closing this week");
    expect(mail).toContain("Monday, December 7, 2026");
  });

  it("goes once a day however often the job runs, and a refused one is tried again", async () => {
    const a = await account("once");
    H.refuse = true;
    await morning();
    expect(mailTo(a.email)).toHaveLength(0);
    H.refuse = false;
    await morning();
    await lead(a.orgId, "Arrived"); // the email would now read differently
    // Passed over, not refused at the door: a run with nothing to do reports no failure.
    expect((await morning()).failed).toBe(0);
    clockAt(new Date("2026-12-07T14:10:00Z"));
    await morning();
    expect(mailTo(a.email)).toHaveLength(1);
    clockAt(new Date("2026-12-08T13:10:00Z"));
    await morning();
    expect(mailTo(a.email)).toHaveLength(2);
  });

  it("has a switch, and comes from us rather than from the customer's own address", async () => {
    const on = await account("on");
    const off = await account("off");
    await choose(off, DAILY, false);
    await morning();
    expect(mailTo(off.email)).toHaveLength(0);
    const [mail] = mailTo(on.email);
    expect(mail).toContain("no-reply@example.test");
    expect(mail).not.toContain("deals@customer.example.test");
    expect(mail).toContain("“Your daily email” is on in Settings".replace(/[“”]/g, (q) => (q === "“" ? "&ldquo;" : "&rdquo;")));
    expect(mail).not.toContain("contact in our CRM system");
  });

  it("its link turns off this email and nothing else, as often as it is used", async () => {
    const a = await account("link");
    await choose(a, "lead.responded", false);
    await morning();
    const token = linkIn(mailTo(a.email)[0]);
    const server = await app();
    const page = await request(server).get(`/u/${token}`);
    expect(page.status).toBe(200);
    expect(page.text).toContain("Your other emails stay on");
    expect(await wants(a, DAILY)).toBe(false);
    expect(await wants(a, LETTER)).toBe(true);
    expect(await wants(a, "lead.responded")).toBe(false);
    expect(await db.select().from(S.emailSuppressions).where(eq(S.emailSuppressions.email, a.email))).toEqual([]);

    // Switched on again, an older email's button still works.
    await choose(a, DAILY, true);
    expect((await request(server).post(`/u/${token}`)).status).toBe(200);
    expect(await wants(a, DAILY)).toBe(false);

    // Every other email to them still carries the link that stops everything.
    const { emailService } = await import("../../server/services/emailService");
    await emailService.sendEmail({ to: a.email, subject: "Other", html: "<p>Hello</p>", organizationId: a.orgId, purpose: "system" });
    const other = linkIn(mailTo(a.email)[1]);
    expect(other).not.toBe(token);
    expect((await request(server).get(`/u/${other}`)).text).toContain("unsubscribed");
    expect(await db.select().from(S.emailSuppressions).where(eq(S.emailSuppressions.email, a.email))).toHaveLength(1);
  });

  it("a teammate's sign-in under another address is the one switched off", async () => {
    const a = await account("teamaddress");
    const work = `${tag}-work@example.test`;
    await db.update(S.teamMembers).set({ email: work }).where(eq(S.teamMembers.organizationId, a.orgId));
    await morning();
    await request(await app()).get(`/u/${linkIn(mailTo(work)[0])}`);
    expect(await wants(a, DAILY)).toBe(false);
  });

  it("the letter is about last month's own records, and never about who may leave", async () => {
    clockAt(new Date("2027-01-01T15:10:00Z"));
    const a = await account("letter");
    const dec = new Date("2026-12-10T12:00:00Z");
    await lead(a.orgId, "Real", { createdAt: dec });
    await lead(a.orgId, "Demo", { createdAt: dec, source: "sample_data" });
    const real = await parcel(a.orgId, "R-1", { createdAt: dec });
    await parcel(a.orgId, "R-2", { createdAt: dec, status: "deleted" });
    const sample = await parcel(a.orgId, "SAMPLE-1", { createdAt: dec });
    // Closed in December and edited in January; two closed in November and edited in December.
    await deal(a.orgId, real.id, { status: "closed", closingDate: new Date("2026-12-20T00:00:00Z"), updatedAt: new Date("2027-01-01T01:00:00Z") });
    for (let i = 0; i < 2; i++) await deal(a.orgId, real.id, { status: "closed", closingDate: new Date("2026-11-20T00:00:00Z"), updatedAt: dec });
    await deal(a.orgId, sample.id, { status: "closed", closingDate: dec });
    await deal(a.orgId, real.id);
    await deal(a.orgId, sample.id);
    await db.insert(S.churnRiskScores).values({ organizationId: a.orgId, riskScore: 95, riskBand: "critical" });

    const { generateCustomerLetter, deliverCustomerLetter } = await import("../../server/services/customerNarrative");
    const letter = await generateCustomerLetter(a.orgId);
    expect(letter.monthKey).toBe("2026-12");
    expect(letter.letterMarkdown).toContain("You added 1 lead, 1 property, and closed 1 deal. You have 1 deal still in the pipeline.");
    const seen = [letter.letterMarkdown, letter.recommendedAction, JSON.stringify(letter.summary), ...H.asked].join("\n");
    expect(seen).not.toMatch(/churn|warning signal|get on a (?:quick )?call/i);

    expect((await deliverCustomerLetter(a.orgId, "2026-12")).success).toBe(true);
    const [mail] = mailTo(a.email);
    expect(mail).toContain("Subject: Your December 2026 at letter Land");
    expect(mail).not.toContain("/my-letter");
    await request(await app()).get(`/u/${linkIn(mail)}`);
    expect(await wants(a, LETTER)).toBe(false);
    expect(await wants(a, DAILY)).toBe(true);
  });

  it("the letter respects its switch", async () => {
    clockAt(new Date("2027-01-01T15:10:00Z"));
    const a = await account("letteroff");
    await choose(a, LETTER, false);
    const { generateCustomerLetter, deliverCustomerLetter } = await import("../../server/services/customerNarrative");
    await generateCustomerLetter(a.orgId);
    expect(await deliverCustomerLetter(a.orgId, "2026-12")).toMatchObject({ success: false, skipped: "turned off in Settings" });
    expect(mailTo(a.email)).toHaveLength(0);
  });

  it("the monthly run carries on where it stopped, and skips who joined after the month", async () => {
    // Its own month, long before any other test's accounts.
    const a = await account("resume");
    const written = await account("written");
    const late = await account("late");
    await db.update(S.organizations).set({ createdAt: new Date("2019-01-15T00:00:00Z") }).where(inArray(S.organizations.id, [a.orgId, written.orgId]));
    await db.update(S.organizations).set({ createdAt: new Date("2019-02-02T00:00:00Z") }).where(eq(S.organizations.id, late.orgId));
    await db.insert(S.customerLetters).values({ organizationId: written.orgId, monthKey: "2019-01", letterMarkdown: "# Written before the restart", summaryJson: {}, status: "draft" });
    const { runMonthlyCustomerLetters, getCustomerLetter } = await import("../../server/services/customerNarrative");
    await runMonthlyCustomerLetters("2019-01");
    expect(mailTo(a.email)).toHaveLength(1);
    expect(mailTo(written.email)[0]).toContain("Written before the restart");
    expect(await getCustomerLetter(late.orgId, "2019-01")).toBeNull();
    await runMonthlyCustomerLetters("2019-01");
    expect(mailTo(a.email)).toHaveLength(1);
    expect(mailTo(written.email)).toHaveLength(1);
  });

  it("letters are due on the 1st from 15:00 UTC until the day ends", async () => {
    const { monthlyLettersDue } = await import("../../server/services/customerNarrative");
    const due = (at: string) => monthlyLettersDue(new Date(at));
    expect(["2027-02-01T14:59:00Z", "2027-02-01T15:00:00Z", "2027-02-01T23:59:00Z", "2027-02-02T00:00:00Z"].map(due)).toEqual([false, true, true, false]);
  });

  it("the team's aging list leaves out a lead who said stop", async () => {
    const a = await account("aging");
    const old = { createdAt: new Date("2026-10-01T00:00:00Z") };
    const open = await lead(a.orgId, "Open", old);
    await lead(a.orgId, "Stopped", { ...old, doNotContact: true });
    const { alertingService } = await import("../../server/services/alerting");
    expect((await alertingService.getAgingLeads(a.orgId)).map((l) => l.id)).toEqual([open.id]);
  });
});
