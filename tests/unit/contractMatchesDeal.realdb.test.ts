/**
 * A contract that no longer says what its deal says is marked, and isn't sent
 * without asking. Real routes, real database: each document is made by the
 * route a customer uses, and the deal is then corrected the way they correct it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express, { type NextFunction, type Request, type Response } from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("contractMatchesDeal");
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const H = vi.hoisted(() => ({ org: null as { id: number } | null, user: "" }));
vi.mock("../../server/auth", async (original) => ({
  ...(await original<object>()),
  isAuthenticated: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { user: { id: H.user } }); next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: Request, _res: Response, next: NextFunction) => { Object.assign(req, { organization: H.org, organizationId: H.org?.id }); next(); },
}));
vi.mock("../../server/middleware/idempotency", () => ({ idempotencyMiddleware: (_q: unknown, _s: unknown, next: () => void) => next() }));

const tag = `cmd${Math.random().toString(36).slice(2, 10)}`;
const OWNER = `${tag}-owner`;
const LIMITED = `${tag}-va`;
const DAY = (iso: string) => new Date(`${iso}T12:00:00.000Z`);
const WORDS = "<p>{{seller_name}} of {{seller_address}} sells for {{purchase_price}} on or before {{closing_date}}.</p>";

describe.runIf(realDbAvailable)("a contract and its deal (real DB)", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 200_000 });
  let app: express.Express;
  let s: typeof import("@shared/schema");
  let db: typeof import("../../server/db")["db"];
  let storage: typeof import("../../server/storage")["storage"];
  let org: { id: number };
  let other: { id: number };
  let limitedMember = 0;
  let templateId = 0;

  const add = async <T = { id: number }>(table: unknown, values: Record<string, unknown>): Promise<T> =>
    ((await db.insert(table as never).values(values as never).returning()) as T[])[0];
  const newTemplate = async (content: string, type = "purchase_agreement") =>
    (await add(s.documentTemplates, { organizationId: org.id, name: `${tag} ${type}`, type, category: "closing", content, variables: [] })).id;

  /** A $50,000 purchase from John Smth, closing March 1. */
  async function newDeal(extra: Record<string, unknown> = {}) {
    const sellerId = (await add(s.leads, {
      organizationId: org.id, type: "seller", firstName: "John", lastName: "Smth", email: "john@example.com", address: "5 Elm", city: "Waco", state: "TX", zip: "76701",
    })).id;
    const propertyId = (await add(s.properties, {
      organizationId: org.id, apn: `${tag}-${Math.random()}`, address: "77 Ranch Rd", county: "Llano", state: "TX", sizeAcres: "10", status: "prospect", sellerId, legalDescription: "Lot 4",
    })).id;
    const dealId = (await add(s.deals, {
      organizationId: org.id, propertyId, type: "acquisition", status: "in_escrow", acceptedAmount: "50000", closingDate: DAY("2027-03-01"), ...extra,
    })).id;
    return { dealId, propertyId, sellerId };
  }
  async function draft(dealId: number, template = templateId, variables?: Record<string, string>): Promise<{ id: number; content: string }> {
    const res = await request(app).post("/api/generated-documents").send({ templateId: template, dealId, variables });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
  }
  const correct = (dealId: number, updates: Record<string, unknown>) => storage.updateDeal(dealId, updates as never, undefined, org.id);
  const marks = async (query: string): Promise<(string[] | undefined)[]> =>
    (await request(app).get(`/api/generated-documents?${query}`).expect(200)).body.map((d: { changedTerms?: string[] }) => d.changedTerms);
  const saved = async (id: number) => (await db.select().from(s.generatedDocuments).where(eq(s.generatedDocuments.id, id)))[0];
  const setStatus = (id: number, status: string, expiresAt = new Date(Date.now() + 86_400_000)) =>
    db.update(s.generatedDocuments).set({ status, expiresAt }).where(eq(s.generatedDocuments.id, id));
  const signers = [{ name: "John Smith", email: "john@example.com", role: "seller" }];
  const send = (id: number, extra: object = {}, door = "request-signature") => request(app).post(`/api/generated-documents/${id}/${door}`).send({ signers, ...extra });
  const PRICE = "This contract says $50,000. The deal now says $45,000.";

  beforeAll(async () => {
    s = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    org = await add(s.organizations, { name: tag, slug: tag, ownerId: OWNER, legalEntityName: "Longview Land LLC" });
    other = await add(s.organizations, { name: `${tag}x`, slug: `${tag}x`, ownerId: `${tag}-else` });
    await add(s.teamMembers, { organizationId: org.id, userId: OWNER, role: "owner", isActive: true, displayName: "Robin Owner", email: "robin@example.com" });
    limitedMember = (await add(s.teamMembers, { organizationId: org.id, userId: LIMITED, role: "va", isActive: true })).id;
    templateId = await newTemplate(WORDS);
    app = express();
    app.use(express.json());
    (await import("../../server/routes-doc-system")).registerDocSystemRoutes(app);
    (await import("../../server/routes-contract-chain")).registerContractChainRoutes(app);
  });
  beforeEach(() => { H.org = org; H.user = OWNER; });
  afterAll(async () => {
    await new Promise((r) => setTimeout(r, 500));
    // audit_log is hash-chained and stays; its organization then stays as an empty shell.
    await deleteOrgRows(db, [org?.id, other?.id]).catch(() => undefined);
  });

  it("says each thing that changed, in every list, and leaves the words alone", async () => {
    const { dealId, sellerId } = await newDeal();
    const doc = await draft(dealId);
    expect(await marks(`dealId=${dealId}`)).toEqual([undefined]);

    await correct(dealId, { acceptedAmount: "45000", closingDate: DAY("2027-03-15") });
    await storage.updateLead(sellerId, { lastName: "Smith", address: "9 Oak" }, org.id);
    const all = [
      "This contract names John Smth as the seller. The deal now says John Smith.",
      "This contract gives the seller's address as 5 Elm, Waco, TX, 76701. The deal now says 9 Oak, Waco, TX, 76701.",
      PRICE,
      "This contract says the closing date is March 1, 2027. The deal now says March 15, 2027.",
    ];
    expect(await marks(`dealId=${dealId}`)).toEqual([all]);
    expect(await marks(`sellerId=${sellerId}`)).toEqual([all]);
    expect(await marks(`sellerId=${(await newDeal()).sellerId}`)).toEqual([]);
    expect((await request(app).get(`/api/generated-documents/${doc.id}`)).body.changedTerms).toEqual(all);
    expect((await request(app).get(`/api/documents?dealId=${dealId}`)).body[0].changedTerms).toEqual(all);
    const overview = (await request(app).get("/api/documents/overview")).body.documents;
    expect(overview.find((d: { id: number }) => d.id === doc.id).changedTerms).toEqual(all);
    expect((await saved(doc.id)).content).toBe(doc.content);

    // Put back, they agree again.
    await correct(dealId, { acceptedAmount: "50000.00", closingDate: DAY("2027-03-01") });
    await storage.updateLead(sellerId, { lastName: "smth ", address: "5 Elm" }, org.id);
    expect(await marks(`dealId=${dealId}`)).toEqual([undefined]);
  });

  it("compares a contract made from the deal page too", async () => {
    const { dealId, sellerId } = await newDeal();
    const preview = await request(app).get(`/api/deals/${dealId}/contract-preview?kind=purchase_agreement`);
    expect(preview.status, JSON.stringify(preview.body)).toBe(200);
    const made = await request(app).post(`/api/deals/${dealId}/contract`).send({ kind: "purchase_agreement", confirmReviewed: true, reviewedContentHash: preview.body.contentHash });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect(await marks(`dealId=${dealId}`)).toEqual([undefined]);
    await correct(dealId, { acceptedAmount: "45000" });
    await storage.updateLead(sellerId, { lastName: "Smith" }, org.id);
    expect(await marks(`dealId=${dealId}`)).toEqual([[PRICE, "This contract names John Smth as the seller. The deal now says John Smith."]]);
  });

  it("says nothing it can't know", async () => {
    const { dealId, propertyId } = await newDeal();
    const noValues = await add(s.generatedDocuments, { organizationId: org.id, dealId, propertyId, name: "Uploaded", type: "purchase_agreement", content: "$50,000", status: "draft" });
    const noPrice = await draft(dealId, await newTemplate("<p>{{seller_name}} agrees to talk.</p>"));
    const rewritten = await draft(dealId);
    await db.update(s.generatedDocuments).set({ content: "<p>John Smth sells for $45,000 or $50,000,000.</p>" }).where(eq(s.generatedDocuments.id, rewritten.id));
    await correct(dealId, { acceptedAmount: "45000" });
    const byId = (await request(app).get(`/api/generated-documents?dealId=${dealId}`)).body as { id: number; changedTerms?: string[] }[];
    expect(byId.map((d) => d.id).sort()).toEqual([noValues.id, noPrice.id, rewritten.id].sort());
    expect(byId.filter((d) => d.changedTerms)).toEqual([]);

    // A deal whose terms were cleared and whose seller was deleted has nothing to compare with.
    const blank = await newDeal();
    await draft(blank.dealId);
    await correct(blank.dealId, { closingDate: null, acceptedAmount: null });
    await db.update(s.leads).set({ lastName: "Smith", deletedAt: new Date() }).where(eq(s.leads.id, blank.sellerId));
    expect(await marks(`dealId=${blank.dealId}`)).toEqual([undefined]);
  });

  it("on a sale, the seller on file isn't the document's seller", async () => {
    const { dealId, sellerId } = await newDeal({ type: "disposition" });
    await draft(dealId, await newTemplate("<p>{{seller_name}} sells for {{purchase_price}}.</p>"));
    await storage.updateLead(sellerId, { lastName: "Smith" }, org.id);
    expect(await marks(`dealId=${dealId}`)).toEqual([undefined]);
    await correct(dealId, { acceptedAmount: "45000" });
    expect(await marks(`dealId=${dealId}`)).toEqual([[PRICE]]);
  });

  it("a value typed while making it is not a change, until the deal moves on", async () => {
    const { dealId, sellerId } = await newDeal();
    const typed = { closing_date: "3/1/27", seller_name: "Estate of John Smth", seller_address: "5 Elm St, Waco TX", purchase_price: "49500" };
    const { id } = await draft(dealId, templateId, typed);
    // The template's own name for a field is the same field.
    await draft(dealId, await newTemplate("<p>By {{deal.closingDate}}.</p>"), { "deal.closingDate": "2027-04-20" });
    expect(await marks(`dealId=${dealId}`)).toEqual([undefined, undefined]);
    expect((await send(id)).status).toBe(200);

    await correct(dealId, { acceptedAmount: "45000", closingDate: DAY("2027-03-15") });
    await storage.updateLead(sellerId, { lastName: "Smith", address: "9 Oak" }, org.id);
    const now = (await marks(`dealId=${dealId}`)).map((m) => [...(m ?? [])].sort()).sort((a, b) => a.length - b.length);
    expect(now).toEqual([
      ["This contract says the closing date is April 20, 2027. The deal now says March 15, 2027."],
      [
        "This contract gives the seller's address as 5 Elm St, Waco TX. The deal now says 9 Oak, Waco, TX, 76701.",
        "This contract names Estate of John Smth as the seller. The deal now says John Smith.",
        "This contract says $49,500. The deal now says $45,000.",
        "This contract says the closing date is March 1, 2027. The deal now says March 15, 2027.",
      ],
    ]);
    // Corrected to what was typed, they agree.
    await correct(dealId, { acceptedAmount: "49500", closingDate: DAY("2027-04-20") });
    await storage.updateLead(sellerId, { firstName: "Estate of John", lastName: "Smth", address: "5 Elm St.", zip: null }, org.id);
    expect((await marks(`dealId=${dealId}`)).filter(Boolean)).toEqual([["This contract says the closing date is March 1, 2027. The deal now says April 20, 2027."]]);
  });

  it("a year of two digits is this century, typed where the deal had none", async () => {
    const { dealId } = await newDeal({ closingDate: null });
    await draft(dealId, templateId, { closing_date: "3/1/27" });
    await correct(dealId, { closingDate: DAY("2027-03-01") });
    expect(await marks(`dealId=${dealId}`)).toEqual([undefined]);
    await correct(dealId, { closingDate: DAY("2027-03-02") });
    expect(await marks(`dealId=${dealId}`)).toEqual([["This contract says the closing date is March 1, 2027. The deal now says March 2, 2027."]]);
  });

  it("a price of $0 is no price, and a sale's price is not the purchase price an assignment names", async () => {
    const free = await newDeal();
    await draft(free.dealId);
    await correct(free.dealId, { acceptedAmount: "0", offerAmount: null });
    expect(await marks(`dealId=${free.dealId}`)).toEqual([undefined]);

    const { dealId } = await newDeal({ type: "disposition" });
    const assignment = await newTemplate("<p>{{assignor_name}} assigns to {{assignee_name}} the purchase for {{purchase_price}}.</p>", "addendum");
    await draft(dealId, assignment, { assignor_name: "Longview Land LLC", assignee_name: "Ann Buyer", purchase_price: "$30,000" });
    await correct(dealId, { acceptedAmount: "45000" });
    expect(await marks(`dealId=${dealId}`)).toEqual([undefined]);
  });

  it("marks only what is still open", async () => {
    const { dealId } = await newDeal();
    const { id } = await draft(dealId);
    await correct(dealId, { acceptedAmount: "45000" });
    for (const status of ["draft", "pending_signature", "partially_signed"]) {
      await setStatus(id, status);
      expect(await marks(`dealId=${dealId}`), status).toEqual([[PRICE]]);
    }
    for (const status of ["signed", "final", "archived", "cancelled"]) {
      await setStatus(id, status);
      expect(await marks(`dealId=${dealId}`), status).toEqual([undefined]);
    }
    await setStatus(id, "pending_signature", new Date(Date.now() - 1000));
    expect(await marks(`dealId=${dealId}`)).toEqual([undefined]);
  });

  it("adds to the lists a person already has, and nothing to them", async () => {
    const { dealId, sellerId } = await newDeal();
    await draft(dealId);
    await correct(dealId, { acceptedAmount: "45000" });
    H.user = LIMITED;
    expect(await marks(`dealId=${dealId}`)).toEqual([]);
    expect(await marks(`sellerId=${sellerId}`)).toEqual([]);
    await db.update(s.leads).set({ assignedTo: limitedMember }).where(eq(s.leads.id, sellerId));
    expect(await marks(`sellerId=${sellerId}`)).toEqual([[PRICE]]);
    H.org = other;
    H.user = `${tag}-else`;
    expect(await marks(`sellerId=${sellerId}`)).toEqual([]);
  });

  it.each(["request-signature", "send-for-signature"])("%s asks before sending old details, and sends on a yes", async (door) => {
    const { dealId } = await newDeal();
    const { id, content } = await draft(dealId);
    await correct(dealId, { acceptedAmount: "45000" });
    const asked = await send(id, {}, door);
    expect(asked.status).toBe(409);
    expect(asked.body.details).toEqual({ code: "CONTRACT_DIFFERS_FROM_DEAL", changedTerms: [PRICE] });
    expect(asked.body.message).toContain("Nothing was sent.");
    expect(asked.body.signingLinks).toBeUndefined();
    expect(await saved(id)).toMatchObject({ status: "draft", sentAt: null });

    expect((await send(id, { sendAsWritten: true }, door)).status).toBe(200);
    expect(await saved(id)).toMatchObject({ status: "pending_signature", content });
  });

  it("asks before sending for a deal that was called off, and sends nothing for a deleted one", async () => {
    const { dealId } = await newDeal();
    const { id } = await draft(dealId);
    const late = await draft(dealId);
    await db.update(s.deals).set({ status: "cancelled" }).where(eq(s.deals.id, dealId));
    const asked = await send(id);
    expect(asked.status).toBe(409);
    expect(asked.body.details).toEqual({ code: "CONTRACT_DIFFERS_FROM_DEAL", changedTerms: ["This deal was called off."], calledOff: true });
    expect((await saved(id)).status).toBe("draft");
    expect((await send(id, { sendAsWritten: true })).status).toBe(200);

    await correct(dealId, { acceptedAmount: "45000" });
    expect((await send(late.id)).body.details.changedTerms).toEqual(["This deal was called off.", PRICE]);

    await storage.bulkDeleteDeals(org.id, [dealId]);
    const refused = await send(late.id, { sendAsWritten: true });
    expect(refused.status).toBe(409);
    expect(refused.body.message).toBe("The deal this document belongs to was deleted, so it can't be sent for signature.");
    expect(refused.body.details?.code).toBeUndefined();
    expect(await saved(late.id)).toMatchObject({ status: "draft", sentAt: null });
  });

  it("a deal deleted while its contract is being sent keeps it from going out", async () => {
    const { dealId } = await newDeal();
    const { id } = await draft(dealId);
    const { waited, res } = await whileSending(id, (tx) => tx.update(s.deals).set({ status: "deleted" }).where(eq(s.deals.id, dealId)));
    expect(waited).toBe(true);
    expect(res.status).toBe(409);
    expect((await saved(id)).status).toBe("draft");
  });

  it("a contract that agrees goes out without a question, and a later change withdraws nothing", async () => {
    const { dealId } = await newDeal();
    const { id } = await draft(dealId);
    expect((await send(id)).status).toBe(200);
    await correct(dealId, { acceptedAmount: "45000" });
    expect(await marks(`dealId=${dealId}`)).toEqual([[PRICE]]);
    const out = await saved(id);
    expect(out.status).toBe("pending_signature");
    expect(out.expiresAt!.getTime()).toBeGreaterThan(Date.now());
  });

  /** Runs `change` and holds it open until the send is seen waiting for it. */
  async function whileSending(id: number, change: (tx: { execute: typeof db.execute; update: typeof db.update }) => Promise<unknown>) {
    const { promise: started, resolve: holding } = Promise.withResolvers<number>();
    const { promise: finish, resolve: letGo } = Promise.withResolvers<void>();
    const changing = db.transaction(async (tx) => {
      const { rows } = (await tx.execute(sql`select pg_backend_pid() as pid`)) as unknown as { rows: { pid: number }[] };
      await change(tx as never);
      holding(rows[0].pid);
      await finish;
    });
    const pid = await started;
    const sending = send(id).then((r) => r);
    let waited = false;
    for (let i = 0; i < 200 && !waited; i++) {
      const { rows } = (await db.execute(sql`select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))`)) as unknown as { rows: unknown[] };
      waited = rows.length > 0;
      if (!waited) await new Promise((r) => setTimeout(r, 25));
    }
    letGo();
    await changing;
    return { waited, res: await sending };
  }

  it("a price saved while it is being sent is seen", async () => {
    const { dealId } = await newDeal();
    const { id } = await draft(dealId);
    const { waited, res } = await whileSending(id, (tx) => tx.update(s.deals).set({ acceptedAmount: "45000" }).where(eq(s.deals.id, dealId)));
    expect(waited).toBe(true);
    expect(res.status).toBe(409);
    expect(res.body.details.changedTerms).toEqual([PRICE]);
    expect((await saved(id)).status).toBe("draft");
  });

  it("a draft filed away while it is being sent stays filed", async () => {
    const { dealId } = await newDeal();
    const { id } = await draft(dealId);
    const { waited, res } = await whileSending(id, (tx) => tx.update(s.generatedDocuments).set({ status: "archived" }).where(eq(s.generatedDocuments.id, id)));
    expect(waited).toBe(true);
    expect(res.status).toBe(409);
    expect((await saved(id)).status).toBe("archived");
  });
});
