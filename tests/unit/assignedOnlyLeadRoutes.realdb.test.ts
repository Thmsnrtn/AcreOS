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
import { eq, inArray } from "drizzle-orm";
import { realDbAvailable, useRealDb } from "../helpers/realDb";
import { deleteOrgRows } from "../helpers/deleteOrgRows";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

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
  /** The teammate the secret lead is assigned to: a member who is not limited. */
  const teammate = `${tag}-other`;
  const orgIds: number[] = [];
  const ids = { secret: 0, secretTwin: 0, mine: 0, mineTwin: 0, property: 0, deal: 0, note: 0 };
  /** What hangs off one lead. `theirs` hangs off the teammate's lead, `own` off the limited person's, `none` exists nowhere. */
  const none = 2_000_000_000;
  const linked = () => ({
    lead: none, property: none, deal: none, note: none, buyer: none, qualification: none, dossier: none, queued: none, document: none, version: none, signature: none,
    package: none, message: none, conversation: none, offer: none, sellerMessage: none, letter: none,
    task: none, assignment: none, prequalification: none, reservation: none, analysis: none, reminder: none,
  });
  type Linked = ReturnType<typeof linked>;
  const theirs = linked();
  const own = linked();
  const nowhere = linked();
  let template = 0;
  let batch = 0;
  /** Mail linked to no lead, from the address of the teammate's lead. */
  let unlinked = 0;
  let mailing = 0;
  let campaign = 0;
  let shipment = 0;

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
    const other = await insert(schema.teamMembers, { organizationId, userId: teammate, role: "member", isActive: true });
    const old = new Date(Date.now() - 90 * 86_400_000);
    const lastYear = new Date(new Date().getFullYear() - 1, 5, 15);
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

    // The limited person's own property, deal and note, and everything that hangs off each of the two leads.
    const ownProperty = (await insert(schema.properties, {
      organizationId, apn: `${tag}-2`, county: "Cochise", state: "AZ", sizeAcres: "10", status: "under_contract", sellerId: ids.mine, marketValue: "20000",
    })).id;
    Object.assign(theirs, { lead: ids.secret, property: ids.property, deal: ids.deal, note: ids.note });
    Object.assign(own, {
      lead: ids.mine,
      property: ownProperty,
      deal: (await insert(schema.deals, { organizationId, propertyId: ownProperty, type: "acquisition", status: "negotiating", offerAmount: "5000" })).id,
      note: (await insert(schema.notes, {
        organizationId, propertyId: ownProperty, borrowerId: ids.mine, originalPrincipal: "10000", currentBalance: "8000", interestRate: "9",
        termMonths: 60, monthlyPayment: "200", startDate: old, firstPaymentDate: old, nextPaymentDate: new Date(), status: "active", atrExemptionCode: "legacy",
      })).id,
    });
    template = (await insert(schema.documentTemplates, { organizationId, name: "Letter", type: "purchase_agreement", content: "Dear {{seller_name}}, {{seller_phone}}" })).id;
    batch = (await insert(schema.offerBatches, {
      organizationId, name: "Batch", pricingMatrix: { targetMargin: 0.25, minOfferAmount: 1, maxOfferAmount: 2, roundTo: 1, adjustments: [] },
    })).id;
    mailing = (await insert(schema.mailingOrders, { organizationId, mailType: "postcard_4x6", totalPieces: 2 })).id;
    shipment = (await insert(schema.mailShipments, { organizationId, status: "sent", pieceType: "postcard_4x6", speed: "standard", pieceCount: 2, perPieceCents: 1, totalCents: 2, leavesAt: old })).id;
    campaign = (await insert(schema.campaigns, { organizationId, name: "Campaign", type: "email", status: "active" })).id;
    const sequence = (await insert(schema.campaignSequences, { organizationId, name: "Sequence" })).id;
    for (const [set, who] of [[theirs, secret], [own, mine]] as const) {
      const name = `${who.firstName} Owner`;
      // What a loan and a campaign keep about the lead: a year's payments, tax escrow, a send, a reply, a place in a sequence.
      await db.update(schema.notes).set({ taxEscrowEnabled: true, annualPropertyTax: "120" }).where(eq(schema.notes.id, set.note));
      await insert(schema.payments, {
        organizationId, noteId: set.note, amount: "200", principalAmount: "130", interestAmount: "70", paymentDate: lastYear, dueDate: lastYear, status: "completed",
      });
      await insert(schema.sequenceEnrollments, { sequenceId: sequence, leadId: set.lead, status: "active" });
      await insert(schema.campaignDeliveryEvents, { campaignId: campaign, leadId: set.lead, channel: "email", status: "sent", sentAt: old });
      await insert(schema.leadActivities, {
        organizationId, leadId: set.lead, type: "email_received", description: `Reply from ${name}`, createdAt: new Date(old.getTime() + 86_400_000),
      });
      set.buyer = (await insert(schema.buyerProfiles, { organizationId, leadId: set.lead, profileType: "individual", isActive: true })).id;
      set.qualification = (await insert(schema.buyerQualifications, { organizationId, buyerProfileId: set.buyer, status: "qualified", notes: name, assessment: { overallScore: 40, riskLevel: "high", strengths: [], concerns: [name, "a"], recommendations: [], closingProbability: 1 } })).id;
      set.dossier = (await insert(schema.dueDiligenceDossiers, { organizationId, propertyId: set.property, status: "completed", executiveSummary: name })).id;
      set.queued = (await insert(schema.dueDiligenceDossiers, { organizationId, propertyId: set.property, status: "queued" })).id;
      set.document = (await insert(schema.generatedDocuments, { organizationId, dealId: set.deal, name: `Agreement with ${name}`, type: "purchase_agreement", content: name, status: "draft" })).id;
      set.version = (await insert(schema.documentVersions, { organizationId, documentId: set.document, documentType: "generated", version: 1, content: name })).id;
      set.signature = (await insert(schema.signatures, { organizationId, documentId: set.document, signerName: name, signerRole: "seller", signatureData: "x", signatureType: "typed", consentGiven: true })).id;
      set.package = (await insert(schema.documentPackages, { organizationId, name: `Package for ${name}`, dealId: set.deal, propertyId: set.property, status: "draft", documents: [{ templateId: template, order: 1, status: "pending" }] })).id;
      set.message = (await insert(schema.inboxMessages, { organizationId, senderEmail: who.email, senderName: name, recipientEmail: "us@here.test", subject: "Hi", bodyText: who.phone, leadId: set.lead })).id;
      set.conversation = (await insert(schema.conversations, { organizationId, leadId: set.lead, channel: "sms", status: "active" })).id;
      await insert(schema.messages, { organizationId, conversationId: set.conversation, direction: "inbound", sender: "lead", content: `This is ${name}` });
      set.offer = (await insert(schema.offers, { organizationId, batchId: batch, propertyId: set.property, status: "draft", cashOffer: "5000", sellerNotes: name })).id;
      set.sellerMessage = (await insert(schema.sellerCommunications, { organizationId, leadId: set.lead, channel: "email", direction: "inbound", content: name })).id;
      set.letter = (await insert(schema.offerLetters, { organizationId, leadId: set.lead, propertyId: set.property, offerAmount: "5000", status: "draft", letterContent: `Dear ${name}` })).id;
      await insert(schema.mailingOrderPieces, {
        mailingOrderId: mailing, leadId: set.lead, recipientName: name, recipientAddressLine1: "1 Main", recipientCity: "Tucson", recipientState: "AZ", recipientZipCode: "85701",
      });
      set.task = (await insert(schema.tasks, { organizationId, title: `Call ${name}`, createdBy: owner, entityType: "deal", entityId: set.deal, dueDate: old })).id;
      set.assignment = (await insert(schema.contractAssignments, { organizationId, dealId: set.deal, endBuyerProfileId: set.buyer, endBuyerName: name, assignmentFeeCents: 100, status: "draft" })).id;
      set.prequalification = (await insert(schema.buyerPrequalifications, { organizationId, leadId: set.lead, propertyId: set.property, followUpNotes: name })).id;
      set.reservation = (await insert(schema.buyerReservations, { organizationId, propertyId: set.property, buyerId: set.lead, buyerName: name, buyerPhone: who.phone })).id;
      set.analysis = (await insert(schema.documentAnalysis, { organizationId, propertyId: set.property, dealId: set.deal, documentType: "contract", documentName: `Contract with ${name}`, rawText: name, status: "completed" })).id;
      set.reminder = (await insert(schema.paymentReminders, { organizationId, noteId: set.note, borrowerId: set.lead, type: "due", scheduledFor: old, content: `Dear ${name}` })).id;
      await insert(schema.leadEmails, { organizationId, leadId: set.lead, direction: "inbound", fromEmail: who.email, toEmail: "us@here.test", bodyText: name });
      await insert(schema.mailShipmentPieces, { organizationId, shipmentId: shipment, leadId: set.lead, recipientName: name, addressLine1: "1 Main", city: "Tucson", state: "AZ", zip: "85701" });
      await insert(schema.borrowerMessages, { orgId: organizationId, noteId: set.note, senderType: "borrower", content: `From ${name}` });
      for (const [entityType, entityId] of [["property", set.property], ["deal", set.deal]] as const) {
        await insert(schema.activityEvents, { organizationId, entityType, entityId, eventType: "note", description: `Called ${name}`, eventDate: old });
      }
      await insert(schema.auditLog, { organizationId, userId: owner, action: "update", entityType: "deal", entityId: set.deal, changes: { after: { seller: name } } });
      await insert(schema.auditLog, { organizationId, userId: owner, action: "create", entityType: "email_send", entityId: organizationId, changes: { after: { to: who.email } } });
    }
    // Linked to no lead: one from the teammate's lead's address, one from nobody's, one from the limited person's own lead's.
    unlinked = (await insert(schema.inboxMessages, { organizationId, senderEmail: ` ${secret.email.toUpperCase()}`, senderName: "x", recipientEmail: "us@here.test", bodyText: SECRET })).id;
    await insert(schema.inboxMessages, { organizationId, senderEmail: "nobody@elsewhere.test", senderName: "Nobody", recipientEmail: "us@here.test", bodyText: "Unlinked" });
    await insert(schema.inboxMessages, { organizationId, senderEmail: mine.email.toUpperCase(), senderName: "y", recipientEmail: "us@here.test", bodyText: "Unlinked too" });
  }, 240_000);

  afterAll(async () => {
    vi.unstubAllGlobals();
    if (db && mailing) await db.delete(schema.mailingOrderPieces).where(eq(schema.mailingOrderPieces.mailingOrderId, mailing));
    // None of these has an `organization_id`, so the sweep below does not see them.
    const theirLeads = db?.select({ id: schema.leads.id }).from(schema.leads).where(inArray(schema.leads.organizationId, orgIds));
    if (db) await db.delete(schema.sequenceEnrollments).where(inArray(schema.sequenceEnrollments.leadId, theirLeads));
    if (db) await db.delete(schema.campaignDeliveryEvents).where(inArray(schema.campaignDeliveryEvents.leadId, theirLeads));
    if (db) await db.delete(schema.landCreditScores).where(inArray(schema.landCreditScores.propertyId, db.select({ id: schema.properties.id }).from(schema.properties).where(inArray(schema.properties.organizationId, orgIds))));
    if (db) await db.delete(schema.borrowerMessages).where(inArray(schema.borrowerMessages.orgId, orgIds));
    // Task calls write chained audit rows, which the database never deletes (audit_log_chain_block
    // trigger), so the organization itself stays as an empty shell; everything else in it goes.
    if (db) {
      await deleteOrgRows(db, orgIds).catch(() => undefined);
      expect(await db.select({ id: schema.leads.id }).from(schema.leads).where(inArray(schema.leads.organizationId, orgIds))).toEqual([]);
    }
  }, 60_000);

  // Each call comes from its own address: the limits are per caller, and a refused call proves nothing here.
  let calls = 0;
  const from = () => `10.${(++calls >> 16) & 255}.${(calls >> 8) & 255}.${calls & 255}`;
  const get = (user: string, url: string) => request(app).get(url).set("cf-connecting-ip", from()).set("x-test-user", user);
  const post = (user: string, url: string, body: Record<string, unknown>) =>
    request(app).post(url).set("cf-connecting-ip", from()).set("x-test-user", user).set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token").send(body);
  const call = (user: string, verb: string, url: string, body: Record<string, unknown> = {}) => {
    const r = request(app)[verb.toLowerCase() as "get" | "post" | "put" | "patch" | "delete"](url).set("cf-connecting-ip", from()).set("x-test-user", user);
    return verb === "GET" ? r : r.set("Cookie", "csrf_token=t-token").set("x-csrf-token", "t-token").send(body);
  };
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

  it("no GET route over a table that hangs off a lead shows a VA another member's, and most show it to the owner", async () => {
    const { LINKED_REVIEWED, classOfLinked, linkedRoutesIn, serverSources } = await import("../helpers/linkedRoutePopulation");
    const src = serverSources();
    const gets = linkedRoutesIn(src).routes.filter((r) => r.verb === "GET" && !["role", "outsider"].includes(classOfLinked(r, src.get(r.file)) ?? ""));
    expect(gets.length).toBeGreaterThanOrEqual(60);
    // What each path's last id names, read from the segment before it.
    const NAMES: Array<[RegExp, (r: Linked) => number]> = [
      [/\/entity\/:/, (r) => r.deal], [/shipments?\/:|results\/:|funnel\/:/, () => shipment], [/mailing-orders\/:/, () => mailing], [/campaigns\/:/, () => campaign], [/offer-batches\/:|batch\/:/, () => batch],
      [/leads?\/:/, (r) => r.lead], [/deals?\/:/, (r) => r.deal], [/propert(?:y|ies)\/:|ai\/documents\/:/, (r) => r.property], [/versions\/:/, (r) => r.version], [/signatures\/:/, (r) => r.signature],
      [/packages\/:/, (r) => r.package], [/document-intelligence\/documents\/:/, (r) => r.analysis], [/documents\/:/, (r) => r.document],
      [/inbox\/:/, (r) => r.message], [/conversations\/:/, (r) => r.conversation], [/offers\/:/, (r) => r.offer], [/seller-communications\/:/, (r) => r.sellerMessage],
      [/tasks\/:/, (r) => r.task], [/prequalifications\/:/, (r) => r.prequalification], [/reservations\/:/, (r) => r.reservation],
      [/notes\/:/, (r) => r.note], [/:propertyId/, (r) => r.property], [/:leadId|lead-score-explanation\/:|tax-delinquent\/:/, (r) => r.lead],
    ];
    const wrong: string[] = [];
    let ownerSaw = 0;
    for (const r of gets) {
      const id = NAMES.find(([at]) => at.test(r.fullPath))?.[1](theirs);
      if (/:(?!year\b|month\b)/.test(r.fullPath) && id === undefined) { wrong.push(`${r.key}: this test does not know what its id names`); continue; }
      const url = `${r.fullPath.replace(":entityType", "deal").replace(":year", String(new Date().getFullYear())).replace(":month", String(new Date().getMonth() + 1)).replace(/:[A-Za-z]+/g, String(id)).replace(/(.)\/$/, "$1")}?propertyId=${theirs.property}&dealId=${theirs.deal}&limit=50`;
      const [asVa, asOwner] = [await get(va, url), await get(owner, url)];
      if (asVa.status === 429 || asOwner.status === 429) wrong.push(`${r.key}: rate limited, so it proves nothing`);
      if (holdsSecret(asVa)) wrong.push(`${r.key} (${asVa.status})${LINKED_REVIEWED[r.key] ? ": its written reason is not true" : ""}`);
      if (holdsSecret(asOwner)) ownerSaw++;
    }
    expect(wrong).toEqual([]);
    expect(ownerSaw).toBeGreaterThanOrEqual(35);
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
      // The property is their own, so only the lead can refuse these.
      ["/api/offer-letters", { leadId: ids.secret, propertyId: own.property, offerAmount: "5000" }],
      ["/api/documents/offer-letter", { leadId: ids.secret, propertyId: own.property, offerAmount: 5000 }],
      ["/api/agents/deals/generate-offer", { leadId: ids.secret, propertyId: own.property, offerPrice: 5000 }],
    ];
    for (const [url, body] of calls) {
      const r = await post(va, url, body);
      expect(r.status, `${url} ${JSON.stringify(body)} ${r.text}`).toBe(404);
      expect(r.body.message).toBe(missing.body.message);
    }
    expect((await post(va, "/api/leads/batch-score", { leadIds: [ids.mine] })).status).not.toBe(404);
    for (const [url, body] of [calls[0], ...calls.slice(-3)]) expect((await post(owner, url, body)).status, url).not.toBe(404);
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

  /**
   * Reads, papers and acts on one record, by its id: [verb, path, body]. Each
   * is asked of the teammate's record, of one that does not exist, and of the
   * limited person's own.
   */
  const BY_RECORD: Array<[string, (r: Linked) => string, ((r: Linked) => Record<string, unknown>)?]> = [
    // Contact details and names.
    ["GET", (r) => `/api/documents/resolve-context?dealId=${r.deal}`],
    ["GET", (r) => `/api/documents/resolve-context?propertyId=${r.property}`],
    ["POST", () => "/api/generated-documents", (r) => ({ templateId: template, dealId: r.deal })],
    ["POST", () => "/api/generated-documents", (r) => ({ templateId: template, propertyId: r.property })],
    ["POST", (r) => `/api/document-packages/${r.package}/generate-all`],
    ["GET", (r) => `/api/document-packages/${r.package}`],
    ["PUT", (r) => `/api/document-packages/${r.package}`, () => ({ description: "x" })],
    ["GET", (r) => `/api/generated-documents/${r.document}`],
    ["PUT", (r) => `/api/generated-documents/${r.document}`, () => ({ name: "Renamed" })],
    ["GET", (r) => `/api/generated-documents/${r.document}/signatures`],
    ["GET", (r) => `/api/generated-documents/${r.document}/completion-certificate`],
    ["GET", (r) => `/api/generated-documents/${r.document}/sealed-pdf`],
    ["POST", (r) => `/api/generated-documents/${r.document}/versions`],
    ["GET", (r) => `/api/documents/versions/${r.version}`],
    ["GET", (r) => `/api/signatures/${r.signature}`],
    ["POST", () => "/api/signatures", (r) => ({ documentId: r.document, signerName: "Someone", signatureData: "x" })],
    ["POST", (r) => `/api/generated-documents/${r.document}/signing-links`],
    ["POST", (r) => `/api/generated-documents/${r.document}/request-signature`],
    ["POST", (r) => `/api/generated-documents/${r.document}/send-for-signature`],
    ["POST", (r) => `/api/document-packages/${r.package}/documents`],
    ["DELETE", (r) => `/api/document-packages/${r.package}/documents/99`],
    ["GET", (r) => `/api/deals/${r.deal}/contract-preview?kind=purchase_agreement`],
    ["POST", (r) => `/api/deals/${r.deal}/contract`, () => ({ kind: "purchase_agreement" })],
    ["GET", (r) => `/api/deals/${r.deal}/fraud-check`],
    ["GET", (r) => `/api/deals/${r.deal}/report`],
    ["POST", (r) => `/api/deals/${r.deal}/offer-letter-pdf`],
    ["POST", (r) => `/api/deals/${r.deal}/closing-package`],
    ["GET", (r) => `/api/wholesale/deals/${r.deal}/seller-follow-ups/preview?templateId=1`],
    ["POST", (r) => `/api/wholesale/deals/${r.deal}/seller-follow-ups`, () => ({ offerTemplateId: 1 })],
    ["GET", (r) => `/api/wholesale/deals/${r.deal}/seller-follow-ups`],
    ["GET", (r) => `/api/properties/${r.property}/report`],
    ["GET", (r) => `/api/properties/${r.property}/report/pdf`],
    ["GET", (r) => `/api/properties/${r.property}/report.pdf`],
    ["GET", (r) => `/api/properties/${r.property}/deed`],
    ["GET", (r) => `/api/notes/${r.note}/document`],
    ["POST", () => "/api/documents/generate/settlement-statement", (r) => ({ propertyId: r.property })],
    ["POST", () => "/api/documents/generate/warranty-deed", (r) => ({ propertyId: r.property })],
    ["POST", () => "/api/documents/generate/promissory-note", (r) => ({ noteId: r.note })],
    ["POST", () => "/api/documents/offer-letter", (r) => ({ leadId: own.lead, propertyId: r.property, offerAmount: 5000 })],
    ["POST", () => "/api/documents/generate", (r) => ({ type: "promissory_note", entityType: "note", entityId: r.note })],
    ["POST", () => "/api/documents/generate", (r) => ({ type: "deed", entityType: "property", entityId: r.property })],
    ["POST", () => "/api/documents/generate", (r) => ({ type: "offer_letter", entityType: "lead", entityId: r.lead })],
    ["POST", () => "/api/agents/deals/generate-offer", (r) => ({ propertyId: r.property, offerPrice: 5000 })],
    // Correspondence.
    ["GET", (r) => `/api/inbox/${r.message}`],
    ["POST", (r) => `/api/inbox/${r.message}/read`],
    ["POST", (r) => `/api/inbox/${r.message}/unread`],
    ["POST", (r) => `/api/inbox/${r.message}/star`],
    ["POST", (r) => `/api/inbox/${r.message}/archive`],
    ["GET", (r) => `/api/conversations/${r.conversation}/messages`],
    ["PATCH", (r) => `/api/conversations/${r.conversation}`, () => ({ status: "active" })],
    ["GET", (r) => `/api/notes/${r.note}/borrower-messages/unread-count`],
    ["GET", (r) => `/api/notes/${r.note}/borrower-messages`],
    ["POST", (r) => `/api/notes/${r.note}/borrower-messages/reply`, () => ({ content: "Thanks" })],
    ["GET", (r) => `/api/seller-communications/${r.sellerMessage}`],
    // Offers.
    ["GET", (r) => `/api/offers/${r.offer}`],
    ["PATCH", (r) => `/api/offers/${r.offer}`, () => ({ status: "draft" })],
    ["PUT", (r) => `/api/offer-letters/${r.letter}`, () => ({ expirationDays: 20 })],
    ["POST", (r) => `/api/offer-letters/${r.letter}/send`],
    // Due diligence, buyers and money.
    ["GET", (r) => `/api/due-diligence/${r.property}/owner`],
    ["GET", (r) => `/api/due-diligence/${r.property}/dd-report`],
    ["POST", (r) => `/api/due-diligence/request/${r.property}`],
    ["GET", (r) => `/api/due-diligence/dossier/${r.dossier}`],
    ["GET", (r) => `/api/due-diligence/dossier/${r.dossier}/summary`],
    ["GET", (r) => `/api/due-diligence/dossier/${r.dossier}/recommendation`],
    ["POST", (r) => `/api/due-diligence/${r.queued}/run`],
    ["GET", (r) => `/api/ai/due-diligence/${r.dossier}`],
    ["POST", () => "/api/ai/due-diligence/request", (r) => ({ propertyId: r.property })],
    ["GET", (r) => `/api/buyer-qualification/${r.qualification}/report`],
    ["GET", (r) => `/api/buyer-qualification/${r.qualification}`],
    ["GET", (r) => `/api/buyer-qualification/${r.qualification}/probability?propertyId=${own.property}`],
    ["PATCH", (r) => `/api/buyer-qualification/${r.qualification}/status`, () => ({ status: "qualified" })],
    ["POST", (r) => `/api/buyer-qualification/${r.qualification}/financial`],
    ["POST", (r) => `/api/buyer-qualification/${r.qualification}/financing`],
    ["POST", (r) => `/api/buyer-qualification/${r.qualification}/background`],
    ["POST", (r) => `/api/buyer-qualification/${r.qualification}/assess`],
    ["POST", () => "/api/buyer-qualification/start", (r) => ({ buyerProfileId: r.buyer })],
    ["GET", (r) => `/api/ai/buyer-qualification/${r.qualification}`],
    ["POST", () => "/api/ai/buyer-qualification/qualify", (r) => ({ buyerProfileId: r.buyer })],
    ["POST", () => "/api/ai/buyer-matching/match", (r) => ({ propertyId: r.property })],
    ["POST", () => "/api/ai/portfolio/monitor", (r) => ({ propertyId: r.property })],
    ["GET", (r) => `/api/portfolio-sentinel/property/${r.property}`],
    ["GET", (r) => `/api/finance/ltv/${r.note}`],
    ["GET", (r) => `/api/notes/${r.note}/schedule/pdf`],
    ["POST", (r) => `/api/notes/${r.note}/dunning`, () => ({ action: "record_contact" })],
    ["POST", (r) => `/api/notes/${r.note}/send-reminder`, () => ({ type: "due" })],
    // 2026-12-24: what hangs off a deal, property, note or buyer and was still open.
    ["GET", (r) => `/api/notes/${r.note}/reminders`],
    ["GET", (r) => `/api/notes/${r.note}/dunning`],
    ["POST", (r) => `/api/inbox/${r.message}/unarchive`],
    ["GET", (r) => `/api/deals/${r.deal}/track`],
    ["GET", (r) => `/api/deals/${r.deal}/assignments`],
    ["POST", (r) => `/api/deals/${r.deal}/assignments`, () => ({ endBuyerName: "Someone", assignmentFeeCents: 100 })],
    ["PATCH", (r) => `/api/deals/${own.deal}/assignments/${r.assignment}`, () => ({ notes: "x" })],
    ["POST", (r) => `/api/deals/${r.deal}/fraud-check/wire-change`],
    ["GET", (r) => `/api/buyer-prequalifications/${r.prequalification}`],
    ["PATCH", (r) => `/api/buyer-prequalifications/${r.prequalification}`, () => ({ intendedUse: "farming" })],
    ["GET", (r) => `/api/buyer-reservations/${r.reservation}`],
    ["PATCH", (r) => `/api/buyer-reservations/${r.reservation}`, () => ({ status: "pending" })],
    ["GET", (r) => `/api/tasks/${r.task}`],
    ["PUT", (r) => `/api/tasks/${r.task}`, () => ({ priority: "high" })],
    ["POST", (r) => `/api/tasks/${r.task}/complete`],
    ["PUT", (r) => `/api/tasks/${r.task}/complete`],
    ["GET", (r) => `/api/document-intelligence/documents/${r.analysis}/text`],
    ["GET", (r) => `/api/document-intelligence/documents/${r.analysis}/key-terms`],
    ["GET", (r) => `/api/document-intelligence/documents/${r.analysis}/risks`],
    ["GET", (r) => `/api/document-intelligence/documents/${r.analysis}/summary`],
    ["POST", (r) => `/api/document-intelligence/documents/${r.analysis}/process`],
    ["POST", (r) => `/api/document-intelligence/documents/${r.analysis}/compare`, () => ({ compareDocumentId: own.analysis })],
    ["POST", () => `/api/document-intelligence/documents/${own.analysis}/compare`, (r) => ({ compareDocumentId: r.analysis })],
    // 2026-12-26: a loan's reminders, a lot, a deal read for its pattern.
    ["GET", (r) => `/api/payment-reminders?noteId=${r.note}`],
    ["PUT", (r) => `/api/payment-reminders/${r.reminder}`, () => ({ channel: "email" })],
    ["PATCH", (r) => `/api/lots/${r.property}`, () => ({ zoning: "AG" })],
    ["POST", () => "/api/ai/patterns/analyze", (r) => ({ dealId: r.deal })],
    // Something new of their own, tied in the request to someone else's record.
    ["POST", () => "/api/tasks", (r) => ({ title: "Call", entityType: "deal", entityId: r.deal })],
    ["POST", () => "/api/tasks", (r) => ({ title: "Call", entityType: "lead", entityId: r.lead })],
    ["POST", () => `/api/deals/${own.deal}/assignments`, (r) => ({ endBuyerProfileId: r.buyer, assignmentFeeCents: 100 })],
    ["POST", () => "/api/offers", (r) => ({ propertyId: r.property, cashOffer: "5000" })],
    ["POST", () => "/api/offer-letters", (r) => ({ propertyId: r.property, offerAmount: "5000" })],
    ["POST", () => "/api/offer-letters", (r) => ({ leadId: own.lead, propertyId: r.property, offerAmount: "5000" })],
    ["POST", () => "/api/flip-analyzer/offer", (r) => ({ propertyId: r.property, offerCents: 100, reviewDueAt: null })],
    ["POST", () => "/api/document-packages", (r) => ({ name: "Set", dealId: r.deal })],
    ["POST", () => "/api/document-packages", (r) => ({ name: "Set", propertyId: r.property })],
    ["POST", () => "/api/document-packages", (r) => ({ name: "Set", documents: [{ templateId: template, documentId: r.document, order: 1, status: "pending" }] })],
    ["POST", () => `/api/document-packages/${own.package}/documents`, (r) => ({ documentId: r.document })],
    ["POST", () => "/api/buyer-prequalifications", (r) => ({ leadId: own.lead, propertyId: r.property })],
    ["POST", () => "/api/buyer-reservations", (r) => ({ propertyId: r.property, buyerName: "Someone" })],
    ["POST", () => "/api/buyer-reservations", (r) => ({ propertyId: own.property, buyerId: r.lead, buyerName: "Someone" })],
    ["POST", () => "/api/buyer-reservations", (r) => ({ propertyId: own.property, buyerId: String(r.lead), buyerName: "Someone" })],
    ["POST", () => "/api/document-intelligence/upload", (r) => ({ name: "Deed", propertyId: r.property })],
    ["POST", () => "/api/document-intelligence/upload", (r) => ({ name: "Deed", dealId: String(r.deal) })],
    ["POST", () => "/api/ai/documents/analyze", (r) => ({ propertyId: r.property, documentType: "deed" })],
    ["POST", () => "/api/agents/research/due-diligence", (r) => ({ propertyId: r.property })],
    ["POST", () => "/api/agents/execute", (r) => ({ agentType: "communications", action: "compose_email", parameters: { leadId: r.lead } })],
    ["POST", () => "/api/agents/execute", (r) => ({ agentType: "deals", action: "generate_offer", parameters: { propertyId: String(r.property) } })],
    ["POST", () => "/api/agents/execute", (r) => ({ agentType: "deals", action: "execute_skill", parameters: { skillId: "none", params: { buyerId: r.lead } } })],
    ["POST", () => "/api/agents/skills/none/execute", (r) => ({ params: { noteId: r.note } })],
    ["POST", () => "/api/agents/skills/none/execute", (r) => ({ params: { options: { deals: [{ deal_id: r.deal }] } } })],
  ];

  it("a record that hangs off another member's lead answers a VA like one that does not exist, and answers everyone else", async () => {
    const wrong: string[] = [];
    let named = 0;
    for (const [verb, url, body] of BY_RECORD) {
      const what = `${verb} ${url(theirs)}`;
      const ask = (user: string, r: Linked) => call(user, verb, url(r), body?.(r));
      const [hidden, missing] = [await ask(va, theirs), await ask(va, nowhere)];
      if (hidden.status !== 404 || hidden.body.message !== missing.body.message || missing.status !== 404) {
        wrong.push(`${what}: hidden ${hidden.status} ${hidden.body.message}, missing ${missing.status} ${missing.body.message}`);
      }
      // Not limited: an owner and a plain member get the same answer, and it is not that one.
      const [asOwner, asTeammate] = [await ask(owner, theirs), await ask(teammate, theirs)];
      const asVa = await ask(va, own);
      const outcomes = [asOwner.status, asTeammate.status, asVa.status];
      if (outcomes.includes(404) && asOwner.body.message === missing.body.message) wrong.push(`${what}: the owner gets ${asOwner.status} ${asOwner.body.message}`);
      if (asVa.status === 404 && asVa.body.message === missing.body.message) wrong.push(`${what}: their own gets ${asVa.status}`);
      if (outcomes.includes(429)) wrong.push(`${what}: rate limited, so it proves nothing`);
      if (holdsSecret(asOwner)) named++;
    }
    expect(wrong).toEqual([]);
    expect(named, "the owner's answers name the lead").toBeGreaterThanOrEqual(20);
  }, 240_000);

  it("what a loan or a campaign keeps about each lead is a VA's own only, and what is added up beside it too", async () => {
    const year = new Date().getFullYear();
    const reports: Array<[string, (b: any) => unknown[], ((b: any) => number)?]> = [
      ["/api/payment-reminders", (b) => b],
      ["/api/compliance/usury-audit", (b) => b.results, (b) => b.compliant + b.warnings + b.violations + b.indeterminate],
      [`/api/bookkeeping/annual-report?year=${year - 1}`, (b) => b.notes, (b) => b.totalInterestIncome / 70],
      [`/api/bookkeeping/annual-interest-report?year=${year - 1}`, (b) => b.notes, (b) => b.totalInterestIncome / 70],
      ["/api/property-tax/portfolio", (b) => b.notes, (b) => b.totalAnnualTaxExposure / 120],
      ["/api/enrollments/active", (b) => b],
      [`/api/campaigns/${campaign}/delivery-events`, (b) => b.rows],
      [`/api/campaigns/${campaign}/analytics`, (b) => b.responses],
    ];
    for (const [url, rows, added] of reports) {
      for (const [user, n] of [[owner, 2], [teammate, 2], [va, 1]] as const) {
        const r = await get(user, url);
        expect.soft(r.status, `${url} ${r.text}`).toBe(200);
        expect.soft(rows(r.body), `${url} as ${user}`).toHaveLength(n);
        if (added) expect.soft(added(r.body), `${url} total as ${user}`).toBe(n);
        expect.soft(holdsMine(r), `${url} as ${user}: the VA's own is there`).toBe(true);
        expect.soft(holdsSecret(r), `${url} as ${user}`).toBe(user !== va);
      }
    }
    // The campaign's own figures are the campaign's, whoever reads them.
    expect((await get(va, `/api/campaigns/${campaign}/analytics`)).body.metrics.responded).toBe(2);
  });

  it("a VA may not put someone else's lead on a lot as its buyer", async () => {
    const organizationId = orgIds[0];
    const lot = (await insert(schema.properties, { organizationId, apn: `${tag}-lot`, county: "Cochise", state: "AZ", sizeAcres: "1" })).id;
    const buyerOf = async () => (await db.select({ buyerId: schema.properties.buyerId }).from(schema.properties).where(eq(schema.properties.id, lot)))[0].buyerId;
    const [hidden, missing] = [await call(va, "PATCH", `/api/lots/${lot}`, { buyerId: theirs.lead }), await call(va, "PATCH", `/api/lots/${lot}`, { buyerId: none })];
    expect([hidden.status, hidden.body.message]).toEqual([404, missing.body.message]);
    expect(missing.status).toBe(404);
    expect(await buyerOf()).toBeNull();
    expect((await call(va, "PATCH", `/api/lots/${lot}`, { buyerId: own.lead })).status).toBe(200);
    expect(await buyerOf()).toBe(own.lead);
    expect((await call(teammate, "PATCH", `/api/lots/${lot}`, { buyerId: theirs.lead })).status).toBe(200);
    expect(await buyerOf()).toBe(theirs.lead);
    await db.delete(schema.properties).where(eq(schema.properties.id, lot));
  });

  it("a page of due reminders is filled with a VA's own, however many of a colleague's come first", async () => {
    const organizationId = orgIds[0];
    const earlier = new Date(Date.now() - 200 * 86_400_000);
    const made = await db.insert(schema.paymentReminders)
      .values(Array.from({ length: 120 }, () => ({ organizationId, noteId: theirs.note, borrowerId: theirs.lead, type: "due", scheduledFor: earlier })) as never)
      .returning({ id: schema.paymentReminders.id });
    try {
      const seen = (await get(va, "/api/payment-reminders")).body as Array<{ id: number }>;
      expect(seen.map((r) => r.id)).toEqual([own.reminder]);
      expect((await get(owner, "/api/payment-reminders")).body).toHaveLength(100);
    } finally {
      await db.delete(schema.paymentReminders).where(inArray(schema.paymentReminders.id, made.map((r) => r.id)));
    }
  });

  it("lists hold a VA's own records and nobody else's, and everyone else's list is whole", async () => {
    const LISTS: Array<[string, string]> = [
      ["GET", "/api/documents"],
      ["GET", "/api/generated-documents"],
      ["GET", "/api/documents/overview"],
      ["GET", "/api/document-packages"],
      ["GET", "/api/signatures"],
      ["GET", "/api/inbox"],
      ["GET", "/api/inbox/unified"],
      ["GET", "/api/offer-letters"],
      ["GET", "/api/seller-communications"],
      ["GET", "/api/org/activity-log"],
      ["GET", `/api/mailing-orders/${mailing}/pieces`],
      ["GET", "/api/buyer-qualification/org/qualified"],
      ["GET", "/api/buyer-qualification/org/high-risk"],
      ["GET", "/api/audit-log"],
      ["GET", "/api/tasks"],
      ["GET", "/api/tasks/dashboard-summary"],
      ["GET", "/api/today"],
      ["GET", "/api/buyer-prequalifications"],
      ["GET", "/api/buyer-reservations"],
      ["GET", `/api/outreach/mail/shipment/${shipment}/pieces`],
      ["GET", `/api/outreach/mail/results/${shipment}/export.csv`],
    ];
    // The tasks above were finished by the calls before this; Today and the summary show open ones.
    for (const [set, name] of [[theirs, SECRET], [own, MINE]] as const) {
      await insert(schema.tasks, { organizationId: orgIds[0], title: `Call ${name}`, createdBy: owner, entityType: "deal", entityId: set.deal, dueDate: new Date(Date.now() - 5 * 86_400_000) });
    }
    const wrong: string[] = [];
    for (const [verb, url] of LISTS) {
      const [asOwner, asTeammate, asVa] = [await call(owner, verb, url), await call(teammate, verb, url), await call(va, verb, url)];
      const got = [asOwner, asTeammate, asVa].map((r) => `${r.status} ${holdsSecret(r)} ${holdsMine(r)}`).join(", ");
      if (got !== "200 true true, 200 true true, 200 false true") wrong.push(`${url}: ${got}`);
    }
    expect.soft(wrong).toEqual([]);
    // An offer in the list carries ids and amounts, not names.
    const ofOffers = async (u: string) => [...new Set(((await get(u, "/api/offers")).body as Array<{ propertyId: number }>).map((o) => o.propertyId))].sort();
    expect.soft([await ofOffers(owner), await ofOffers(teammate), await ofOffers(va)]).toEqual([[theirs.property, own.property].sort(), [theirs.property, own.property].sort(), [own.property]]);
    const inBatch = async (u: string) => (await get(u, `/api/offer-batches/${batch}/offers`)).body.map((o: { propertyId: number }) => o.propertyId);
    const batchCount = async (u: string) => (await get(u, `/api/offer-batches/${batch}`)).body.offersCount;
    expect.soft([(await inBatch(owner)).length, (await inBatch(teammate)).length, await inBatch(va)]).toEqual([2, 2, [own.property]]);
    expect.soft([await batchCount(owner), await batchCount(teammate), await batchCount(va)]).toEqual([2, 2, 1]);
    const ofConversations = async (u: string) => ((await get(u, "/api/conversations")).body as Array<{ leadId: number }>).map((c) => c.leadId).sort();
    expect.soft(await ofConversations(owner)).toEqual([theirs.lead, own.lead].sort());
    expect.soft(await ofConversations(teammate)).toEqual([theirs.lead, own.lead].sort());
    expect.soft(await ofConversations(va)).toEqual([own.lead]);
    expect.soft((await get(va, "/api/inbox/unified")).body.smsConversations.map((c: { leadId: number }) => c.leadId)).toEqual([own.lead]);
  });

  it("a timeline, a dossier list and a document's versions are empty on a record that is not theirs, as on one that does not exist", async () => {
    const EMPTY: Array<(r: Linked) => string> = [
      (r) => `/api/properties/${r.property}/timeline`,
      (r) => `/api/deals/${r.deal}/timeline`,
      (r) => `/api/due-diligence/property/${r.property}`,
      (r) => `/api/generated-documents/${r.document}/versions`,
      (r) => `/api/deals/${r.deal}/packages`,
      (r) => `/api/properties/${r.property}/packages`,
      (r) => `/api/tasks/entity/deal/${r.deal}`,
      (r) => `/api/buyer-reservations/by-property/${r.property}`,
      (r) => `/api/document-intelligence/properties/${r.property}/documents`,
      (r) => `/api/document-intelligence/deals/${r.deal}/documents`,
      (r) => `/api/ai/documents/${r.property}`,
    ];
    const wrong: string[] = [];
    for (const url of EMPTY) {
      const [hidden, missing] = [await get(va, url(theirs)), await get(va, url(nowhere))];
      if (hidden.status !== 200 || JSON.stringify(hidden.body) !== JSON.stringify(missing.body)) wrong.push(`${url(theirs)}: not as a missing one`);
      if (!holdsMine(await get(va, url(own)))) wrong.push(`${url(own)}: their own is not there`);
      if (!holdsSecret(await get(owner, url(theirs))) || !holdsSecret(await get(teammate, url(theirs)))) wrong.push(`${url(theirs)}: not whole for the others`);
    }
    expect.soft(wrong).toEqual([]);
  });

  it("restoring a version of someone else's document answers a VA like a version that does not exist", async () => {
    const restore = (u: string, id: number) => post(u, `/api/documents/versions/${id}/restore`, {});
    const both = inArray(schema.generatedDocuments.id, [own.document, theirs.document]);
    // 2026-12-31: a document out for signature can't go back to earlier wording, whoever
    // asks. The requests above send both, so they are drafts again for the rest of this.
    await db.update(schema.generatedDocuments).set({ status: "pending_signature" }).where(both);
    const sent = await restore(owner, own.version);
    expect.soft([sent.status, sent.body.message]).toEqual([400, expect.stringContaining("Only a draft can go back")]);
    await db.update(schema.generatedDocuments).set({ status: "draft" }).where(both);
    const [hidden, missing] = [await restore(va, theirs.version), await restore(va, nowhere.version)];
    expect.soft([hidden.status, hidden.body.message]).toEqual([missing.status, missing.body.message]);
    expect.soft([(await restore(va, own.version)).status, (await restore(owner, theirs.version)).status, (await restore(teammate, theirs.version)).status]).toEqual([200, 200, 200]);
  });

  it("the inbox counts what it lists: a VA is not told how much mail other members' leads sent", async () => {
    const unread = async (u: string) => (await get(u, "/api/inbox/unread-count")).body.count;
    const total = async (u: string) => (await get(u, "/api/inbox/unified")).body.emailTotal;
    await db.update(schema.inboxMessages).set({ isRead: false, isArchived: false }).where(inArray(schema.inboxMessages.organizationId, orgIds));
    // Five messages. Theirs: the two from their own lead's address. Until 2026-12-28 they also
    // had the one from an address on no lead (founder decision: owners and admins sort those).
    expect.soft({
      unread: [await unread(owner), await unread(teammate), await unread(va)],
      total: [await total(owner), await total(teammate), await total(va)],
    }).toEqual({ unread: [5, 5, 2], total: [5, 5, 2] });
    expect.soft(textOf(await get(va, "/api/inbox"))).not.toContain("nobody@elsewhere.test");
    expect.soft(textOf(await get(owner, "/api/inbox"))).toContain("nobody@elsewhere.test");
    // Pax answers from the same rule.
    const { readInboxRepliesForPax } = await import("../../server/services/paxAccountReads");
    const [{ id: vaMember }] = await db.select({ id: schema.teamMembers.id }).from(schema.teamMembers).where(eq(schema.teamMembers.userId, va));
    const toldByPax = async (leadScope?: { assignedTo: number }) => (await readInboxRepliesForPax(orgIds[0], { days: 90, limit: 50, leadScope })).emailReplies.map((m) => m.from);
    expect.soft((await toldByPax()).some((from) => from.includes("nobody@elsewhere.test"))).toBe(true);
    expect.soft(await toldByPax({ assignedTo: vaMember })).toHaveLength(2);
    // And it can neither be opened nor answered by its id.
    const draft = (u: string) => post(u, "/api/ai/draft-reply", { messageId: unlinked });
    expect.soft([(await get(va, `/api/inbox/${unlinked}`)).status, (await draft(va)).status]).toEqual([404, 404]);
    for (const u of [owner, teammate]) expect.soft([(await get(u, `/api/inbox/${unlinked}`)).status, (await draft(u)).status === 404]).toEqual([200, false]);
  });

  it("a contract that names another member's lead as the end buyer is not there for a VA", async () => {
    const [organizationId] = orgIds;
    const deal = (await insert(schema.deals, { organizationId, propertyId: own.property, type: "acquisition", status: "negotiating", offerAmount: "5000" })).id;
    await insert(schema.contractAssignments, { organizationId, dealId: deal, endBuyerProfileId: theirs.buyer, endBuyerName: `${SECRET} Owner`, assignmentFeeCents: 100, status: "draft" });
    const context = (u: string) => get(u, `/api/documents/resolve-context?dealId=${deal}`);
    expect.soft([holdsSecret(await context(owner)), holdsSecret(await context(teammate)), holdsSecret(await context(va))]).toEqual([true, true, false]);
    expect.soft(holdsMine(await context(va)), "their own seller is still filled in").toBe(true);
    const preview = (u: string) => get(u, `/api/deals/${deal}/contract-preview?kind=assignment_of_contract`);
    expect.soft((await preview(va)).status).toBe(404);
    expect.soft((await preview(owner)).status).not.toBe(404);
    expect.soft((await preview(teammate)).status).not.toBe(404);
  });

  it("a VA may not text or email another member's lead by typing the address", async () => {
    const text = (u: string, to: string, more: Record<string, unknown> = {}) => post(u, "/api/sms/send", { to, message: "Hello", ...more });
    const email = (u: string, to: unknown) => post(u, "/api/send-email", { to, subject: "Hello", text: "Hello" });
    // From their own lead's thread, to an address they type.
    const reply = (u: string, to: string) => post(u, `/api/leads/${own.lead}/emails/reply`, { to, subject: "Hello", body: "Hello" });
    const [organizationId] = orgIds;
    await insert(schema.leads, { organizationId, status: "new", type: "seller", firstName: "Apos", lastName: "Trophe", email: `O'${tag}@elsewhere.test`, assignedTo: null });
    const missing = await get(va, "/api/leads/2000000000");
    const refused = [
      await text(va, `+1 (520) 555-0188`),
      await text(va, "5205550189", { noteId: theirs.note, purpose: "servicing" }),
      await email(va, `${SECRET}@ELSEWHERE.test`),
      await reply(va, `${SECRET}@Elsewhere.test`),
      await reply(va, `o'${tag}@elsewhere.test`),
      await email(va, ["friend@elsewhere.test", `Someone <${SECRET.toLowerCase()}@elsewhere.test>`]),
    ];
    expect.soft(refused.map((r) => `${r.status} ${r.body.message}`)).toEqual(refused.map(() => `404 ${missing.body.message}`));
    for (const r of [
      await text(va, "5205550189"),
      await text(owner, SECRET_PHONE),
      await text(teammate, SECRET_PHONE),
      await email(va, `${MINE.toLowerCase()}@elsewhere.test`),
      await reply(va, `${MINE.toLowerCase()}@elsewhere.test`),
      await reply(owner, `${SECRET.toLowerCase()}@elsewhere.test`),
      await reply(teammate, `${SECRET.toLowerCase()}@elsewhere.test`),
      await email(owner, `${SECRET.toLowerCase()}@elsewhere.test`),
      await email(teammate, `${SECRET.toLowerCase()}@elsewhere.test`),
    ]) {
      expect.soft(r.status, r.text).not.toBe(404);
    }
  });

  it("figures over the account's notes and properties cover the VA's own", async () => {
    const report = async (u: string) => (await get(u, "/api/finance/ltv-report")).body.snapshots.map((s: { noteId: number }) => s.noteId).sort();
    expect.soft(await report(owner)).toEqual([theirs.note, own.note].sort());
    expect.soft(await report(teammate)).toEqual([theirs.note, own.note].sort());
    expect.soft(await report(va)).toEqual([own.note]);
    await db.update(schema.properties).set({ status: "owned" }).where(inArray(schema.properties.organizationId, orgIds));
    for (const url of ["/api/ai/portfolio/scan", "/api/portfolio-sentinel/monitor"]) {
      const scan = async (u: string) => (await post(u, url, {})).body.results.map((r: { propertyId: number }) => r.propertyId).sort();
      expect.soft(await scan(owner), url).toEqual([theirs.property, own.property].sort());
      expect.soft(await scan(teammate), url).toEqual([theirs.property, own.property].sort());
      expect.soft(await scan(va), url).toEqual([own.property]);
    }
    const matched = async (u: string) => (await post(u, "/api/ai/buyer-matching/match", { propertyId: own.property })).body.map((m: { buyerProfileId: number }) => m.buyerProfileId).sort();
    expect.soft(await matched(owner)).toEqual([theirs.buyer, own.buyer].sort());
    expect.soft(await matched(va)).toEqual([own.buyer]);
  });

  it("the lookup record and the live-alert figures cover everyone, so a VA is refused and nobody else is", async () => {
    for (const url of ["/api/skip-tracing/defense-file", "/api/skip-tracing/defense-file?format=csv", "/api/realtime/stats"]) {
      expect.soft([(await get(owner, url)).status, (await get(teammate, url)).status, (await get(va, url)).status], url).toEqual([200, 200, 403]);
    }
  });

  it("a VA cannot mark read an alert about another member's lead", async () => {
    const [organizationId] = orgIds;
    const { realtimeAlertsService } = await import("../../server/services/realtimeAlerts");
    for (const leadId of [theirs.lead, own.lead]) {
      await realtimeAlertsService.pushAlert({ type: "system", title: "Reply", message: "m", priority: "high", organizationId, metadata: { leadId } });
    }
    const all = realtimeAlertsService.getAlerts(organizationId, 100);
    const about = (leadId: number) => all.find((a) => a.metadata?.leadId === leadId)!;
    const isRead = (leadId: number) => realtimeAlertsService.getAlerts(organizationId, 100).find((a) => a.id === about(leadId).id)!.read;
    const mark = (u: string) => post(u, "/api/realtime/alerts/mark-read", { alertIds: [about(theirs.lead).id, about(own.lead).id] });
    expect.soft((await mark(va)).status).toBe(200);
    expect.soft([isRead(theirs.lead), isRead(own.lead)]).toEqual([false, true]);
    expect.soft((await mark(teammate)).status).toBe(200);
    expect.soft(isRead(theirs.lead)).toBe(true);
  });

  it("deleting a record that hangs off another member's lead answers a VA with not found and deletes nothing", async () => {
    for (const url of [(r: Linked) => `/api/offers/${r.offer}`, (r: Linked) => `/api/offer-letters/${r.letter}`, (r: Linked) => `/api/document-packages/${r.package}`,
      (r: Linked) => `/api/tasks/${r.task}`, (r: Linked) => `/api/buyer-prequalifications/${r.prequalification}`, (r: Linked) => `/api/buyer-reservations/${r.reservation}`]) {
      const [hidden, missing] = [await call(va, "DELETE", url(theirs)), await call(va, "DELETE", url(nowhere))];
      expect.soft([hidden.status, hidden.body.message], url(theirs)).toEqual([404, missing.body.message]);
      expect.soft((await call(va, "DELETE", url(own))).status, url(own)).toBeLessThan(300);
      expect.soft((await call(teammate, "DELETE", url(theirs))).status, url(theirs)).toBeLessThan(300);
    }
  });

  it("a record of a VA's own may not be moved onto someone else's record", async () => {
    const [organizationId] = orgIds;
    const document = (r: Linked) => ({ documents: [{ templateId: template, documentId: r.document, order: 1, status: "pending" }] });
    // [verb, path, what to insert, the link the request names]. A fresh one each time: the owner's own move goes through.
    const MOVES: Array<[string, (id: number) => string, any, Record<string, unknown>, (r: Linked) => Record<string, unknown>]> = [
      ["PATCH", (id) => `/api/offers/${id}`, schema.offers, { propertyId: own.property }, (r) => ({ propertyId: r.property })],
      ["PUT", (id) => `/api/offer-letters/${id}`, schema.offerLetters, { leadId: own.lead, propertyId: own.property, offerAmount: "1" }, (r) => ({ propertyId: r.property })],
      ["PUT", (id) => `/api/document-packages/${id}`, schema.documentPackages, { name: "Set" }, (r) => ({ dealId: r.deal })],
      ["PUT", (id) => `/api/document-packages/${id}`, schema.documentPackages, { name: "Set" }, (r) => ({ propertyId: r.property })],
      ["PUT", (id) => `/api/document-packages/${id}`, schema.documentPackages, { name: "Set" }, document],
      ["PATCH", (id) => `/api/buyer-prequalifications/${id}`, schema.buyerPrequalifications, { leadId: own.lead }, (r) => ({ propertyId: r.property })],
      ["PATCH", (id) => `/api/buyer-reservations/${id}`, schema.buyerReservations, { propertyId: own.property, buyerName: "x" }, (r) => ({ propertyId: r.property })],
      ["PATCH", (id) => `/api/buyer-reservations/${id}`, schema.buyerReservations, { propertyId: own.property, buyerName: "x" }, (r) => ({ buyerId: r.lead })],
      ["PATCH", (id) => `/api/deals/${own.deal}/assignments/${id}`, schema.contractAssignments, { dealId: own.deal }, (r) => ({ endBuyerProfileId: r.buyer })],
      ["PATCH", (id) => `/api/deals/${own.deal}/assignments/${id}`, schema.contractAssignments, { dealId: own.deal }, (r) => ({ status: "cancelled", generatedDocumentId: r.document })],
      ["PUT", (id) => `/api/tasks/${id}`, schema.tasks, { title: "x", createdBy: va }, (r) => ({ entityType: "deal", entityId: r.deal })],
      ["PUT", (id) => `/api/tasks/${id}`, schema.tasks, { title: "x", createdBy: va, entityType: "lead", entityId: own.lead }, (r) => ({ entityId: r.lead })],
    ];
    const wrong: string[] = [];
    for (const [verb, url, table, row, link] of MOVES) {
      const fresh = async () => (await insert(table, { organizationId, ...row })).id;
      const id = await fresh();
      const stored = async () => JSON.stringify(await db.select().from(table).where(eq(table.id, id)));
      const before = await stored();
      const [hidden, missing] = [await call(va, verb, url(id), link(theirs)), await call(va, verb, url(id), link(nowhere))];
      const what = `${verb} ${url(id)} ${JSON.stringify(link(theirs))}`;
      if (hidden.status !== 404 || missing.status !== 404 || hidden.body.message !== missing.body.message) wrong.push(`${what}: hidden ${hidden.status}, missing ${missing.status}`);
      if ((await stored()) !== before) wrong.push(`${what}: something was written`);
      for (const [who, r] of [[va, own], [owner, theirs], [teammate, theirs]] as const) {
        const a = await call(who, verb, url(await fresh()), link(r));
        if (a.status >= 300) wrong.push(`${what}: ${who.slice(tag.length + 1)} gets ${a.status} ${a.text}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("a VA sees and finishes a task they were given, and not one about someone else's lead", async () => {
    const [organizationId] = orgIds;
    const [{ id: vaMember }] = await db.select({ id: schema.teamMembers.id }).from(schema.teamMembers).where(eq(schema.teamMembers.userId, va));
    const task = async (more: Record<string, unknown>) =>
      (await insert(schema.tasks, { organizationId, title: "t", createdBy: owner, entityType: "property", entityId: theirs.property, ...more })).id;
    const [hidden, given, unlinkedTask] = [await task({}), await task({ assignedTo: vaMember }), await task({ entityType: "none", entityId: null })];
    const listed = async (u: string) => ((await get(u, "/api/tasks")).body as Array<{ id: number }>).map((t) => t.id).filter((id) => [hidden, given, unlinkedTask].includes(id)).sort();
    expect.soft([await listed(owner), await listed(teammate), await listed(va)]).toEqual([[hidden, given, unlinkedTask].sort(), [hidden, given, unlinkedTask].sort(), [given, unlinkedTask].sort()]);
    // Bulk completion and repeats touch what this person may see, and nothing else.
    const status = async (id: number) => (await db.select({ status: schema.tasks.status }).from(schema.tasks).where(eq(schema.tasks.id, id)))[0].status;
    const complete = async (u: string) => (await post(u, "/api/bulk/tasks/complete", { ids: [hidden, given] })).status;
    expect.soft([await complete(va), await status(hidden), await status(given)]).toEqual([200, "pending", "completed"]);
    expect.soft([await complete(teammate), await status(hidden)]).toEqual([200, "completed"]);
    await db.update(schema.tasks).set({ isRecurring: true, recurrenceRule: "daily", nextOccurrence: new Date(Date.now() - 1000) }).where(inArray(schema.tasks.id, [hidden, given]));
    const repeated = async (u: string) => (await post(u, "/api/tasks/process-recurring", {})).body.created.map((t: { parentTaskId: number }) => t.parentTaskId);
    expect.soft([await repeated(va), await repeated(owner)]).toEqual([[given], [hidden]]);
  });

  it("counts beside mail, email and the activity log cover a VA's own", async () => {
    const three = async (read: (u: string) => Promise<unknown>) => [await read(owner), await read(teammate), await read(va)];
    expect.soft(await three(async (u) => (await get(u, `/api/outreach/mail/shipment/${shipment}/pieces`)).body.total)).toEqual([2, 2, 1]);
    expect.soft(await three(async (u) => (await get(u, "/api/emails/unread-count")).body.count)).toEqual([2, 2, 1]);
    const search = async (u: string) => (await post(u, "/api/document-intelligence/search", { query: "Contract with" })).body.results.map((d: { id: number }) => d.id).sort();
    expect.soft(await three(search)).toEqual([[theirs.analysis, own.analysis].sort(), [theirs.analysis, own.analysis].sort(), [own.analysis]]);
    const log = async (u: string, q = "limit=1") => (await get(u, `/api/audit-log?${q}`)).body;
    const [all, seen] = [await log(owner), await log(va)];
    expect.soft([typeof all.count, all.logs.length, seen.count, seen.logs.length, seen.hasMore]).toEqual(["number", 1, null, 1, true]);
    expect.soft((await log(va, "limit=100&offset=100")).hasMore).toBe(false);
  });

  it("a skill that runs on a whole list of leads is refused to a VA, with the reason", async () => {
    const run = (u: string) => post(u, "/api/agents/skills/none/execute", { agentType: "deals", params: { batchId: batch } });
    const nested = (u: string) => post(u, "/api/agents/execute", { agentType: "operations", action: "execute_skill", parameters: { skillId: "none", params: { listId: 1 } } });
    for (const ask of [run, nested]) expect.soft([(await ask(owner)).status, (await ask(teammate)).status, (await ask(va)).status]).toEqual([200, 200, 403]);
  });

  it("the weekly digest goes to members, not to someone whose membership was switched off", async () => {
    const [organizationId] = orgIds;
    const gone = `${tag}-gone`;
    await insert(schema.teamMembers, { organizationId, userId: gone, role: "member", isActive: false, email: `${gone}@elsewhere.test` });
    await db.update(schema.teamMembers).set({ email: `${teammate}@elsewhere.test` }).where(eq(schema.teamMembers.userId, teammate));
    for (const userId of [teammate, gone]) await insert(schema.digestSubscriptions, { organizationId, userId, frequency: "weekly", emailEnabled: true });
    const { digestService } = await import("../../server/services/digest");
    const { emailService } = await import("../../server/services/emailService");
    const due = (await digestService.getSubscriptionsNeedingDigest("weekly")).filter((s) => s.organizationId === organizationId);
    expect.soft(due.map((s) => s.userId).sort()).toEqual([gone, teammate].sort());
    const only = vi.spyOn(digestService, "getSubscriptionsNeedingDigest").mockResolvedValue(due);
    const send = vi.spyOn(emailService, "sendEmail").mockResolvedValue({ success: true, messageId: "m" });
    try {
      expect.soft(await digestService.processWeeklyDigests()).toEqual({ sent: 1, failed: 0, skipped: 1 });
      expect.soft(send.mock.calls.map(([m]) => m.to)).toEqual([`${teammate}@elsewhere.test`]);
    } finally {
      only.mockRestore();
      send.mockRestore();
    }
  });
});
