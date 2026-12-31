/**
 * A document says what the deal says, or it is not made (2026-12-31).
 *
 * On a sale, the price printed was what the customer had paid for the property
 * and the seller named was whoever they had bought it from. The template
 * editor's own fields were never filled, a field nobody filled in printed its
 * braces, a package said Complete when nothing in it had been made, and version
 * history was always empty because nothing ever wrote one.
 *
 * Real routes, real database, the built-in templates as they are seeded.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { and, asc, eq } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";

useRealDb("documentsFillOrRefuse.realdb.test.ts");

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const actor = vi.hoisted(() => ({ org: null as unknown, user: "" }));
type Fake = { user?: unknown; organization?: unknown; organizationId?: number };
vi.mock("../../server/auth", async (original) => ({
  ...(await original<object>()),
  isAuthenticated: (req: Fake, _res: unknown, next: () => void) => { req.user = { id: actor.user }; next(); },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: Fake, _res: unknown, next: () => void) => {
    req.organization = actor.org;
    req.organizationId = (actor.org as { id: number }).id;
    next();
  },
}));
vi.mock("../../server/middleware/idempotency", () => ({ idempotencyMiddleware: (_q: unknown, _s: unknown, next: () => void) => next() }));

const tag = `docs${Math.random().toString(36).slice(2, 10)}`;
const OWNER = `${tag}-owner`;

type Row = Record<string, any>;
let app: express.Express;
let schema: typeof import("@shared/schema");
let db: typeof import("../../server/db")["db"];
let storage: typeof import("../../server/storage")["storage"];
const orgs: number[] = [];
let mine: Row;
let other: Row;
let builtIn: Record<string, Row>;
let ids: { seller: number; buyer: number; land: number; owned: number; purchase: number; sale: number };

const add = async (table: any, values: Row): Promise<Row> => ((await db.insert(table).values(values as never).returning()) as Row[])[0];
const make = (body: Row) => request(app).post("/api/generated-documents").send(body);
const missing = (res: request.Response) => (res.body.details?.missing ?? []).map((m: Row) => m.field).sort();
const template = (content: string, extra: Row = {}) =>
  add(schema.documentTemplates, { organizationId: mine.id, name: `${tag} own`, type: "custom", category: "closing", content, variables: [], ...extra });

describe.runIf(realDbAvailable)("documents are filled from the deal, or refused", () => {
  vi.setConfig({ testTimeout: 60_000, hookTimeout: 200_000 });

  beforeAll(async () => {
    schema = await import("@shared/schema");
    ({ db } = await import("../../server/db"));
    ({ storage } = await import("../../server/storage"));
    const org = async (slug: string, extra: Row = {}) => {
      const row = await add(schema.organizations, { name: "The display name", slug: `${tag}-${slug}`, ownerId: OWNER, ...extra });
      orgs.push(row.id);
      return row;
    };
    mine = await org("a", { legalEntityName: "Longview Land LLC", settings: { companyAddress: "10 Main St, Austin, TX 78701", companyPhone: "512-555-0100", companyEmail: "office@example.com" } });
    other = await org("b", { legalEntityName: "Someone Else LLC" });
    await add(schema.teamMembers, { organizationId: mine.id, userId: OWNER, role: "owner", isActive: true, displayName: "Robin Owner", email: "robin@example.com" });

    await storage.seedSystemTemplates();
    const seeded = (await db.select().from(schema.documentTemplates).where(eq(schema.documentTemplates.isSystemTemplate, true))) as Row[];
    builtIn = Object.fromEntries(seeded.map((t) => [t.type, t]));

    const lead = (firstName: string, email: string) =>
      add(schema.leads, { organizationId: mine.id, type: "seller", firstName, lastName: "Person", email, phone: "512-555-0199", address: "5 Elm", city: "Waco", state: "TX", zip: "76701" });
    const seller = (await lead("Original", "original@example.com")).id;
    const buyer = (await lead("Buying", "buying@example.com")).id;
    const property = (extra: Row) =>
      add(schema.properties, { organizationId: mine.id, apn: tag, address: "77 Ranch Rd", city: "Waco", state: "TN", zip: "38401", county: "Maury", sizeAcres: "10", legalDescription: "Lot 4, Block 2", purchasePrice: "8000", sellerId: seller, ...extra });
    const land = (await property({ status: "prospect" })).id;
    const owned = (await property({ status: "owned", buyerId: buyer, listPrice: "26000" })).id;
    const deal = (extra: Row) => add(schema.deals, { organizationId: mine.id, status: "in_escrow", closingDate: new Date("2027-03-05T12:00:00Z"), ...extra });
    const purchase = (await deal({ propertyId: land, type: "acquisition", offerAmount: "7000", acceptedAmount: "7500" })).id;
    const sale = (await deal({ propertyId: owned, type: "disposition", offerAmount: "24000", acceptedAmount: "25000.50" })).id;
    ids = { seller, buyer, land, owned, purchase, sale };

    app = express();
    app.use(express.json());
    const { registerDocSystemRoutes } = await import("../../server/routes-doc-system");
    registerDocSystemRoutes(app);
  }, 200_000);

  beforeEach(() => { actor.org = mine; actor.user = OWNER; });
  // Acknowledging a state rule writes the hash-chained audit log, which keeps its organization.
  afterAll(async () => { for (const id of orgs) await deleteOrgRows(db, [id]).catch(() => undefined); });

  describe("who is named, and at what price", () => {
    it("a sale names the customer's company as seller, their buyer, and the sale price", async () => {
      const res = await make({ templateId: builtIn.purchase_agreement.id, dealId: ids.sale });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const { content } = res.body;
      expect(content).toContain("Longview Land LLC");
      expect(content).toContain("Buying Person");
      expect(content).toContain("$25,000.50");
      expect(content).toContain("March 5, 2027");
      // What they paid, and whom they bought it from, is nobody else's business.
      expect(content).not.toContain("8,000");
      expect(content).not.toContain("Original");
      expect(content).not.toContain("{{");
      const kept = JSON.stringify(res.body.variables);
      expect(kept).not.toContain("8,000");
      expect(kept).not.toContain("Original");
    });

    it("a purchase names the seller, the customer's company as buyer, and the deal's price", async () => {
      const res = await make({ templateId: builtIn.purchase_agreement.id, dealId: ids.purchase });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.content).toContain("Original Person");
      expect(res.body.content).toContain("Longview Land LLC");
      expect(res.body.content).toContain("$7,500");
      expect(res.body.content).not.toContain("8,000");
    });

    it("a deed for a sale is given by the customer's company to their buyer", async () => {
      const res = await make({ templateId: builtIn.warranty_deed.id, dealId: ids.sale });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.content).toContain("Longview Land LLC");
      expect(res.body.content).toContain("Buying Person");
      expect(res.body.content).toContain("Lot 4, Block 2");
      expect(res.body.content).not.toContain("Original");
    });

    it("a sale with no price asks for one; it never falls back to what the customer paid", async () => {
      const bare = await add(schema.deals, { organizationId: mine.id, propertyId: ids.owned, type: "disposition", status: "negotiating" });
      const res = await make({ templateId: builtIn.purchase_agreement.id, dealId: bare.id });
      expect(res.status).toBe(422);
      expect(missing(res)).toEqual(["closing_date", "purchase_price"]);
      expect(res.body.message).toContain("Sale price");
    });

    it("a company with no legal name on file is told where to put it", async () => {
      await db.update(schema.organizations).set({ legalEntityName: null }).where(eq(schema.organizations.id, mine.id));
      try {
        const res = await make({ templateId: builtIn.purchase_agreement.id, dealId: ids.sale });
        expect(res.status).toBe(422);
        expect(res.body.details.missing).toEqual([expect.objectContaining({ field: "seller_name", fixAt: expect.stringContaining("legal entity name") })]);
      } finally {
        await db.update(schema.organizations).set({ legalEntityName: "Longview Land LLC" }).where(eq(schema.organizations.id, mine.id));
      }
    });

    it("an owned property with no deal: the price and the seller are asked for, not guessed", async () => {
      const res = await make({ templateId: builtIn.purchase_agreement.id, propertyId: ids.owned });
      expect(res.status).toBe(422);
      expect(missing(res)).toEqual(["closing_date", "purchase_price", "seller_name"]);
      expect(JSON.stringify(res.body)).not.toContain("Original");
    });

    it("an assignment keeps the original seller and price, whichever deal it is made from", async () => {
      await add(schema.contractAssignments, { organizationId: mine.id, dealId: ids.sale, endBuyerName: "End Buyer Co", assignmentFeeCents: 500050, originalContractDate: new Date("2026-11-02T12:00:00Z"), status: "draft" });
      const res = await make({ templateId: builtIn.assignment.id, dealId: ids.sale, ackComplianceWarning: true });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.content).toContain("Original Person");
      expect(res.body.content).toContain("$8,000");
      expect(res.body.content).toContain("End Buyer Co");
      expect(res.body.content).toContain("$5,000.50");
    });

    it("an assignment from a sale deal says where the original price is kept, not the sale's own amount", async () => {
      const unpriced = (await add(schema.properties, { organizationId: mine.id, apn: `${tag}-u`, address: "9 Gate Rd", city: "Waco", state: "TN", county: "Maury", sizeAcres: "3", status: "owned", sellerId: ids.seller })).id;
      const resale = (await add(schema.deals, { organizationId: mine.id, propertyId: unpriced, type: "disposition", status: "in_escrow", acceptedAmount: "25000" })).id;
      const res = await make({ templateId: builtIn.assignment.id, dealId: resale, ackComplianceWarning: true });
      expect(res.status).toBe(422);
      const price = res.body.details.missing.find((m: Row) => m.field === "purchase_price");
      expect(price).toMatchObject({ label: "Original purchase price", fixAt: `Property #${unpriced} → Purchase price` });
    });

    it("a sale contract with an assignment clause is still a sale contract", async () => {
      const t = await template("Seller {{seller_name}}, price {{purchase_price}}. No assignment of this agreement, and no assignment of the agreement, without consent.");
      const res = await make({ templateId: t.id, dealId: ids.sale, ackComplianceWarning: true });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      expect(res.body.content).toContain("Seller Longview Land LLC, price $25,000.50.");
    });
  });

  describe("the state's assignment rule", () => {
    // Illinois blocks an assignment; Tennessee only warns.
    let inIllinois: number;
    let unplaced: number;
    beforeAll(async () => {
      const land = async (state: string, apn: string) =>
        (await add(schema.properties, { organizationId: mine.id, apn: `${tag}-${apn}`, address: "3 Mill Rd", city: "Quincy", state, county: "Adams", sizeAcres: "4", status: "prospect", purchasePrice: "9000", sellerId: ids.seller })).id;
      inIllinois = await land("IL", "il");
      unplaced = await land("", "none");
    });
    const assign = (variables: Row, propertyId = inIllinois) => make({ templateId: builtIn.assignment.id, propertyId, variables, ackComplianceWarning: true });

    it.each(["state", "property_state", "property.state", "Property_State"])("typing another state as %s does not get past the one on the property", async (field) => {
      const res = await assign({ [field]: "TN" });
      expect(res.status).toBe(409);
      expect(res.body.error).toBe("wholesaler_compliance_blocked");
    });

    it.each(["state", "property_state", "property.state", "Property_State", " state "])("a state typed as %s is checked when the property has none", async (field) => {
      expect((await assign({ [field]: "il" }, unplaced)).body.error).toBe("wholesaler_compliance_blocked");
      // Tennessee gets as far as asking for the rest.
      expect((await assign({ [field]: "TN" }, unplaced)).status).toBe(422);
    });

    it("a package holds back the assignment the same way", async () => {
      const pkg = await add(schema.documentPackages, { organizationId: mine.id, name: "Assign", propertyId: inIllinois, status: "draft", documents: [{ templateId: builtIn.assignment.id, order: 1, status: "pending" }] });
      const res = await request(app).post(`/api/document-packages/${pkg.id}/generate-all`).send({ answers: { [builtIn.assignment.id]: { property_state: "TN" } }, ackComplianceWarning: true });
      expect(res.body.package.documents[0]).toMatchObject({ status: "blocked", compliance: expect.objectContaining({ error: "wholesaler_compliance_blocked" }) });
    });
  });

  describe("the template editor's own fields", () => {
    it("every one the deal, property or company knows is filled in", async () => {
      const t = await template([
        "{{property.address}} | {{property.apn}} | {{ property.legalDescription }} | {{property.purchasePrice}} | {{property.sizeAcres}}",
        "{{lead.fullName}} | {{lead.firstName}} | {{lead.email}} | {{lead.address}}",
        "{{organization.name}} | {{organization.phone}} | {{organization.address}}",
        "{{deal.title}} | {{deal.offerAmount}} | {{deal.closingDate}} | {{date.current}}",
      ].join("\n"));
      const res = await make({ templateId: t.id, dealId: ids.sale });
      expect(res.status, JSON.stringify(res.body)).toBe(201);
      const c: string = res.body.content;
      expect(c).toContain(`77 Ranch Rd, Waco, TN, 38401 | ${tag} | Lot 4, Block 2 | $25,000.50 | 10`);
      // "lead" is the person on the other side: the buyer, on a sale.
      expect(c).toContain("Buying Person | Buying | buying@example.com | 5 Elm, Waco, TX, 76701");
      expect(c).toContain("The display name | 512-555-0100 | 10 Main St, Austin, TX 78701");
      expect(c).toContain("Sale of 77 Ranch Rd | $24,000 | March 5, 2027 | ");
      expect(c).not.toMatch(/\{\{|Original|8,000/);
    });

    it("one nothing knows is asked for; an optional one is left blank; a default is used", async () => {
      const t = await template("Down {{note.downPayment}}, earnest {{earnest}}, memo [{{memo}}]", {
        variables: [{ name: "earnest", type: "currency", required: true, defaultValue: "$100" }, { name: "memo", type: "text", required: false }],
      });
      const refused = await make({ templateId: t.id, dealId: ids.sale });
      expect(refused.status).toBe(422);
      expect(missing(refused)).toEqual(["note.downPayment"]);
      const made = await make({ templateId: t.id, dealId: ids.sale, variables: { "note.downPayment": "$1,000 & {{memo}}" } });
      expect(made.status).toBe(201);
      // What was typed is printed as typed, never read as a field again.
      expect(made.body.content).toBe("Down $1,000 & {{memo}}, earnest $100, memo []");
    });

    it("what the person types wins over what the deal says, and an empty box does not", async () => {
      const t = await template("{{purchase_price}} to {{buyer_name}}");
      const res = await make({ templateId: t.id, dealId: ids.sale, variables: { purchase_price: "$30,000", buyer_name: "  " } });
      expect(res.body.content).toBe("$30,000 to Buying Person");
    });
  });

  describe("a document with blanks doesn't go out for signature", () => {
    it.each(["request-signature", "send-for-signature"])("%s refuses it by name", async (route) => {
      const doc = await add(schema.generatedDocuments, { organizationId: mine.id, name: "Old one", type: "custom", content: "Pay {{down_payment}}", status: "draft" });
      const res = await request(app).post(`/api/generated-documents/${doc.id}/${route}`).send({ signers: [{ name: "A B", email: "a@example.com", role: "seller" }] });
      expect(res.status).toBe(422);
      expect(res.body.message).toContain("Down payment");
      const [row] = await db.select().from(schema.generatedDocuments).where(eq(schema.generatedDocuments.id, doc.id));
      expect(row.status).toBe("draft");
    });
  });

  describe("packages", () => {
    const pack = (documents: Row[]) => add(schema.documentPackages, { organizationId: mine.id, name: "Closing", dealId: ids.sale, status: "draft", documents });

    it("is not complete while something in it could not be made, and finishes when it can", async () => {
      const blank = await template("Down {{down_payment}}");
      const pkg = await pack([
        { templateId: builtIn.purchase_agreement.id, order: 1, status: "pending" },
        { templateId: blank.id, order: 2, status: "pending", name: "Note terms" },
      ]);
      const first = await request(app).post(`/api/document-packages/${pkg.id}/generate-all`).send({});
      expect(first.status, JSON.stringify(first.body)).toBe(200);
      expect(first.body.message).toBe("Generated 1 of 2 documents");
      expect(first.body.package.status).toBe("draft");
      const [made, held] = first.body.package.documents;
      expect(made).toMatchObject({ status: "generated" });
      expect(held).toMatchObject({ status: "blocked", missing: [expect.objectContaining({ field: "down_payment" })] });
      expect(held.reason).toContain("Down payment");
      expect(held.documentId).toBeUndefined();

      const second = await request(app).post(`/api/document-packages/${pkg.id}/generate-all`).send({ answers: { [blank.id]: { down_payment: "$2,000" } } });
      expect(second.body.package.status).toBe("complete");
      // The first is not made twice, and what held the second is not kept on it.
      expect(second.body.package.documents[0].documentId).toBe(made.documentId);
      expect(second.body.package.documents[1]).toEqual({ templateId: blank.id, order: 2, name: "Note terms", status: "generated", documentId: expect.any(Number) });
    });

    it("an answer goes only to the document that asked for it", async () => {
      const says = async (content: string, name: string) => ({ templateId: (await template(content)).id, order: 1, status: "pending", name });
      const [sale, theirs, ours] = [await says("Sold to {{buyer_name}}", "Sale"), await says("Deposit {{amount}}", "Deposit"), await says("Fee {{amount}} from {{buyer_name}}", "Fee")];
      const pkg = await pack([sale, theirs, ours]);
      const res = await request(app).post(`/api/document-packages/${pkg.id}/generate-all`).send({
        answers: { [theirs.templateId]: { amount: "$500", buyer_name: "Not the buyer" }, [ours.templateId]: { amount: "$75", buyer_name: "A Broker" } },
      });
      expect(res.body.package.status, JSON.stringify(res.body.package.documents)).toBe("complete");
      const wrote = await Promise.all(res.body.package.documents.map(async (d: Row) => (await db.select().from(schema.generatedDocuments).where(eq(schema.generatedDocuments.id, d.documentId)))[0].content));
      expect(wrote).toEqual(["Sold to Buying Person", "Deposit $500", "Fee $75 from A Broker"]);
    });

    it("prints the same price and address a single document does", async () => {
      const t = await template("{{accepted_amount}} {{property_address}}");
      const pkg = await pack([{ templateId: t.id, order: 1, status: "pending" }]);
      const res = await request(app).post(`/api/document-packages/${pkg.id}/generate-all`).send({});
      const [doc] = await db.select().from(schema.generatedDocuments).where(eq(schema.generatedDocuments.id, res.body.package.documents[0].documentId));
      expect(doc.content).toBe("$25,000.50 77 Ranch Rd, Waco, TN, 38401");
    });
  });

  describe("version history", () => {
    const history = async (path: string) => (await request(app).get(path).expect(200)).body as Row[];
    const versionsOf = (id: number, type: string) => db.select().from(schema.documentVersions)
      .where(and(eq(schema.documentVersions.documentId, id), eq(schema.documentVersions.documentType, type), eq(schema.documentVersions.organizationId, mine.id)))
      .orderBy(asc(schema.documentVersions.version));

    it("a template keeps the wording a save replaces, says who saved, and can go back and forward", async () => {
      const t = await template("first", { variables: [{ name: "x" }] });
      await request(app).patch(`/api/document-templates/${t.id}`).send({ content: "second" }).expect(200);
      await request(app).patch(`/api/document-templates/${t.id}`).send({ name: "Renamed" }).expect(200);
      await request(app).patch(`/api/document-templates/${t.id}`).send({ content: "third" }).expect(200);
      let shown = await history(`/api/document-templates/${t.id}/versions`);
      expect(shown.map((v) => v.content)).toEqual(["third", "second", "first"]);
      expect(shown.map((v) => v.createdBy)).toEqual(["Robin Owner", "Robin Owner", null]);
      expect(new Set(shown.map((v) => v.version)).size).toBe(3);
      expect(JSON.stringify(shown)).not.toContain(OWNER);

      await request(app).post(`/api/documents/versions/${shown[2].id}/restore`).expect(200);
      const [now] = await db.select().from(schema.documentTemplates).where(eq(schema.documentTemplates.id, t.id));
      expect([now.content, now.name, now.variables]).toEqual(["first", "Renamed", [{ name: "x" }]]);
      shown = await history(`/api/document-templates/${t.id}/versions`);
      expect(shown.map((v) => v.content)).toEqual(["first", "third", "second", "first"]);
      expect(shown[0].changes).toBe(`Restored from version ${shown[3].version}`);
      expect(now.version).toBe(shown[0].version);
    });

    it("a template changed some other way since its last version loses nothing", async () => {
      const t = await template("one");
      await request(app).patch(`/api/document-templates/${t.id}`).send({ content: "two" }).expect(200);
      await db.update(schema.documentTemplates).set({ content: "two and a half" }).where(eq(schema.documentTemplates.id, t.id));
      await request(app).patch(`/api/document-templates/${t.id}`).send({ content: "three" }).expect(200);
      expect((await versionsOf(t.id, "template")).map((v) => v.content)).toEqual(["one", "two", "two and a half", "three"]);
    });

    it("two saves at once each keep their wording, the second waiting for the first", async () => {
      const t = await template("start");
      let second: Promise<unknown> = Promise.resolve();
      let done = false;
      await db.transaction(async (tx) => {
        await tx.select().from(schema.documentTemplates).where(eq(schema.documentTemplates.id, t.id)).for("update");
        second = storage.updateDocumentTemplate(mine.id, t.id, { content: "second" }).then(() => { done = true; });
        await new Promise((r) => setTimeout(r, 300));
        expect(done).toBe(false);
        await tx.update(schema.documentTemplates).set({ content: "first" }).where(eq(schema.documentTemplates.id, t.id));
      });
      await second;
      // Without the wait it reads "start" and the first save's wording is kept nowhere.
      const kept = await versionsOf(t.id, "template");
      expect(kept.map((v) => v.content)).toEqual(["first", "second"]);
      expect(new Set(kept.map((v) => v.version)).size).toBe(2);
    });

    it("a version saved by someone no longer on the team names nobody, not a code", async () => {
      const t = await template("by a stranger");
      await storage.updateDocumentTemplate(mine.id, t.id, { content: "rewritten" }, "user_gone_1");
      const shown = await request(app).get(`/api/document-templates/${t.id}/versions`).expect(200);
      expect(shown.body.map((v: Row) => v.createdBy)).toEqual([null, null]);
      expect(JSON.stringify(shown.body)).not.toContain("user_gone_1");
    });

    it("a draft document keeps its wording too, and can go back", async () => {
      const doc = await add(schema.generatedDocuments, { organizationId: mine.id, name: "Letter", type: "custom", content: "draft one", status: "draft" });
      await request(app).put(`/api/generated-documents/${doc.id}`).send({ content: "draft two" }).expect(200);
      await request(app).put(`/api/generated-documents/${doc.id}`).send({ name: "Letter 2" }).expect(200);
      const [older] = await versionsOf(doc.id, "generated");
      expect((await versionsOf(doc.id, "generated")).map((v) => v.content)).toEqual(["draft one", "draft two"]);
      await request(app).post(`/api/documents/versions/${older.id}/restore`).expect(200);
      const [now] = await db.select().from(schema.generatedDocuments).where(eq(schema.generatedDocuments.id, doc.id));
      expect([now.content, now.name]).toEqual(["draft one", "Letter 2"]);
    });

    it.each(["pending_signature", "partially_signed", "signed", "final"])("a document that is %s is not reworded by going back", async (status) => {
      const doc = await add(schema.generatedDocuments, { organizationId: mine.id, name: "Contract", type: "custom", content: "agreed", status });
      const old = await add(schema.documentVersions, { organizationId: mine.id, documentId: doc.id, documentType: "generated", version: 1, content: "earlier" });
      const res = await request(app).post(`/api/documents/versions/${old.id}/restore`);
      expect(res.status).toBe(400);
      expect(res.body.message).toContain("Only a draft");
      const [now] = await db.select().from(schema.generatedDocuments).where(eq(schema.generatedDocuments.id, doc.id));
      expect(now.content).toBe("agreed");
    });

    it("another company can neither read nor restore them, and a built-in template is never rewritten", async () => {
      const t = await template("ours");
      await request(app).patch(`/api/document-templates/${t.id}`).send({ content: "ours, edited" }).expect(200);
      const [v] = await versionsOf(t.id, "template");
      const onBuiltIn = await add(schema.documentVersions, { organizationId: mine.id, documentId: builtIn.offer_letter.id, documentType: "template", version: 1, content: "hijacked" });
      const refused = await request(app).post(`/api/documents/versions/${onBuiltIn.id}/restore`);
      expect(refused.status).toBeGreaterThanOrEqual(400);
      const [still] = await db.select().from(schema.documentTemplates).where(eq(schema.documentTemplates.id, builtIn.offer_letter.id));
      expect(still.content).toBe(builtIn.offer_letter.content);

      actor.org = other;
      expect((await request(app).post(`/api/documents/versions/${v.id}/restore`)).status).toBeGreaterThanOrEqual(400);
      const read = await request(app).get(`/api/document-templates/${t.id}/versions`);
      expect(JSON.stringify(read.body)).not.toContain("ours");
    });
  });
});
