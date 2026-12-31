/**
 * The inbox's starred view reads the whole mailbox, not the newest 50 emails.
 *
 * `GET /api/inbox` and `GET /api/inbox/unified` used to fetch the newest 50
 * unarchived emails and THEN keep the starred ones, so a starred email older
 * than the 50th newest never reached the Starred tab, and the tab could read
 * "No starred messages" while the mailbox held starred mail. Both routes now
 * filter in SQL before the limit; `/unified` also returns `emailTotal`, the
 * count of matching emails over the whole mailbox.
 *
 * The book org holds 60 unstarred emails (newest), 3 starred emails older than
 * all of them, and 1 archived starred email. Another org holds 2 starred.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import express from "express";
import request from "supertest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (orig) => ({
  ...(await orig<typeof import("../../server/auth")>()),
  isAuthenticated: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_req: any, _res: any, next: any) => next() }));

useRealDb("inboxStarredWholeMailbox");

const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;
const MIN = 60 * 1000;

type Email = { id: number; organizationId: number; subject: string; isStarred: boolean; isArchived: boolean };

describeReal("inbox starred view over the whole mailbox (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let bookOrg = 0;
  let otherOrg = 0;
  let app: express.Express;
  let org = 0;

  const get = async (path: string) => {
    const res = await request(app).get(path);
    expect(res.status, path).toBe(200);
    return res.body;
  };

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    const newOrg = async (tag: string) =>
      (
        await db
          .insert(schema.organizations)
          .values({ name: `Inbox ${tag} ${suffix}`, slug: `inbox-starred-${tag}-${suffix}`, ownerId: `inbox-starred-${tag}-${suffix}` })
          .returning()
      )[0].id;
    bookOrg = await newOrg("book");
    otherOrg = await newOrg("other");

    const now = Date.now();
    const email = (o: number, subject: string, minutesAgo: number, isStarred: boolean, isArchived = false) => ({
      organizationId: o,
      senderEmail: "seller@example.test",
      recipientEmail: "inbox@example.test",
      subject,
      isStarred,
      isArchived,
      receivedAt: new Date(now - minutesAgo * MIN),
    });
    await db.insert(schema.inboxMessages).values([
      ...Array.from({ length: 60 }, (_, i) => email(bookOrg, `plain-${i}`, 1 + i, false)),
      ...Array.from({ length: 3 }, (_, i) => email(bookOrg, `starred-${i}`, 10_000 + i, true)),
      email(bookOrg, "starred-archived", 5, true, true),
      ...Array.from({ length: 2 }, (_, i) => email(otherOrg, `other-${i}`, 2, true)),
    ]);

    const { registerCommunicationRoutes } = await import("../../server/routes-communications");
    app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: org, name: "Inbox", settings: {} };
      req.organizationId = org;
      req.user = { id: "inbox-starred-user" };
      next();
    });
    registerCommunicationRoutes(app);
  }, 60_000);

  afterAll(async () => {
    if (!db || !bookOrg) return;
    const { inArray } = drizzle;
    const orgs = [bookOrg, otherOrg];
    await db.delete(schema.inboxMessages).where(inArray(schema.inboxMessages.organizationId, orgs));
    await db.delete(schema.conversations).where(inArray(schema.conversations.organizationId, orgs));
    await db.delete(schema.leads).where(inArray(schema.leads.organizationId, orgs));
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgs));
  }, 60_000);

  it("the unified starred view holds every unarchived starred email, however old", async () => {
    org = bookOrg;
    const b = await get("/api/inbox/unified?channel=email&isStarred=true&isArchived=false");
    expect((b.emails as Email[]).map((e) => e.subject)).toEqual(["starred-0", "starred-1", "starred-2"]);
    expect(b.emailTotal).toBe(3);
  });

  it("the unified list counts the whole mailbox while it lists the newest 50", async () => {
    org = bookOrg;
    const b = await get("/api/inbox/unified?channel=email&isArchived=false");
    expect(b.emails).toHaveLength(50);
    expect((b.emails as Email[])[0].subject).toBe("plain-0");
    expect(b.emailTotal).toBe(63);
    expect((b.emails as Email[]).every((e) => e.organizationId === bookOrg)).toBe(true);
  });

  it("the legacy list filters starred before its limit too", async () => {
    org = bookOrg;
    const rows = (await get("/api/inbox?isStarred=true&isArchived=false")) as Email[];
    expect(rows.map((e) => e.subject)).toEqual(["starred-0", "starred-1", "starred-2"]);
  });

  it("an unparseable or zero limit is the default page, never the whole mailbox", async () => {
    org = bookOrg;
    expect(await get("/api/inbox?isArchived=false&limit=abc")).toHaveLength(50);
    expect(await get("/api/inbox?isArchived=false&limit=0")).toHaveLength(50);
    expect(await get("/api/inbox?isArchived=false&limit=7")).toHaveLength(7);
  });

  it("the SMS-only view counts no email", async () => {
    org = bookOrg;
    const b = await get("/api/inbox/unified?channel=sms");
    expect(b.emails).toEqual([]);
    expect(b.emailTotal).toBe(0);
  });

  // Read, starred and archived are states of an email. A text conversation has
  // none, so "All channels" listed every one of them under all three tabs.
  it("with all channels, the unread, starred and archived views hold no texts", async () => {
    org = bookOrg;
    const [lead] = await db.insert(schema.leads).values({ organizationId: bookOrg, firstName: "Tex", lastName: "Ter", type: "seller" }).returning();
    await db.insert(schema.conversations).values({ organizationId: bookOrg, leadId: lead.id, channel: "sms", lastMessageAt: new Date() });
    const texts = async (query: string) => (await get(`/api/inbox/unified?${query}`)).smsConversations.length;
    expect(await texts("channel=all&isArchived=false")).toBe(1);
    expect(await texts("channel=all&isRead=false&isArchived=false")).toBe(0);
    expect(await texts("channel=all&isStarred=true&isArchived=false")).toBe(0);
    expect(await texts("channel=all&isArchived=true")).toBe(0);
    // The SMS tab has no status tabs; one left chosen elsewhere hides nothing.
    expect(await texts("channel=sms&isRead=false&isArchived=false")).toBe(1);
  });

  // The archive dialog said an email could be brought back; no route did it.
  it("an archived email goes back to the inbox, and only for its own organization", async () => {
    org = bookOrg;
    const [row] = await db
      .insert(schema.inboxMessages)
      .values({ organizationId: bookOrg, senderEmail: "s@example.test", recipientEmail: "inbox@example.test", subject: "undo-me", isRead: true, isStarred: true, isArchived: true, receivedAt: new Date(Date.now() - 20_000 * MIN) })
      .returning();
    const inInbox = async () => ((await get("/api/inbox/unified?channel=email&isStarred=true&isArchived=false")).emails as Email[]).some((e) => e.id === row.id);
    expect(await inInbox()).toBe(false);

    org = otherOrg;
    expect((await request(app).post(`/api/inbox/${row.id}/unarchive`)).status).toBe(404);
    org = bookOrg;
    expect(await inInbox()).toBe(false);

    expect((await request(app).post(`/api/inbox/${row.id}/unarchive`)).status).toBe(200);
    expect(await inInbox()).toBe(true);
    expect((await request(app).post(`/api/inbox/${row.id}/archive`)).status).toBe(200);
    expect(await inInbox()).toBe(false);
    expect((await request(app).post("/api/inbox/not-a-number/unarchive")).status).toBe(404);
  });
});
