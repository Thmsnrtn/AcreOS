/**
 * "Responses" on a campaign counts logged replies, on a real database.
 *
 * Direct mail counted every mailed lead whose row was edited within 30 days of
 * the letter, so tagging 500 leads read as 500 responses at 100%. Everywhere
 * else the figure was `campaigns.total_responded`, whose only writer is a route
 * no client calls. This runs the real handlers over real rows: an edited lead
 * is not a response, a logged one is, and no reply logged is not a 0%.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("campaignRepliesAreLogged.realdb.test.ts");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const tag = `crl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const DAY = 86_400_000;
const SENT = new Date(Date.now() - 40 * DAY);
const after = (days: number) => new Date(SENT.getTime() + days * DAY);
const orgs: number[] = [];
let mail = 0; // direct mail campaign with replies
let quiet = 0; // direct mail campaign, edited leads, nothing logged
let texts = 0; // sms campaign

type Handler = (req: unknown, res: unknown) => Promise<unknown>;
const routes: Array<{ method: string; path: string; args: unknown[] }> = [];
async function get(path: string, id?: number, org = orgs[0]): Promise<any> {
  const r = routes.find((x) => x.method === "get" && x.path === path);
  expect(r, path).toBeDefined();
  const res: any = { statusCode: 200 };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: unknown) => ((res.body = b), res);
  await (r!.args[r!.args.length - 1] as Handler)({ params: { id: String(id) }, query: {}, organization: { id: org } }, res);
  expect(res.statusCode, JSON.stringify(res.body)).toBe(200);
  return res.body;
}

describe.runIf(realDbAvailable)("campaign responses are logged replies (real database)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    const app: Record<string, unknown> = {};
    for (const m of ["get", "post", "patch", "put", "delete", "use"]) {
      app[m] = (path: string, ...args: unknown[]) => routes.push({ method: m, path, args });
    }
    (await import("../../server/routes-campaigns")).registerCampaignRoutes(app as never);
    (await import("../../server/routes-admin")).registerAdminRoutes(app as never);

    for (const k of ["a", "b"]) {
      const [o] = await db.insert(s.organizations).values({ name: `${tag}-${k}`, slug: `${tag}-${k}`, ownerId: `${tag}-${k}` }).returning();
      orgs.push(o.id);
    }
    const [org, other] = orgs;
    const campaign = async (name: string, type: string, totalSent: number) =>
      (await db.insert(s.campaigns).values({ organizationId: org, name, type, status: "active", totalSent, totalResponded: 0 }).returning())[0].id;
    mail = await campaign("Letters", "direct_mail", 5);
    quiet = await campaign("Quiet letters", "direct_mail", 2);
    texts = await campaign("Texts", "sms", 2);

    // Every lead is past "new" and was edited two days after the letter: under
    // the old rule each of them was a response.
    const lead = async (firstName: string) =>
      (await db.insert(s.leads).values({ organizationId: org, firstName, lastName: "Owner", status: "contacted", updatedAt: after(2) }).returning())[0].id;
    const order = async (campaignId: number, leadIds: Array<[number, string]>) => {
      const sent = leadIds.filter(([, st]) => st === "sent").length;
      const [o] = await db.insert(s.mailingOrders).values({ organizationId: org, campaignId, mailType: "letter", totalPieces: leadIds.length, sentPieces: sent, totalCost: 500, status: "completed" }).returning();
      for (const [leadId, status] of leadIds) {
        await db.insert(s.mailingOrderPieces).values({
          mailingOrderId: o.id, leadId, recipientName: "Owner", recipientAddressLine1: "1 Main", recipientCity: "Reno", recipientState: "NV",
          recipientZipCode: "89501", status, createdAt: SENT,
        });
      }
    };
    const act = (leadId: number, type: string, createdAt: Date, organizationId = org) =>
      db.insert(s.leadActivities).values({ leadId, organizationId, type, description: `${type} note`, createdAt });

    const [texted, called, logged, edited, late, failed, early] = [
      await lead("Texted"), await lead("Called"), await lead("Logged"), await lead("Edited"), await lead("Late"), await lead("Failed"), await lead("Early"),
    ];
    await order(mail, [[texted, "sent"], [called, "sent"], [logged, "sent"], [edited, "sent"], [late, "sent"], [failed, "failed"], [failed, "pending"], [failed, "processing"], [early, "sent"]]);
    await act(texted, "sms_received", after(3));
    await act(texted, "email_received", after(4)); // the same lead twice is one response
    await act(called, "phone_response", after(29));
    await db.insert(s.campaignResponses).values({ organizationId: org, leadId: logged, campaignId: mail, channel: "webform", responseDate: after(5) });
    await act(edited, "email_sent", after(1)); // ours, not theirs
    await act(edited, "phone_outcome", after(1));
    await act(edited, "sms_received", after(3), other); // another account's row
    await act(late, "sms_received", after(31));
    await act(early, "sms_received", after(-1));
    await act(failed, "sms_received", after(3)); // never got a letter: refused, or still waiting to go out

    await order(quiet, [[edited, "sent"], [late, "sent"]]);

    await db.insert(s.campaignDeliveryEvents).values([
      { campaignId: texts, leadId: called, channel: "sms", status: "sent", sentAt: SENT },
      { campaignId: texts, leadId: failed, channel: "sms", status: "failed", sentAt: SENT },
    ]);
  });

  afterAll(async () => {
    const { db } = await import("../../server/db");
    const { sql } = await import("drizzle-orm");
    for (const org of orgs) {
      await db.execute(sql`DELETE FROM campaign_delivery_events WHERE campaign_id IN (SELECT id FROM campaigns WHERE organization_id = ${org})`);
      await db.execute(sql`DELETE FROM mailing_order_pieces WHERE mailing_order_id IN (SELECT id FROM mailing_orders WHERE organization_id = ${org})`);
      await db.execute(sql`DELETE FROM mailing_orders WHERE organization_id = ${org}`);
      await db.execute(sql`DELETE FROM campaign_responses WHERE organization_id = ${org}`);
      await db.execute(sql`DELETE FROM lead_activities WHERE organization_id = ${org}`);
    }
    for (const org of orgs) {
      await db.execute(sql`DELETE FROM campaigns WHERE organization_id = ${org}`);
      await db.execute(sql`DELETE FROM leads WHERE organization_id = ${org}`);
      await db.execute(sql`DELETE FROM organizations WHERE id = ${org}`);
    }
  });

  // 2026-12-31: the weekly email printed each campaign's all-time total (9 sent, 4 replied,
  // here) under a one-week heading, every week.
  it("the weekly digest counts only what went out, and who replied, in its week", async () => {
    const { db } = await import("../../server/db");
    const s = await import("@shared/schema");
    const { eq, inArray } = await import("drizzle-orm");
    const { digestService } = await import("../../server/services/digest");
    const [org, other] = orgs;
    const week = async (o = org) => (await digestService.generateWeeklyDigest(o)).campaigns;
    expect(await week()).toEqual({ sent: 0, responded: 0 });

    const ago = (days: number) => new Date(Date.now() - days * DAY);
    const made = await db.insert(s.leads).values(["Old text", "New text", "Failed text"].map((firstName) => ({ organizationId: org, firstName, lastName: "Owner" }))).returning();
    const [old, fresh, failed] = made.map((l) => l.id);
    const events = await db.insert(s.campaignDeliveryEvents).values([
      { campaignId: texts, leadId: old, channel: "sms", status: "sent", sentAt: ago(12) },
      { campaignId: texts, leadId: fresh, channel: "sms", status: "sent", sentAt: ago(2) },
      { campaignId: texts, leadId: failed, channel: "sms", status: "failed", sentAt: ago(2) },
    ]).returning();
    // An answer this week to something sent before it, twice, and an older one.
    await db.insert(s.leadActivities).values([1, 2, 9].map((days) => ({ organizationId: org, leadId: old, type: "sms_received", description: "yes", createdAt: ago(days) })));
    try {
      expect(await week()).toEqual({ sent: 1, responded: 1 });
      expect(await week(other)).toEqual({ sent: 0, responded: 0 });
      const html = digestService.formatDigestEmail(await digestService.generateWeeklyDigest(org));
      expect(html).toMatch(/<div class="stat-value">1<\/div>\s*<div class="stat-label">Sent<\/div>/);
    } finally {
      await db.delete(s.campaignDeliveryEvents).where(inArray(s.campaignDeliveryEvents.id, events.map((e) => e.id)));
      await db.delete(s.leadActivities).where(eq(s.leadActivities.leadId, old));
      await db.delete(s.leads).where(inArray(s.leads.id, [old, fresh, failed]));
    }
  });

  it("direct mail counts the three leads with a logged reply, not the edited ones", async () => {
    const a = await get("/api/campaigns/:id/mail-attribution", mail);
    // Texted (once), Called, Logged. Six pieces went out; one failed.
    expect(a).toMatchObject({ totalSent: 6, attributedResponses: 3, responseRate: 50 });
    expect(a.costPerResponse).toBeCloseTo(500 / 3 / 100, 6);
  });

  it("edited leads with nothing logged give no rate and no cost, not 100% and not 0%", async () => {
    const a = await get("/api/campaigns/:id/mail-attribution", quiet);
    expect(a).toMatchObject({ totalSent: 2, attributedResponses: 0, responseRate: null, costPerResponse: null });
  });

  it("the campaign list, the campaign and its analytics carry the same count, on every channel", async () => {
    const list = await get("/api/campaigns");
    expect(Object.fromEntries(list.map((c: any) => [c.id, c.totalResponded]))).toEqual({ [mail]: 3, [quiet]: 0, [texts]: 1 });
    expect((await get("/api/campaigns/:id", mail)).totalResponded).toBe(3);

    const a = await get("/api/campaigns/:id/analytics", mail);
    expect(a.metrics).toMatchObject({ responsesCount: 3, responseRate: "60.00", costPerResponse: null });
    expect(a.campaign.totalResponded).toBe(3);
    expect(a.responses.map((r: any) => [r.channel, r.content, r.responseDate])).toEqual([
      ["call", "phone_response note", after(29).toISOString()],
      ["webform", null, after(5).toISOString()],
      ["text", "sms_received note", after(3).toISOString()],
    ]);
    expect((await get("/api/campaigns/:id/analytics", quiet)).metrics).toMatchObject({ responsesCount: 0, responseRate: null });
  });

  it("the reports page and Pax read the same count", async () => {
    const { storage } = await import("../../server/storage");
    const m = await storage.getCampaignMetrics(orgs[0], { startDate: SENT, endDate: new Date() });
    expect(m.campaigns.find((c) => c.id === mail)).toMatchObject({ responses: 3, responseRate: 60 });
    expect(m.campaigns.find((c) => c.id === quiet)).toMatchObject({ responses: 0, responseRate: null });

    const { readCampaignsForPax } = await import("../../server/services/paxAccountReads");
    const pax = await readCampaignsForPax(orgs[0]);
    expect(pax.campaigns.find((c) => c.id === mail)?.responded).toBe(3);
    expect(pax.respondedMeans).toContain("only when they are logged");
  });

  it("another account sees none of it", async () => {
    expect(await get("/api/campaigns", undefined, orgs[1])).toEqual([]);
    expect(await get("/api/campaigns/:id/mail-attribution", mail, orgs[1])).toMatchObject({ totalSent: 0, attributedResponses: 0 });
  });
});
