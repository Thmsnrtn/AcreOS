/**
 * An uploaded message history says whose words are whose, and when (2026-12-31).
 *
 * "Sent" was not a direction the importer knew, so the customer's own text was
 * stored as the seller's; a date under "Date" was not read, so it was stored as
 * said today. Together they read as "this person texted us within a day", which
 * is the one thing that lets a text go out with no written consent. Runs the
 * real worker and the real reply lookup against a real database.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("messageHistoryImport.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/services/solene/verifyQueue", () => ({ enqueueVerifyDispatch: vi.fn(), buildImportVerifyCriteria: vi.fn() }));

const tag = `msgi${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
let db: typeof import("../../server/db").db;
let s: typeof import("../../shared/schema");
let orm: typeof import("drizzle-orm");
let jobs: typeof import("../../server/services/migrationJobs");
let storage: typeof import("../../server/storage").storage;
const orgs: number[] = [];
let org = 0;
let n = 0;

async function lead(over: Record<string, unknown> = {}) {
  n++;
  const phone = `512555${String(1000 + n)}`;
  const [row] = await db.insert(s.leads)
    .values({ organizationId: org, firstName: "Jane", lastName: tag, email: `jane${n}@${tag}.test`, phone, phoneNormalized: phone, ...over } as never)
    .returning();
  return row;
}

async function upload(header: string, ...rows: string[]) {
  const [job] = await db.insert(s.importJobs)
    .values({ organizationId: org, userId: `${tag}-u`, kind: "communications", status: "running", filename: "m.csv", payloadBytes: Buffer.from([header, ...rows].join("\n")), heartbeatAt: new Date() } as never)
    .returning();
  await jobs.runImportJob(job);
  return (await jobs.getImportJob(org, job.id))!;
}

const thread = async (leadId: number) =>
  db.select({ direction: s.messages.direction, sender: s.messages.sender, content: s.messages.content, at: s.messages.createdAt, last: s.conversations.lastMessageAt, channel: s.conversations.channel })
    .from(s.messages).innerJoin(s.conversations, orm.eq(s.messages.conversationId, s.conversations.id))
    .where(orm.eq(s.conversations.leadId, leadId)).orderBy(s.messages.createdAt);

const HEAD = "leadEmail,channel,body,sentAt,direction";
const dayAgo = () => new Date(Date.now() - 86_400_000);
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

describe.runIf(realDbAvailable)("importing a message history", () => {
  beforeAll(async () => {
    ({ db } = await import("../../server/db"));
    s = await import("../../shared/schema");
    orm = await import("drizzle-orm");
    jobs = await import("../../server/services/migrationJobs");
    ({ storage } = await import("../../server/storage"));
    for (const name of ["a", "b"]) {
      const [row] = await db.insert(s.organizations)
        .values({ name: `${tag}${name}`, slug: `${tag}${name}`, ownerId: `${tag}-u${name}`, subscriptionTier: "scale", timezone: "America/Chicago" } as never).returning();
      orgs.push(row.id);
    }
    org = orgs[0];
  }, 120_000);

  afterAll(async () => {
    await deleteOrgRows(db, orgs);
    await (await import("../../server/db")).pool.end();
  });

  it("keeps the customer's own texts as theirs, on the day they were sent", async () => {
    const jane = await lead();
    const job = await upload(
      "Email,Channel,Message,Date,Direction",
      `${jane.email},Text,Still thinking about the ten acres?,"3/14/2025, 4:05 PM",Sent`,
      `${jane.email},SMS,Maybe in the spring,2025-03-14T21:30:00Z,Received`,
    );
    expect(job).toMatchObject({ status: "completed", successCount: 2, errorCount: 0 });
    const said = await thread(jane.id);
    expect(said.map((m) => [m.direction, m.sender, m.channel, m.at!.toISOString()])).toEqual([
      ["outbound", "human", "sms", "2025-03-14T21:05:00.000Z"],
      ["inbound", "lead", "sms", "2025-03-14T21:30:00.000Z"],
    ]);
    expect(said[0].last!.toISOString()).toBe("2025-03-14T21:30:00.000Z");
  });

  it("refuses, by row and reason, what it can't place", async () => {
    const jane = await lead();
    const job = await upload(HEAD, `${jane.email},sms,hi,,received`, `${jane.email},sms,hi,2025-01-02,`, `${jane.email},sms,hi,2025-01-02,both`, `nobody@${tag}.test,sms,hi,2025-01-02,sent`);
    expect(job).toMatchObject({ status: "completed", successCount: 0, errorCount: 4 });
    expect(job.errors!.map((e) => e.row)).toEqual([2, 3, 4, 5]);
    expect(job.errors!.map((e) => e.error).join(" | ")).toMatch(/date is empty.*direction is empty.*"both" isn't one we know.*No lead has the email address/);
    expect(await thread(jane.id)).toEqual([]);
  });

  it("an uploaded text is never the text a reply answers", async () => {
    const jane = await lead();
    await upload(HEAD, `${jane.email},sms,call me,${minutesAgo(5)},received`);
    expect(await thread(jane.id)).toHaveLength(1);
    expect(await storage.latestInboundSmsFrom(org, jane.phone!, dayAgo())).toBeNull();
    // A text we really received still is.
    const [convo] = await db.select().from(s.conversations).where(orm.eq(s.conversations.leadId, jane.id));
    await db.insert(s.messages).values({ organizationId: org, conversationId: convo.id, direction: "inbound", sender: "lead", content: "yes", status: "received" });
    expect(await storage.latestInboundSmsFrom(org, jane.phone!, dayAgo())).toMatchObject({ body: "yes" });
  });

  it("finds a lead whatever the capitals, and never a deleted one", async () => {
    const mixed = await lead({ email: `Mixed.Case@${tag}.Test` });
    const gone = await lead({ email: `gone@${tag}.test`, deletedAt: new Date() });
    const job = await upload(HEAD, `mixed.case@${tag}.test,email,hello,2025-01-02,received`, `gone@${tag}.test,email,hello,2025-01-02,received`);
    expect(job).toMatchObject({ successCount: 1, errorCount: 1 });
    expect(await thread(mixed.id)).toHaveLength(1);
    expect(await thread(gone.id)).toEqual([]);
  });

  it("uploading the file again adds only what is new, and keeps a message that was really sent twice", async () => {
    const jane = await lead();
    const row = `${jane.email},sms,ok,2025-01-02 10:00,received`;
    expect(await upload(HEAD, row, row)).toMatchObject({ successCount: 2, duplicatesSkipped: 0 });
    const again = await upload(HEAD, row, row, `${jane.email},sms,ok,2025-01-02 10:00,sent`, `${jane.email},sms,see you then,2025-01-02 10:00,received`);
    expect(again).toMatchObject({ successCount: 2, duplicatesSkipped: 2, errorCount: 0 });
    expect(await thread(jane.id)).toHaveLength(4);
    // One "ok" on file and two in the file: one was there, one is new.
    const ann = await lead();
    const one = `${ann.email},sms,ok,2025-01-02 10:00,received`;
    await upload(HEAD, one);
    expect(await upload(HEAD, one, one)).toMatchObject({ successCount: 1, duplicatesSkipped: 1 });
  });

  it("a message already in the account, uploaded from our own export, is not added twice", async () => {
    const jane = await lead();
    const [convo] = await db.insert(s.conversations).values({ organizationId: org, leadId: jane.id, channel: "email", status: "active" }).returning();
    await db.insert(s.messages).values({ organizationId: org, conversationId: convo.id, direction: "inbound", sender: "lead", content: "hello", status: "received" });
    const [m] = await db.select().from(s.messages).where(orm.eq(s.messages.conversationId, convo.id));
    const job = await upload("leadEmail,channel,direction,content,createdAt", `${jane.email},email,inbound,hello,${m.createdAt!.toISOString()}`);
    expect(job).toMatchObject({ successCount: 0, duplicatesSkipped: 1 });
  });

  it("a lead whose last word in the history was STOP is marked do not contact", async () => {
    const later = { tcpaConsent: true, consentDate: new Date("2026-01-01") };
    const [stopped, back, since, ticked] = [await lead(), await lead(), await lead({ ...later, consentSource: "website" }), await lead({ ...later, consentSource: "manual" })];
    const job = await upload(
      HEAD,
      `${stopped.email},sms,STOP,2025-02-02 10:00,received`,
      `${stopped.email},sms,do you still own it?,2025-02-01 10:00,sent`,
      `${back.email},sms,START,2025-02-03 10:00,received`,
      `${back.email},sms,STOP,2025-02-02 10:00,received`,
      `${since.email},sms,STOP,2025-02-02 10:00,received`,
      `${ticked.email},sms,STOP,2025-02-02 10:00,received`,
    );
    expect(job).toMatchObject({ successCount: 6, errorCount: 0, result: { optedOut: 2 } });
    const flag = async (id: number) => (await storage.getLead(org, id))!;
    expect(await flag(stopped.id)).toMatchObject({ doNotContact: true, tcpaConsent: false, optOutReason: expect.stringContaining("imported text of 2025-02-02") });
    expect((await flag(back.id)).doNotContact).toBeFalsy();
    expect(await flag(since.id)).toMatchObject({ tcpaConsent: true });
    // A box ticked by hand isn't written consent, so their STOP stands.
    expect(await flag(ticked.id)).toMatchObject({ doNotContact: true, tcpaConsent: false });
    // The customer saying "stop" is not the seller saying it.
    const mine = await lead();
    expect(await upload(HEAD, `${mine.email},sms,STOP,2025-02-02 10:00,sent`)).toMatchObject({ result: { optedOut: 0 } });
    expect((await flag(mine.id)).doNotContact).toBeFalsy();
  });

  // The audit of 2026-12-31: a date with no year was read as 2001, older than any permission, so the STOP was ignored.
  it("a STOP whose date has no year is left out and listed, not filed under 2001", async () => {
    const jane = await lead({ tcpaConsent: true, consentDate: new Date("2026-01-01"), consentSource: "website" });
    const job = await upload(HEAD, `${jane.email},sms,STOP,"Mar 14, 4:05 PM",received`);
    expect(job).toMatchObject({ successCount: 0, errorCount: 1, errors: [{ row: 2, error: expect.stringContaining("can't be read") }] });
    expect(await thread(jane.id)).toEqual([]);
  });

  it("a STOP from a lead with no phone number is named, and counts once the number is there", async () => {
    const jane = await lead({ phone: null, phoneNormalized: null });
    const row = `${jane.email},sms,STOP,2025-02-02 10:00,received`;
    expect(await upload(HEAD, row)).toMatchObject({ successCount: 1, result: { optedOut: 0, stopsWithoutPhone: [jane.email] } });
    await storage.updateLead(jane.id, { phone: "5125557777" }, org);
    expect(await upload(HEAD, row)).toMatchObject({ duplicatesSkipped: 1, result: { optedOut: 1, stopsWithoutPhone: [] } });
    expect((await storage.getLead(org, jane.id))!.doNotContact).toBe(true);
  });

  it("a number too short to be one marks nobody, and says so instead of counting them", async () => {
    const jane = await lead({ phone: "555", phoneNormalized: null });
    expect(await upload(HEAD, `${jane.email},sms,STOP,2025-02-02 10:00,received`)).toMatchObject({ successCount: 1, result: { optedOut: 0, stopsWithoutPhone: [jane.email] } });
    expect((await storage.getLead(org, jane.id))!.doNotContact).toBe(false);
  });

  it("names the first fifty with no number, and counts the rest", async () => {
    const people = await Promise.all(Array.from({ length: 53 }, () => lead({ phone: null, phoneNormalized: null })));
    const { result } = await upload(HEAD, ...people.map((p) => `${p.email},sms,STOP,2025-02-02 10:00,received`));
    expect(result).toMatchObject({ optedOut: 0, moreStopsWithoutPhone: 3 });
    expect((result as { stopsWithoutPhone: string[] }).stopsWithoutPhone).toHaveLength(50);
  });

  it("never files one company's messages under another's lead", async () => {
    const [theirs] = await db.insert(s.leads).values({ organizationId: orgs[1], firstName: "T", lastName: tag, email: `theirs@${tag}.test` } as never).returning();
    expect(await upload(HEAD, `theirs@${tag}.test,email,hi,2025-01-02,received`)).toMatchObject({ successCount: 0, errorCount: 1 });
    expect(await thread(theirs.id)).toEqual([]);
  });
});
