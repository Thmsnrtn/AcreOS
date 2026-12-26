/**
 * A person limited to the leads assigned to them sees only those, on every REST
 * route that reads leads — the real route graph, against a real database.
 *
 * The defect: `GET /api/leads` was limited and the by-id reads were limited,
 * but `/api/search`, `/api/leads/aging`, `/api/leads/duplicate-clusters` and
 * the two TCPA lists handed a VA the whole organization's leads with phone
 * numbers.
 *
 * Population: every GET route in the lead-reading census
 * (tests/helpers/leadRoutePopulation.ts), called as a VA with ids that point at
 * a lead assigned to someone else, or at the deal, property and note that hang
 * off it. No answer may hold that lead's text, except on a route the register
 * lists as an open gap. Vacuity: the owner makes the same calls and must see
 * the lead on the named routes and on a floor of others.
 *
 * Only sign-in is replaced (by a header) and the network is refused; nothing is
 * sent. Skips without ACREOS_REAL_DATABASE_URL.
 */
import http from "node:http";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("assignedOnlyLeadRoutes");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/auth")>()),
  isAuthenticated: (req: any, res: any, next: any) => {
    const id = req.header("x-test-user");
    if (!id) return res.status(401).json({ error: "unauthorized" });
    req.user = { id, email: `${id}@test.test` };
    next();
  },
}));
vi.mock("../../server/services/loginAnomalyDetector", () => ({ recordAndAlertIfNew: async () => undefined }));
vi.mock("../../server/services/emailChangeDetector", () => ({ detectAndAlertEmailChange: async () => undefined }));

const tag = `rest-assigned-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const SECRET = `Zsecret${Math.random().toString(36).slice(2, 10)}`;
const SECRET_PHONE = "5205550188";
const MINE = `Zmine${Math.random().toString(36).slice(2, 10)}`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("REST, for a person limited to their assigned leads (real DB)", () => {
  let app: import("express").Express;
  let db: typeof import("../../server/db").db;
  let schema: typeof import("../../shared/schema");
  let population: typeof import("../helpers/leadRoutePopulation");
  const owner = `${tag}-owner`;
  const va = `${tag}-va`;
  const orgIds: number[] = [];
  const ids = { secret: 0, secretTwin: 0, mine: 0, mineTwin: 0, property: 0, deal: 0, note: 0 };

  const insert = async (table: any, values: Record<string, unknown>): Promise<{ id: number }> => {
    const rows = (await db.insert(table).values(values as never).returning()) as unknown[];
    return rows[0] as { id: number };
  };

  beforeAll(async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("the network is refused in this test");
    });
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    // Imports server code, so it is loaded after useRealDb has pointed the pool at this database.
    population = await import("../helpers/leadRoutePopulation");
    const { registerRoutes } = await import("../../server/routes");
    const { installBodyParsers } = await import("../../server/middleware/bodyParsing");
    const { default: cookieParser } = await import("cookie-parser");
    const express = (await import("express")).default;
    app = express();
    installBodyParsers(app);
    app.use(cookieParser());
    await registerRoutes(http.createServer(app), app);

    const org = await insert(schema.organizations, { name: tag, slug: tag, ownerId: owner });
    const organizationId = org.id;
    orgIds.push(organizationId);
    await insert(schema.teamMembers, { organizationId, userId: owner, role: "owner", isActive: true });
    const vaMember = await insert(schema.teamMembers, { organizationId, userId: va, role: "va", isActive: true });
    const other = await insert(schema.teamMembers, { organizationId, userId: `${tag}-other`, role: "member", isActive: true });
    const old = new Date(Date.now() - 90 * 86_400_000);
    const lead = (v: Record<string, unknown>) =>
      insert(schema.leads, {
        organizationId, status: "new", type: "seller", county: "Cochise", state: "AZ", address: "1 Dirt Rd", city: "Bisbee", zip: "85603",
        source: "tax_list", tcpaConsent: false, score: 90, lastContactedAt: old, createdAt: old, updatedAt: old, ...v,
      });
    const secret = { firstName: SECRET, lastName: "Owner", phone: SECRET_PHONE, email: `${SECRET.toLowerCase()}@elsewhere.test`, assignedTo: other.id };
    const mine = { firstName: MINE, lastName: "Owner", phone: "5205550189", email: `${MINE.toLowerCase()}@elsewhere.test`, assignedTo: vaMember.id };
    ids.secret = (await lead(secret)).id;
    // Same phone and email: a duplicate cluster. Opted out: the opted-out list.
    ids.secretTwin = (await lead({ ...secret, assignedTo: null, optOutDate: old, doNotContact: true })).id;
    ids.mine = (await lead(mine)).id;
    ids.mineTwin = (await lead({ ...mine, optOutDate: old, doNotContact: true })).id;
    await lead({ ...secret, phone: null, email: null, deletedAt: new Date() });
    await lead({ ...mine, phone: null, email: null, deletedAt: new Date() });
    ids.property = (await insert(schema.properties, {
      organizationId, apn: `${tag}-1`, county: "Cochise", state: "AZ", sizeAcres: "10", status: "under_contract", sellerId: ids.secret, marketValue: "20000",
    })).id;
    ids.deal = (await insert(schema.deals, { organizationId, propertyId: ids.property, type: "acquisition", status: "negotiating", offerAmount: "5000" })).id;
    ids.note = (await insert(schema.notes, {
      organizationId, propertyId: ids.property, borrowerId: ids.secret, originalPrincipal: "10000", currentBalance: "9000", interestRate: "9",
      termMonths: 60, monthlyPayment: "200", startDate: old, firstPaymentDate: old, nextPaymentDate: new Date(), status: "active", atrExemptionCode: "legacy",
    })).id;
  }, 240_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (db) await deleteOrgRows(db, orgIds);
  }, 60_000);

  const get = (user: string, url: string) => request(app).get(url).set("x-test-user", user);
  const post = (user: string, url: string, body: Record<string, unknown>) =>
    request(app).post(url).set("x-test-user", user).set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token").send(body);
  const textOf = (r: { text?: string; body?: unknown }) => `${r.text ?? ""}${Buffer.isBuffer(r.body) ? r.body.toString("latin1") : ""}`;
  const holdsSecret = (r: { text?: string; body?: unknown }) => {
    const t = textOf(r).toLowerCase();
    return t.includes(SECRET.toLowerCase()) || t.includes(SECRET_PHONE);
  };
  const holdsMine = (r: { text?: string }) => textOf(r).toLowerCase().includes(MINE.toLowerCase());

  /** The five routes the finding named. `/tcpa/*` answer lists; clusters answer groups. */
  const NAMED = [
    ["search", () => `/api/search?q=${"Zsecret".slice(0, 7)}`, () => `/api/search?q=${MINE}`],
    ["aging", () => "/api/leads/aging", null],
    ["duplicate clusters", () => "/api/leads/duplicate-clusters", null],
    ["no consent on file", () => "/api/compliance/tcpa/no-consent", null],
    ["opted out", () => "/api/compliance/tcpa/opted-out", null],
  ] as const;

  it.each(NAMED)("%s: the owner sees every lead, a VA only their own", async (_name, url, mineUrl) => {
    const asOwner = await get(owner, url().replace("Zsecret", SECRET));
    expect(asOwner.status, asOwner.text).toBe(200);
    expect(holdsSecret(asOwner)).toBe(true);
    const asVa = await get(va, url().replace("Zsecret", SECRET));
    expect(asVa.status, asVa.text).toBe(200);
    // Search echoes the words typed, so its rows are what is checked.
    expect(holdsSecret({ text: JSON.stringify(asVa.body.results ?? asVa.body) })).toBe(false);
    expect(holdsMine(await get(va, mineUrl ? mineUrl() : url())), "the VA's own lead is still there").toBe(true);
  });

  it("the totals beside those lists cover the VA's leads only", async () => {
    const clusters = async (u: string) => (await get(u, "/api/leads/duplicate-clusters")).body;
    const [o, v] = [await clusters(owner), await clusters(va)];
    expect(o.totalClusters).toBe(2);
    expect(v.totalClusters).toBe(1);
    const stats = async (u: string) => (await get(u, "/api/skip-tracing/stats")).body.totalLeads;
    expect([await stats(owner), await stats(va)]).toEqual([4, 2]);
    expect((await get(va, "/api/compliance/tcpa/no-consent")).body.length).toBeLessThan((await get(owner, "/api/compliance/tcpa/no-consent")).body.length);
  });

  it("no lead-reading GET route shows a VA another member's lead, except the registered gaps", async () => {
    const { REVIEWED, classOf, routeFor, routeKeys } = population;
    const fill = (p: string) =>
      p.replace(/:([A-Za-z]+)/g, (_m, name: string, at: number) => {
        const before = p.slice(0, at);
        if (/deal/i.test(name) || /\/deals\/$/.test(before)) return String(ids.deal);
        if (/note/i.test(name) || /\/(?:notes|ltv)\/$/.test(before)) return String(ids.note);
        if (/property/i.test(name) || /\/properties\/$/.test(before)) return String(ids.property);
        return String(ids.secret);
      });
    const gets = routeKeys.map((k) => routeFor(k)).filter((r) => r && r.verb === "GET" && classOf(r) !== "outsider");
    expect(gets.length).toBeGreaterThanOrEqual(60);
    const leaks: string[] = [];
    const limited: string[] = [];
    let ownerSaw = 0;
    for (const r of gets) {
      if (!r) continue;
      const base = fill(r.fullPath).replace(/(.)\/$/, "$1");
      // Every filter these routes take that could name the lead or its property.
      const url = `${base}?q=owner&query=owner&search=owner&propertyId=${ids.property}&dealId=${ids.deal}&days=14&limit=50`;
      const asVa = await get(va, url);
      if (asVa.status === 429) limited.push(r.key);
      if (holdsSecret(asVa) && REVIEWED[r.key]?.kind !== "open") leaks.push(`${r.key} (${asVa.status})`);
      if (holdsSecret(await get(owner, url))) ownerSaw++;
    }
    expect(limited, "a rate-limited call proves nothing").toEqual([]);
    expect(leaks).toEqual([]);
    expect(ownerSaw).toBeGreaterThanOrEqual(20);
  }, 240_000);

  it("a write that names another member's lead in its body answers like a lead that does not exist", async () => {
    const missing = await get(va, "/api/leads/2000000000");
    expect(missing.status).toBe(404);
    const calls: Array<[string, Record<string, unknown>]> = [
      ["/api/leads/batch-score", { leadIds: [ids.secret] }],
      ["/api/leads/batch-score", { leadIds: [ids.mine, ids.secret] }],
      ["/api/leads/merge", { primaryId: ids.mine, duplicateId: ids.secretTwin, purposeCode: "account_review" }],
      ["/api/communications/send", { leadId: ids.secret, type: "email", content: "Hello" }],
      ["/api/leads/bulk-enrich", { leadIds: [String(ids.secret)] }],
      ["/api/leads/batch-score", { leadIds: [`${ids.secret}x`] }],
    ];
    for (const [url, body] of calls) {
      const r = await post(va, url, body);
      expect(r.status, `${url} ${JSON.stringify(body)} ${r.text}`).toBe(404);
      expect(r.body.message).toBe(missing.body.message);
    }
    expect((await post(va, "/api/leads/batch-score", { leadIds: [ids.mine] })).status).not.toBe(404);
    expect((await post(owner, "/api/leads/batch-score", { leadIds: [ids.secret] })).status).not.toBe(404);
  });

  it("an action the older VA helper proposed about another member's lead does not exist for a VA", async () => {
    const [organizationId] = orgIds;
    const agent = await insert(schema.vaAgents, { organizationId, agentType: "sales", name: "Sales" });
    const propose = (leadId: number) =>
      insert(schema.vaActions, { organizationId, agentId: agent.id, actionType: "send_email", category: "communication", title: `About ${leadId}`, input: { leadId }, relatedLeadId: leadId });
    const theirs = await propose(ids.secret);
    const own = await propose(ids.mine);
    const listed = async (u: string) => ((await get(u, "/api/va/actions")).body as Array<{ id: number }>).map((a) => a.id).sort();
    expect(await listed(owner)).toEqual([theirs.id, own.id].sort());
    expect(await listed(va)).toEqual([own.id]);
    const missing = await post(va, "/api/va/actions/2000000000/reject", {});
    for (const verb of ["approve", "reject", "execute"]) {
      const r = await post(va, `/api/va/actions/${theirs.id}/${verb}`, {});
      expect([r.status, r.body.message], verb).toEqual([404, missing.body.message]);
    }
    expect((await post(va, `/api/va/actions/${own.id}/reject`, {})).status).toBe(200);
  });

  it("the whole-account briefing is refused to a VA and still answers the owner", async () => {
    expect((await get(va, "/api/va/briefings")).status).toBe(403);
    expect((await get(owner, "/api/va/briefings")).status).toBe(200);
  });

  it("previews and checks work over the VA's own leads", async () => {
    const dup = { firstName: SECRET, lastName: "Owner", phone: SECRET_PHONE };
    expect(holdsSecret(await post(owner, "/api/leads/check-duplicates", dup))).toBe(true);
    const asVa = await post(va, "/api/leads/check-duplicates", dup);
    expect(asVa.body.hasDuplicates).toBe(false);
    const preview = async (u: string) => post(u, "/api/leads/bulk-delete/preview", { ids: [ids.secret, ids.mine] });
    expect(holdsSecret(await preview(owner))).toBe(true);
    const mine = await preview(va);
    expect(holdsSecret(mine)).toBe(false);
    expect(holdsMine(mine)).toBe(true);
    const audience = { audienceFilter: { states: ["AZ"] }, pieceType: "postcard_4x6", speed: "standard", copy: { headline: "Hi", body: "Hi" } };
    const mail = async (u: string) => post(u, "/api/outreach/mail/preview", audience);
    expect(holdsSecret(await mail(va))).toBe(false);
  });
});
