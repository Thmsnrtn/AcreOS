/**
 * A wholesaler's buyers, end to end over the routes the Buyer blasts page
 * calls, against a REAL database built from this repo: add a buyer with a buy
 * box, edit it, match it to a property, blast it, and read last contact back.
 *
 *   - the add and match routes are the existing POST /api/ai/buyer-matching/*;
 *     matching asks no model and spends nothing (both are stubbed to throw);
 *   - GET/PATCH /api/buyer-profiles are the org's own, and an edit keeps every
 *     stored criterion the form does not show;
 *   - a blast that really went out stamps last contact on the buyers it
 *     reached, and only those; a buyer nobody contacted is "unknown", never
 *     "stale";
 *   - one person on file twice gets one email;
 *   - a buyer who said no to a property, or whom the sender unticked, is left
 *     out of its blast.
 *
 * No live send: the transport is stubbed.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";

useRealDb("wholesaleBuyerList.realdb.test.ts");

const T = vi.hoisted(() => ({ emails: [] as string[], fail: new Set<string>(), modelCalls: 0 }));

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", () => ({ isAuthenticated: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({ getOrCreateOrg: (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/middleware/roleGuard", () => ({ requireRole: () => (_q: unknown, _s: unknown, n: () => void) => n() }));
vi.mock("../../server/utils/openaiClient", () => ({
  getOpenAIClient: () => {
    T.modelCalls++;
    throw new Error("matching must not ask a model");
  },
}));
vi.mock("../../server/services/buyerEvents", () => ({ emitBuyerMatchCreated: vi.fn() }));
vi.mock("../../server/services/emailService", () => ({
  sendEmail: vi.fn(async (m: { to: string }) => {
    if (T.fail.has(m.to)) return { success: false, error: "Mailbox refused" };
    T.emails.push(m.to);
    return { success: true };
  }),
  counterpartyEmailIdentityStatus: vi.fn(async () => ({ canSend: true, ownSesCredentials: false, verifiedDomain: true })),
}));

const tag = `wbl-${Math.random().toString(36).slice(2, 10)}`;
let org = 0;
let other = 0;
let property = 0;

async function q(text: TemplateStringsArray, ...vals: unknown[]) {
  const { db } = await import("../../server/db");
  const { sql } = await import("drizzle-orm");
  const r = await db.execute(sql(text, ...vals));
  return (r as unknown as { rows: Array<Record<string, any>> }).rows;
}

let app: express.Express;
/** Everything the page calls, as one org. */
const as = (orgId: number) => {
  acting = orgId;
  return request(app);
};
let acting = 0;

async function addLead(orgId: number, name: string, over: Record<string, unknown> = {}) {
  const [r] = await q`
    INSERT INTO leads (organization_id, first_name, last_name, email, type, do_not_contact)
    VALUES (${orgId}, ${name}, 'Buyer', ${(over.email as string) ?? `${tag}-${name.toLowerCase()}@example.test`}, 'buyer', ${over.doNotContact === true})
    RETURNING id`;
  return r.id as number;
}
const BOX = { targetStates: ["AZ"], targetCounties: ["Apache"], priceRangeMin: 5_000, priceRangeMax: 60_000, acreageMin: 2, acreageMax: 40, financing: true };
async function addBuyer(orgId: number, leadId: number, box: Record<string, unknown> = BOX) {
  const res = await as(orgId).post("/api/ai/buyer-matching/profile").send({ leadId, ...box });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.id as number;
}
const listed = async (orgId: number) => {
  const res = await as(orgId).get("/api/buyer-profiles");
  expect(res.status).toBe(200);
  return res.body as { total: number; buyers: Array<Record<string, any>> };
};
const blast = (over: Record<string, unknown> = {}) =>
  as(org).post(`/api/properties/${property}/blast-buyers`).send({ subject: "New land", body: "<p>Five acres</p>", ...over });

async function wipe(orgId: number) {
  await q`DELETE FROM buyer_blast_recipients WHERE organization_id = ${orgId}`;
  await q`DELETE FROM buyer_blasts WHERE organization_id = ${orgId}`;
  await q`DELETE FROM buyer_property_matches WHERE organization_id = ${orgId}`;
  await q`DELETE FROM buyer_profiles WHERE organization_id = ${orgId}`;
  await q`DELETE FROM agent_events WHERE organization_id = ${orgId}`;
  await q`DELETE FROM leads WHERE organization_id = ${orgId}`;
}

describe.runIf(realDbAvailable)("a wholesaler's buyer list — real database", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 120_000 });

  beforeAll(async () => {
    const { db } = await import("../../server/db");
    const { organizations } = await import("@shared/schema");
    for (const which of ["a", "b"] as const) {
      const [o] = await db.insert(organizations).values({ name: `${tag}-${which}`, slug: `${tag}-${which}`, ownerId: `${tag}-${which}` } as never).returning();
      if (which === "a") org = o.id;
      else other = o.id;
    }
    const [p] = await q`
      INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address, list_price)
      VALUES (${org}, ${tag}, 'Apache', 'AZ', '5', 'owned', '1 Test Rd', '45000') RETURNING id`;
    property = p.id;

    const { registerAIOperationsRoutes } = await import("../../server/routes-ai-operations");
    const { registerBuyerBlastRoutes } = await import("../../server/routes-buyer-blasts");
    const { registerBuyerAnalyticsRoutes } = await import("../../server/routes-buyer-analytics");
    const { registerWholesalerDashboardRoutes } = await import("../../server/routes-wholesaler-dashboard");
    app = express();
    app.use(express.json());
    app.use((req: any, _res, next) => {
      req.organization = { id: acting };
      req.organizationId = acting;
      req.user = { id: `${tag}-user` };
      next();
    });
    registerAIOperationsRoutes(app as never);
    registerBuyerBlastRoutes(app);
    registerBuyerAnalyticsRoutes(app);
    registerWholesalerDashboardRoutes(app);
  });

  beforeEach(async () => {
    T.emails = [];
    T.fail = new Set();
    await wipe(org);
    await wipe(other);
  });

  afterAll(async () => {
    const { pool } = await import("../../server/db");
    for (const o of [org, other]) {
      if (!o) continue;
      await wipe(o);
      await q`DELETE FROM properties WHERE organization_id = ${o}`;
      await q`DELETE FROM organizations WHERE id = ${o}`;
    }
    await pool.end();
  });

  it("add → listed with its buy box → matched → on the blast preview, with no model call", async () => {
    const id = await addBuyer(org, await addLead(org, "Bea"));
    const { total, buyers } = await listed(org);
    expect(total).toBe(1);
    expect(buyers[0]).toMatchObject({
      id, name: "Bea Buyer", targetStates: ["AZ"], targetCounties: ["Apache"], priceRangeMin: 5_000, priceRangeMax: 60_000,
      acreageMin: 2, acreageMax: 40, financingType: "cash", isActive: true, optedOut: false, lastContactDate: null,
    });

    expect((await blast({ dryRun: true })).body.recipientCount, "nobody is matched yet").toBe(0);
    const match = await as(org).post("/api/ai/buyer-matching/match").send({ propertyId: property });
    expect(match.status).toBe(200);
    expect(match.body).toHaveLength(1);
    expect(match.body[0].matchScore).toBeGreaterThanOrEqual(70);

    const preview = await blast({ dryRun: true });
    expect(preview.body.recipientCount).toBe(1);
    expect(preview.body.recipients[0]).toMatchObject({ buyerProfileId: id, name: "Bea Buyer" });
    expect(T.modelCalls).toBe(0);
    expect(T.emails).toEqual([]);
  });

  it("a state-only buy box counts in the score, and a county counts only in a state the buyer named", async () => {
    await addBuyer(org, await addLead(org, "Here"), { targetStates: ["AZ"] });
    await addBuyer(org, await addLead(org, "There"), { targetStates: ["FL"] });
    // The same county name in a state the buyer did not name is a different
    // place: it used to score 100 and put the wrong buyer on the blast.
    await addBuyer(org, await addLead(org, "Namesake"), { targetStates: ["FL"], targetCounties: ["Apache"] });
    await addBuyer(org, await addLead(org, "Countyonly"), { targetCounties: ["Apache"] });
    await as(org).post("/api/ai/buyer-matching/match").send({ propertyId: property });
    const rows = await q`
      SELECT l.first_name, m.match_factors FROM buyer_property_matches m
      JOIN buyer_profiles b ON b.id = m.buyer_profile_id JOIN leads l ON l.id = b.lead_id
      WHERE m.organization_id = ${org}`;
    const location = Object.fromEntries(rows.map((r) => [r.first_name, r.match_factors.locationMatch]));
    expect(location).toEqual({ Here: 85, There: 30, Namesake: 30, Countyonly: 100 });
  });

  it("an edit changes and clears what was sent, and keeps what the form does not show", async () => {
    const id = await addBuyer(org, await addLead(org, "Edd"));
    await q`UPDATE buyer_profiles SET preferences = preferences || '{"terrainTypes":["flat"]}'::jsonb, financial_info = financial_info || '{"preApproved":true}'::jsonb WHERE id = ${id}`;
    const res = await as(org).patch(`/api/buyer-profiles/${id}`).send({ targetStates: ["az", "nm"], priceRangeMax: 80_000, acreageMin: null });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const [row] = await q`SELECT preferences, financial_info FROM buyer_profiles WHERE id = ${id}`;
    expect(row.preferences).toEqual({ states: ["AZ", "NM"], counties: ["Apache"], minPrice: 5_000, maxPrice: 80_000, maxAcreage: 40, terrainTypes: ["flat"] });
    expect(row.financial_info).toEqual({ budget: 80_000, financingType: "cash", preApproved: true });

    await as(org).patch(`/api/buyer-profiles/${id}`).send({ financing: false });
    expect((await listed(org)).buyers[0].financingType).toBeNull();
  });

  it("an edit that contradicts the stored box, is empty, or names an unknown field is refused", async () => {
    const id = await addBuyer(org, await addLead(org, "Max"));
    const refused = await as(org).patch(`/api/buyer-profiles/${id}`).send({ priceRangeMin: 90_000 });
    expect(refused.status).toBe(400);
    expect(refused.body.message).toMatch(/lowest price is above the highest/i);
    expect((await as(org).patch(`/api/buyer-profiles/${id}`).send({})).status).toBe(400);
    expect((await as(org).patch(`/api/buyer-profiles/${id}`).send({ organizationId: other })).status).toBe(422);
    expect((await listed(org)).buyers[0].priceRangeMin).toBe(5_000);
  });

  it("another org's buyers are neither listed nor editable, and its lead cannot be used", async () => {
    const foreignLead = await addLead(other, "Zed");
    const foreign = await addBuyer(other, foreignLead);
    expect((await listed(org)).buyers).toEqual([]);
    expect((await as(org).patch(`/api/buyer-profiles/${foreign}`).send({ priceRangeMax: 1 })).status).toBe(404);
    expect((await listed(other)).buyers[0].priceRangeMax).toBe(60_000);
    expect((await as(org).post("/api/ai/buyer-matching/profile").send({ leadId: foreignLead, ...BOX })).status).toBe(400);
    // A stored profile that points at another org's lead shows no name or email.
    await q`INSERT INTO buyer_profiles (organization_id, lead_id, is_active) VALUES (${org}, ${foreignLead}, true)`;
    expect((await listed(org)).buyers[0]).toMatchObject({ leadId: null, name: null, email: null });
  });

  it("a buyer's reply can be corrected or taken back, and the blast counts it once", async () => {
    const buyers: number[] = [];
    for (const name of ["Bea", "Cal"]) buyers.push(await addBuyer(org, await addLead(org, name)));
    const matched = await as(org).post("/api/ai/buyer-matching/match").send({ propertyId: property });
    expect(matched.status, JSON.stringify(matched.body)).toBe(200);
    const sent = await blast();
    expect(sent.body.blast.sentCount).toBe(2);
    const read = async () => (await as(org).get(`/api/buyer-blasts/${sent.body.blast.id}`)).body as { blast: { repliedCount: number }; recipients: Array<{ id: string; status: string; respondedAt: string | null }> };
    const [bea, cal] = (await read()).recipients.map((r) => r.id);
    const say = (id: string, status: string, by = org) => as(by).patch(`/api/buyer-blasts/recipients/${id}`).send({ status });

    // There is nothing to take back yet.
    expect((await say(bea, "sent")).status).toBe(404);

    expect((await say(bea, "replied_interested")).status).toBe(200);
    expect((await say(cal, "replied_interested")).status).toBe(200);
    expect((await say(bea, "replied_not_interested")).status).toBe(200);
    let now = await read();
    expect(now.blast.repliedCount, "two buyers replied; one was corrected").toBe(2);
    expect(now.recipients.find((r) => r.id === bea)?.status).toBe("replied_not_interested");

    expect((await say(bea, "sent")).status).toBe(200);
    now = await read();
    expect(now.blast.repliedCount).toBe(1);
    expect(now.recipients.find((r) => r.id === bea)).toMatchObject({ status: "sent", respondedAt: null });

    // Delivery is the mail system's to report, and another team's blast is not ours to mark.
    expect((await say(bea, "bounced")).status).toBe(422);
    expect((await say(cal, "replied_not_interested", other)).status).toBe(404);
    expect((await read()).blast.repliedCount).toBe(1);

    // Replies to a second blast belong to that one.
    const second = (await blast({ subject: "New land again" })).body.blast.id;
    for (const r of (await as(org).get(`/api/buyer-blasts/${second}`)).body.recipients) expect((await say(r.id, "replied_interested")).status).toBe(200);
    expect((await say(cal, "replied_interested")).status).toBe(200);
    expect((await read()).blast.repliedCount).toBe(1);
  });

  it("a sent blast stamps last contact on the buyers it reached and leaves a failed one unknown", async () => {
    const reached = await addBuyer(org, await addLead(org, "Yes"));
    const bounced = await addBuyer(org, await addLead(org, "No"));
    await addLead(org, "Out", { doNotContact: true }).then((l) => addBuyer(org, l));
    await q`UPDATE buyer_profiles SET engagement = '{"responsiveness":"high"}'::jsonb WHERE id = ${reached}`;
    T.fail.add(`${tag}-no@example.test`);
    await as(org).post("/api/ai/buyer-matching/match").send({ propertyId: property });

    const health = async () => (await as(org).get("/api/wholesaler/dashboard")).body.buyerListHealth;
    expect(await health(), "nobody contacted yet is unknown, not stale").toEqual({ total: 3, active: 0, stale: 0, unknown: 3 });

    const res = await blast();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.blast).toMatchObject({ sentCount: 1, failedCount: 1 });
    expect(T.emails).toEqual([`${tag}-yes@example.test`]);

    const contact = Object.fromEntries((await listed(org)).buyers.map((b) => [b.name, b.lastContactDate]));
    expect(Date.now() - new Date(contact["Yes Buyer"]).getTime()).toBeLessThan(120_000);
    expect(contact["No Buyer"]).toBeNull();
    expect(contact["Out Buyer"]).toBeNull();
    const [row] = await q`SELECT engagement FROM buyer_profiles WHERE id = ${reached}`;
    expect(row.engagement.responsiveness, "the rest of the record survives").toBe("high");

    expect(await health()).toEqual({ total: 3, active: 1, stale: 0, unknown: 2 });
    const fresh = (await as(org).get("/api/buyer-profiles/freshness")).body.counts;
    expect(fresh).toMatchObject({ fresh: 1, stale: 0, unknown: 2 });

    // An old contact really is stale.
    await q`UPDATE buyer_profiles SET engagement = '{"lastContactDate":"2020-01-01T00:00:00.000Z"}'::jsonb WHERE id = ${bounced}`;
    expect(await health()).toEqual({ total: 3, active: 1, stale: 1, unknown: 1 });

    const detail = await as(org).get(`/api/buyer-blasts/${res.body.blast.id}`);
    expect(detail.body.recipients.map((r: any) => [r.buyerFirstName, r.status, r.failureReason]).sort()).toEqual([
      ["No", "failed", "Mailbox refused"],
      ["Yes", "sent", null],
    ]);
  });

  it("one address on file twice gets one email", async () => {
    await addBuyer(org, await addLead(org, "Twin", { email: `${tag}-twin@example.test` }));
    await addBuyer(org, await addLead(org, "Twin2", { email: `${tag}-TWIN@example.test` }));
    await as(org).post("/api/ai/buyer-matching/match").send({ propertyId: property });
    const res = await blast();
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body.recipientCount).toBe(1);
    expect(T.emails).toHaveLength(1);
  });

  describe("who a blast leaves out", () => {
    const match = async () => expect((await as(org).post("/api/ai/buyer-matching/match").send({ propertyId: property })).status).toBe(200);
    const mail = (name: string) => `${tag}-${name}@example.test`;
    const preview = async (over: Record<string, unknown> = {}) => (await blast({ dryRun: true, ...over })).body;
    const names = (rows: Array<{ name: string }>) => rows.map((r) => r.name).sort();
    /** Record what one buyer said about the blast. */
    const reply = async (blastId: string, name: string, status: string) => {
      const { recipients } = (await as(org).get(`/api/buyer-blasts/${blastId}`)).body;
      const row = recipients.find((r: { buyerFirstName: string }) => r.buyerFirstName === name);
      expect((await as(org).patch(`/api/buyer-blasts/recipients/${row.id}`).send({ status })).status).toBe(200);
    };

    it("the preview says who has no email address and how many aren't cash buyers", async () => {
      await addBuyer(org, await addLead(org, "Ann"));
      const noMail = await addLead(org, "Noel");
      await addBuyer(org, noMail);
      await addBuyer(org, await addLead(org, "Fin"), { ...BOX, financing: false });
      // Ann's second record is not a cash buyer's, but Ann is being sent to.
      await addBuyer(org, await addLead(org, "Ann2", { email: mail("ANN") }), { ...BOX, financing: false });
      await match();
      await q`UPDATE leads SET email = NULL WHERE id = ${noMail}`;
      const CASH = await preview();
      const ANY = await preview({ financingType: "any" });
      const byHand = { cash: names(CASH.recipients), noEmail: names(CASH.noEmail), other: CASH.otherFinancingCount };
      expect(byHand).toEqual({ cash: ["Ann Buyer"], noEmail: ["Noel Buyer"], other: 1 });
      expect(names(ANY.recipients)).toEqual(["Ann Buyer", "Fin Buyer"]);
      expect(ANY).toMatchObject({ otherFinancingCount: 0, noEmail: [{ name: "Noel Buyer" }] });
    });

    it("a buyer who turned the property down is left out of its next blast and named in the preview", async () => {
      for (const n of ["Ann", "Bob", "Cat"]) await addBuyer(org, await addLead(org, n));
      await match();
      const first = (await blast()).body.blast.id;
      await reply(first, "Ann", "replied_not_interested");
      await reply(first, "Bob", "replied_interested");

      const shown = await preview();
      expect([shown.recipientCount, shown.declinedCount, names(shown.declined)]).toEqual([2, 1, ["Ann Buyer"]]);
      expect(names(shown.recipients)).toEqual(["Bob Buyer", "Cat Buyer"]);
      T.emails = [];
      const sent = await blast({ subject: "Price drop" });
      expect([sent.status, sent.body.declinedCount]).toEqual([201, 1]);
      expect(T.emails.sort()).toEqual([mail("bob"), mail("cat")]);

      // The reply was logged by mistake, and is taken back: they are asked again.
      await reply(first, "Ann", "sent");
      expect((await preview()).declinedCount).toBe(0);
    });

    it("their latest word counts, whichever blast it was about; another property is unaffected", async () => {
      await addBuyer(org, await addLead(org, "Ann"));
      await match();
      const first = (await blast()).body.blast.id;
      const second = (await blast({ subject: "Price drop" })).body.blast.id;
      await reply(first, "Ann", "replied_not_interested");
      await reply(second, "Ann", "replied_interested");
      // Only the cap holds her back now.
      expect(await preview()).toMatchObject({ declinedCount: 0, suppressedCount: 1 });
      await reply(first, "Ann", "replied_not_interested");
      expect(await preview()).toMatchObject({ declinedCount: 1, suppressedCount: 0 });

      const [elsewhere] = await q`
        INSERT INTO properties (organization_id, apn, county, state, size_acres, status, address, list_price)
        VALUES (${org}, ${`${tag}-2`}, 'Apache', 'AZ', '5', 'owned', '2 Test Rd', '45000') RETURNING id`;
      await as(org).post("/api/ai/buyer-matching/match").send({ propertyId: elsewhere.id });
      const other = await as(org).post(`/api/properties/${elsewhere.id}/blast-buyers`).send({ subject: "x", body: "y", dryRun: true });
      expect(other.body.declinedCount).toBe(0);
    });

    it("the same person's second record is left out too", async () => {
      await addBuyer(org, await addLead(org, "Twin", { email: mail("twin") }));
      await match();
      const first = (await blast()).body.blast.id;
      await reply(first, "Twin", "replied_not_interested");
      await q`DELETE FROM buyer_property_matches WHERE organization_id = ${org}`;
      await q`UPDATE buyer_profiles SET is_active = false WHERE organization_id = ${org}`;
      await addBuyer(org, await addLead(org, "Again", { email: mail("TWIN") }));
      await match();
      expect(await preview()).toMatchObject({ recipientCount: 0, declinedCount: 1 });
    });

    it("everyone said no: refused, saying so", async () => {
      await addBuyer(org, await addLead(org, "Ann"));
      await match();
      await reply((await blast()).body.blast.id, "Ann", "replied_not_interested");
      const res = await blast({ subject: "Again" });
      expect(res.status).toBe(400);
      expect(res.body.message).toContain("already said no to this property");
    });

    it("a name the sender unticks is not emailed, nor is their second record; unticking everyone is refused", async () => {
      const anns = [await addBuyer(org, await addLead(org, "Ann")), await addBuyer(org, await addLead(org, "Ann", { email: mail("ANN") }))];
      const bob = await addBuyer(org, await addLead(org, "Bob"));
      await match();
      const listedIds: number[] = (await preview()).recipients.map((r: { buyerProfileId: number }) => r.buyerProfileId);
      expect(listedIds).toHaveLength(2);
      expect(listedIds).toContain(bob);

      const none = await blast({ leaveOutBuyerIds: listedIds });
      expect([none.status, none.body.message]).toEqual([400, "Every buyer is unticked. Tick at least one to send."]);
      expect(T.emails).toEqual([]);

      // Whichever of her two records the page listed, neither stands in for the other.
      for (const ann of anns) {
        const res = await blast({ leaveOutBuyerIds: [ann] });
        expect([res.status, res.body.recipientCount]).toEqual([201, 1]);
      }
      expect(T.emails).toEqual([mail("bob"), mail("bob")]);
      // Not a no: she is offered it again next time.
      expect(names((await preview()).recipients)).toEqual(["Ann Buyer"]);
    });

    it("the two-a-week cap and opt-outs still hold, and nothing sent by the page can lift them", async () => {
      await addBuyer(org, await addLead(org, "Ann"));
      await addBuyer(org, await addLead(org, "Out", { doNotContact: true }));
      await match();
      await blast();
      await blast({ subject: "Two" });
      expect(T.emails).toEqual([mail("ann"), mail("ann")]);
      expect(await preview()).toMatchObject({ recipientCount: 0, suppressedCount: 1, declinedCount: 0 });
      expect((await blast({ subject: "Three", leaveOutBuyerIds: [] })).status).toBe(400);
      expect(T.emails).toHaveLength(2);
    });
  });
});
