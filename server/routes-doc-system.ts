import type { Express } from "express";
import { appOrigin } from "./utils/appOrigin";
import { SIGNER_CONSENT_TEXT } from "@shared/esign/signerConsent";
import { storage } from "./storage";
import { checkOperatorStatusChange } from "./services/documents/operatorStatusChange";
import { db, withTransaction } from "./db";
import { z } from "zod";
import { isAuthenticated } from "./auth";
import { getOrCreateOrg } from "./middleware/getOrCreateOrg";
import { usageMeteringService, creditService } from "./services/credits";
import { contractAssignments, deals, generatedDocuments, properties, leads, organizations, teamMembers } from "@shared/schema";
import { eq, and, desc, inArray, sql } from "drizzle-orm";
import { format as formatDate } from "date-fns";
import { logger } from "./utils/logger";
import { Errors, sendErrorWithFields } from "./utils/errors";
import {
  checkDisclosure,
  buildDisclosureMissingPayload,
  DisclosureRegistryUnverifiedError,
  unverifiedDisclosureMessage,
} from "./services/disclosureRegistry";
import { idempotencyMiddleware } from "./middleware/idempotency";
import { loadSigningProgress, ownSignatureRefusal, statusPatchFor, type RosterSigner } from "./services/esign/signingProgress";
import { mirrorAssignmentsForDocument } from "./services/wholesale/assignmentSigningMirror";
import { withdrawFromSigning } from "./services/esign/withdrawFromSigning";
import {
  allHashesMatchNow,
  assessDocumentIntegrity,
  hashDocumentContent,
  hashMatchesNow,
  integrityStatement,
  signatureIntegrity,
} from "./services/esign/contentIntegrity";
import {
  parseSignerRequest,
  SignerRequestError,
  type ParsedSigner,
} from "./services/esign/signerRequest";
import { clock } from "./utils/clock";
import { routeParam } from "./utils/routeParams";
import { recordComplianceAck, type ComplianceAckContext } from "./services/wholesale/offerCompliance";
import { SELLER_FOLLOW_UP_DRAFT_TYPE } from "./services/wholesale/sellerFollowUps";
import { blanksRefusal, fieldsIn, fillTemplate, missingFieldsMessage, type MissingField } from "./services/documents/fillTemplate";
import { centsFromDecimal, formatCents } from "@shared/finance/cents";
import { DISCLAIMER_DOCUMENT_TEMPLATE } from "./services/legalDisclaimers";
import { getOrganization, type AuthenticatedRequest } from "./types/request";
import { leadViewerForRequest } from "./utils/assignedLeadScope";
import type { LeadViewer } from "./services/noticeLeadScope";
import { linkedVisibleTo, mayOpenDocument, mayOpenRecord } from "./services/recordsForViewer";

/**
 * Answer a malformed signer list with a named 400. Lives at module scope, away
 * from the signing-link minting, so the only branch over client-supplied data
 * sits in a function that has nothing sensitive to guard. Anything that is not
 * a SignerRequestError is genuinely unexpected and is rethrown to the route's
 * own catch, which answers 500 and logs.
 */
function refuseSignerRequest(res: Parameters<typeof Errors.badRequest>[0], err: unknown) {
  if (err instanceof SignerRequestError) {
    return Errors.badRequest(res, err.refusal.message, err.refusal);
  }
  throw err;
}

/** One signer's link, in the one shape every route that hands links out returns. */
function signingLink(base: string, docId: number, signer: RosterSigner, token: string) {
  return {
    signerId: signer.id,
    name: signer.name,
    email: signer.email ?? "",
    role: signer.role ?? "signer",
    url: `${base}/sign/${docId}?s=${encodeURIComponent(signer.id)}&t=${token}`,
  };
}

/**
 * THE canonical "is this an assignment-of-contract document?" predicate for
 * the wholesaler state-rule gate (W-1).
 *
 * The gate used to fire only on `template.type === "assignment_of_contract"`
 * — while the seeded SYSTEM template is type "assignment"
 * (server/storage/documentsRepo.ts), the schema comment names a third
 * spelling ("assignment_contract"), and an org template can be any type. So
 * an IL / OK assignment generated with no block at all. A predicate keyed on
 * one spelling is defeated by the next spelling; this one reads the type for
 * any "assign" token AND the body for the instrument itself (an Assignor, or
 * an "assignment of … contract" heading), so renaming the type does not
 * reopen the bypass.
 */
export function isAssignmentTemplate(template: { type?: string | null; name?: string | null; content?: string | null }): boolean {
  if (isNamedAnAssignment(template)) return true;
  const content = template.content ?? "";
  return /\bassignor\b/i.test(content) || /assignment\s+of\s+(?:the\s+)?(?:real\s+estate\s+|purchase\s+)?(?:contract|agreement)/i.test(content);
}

function isNamedAnAssignment(template: { type?: string | null; name?: string | null }): boolean {
  if (/assign/.test((template.type ?? "").toLowerCase())) return true;
  const name = (template.name ?? "").toLowerCase();
  return /\bassignment\b/.test(name) && /contract|agreement/.test(name);
}

/**
 * Whether the document passes a purchase contract on, so the original seller and
 * price belong on it. Narrower than the gate above on purpose: an ordinary sale
 * contract with an "assignment of this agreement" clause must not name either.
 */
function passesOnThePurchase(template: { type?: string | null; name?: string | null; content?: string | null }): boolean {
  return isNamedAnAssignment(template) || fieldsIn(template.content ?? "").some((f) => f.toLowerCase() in ASSIGNMENT_PARTY_HINTS);
}

/**
 * A system template is RangeMeridian-authored text, so the document it yields carries
 * RangeMeridian's standing document legend — the same one the PDF generators and the
 * contract-chain renderer print. An organization's own template is its own
 * text and is left as written. Both template writers (single and package)
 * call this before they write.
 */
function withAcreosDocumentLegend(
  template: { isSystemTemplate?: boolean | null },
  content: string,
): string {
  if (!template.isSystemTemplate || content.includes(DISCLAIMER_DOCUMENT_TEMPLATE)) return content;
  return `${content.trimEnd()}\n\n<hr/><p><em>${DISCLAIMER_DOCUMENT_TEMPLATE}</em></p>`;
}

/**
 * The two parties an assignment cannot be drafted without. The Assignor is the
 * original BUYER, the org's legal entity name and never its display name; the
 * Assignee is the assignment record's end buyer (same rule as the canonical
 * assembler, server/services/contracts/contractAssembly.ts). They are needed
 * whatever the template's own list says about them.
 */
const ASSIGNMENT_PARTY_HINTS = {
  assignor_name: { label: "Assignor's legal entity name", fixAt: "Settings → Organization → legal entity name" },
  assignee_name: { label: "End buyer (assignee) name", fixAt: "Deal → Assignment → End buyer" },
} as const;

type WhatIsKnown = { values: Record<string, string>; hints: Record<string, { label?: string; fixAt: string }> };

/** A template as its document, or the fields it still needs. Both writers (single and package) use this. */
function documentFrom(
  template: { content: string; variables?: unknown; isSystemTemplate?: boolean | null },
  known: WhatIsKnown,
  typed: unknown,
): { ok: true; content: string; variables: Record<string, string> } | { ok: false; missing: MissingField[] } {
  // What the person typed wins; a box left empty is not an answer.
  const answers = new Map(Object.entries(known.values));
  for (const [name, value] of Object.entries(typed && typeof typed === "object" ? typed : {})) {
    if ((typeof value === "string" || typeof value === "number") && String(value).trim() !== "") answers.set(name, String(value));
  }
  const variables = Object.fromEntries(answers);
  const declared = (Array.isArray(template.variables) ? template.variables : []).map((v) =>
    v?.name in ASSIGNMENT_PARTY_HINTS ? { ...v, required: true } : v,
  );
  const filled = fillTemplate({ content: template.content, variables: declared }, variables, { ...known.hints, ...ASSIGNMENT_PARTY_HINTS });
  if (!filled.ok) return filled;
  return { ok: true, content: withAcreosDocumentLegend(template, filled.content), variables };
}

type AssignmentGateOutcome =
  | { ok: true }
  | { ok: false; status: 409 | 503; body: { error: string; message: string; statusCode: number } & Record<string, unknown> };

/** What a template may call the state its property is in. */
const PROPERTY_STATE_FIELDS = new Set(["state", "property_state", "property.state"]);

/**
 * Every state an assignment is about: the one on the property's record and any
 * that was typed. A typed one is checked as well as the record's, never instead
 * of it. Nothing to go on is one unnamed state, which the rules warn about.
 */
function statesOf(known: WhatIsKnown, typed: unknown): (string | undefined)[] {
  const named = Object.entries(typed && typeof typed === "object" ? typed : {}).filter(([name]) => PROPERTY_STATE_FIELDS.has(name.trim().toLowerCase()));
  const states = [known.values.state, ...named.map(([, value]) => value)].map((v) => String(v ?? "").trim().toUpperCase()).filter(Boolean);
  return states.length > 0 ? [...new Set(states)] : [undefined];
}

/**
 * Run the wholesaler state-rule check for an assignment template, over every
 * state it is about: one that blocks blocks it, whatever the others say. An
 * acknowledged warn is RECORDED (audit_log) before generation proceeds, and
 * refused when it cannot be recorded (wholesale package, Leg 3).
 */
async function assignmentComplianceGate(
  states: readonly (string | undefined)[],
  ackComplianceWarning: boolean,
  ack: Omit<ComplianceAckContext, "state">,
): Promise<AssignmentGateOutcome> {
  const { checkAssignmentCompliance } = await import("./routes-wholesaler-rules");
  const checked: { state: string | undefined; result: Awaited<ReturnType<typeof checkAssignmentCompliance>> }[] = [];
  for (const state of states) checked.push({ state, result: await checkAssignmentCompliance(state) });
  const blocked = checked.find((c) => c.result.blocked)?.result;
  if (blocked) {
    return {
      ok: false,
      status: 409,
      body: {
        error: "wholesaler_compliance_blocked",
        message: blocked.summary,
        recommendation: blocked.recommendation,
        citation: blocked.citation,
        attorneyReviewed: blocked.attorneyReviewed,
        statusCode: 409,
      },
    };
  }
  const warned = checked.filter((c) => c.result.warn);
  if (warned.length > 0 && !ackComplianceWarning) {
    const { result } = warned[0];
    return {
      ok: false,
      status: 409,
      body: {
        error: "wholesaler_compliance_warn",
        message: warned.map((w) => w.result.summary).join(" "),
        recommendation: result.recommendation,
        citation: result.citation,
        attorneyReviewed: result.attorneyReviewed,
        actionRequired: "set ackComplianceWarning=true in the request to acknowledge and proceed",
        statusCode: 409,
      },
    };
  }
  for (const { state, result } of warned) {
    try {
      await recordComplianceAck({ ...ack, state }, result);
    } catch (err) {
      // The cause is a storage failure: logged here, never echoed to the client.
      logger.error("[doc-system] compliance acknowledgement not recorded", err instanceof Error ? err : undefined);
      return {
        ok: false,
        status: 503,
        body: { error: "compliance_ack_not_recorded", message: "The compliance acknowledgement could not be recorded, so nothing was generated. Try again.", statusCode: 503 },
      };
    }
  }
  return { ok: true };
}

/**
 * Document statuses where the content is considered legally frozen.
 * Any mutation of `content` (or other content-bearing fields) on a document
 * in one of these states would invalidate the SHA-256 hash captured on the
 * associated signature row, breaking evidentiary value. See R2.
 */
const IMMUTABLE_DOCUMENT_STATUSES = new Set([
  "signed",
  "partially_signed",
  "final",
]);

/**
 * Fields whose mutation changes the canonical content of a generated
 * document. When the document is in an immutable status these fields
 * must be rejected.
 */
const CONTENT_BEARING_FIELDS = ["content", "variables", "signers"] as const;

/** This organization's document, unless what it is linked to is, to this person, not there. */
async function documentFor(req: AuthenticatedRequest, id: number) {
  const orgId = getOrganization(req).id;
  const document = await storage.getGeneratedDocument(orgId, id);
  return document && (await mayOpenRecord(orgId, await leadViewerForRequest(req), document)) ? document : undefined;
}

/** The same for a package of documents. */
async function packageFor(req: AuthenticatedRequest, id: number) {
  const orgId = getOrganization(req).id;
  const pkg = await storage.getDocumentPackage(orgId, id);
  return pkg && (await mayOpenRecord(orgId, await leadViewerForRequest(req), pkg)) ? pkg : undefined;
}

/** Whether this person may put these together: the deal, the property and every document named. Nothing is read for someone who sees every lead. */
async function mayPutInPackage(req: AuthenticatedRequest, named: { dealId?: unknown; propertyId?: unknown; documents?: unknown }): Promise<boolean> {
  const viewer = await leadViewerForRequest(req);
  if (!viewer.scope) return true;
  const orgId = getOrganization(req).id;
  if (!(await mayOpenRecord(orgId, viewer, { dealId: named.dealId, propertyId: named.propertyId }))) return false;
  for (const { documentId } of [named.documents ?? []].flat() as Array<{ documentId?: number }>) {
    if (documentId && !(await mayOpenDocument(orgId, viewer, documentId))) return false;
  }
  return true;
}

/** Versions with the name of the teammate who saved each, never the id they sign in with. */
async function withSavers<T extends { createdBy: string | null }>(orgId: number, versions: T[]): Promise<T[]> {
  const ids = [...new Set(versions.map((v) => v.createdBy).filter((id): id is string => !!id))];
  if (ids.length === 0) return versions;
  const people = await db
    .select({ userId: teamMembers.userId, name: teamMembers.displayName, email: teamMembers.email })
    .from(teamMembers)
    .where(and(eq(teamMembers.organizationId, orgId), inArray(teamMembers.userId, ids)));
  const names = new Map(people.map((p) => [p.userId, p.name || p.email]));
  return versions.map((v) => ({ ...v, createdBy: names.get(v.createdBy ?? "") ?? null }));
}

/** For what is kept beside a document. Never true, and nothing is read, for someone who sees every lead. */
const isHiddenDocument = async (req: AuthenticatedRequest, id: number): Promise<boolean> =>
  !!(await leadViewerForRequest(req)).scope && !(await documentFor(req, id));

/** Of these signatures, the ones on a document this person may see. */
async function signaturesFor<T extends { documentId: number | null }>(req: AuthenticatedRequest, signatures: T[]): Promise<T[]> {
  const shown: T[] = [];
  for (const s of signatures) if (s.documentId === null || !(await isHiddenDocument(req, s.documentId))) shown.push(s);
  return shown;
}

/** An amount as it is printed on a document: `$8,500`, or `$8,500.50` when there are cents. */
const printedAmount = (amount: string | number): string => formatCents(centsFromDecimal(amount)).replace(/\.00$/, "");

/** A person's details under one role: `seller_name`, `seller_email`, ... */
function partyFields(role: string, lead: typeof leads.$inferSelect): Record<string, string> {
  return {
    [`${role}_name`]: [lead.firstName, lead.lastName].filter(Boolean).join(" "),
    [`${role}_first_name`]: lead.firstName ?? "",
    [`${role}_last_name`]: lead.lastName ?? "",
    [`${role}_email`]: lead.email ?? "",
    [`${role}_phone`]: lead.phone ?? "",
    [`${role}_address`]: [lead.address, lead.city, lead.state, lead.zip].filter(Boolean).join(", "),
  };
}

/** A property already in the customer's hands: whether a paper about it buys or sells is not ours to guess. */
const HELD_PROPERTY_STATUSES = new Set(["owned", "listed", "sold"]);

/**
 * What the deal, the property and the company say, under the {{variable_name}}
 * names templates use.
 *
 * Which side of the trade the customer is on decides who is named and which
 * price is printed. On a SALE the customer's company is the seller and the price
 * is the deal's; the property's own purchase price and seller are what the
 * customer paid and whom they bought from, and neither belongs on a buyer's
 * paper. An assignment is the exception: it is about the purchase contract, so
 * it names that seller and that price whichever deal it is made from.
 */
async function resolveContextVariables(
  orgId: number,
  dealId: number | null | undefined,
  propertyId: number | null | undefined,
  viewer: LeadViewer,
  forAssignment: boolean,
): Promise<WhatIsKnown> {
  const ctx: Record<string, string> = {};
  const hints: WhatIsKnown["hints"] = {};

  // The company, as a party: its LEGAL entity name. The display name is not a
  // legal party name (contractAssembly.ts uses the same field); unset stays
  // unset, so the refusal can say where to fill it in.
  const [org] = await db
    .select({ name: organizations.name, legalEntityName: organizations.legalEntityName, settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  const legalName = org?.legalEntityName?.trim() ?? "";
  const company = {
    name: org?.name ?? "",
    email: org?.settings?.companyEmail ?? "",
    phone: org?.settings?.companyPhone ?? "",
    address: org?.settings?.companyAddress ?? "",
  };
  for (const [k, v] of Object.entries(company)) ctx[`company_${k}`] = v;
  if (legalName) ctx['assignor_name'] = legalName;
  /** The company under a role on the paper. */
  const companyAs = (role: "seller" | "buyer") => {
    ctx[`${role}_name`] = legalName;
    ctx[`${role}_email`] = company.email;
    ctx[`${role}_phone`] = company.phone;
    ctx[`${role}_address`] = company.address;
    hints[`${role}_name`] = { label: `${role === "seller" ? "Seller" : "Buyer"}'s legal name (your company)`, fixAt: "Settings → Organization → legal entity name" };
  };

  // Resolve property context
  let propId = propertyId;
  let deal: any = null;

  if (dealId) {
    const [d] = await db.select().from(deals).where(and(eq(deals.id, dealId), eq(deals.organizationId, orgId))).limit(1);
    if (d) {
      deal = d;
      if (!propId) propId = d.propertyId ?? undefined;
    }
  }

  const [prop] = propId
    ? await db.select().from(properties).where(and(eq(properties.id, propId), eq(properties.organizationId, orgId))).limit(1)
    : [];
  const side: "buying" | "selling" | "unsaid" =
    forAssignment ? "buying"
    : deal ? (deal.type === "disposition" ? "selling" : "buying")
    : prop && HELD_PROPERTY_STATUSES.has(prop.status) ? "unsaid"
    : "buying";

  if (prop) {
    ctx['property_address'] = [prop.address, prop.city, prop.state, prop.zip].filter(Boolean).join(', ') || '';
    ctx['property_county'] = prop.county ?? '';
    ctx['property_state'] = prop.state ?? '';
    ctx['property_city'] = prop.city ?? '';
    ctx['property_zip'] = prop.zip ?? '';
    ctx['property_acres'] = prop.sizeAcres != null ? String(prop.sizeAcres) : '';
    ctx['acreage'] = ctx['property_acres'];
    ctx['county'] = prop.county ?? '';
    ctx['state'] = prop.state ?? '';
    ctx['acres'] = ctx['property_acres'];
    ctx['apn'] = prop.apn ?? '';
    ctx['parcel_number'] = prop.apn ?? '';
    ctx['legal_description'] = prop.legalDescription ?? '';
    ctx['zoning'] = prop.zoning ?? '';
    hints['legal_description'] = { label: "Legal description", fixAt: `Property #${prop.id} → Legal description` };
    if (side === "buying") hints['seller_name'] = { label: "Seller's full legal name", fixAt: `Property #${prop.id} → Seller contact` };

    if (prop.purchasePrice && side === "buying") ctx['purchase_price'] = printedAmount(prop.purchasePrice);
    if (prop.listPrice) ctx['list_price'] = printedAmount(prop.listPrice);
    if (prop.marketValue) ctx['market_value'] = printedAmount(prop.marketValue);
    if (prop.assessedValue) ctx['assessed_value'] = printedAmount(prop.assessedValue);

    // TENANT SCOPE (2026-09-04): keyed on prop.sellerId ALONE. The id is
    // a foreign key on a property row, and PUT /api/properties/:id spreads
    // req.body into the update, so a customer could point their OWN
    // property's sellerId at ANOTHER organization's lead and then render a
    // document — lifting that lead's name, email and phone into the
    // output. Two steps, both available to any signed-in customer. The
    // org predicate makes the second step return nothing.
    if (prop.sellerId && side === "buying") {
      const [seller] = await db
        .select()
        .from(leads)
        .where(and(eq(leads.id, prop.sellerId), eq(leads.organizationId, prop.organizationId)))
        .limit(1);
      if (seller) Object.assign(ctx, partyFields("seller", seller), partyFields("contact", seller));
    }
    // The person the property is being sold to. On a purchase the buyer is the company.
    if (prop.buyerId && (forAssignment || side !== "buying")) {
      // Same shape, same fix as the seller read above.
      const [buyer] = await db
        .select()
        .from(leads)
        .where(and(eq(leads.id, prop.buyerId), eq(leads.organizationId, prop.organizationId)))
        .limit(1);
      if (buyer) {
        Object.assign(ctx, partyFields("buyer", buyer));
        if (side === "selling") Object.assign(ctx, partyFields("contact", buyer));
      }
    }
  }

  // Deal-level fields
  if (deal) {
    if (side === "selling") companyAs("seller");
    else if (!forAssignment) companyAs("buyer");

    if (deal.offerAmount) ctx['offer_amount'] = printedAmount(deal.offerAmount);
    if (deal.acceptedAmount) ctx['accepted_amount'] = printedAmount(deal.acceptedAmount);
    // The deal's own price, before anything kept on the property. An assignment
    // made from a sale deal is still about what the purchase contract says.
    const dealPrice = ctx['accepted_amount'] || ctx['offer_amount'];
    if (dealPrice && !(forAssignment && deal.type === "disposition")) ctx['purchase_price'] = dealPrice;
    if (!(forAssignment && deal.type === "disposition")) {
      hints['purchase_price'] = { label: side === "selling" ? "Sale price" : "Purchase price", fixAt: `Deal #${deal.id} → Accepted amount` };
    } else if (prop) {
      hints['purchase_price'] = { label: "Original purchase price", fixAt: `Property #${prop.id} → Purchase price` };
    }
    if (deal.closingDate) ctx['closing_date'] = formatDate(new Date(deal.closingDate), 'MMMM d, yyyy');
    hints['closing_date'] = { label: "Closing date", fixAt: `Deal #${deal.id} → Closing date` };
    ctx['deal_type'] = deal.type ?? '';
    ctx['deal_status'] = deal.status ?? '';
    // deals has no name column; this is what the deal is.
    ctx['deal_name'] = `${deal.type ?? "Deal"} #${deal.id}`;
    const what = prop?.address || (prop?.apn ? `parcel ${prop.apn}` : "");
    ctx['deal_title'] = what ? `${deal.type === "disposition" ? "Sale" : "Purchase"} of ${what}` : ctx['deal_name'];

    if (forAssignment) {
      hints['assignment_fee'] = { label: "Assignment fee", fixAt: "Deal → Assignment → Fee" };
      hints['original_contract_date'] = { label: "Original contract date", fixAt: "Deal → Assignment → Original contract date" };
    }

    // W6.1 — Assignment Contract auto-fill. The system template's
    // assignment_fee / original_contract_date merge vars were never
    // resolved from context (operators re-typed them). The latest live
    // assignment record on the deal is the source of truth; buyer_name
    // falls back to the assignment's end buyer when the property carries
    // no buyerId.
    try {
      const { contractAssignments } = await import("@shared/schema");
      const [assignment] = await db
        .select()
        .from(contractAssignments)
        .where(and(
          eq(contractAssignments.organizationId, orgId),
          eq(contractAssignments.dealId, deal.id),
          sql`${contractAssignments.status} != 'cancelled'`,
        ))
        .orderBy(desc(contractAssignments.createdAt))
        .limit(1);
      // An end buyer who is someone else's lead is left out, so the assignment is refused for want of its assignee.
      if (assignment && (await mayOpenRecord(orgId, viewer, { dealId: deal.id, assignmentId: assignment.id }))) {
        ctx['assignment_fee'] = printedAmount(assignment.assignmentFeeCents / 100);
        if (assignment.originalContractDate) {
          ctx['original_contract_date'] = formatDate(new Date(assignment.originalContractDate), 'MMMM d, yyyy');
        }
        const endBuyer = assignment.endBuyerName?.trim();
        if (endBuyer) ctx['assignee_name'] = endBuyer;
        if (!ctx['buyer_name'] && endBuyer && (forAssignment || side === "selling")) {
          ctx['buyer_name'] = endBuyer;
        }
      }
    } catch { /* assignment table missing on fresh installs — vars stay manual */ }
  }

  // Standard date fields
  ctx['today'] = formatDate(clock.now(), 'MMMM d, yyyy');
  ctx['today_short'] = formatDate(clock.now(), 'MM/dd/yyyy');

  return { values: ctx, hints };
}

export function registerDocSystemRoutes(app: Express): void {
  const api = app;

  // DOCUMENT TEMPLATES (Phase 4.3-4.5)
  // ============================================

  // GET /api/documents/overview — the Documents page's single-round-trip
  // aggregate (mirrors /api/today's gather-once pattern). Returns the three
  // page-owned lists together; deals/properties dropdown data intentionally
  // stays on the shared /api/deals + /api/properties caches.
  api.get("/api/documents/overview", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      await storage.seedSystemTemplates();
      const [templates, documents, packages] = await Promise.all([
        storage.getDocumentTemplates(org.id),
        storage.getGeneratedDocuments(org.id, {}),
        storage.getDocumentPackages(org.id, {}),
      ]);
      const viewer = await leadViewerForRequest(req);
      res.json({
        templates,
        documents: await linkedVisibleTo(org.id, viewer, documents),
        packages: await linkedVisibleTo(org.id, viewer, packages),
        generatedAt: clock.now().toISOString(),
      });
    } catch (error) {
      logger.error("Documents overview error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/document-templates - List all templates (system + org-specific)
  api.get("/api/document-templates", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      
      // Seed system templates if none exist
      await storage.seedSystemTemplates();
      
      const templates = await storage.getDocumentTemplates(org.id);
      res.json(templates);
    } catch (error) {
      logger.error("Get document templates error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/document-templates/:id - Get template by ID
  api.get("/api/document-templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));

      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid template ID");
      }

      const template = await storage.getDocumentTemplate(org.id, id);
      // 2026-06-10 (T0-2 sweep): org check was on PUT/PATCH/DELETE but missed
      // on GET — cross-tenant read of another org's contract templates.
      // System templates stay shared (same gate as the preview route).
      if (!template || (!template.isSystemTemplate && template.organizationId !== org.id)) {
        return Errors.notFound(res, "Template");
      }

      res.json(template);
    } catch (error) {
      logger.error("Get document template error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/document-templates - Create new custom template
  api.post("/api/document-templates", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const { name, type, category, content, variables } = req.body;
      
      if (!name || !type || !content) {
        return Errors.badRequest(res, "Name, type, and content are required");
      }
      
      const template = await storage.createDocumentTemplate({
        organizationId: org.id,
        name,
        type,
        category: category || "closing",
        content,
        variables: variables || [],
        isSystemTemplate: false,
        isActive: true,
      });
      
      res.status(201).json(template);
    } catch (error) {
      logger.error("Create document template error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // PUT /api/document-templates/:id - Update template
  api.put("/api/document-templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid template ID");
      }

      const existing = await storage.getDocumentTemplate(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Template");
      }

      // Only allow editing org-specific templates, not system templates
      if (existing.isSystemTemplate) {
        return Errors.forbidden(res, "Cannot edit system templates");
      }

      // Verify template belongs to this org
      if (existing.organizationId !== org.id) {
        return Errors.forbidden(res, "Not authorized to edit this template");
      }

      const { name, type, category, content, variables, isActive } = req.body;

      const updated = await storage.updateDocumentTemplate(org.id, id, {
        ...(name && { name }),
        ...(type && { type }),
        ...(category && { category }),
        ...(content && { content }),
        ...(variables && { variables }),
        ...(isActive !== undefined && { isActive }),
      }, req.user?.id);

      res.json(updated);
    } catch (error) {
      logger.error("Update document template error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // PATCH /api/document-templates/:id - Update template (alias for PUT)
  api.patch("/api/document-templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));

      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid template ID");
      }

      const existing = await storage.getDocumentTemplate(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Template");
      }

      // Only allow editing org-specific templates, not system templates
      if (existing.isSystemTemplate) {
        return Errors.forbidden(res, "Cannot edit system templates");
      }

      // Verify template belongs to this org
      if (existing.organizationId !== org.id) {
        return Errors.forbidden(res, "Not authorized to edit this template");
      }

      const { name, type, category, content, variables, isActive } = req.body;

      const updated = await storage.updateDocumentTemplate(org.id, id, {
        ...(name && { name }),
        ...(type && { type }),
        ...(category && { category }),
        ...(content && { content }),
        ...(variables && { variables }),
        ...(isActive !== undefined && { isActive }),
      }, req.user?.id);

      res.json(updated);
    } catch (error) {
      logger.error("Update document template error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // DELETE /api/document-templates/:id - Delete template
  api.delete("/api/document-templates/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid template ID");
      }

      const existing = await storage.getDocumentTemplate(org.id, id);
      if (!existing) {
        return Errors.notFound(res, "Template");
      }

      // Cannot delete system templates
      if (existing.isSystemTemplate) {
        return Errors.forbidden(res, "Cannot delete system templates");
      }

      // Verify template belongs to this org
      if (existing.organizationId !== org.id) {
        return Errors.forbidden(res, "Not authorized to delete this template");
      }

      await storage.deleteDocumentTemplate(id, org.id);
      res.json({ success: true });
    } catch (error) {
      logger.error("Delete document template error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/document-templates/:id/preview - Preview template with sample data
  api.post("/api/document-templates/:id/preview", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid template ID");
      }

      const template = await storage.getDocumentTemplate(org.id, id);
      if (!template) {
        return Errors.notFound(res, "Template");
      }

      // Verify access - either system template or belongs to this org
      if (!template.isSystemTemplate && template.organizationId !== org.id) {
        return Errors.forbidden(res, "Not authorized to preview this template");
      }
      
      // Get sample data from request body or use defaults
      const { sampleData } = req.body;
      
      // Default sample data for common placeholders
      const defaultSampleData: Record<string, string> = {
        // Property fields
        "property.address": "123 Oak Lane, Austin, TX 78701",
        "property.apn": "APN-12345-678",
        "property.county": "Travis",
        "property.state": "Texas",
        "property.sizeAcres": "5.5",
        "property.purchasePrice": "$45,000",
        "property.assessedValue": "$52,000",
        "property.legalDescription": "Lot 42, Block 3, Oak Ridge Subdivision",
        // Lead/Contact fields  
        "lead.firstName": "John",
        "lead.lastName": "Smith",
        "lead.fullName": "John Smith",
        "lead.email": "john.smith@example.com",
        "lead.phone": "(555) 123-4567",
        "lead.address": "456 Maple Street, Dallas, TX 75201",
        // Organization fields
        "organization.name": org.name,
        "organization.email": (org.settings as any)?.companyEmail || "contact@company.com",
        "organization.phone": (org.settings as any)?.companyPhone || "(555) 999-0000",
        "organization.address": (org.settings as any)?.companyAddress || "789 Business Ave, Suite 100",
        // Deal fields
        "deal.title": "Oak Lane Property Acquisition",
        "deal.offerAmount": "$40,000",
        "deal.earnestMoney": "$1,000",
        "deal.closingDate": new Date(clock.nowMs() + 30 * 24 * 60 * 60 * 1000).toLocaleDateString(),
        // Date fields
        "date.today": clock.now().toLocaleDateString(),
        "date.current": clock.now().toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric" }),
        // Note/Finance fields
        "note.principal": "$35,000",
        "note.interestRate": "9.9%",
        "note.termMonths": "60",
        "note.monthlyPayment": "$741.52",
        "note.downPayment": "$5,000",
      };
      
      // The Assignor is the org's legal entity name — real, so show it. With
      // none set, the placeholder stays marked [assignor_name] below.
      const legalEntityName = typeof org.legalEntityName === "string" ? org.legalEntityName.trim() : "";
      if (legalEntityName) defaultSampleData["assignor_name"] = legalEntityName;

      // Merge provided sample data with defaults
      const mergedData = { ...defaultSampleData, ...(sampleData || {}) };
      
      // Replace all placeholders in template content
      let previewContent = template.content;
      for (const [key, value] of Object.entries(mergedData)) {
        // Support both {{key}} and {{key.subkey}} formats
        const regex = new RegExp(`\\{\\{${key.replace('.', '\\.')}\\}\\}`, 'g');
        previewContent = previewContent.replace(regex, String(value));
      }
      
      // Also replace any simple placeholders without dots
      if (template.variables && Array.isArray(template.variables)) {
        for (const variable of template.variables) {
          const varName = variable.name;
          if (!varName.includes('.') && !mergedData[varName]) {
            const defaultValue = variable.defaultValue || `[${varName}]`;
            const regex = new RegExp(`\\{\\{${varName}\\}\\}`, 'g');
            previewContent = previewContent.replace(regex, defaultValue);
          }
        }
      }
      
      // Mark any remaining unresolved placeholders
      previewContent = previewContent.replace(/\{\{([^}]+)\}\}/g, '[$1]');
      
      res.json({
        templateId: template.id,
        templateName: template.name,
        previewContent,
        usedData: mergedData,
      });
    } catch (error) {
      logger.error("Preview document template error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // DOCUMENT VERSION HISTORY
  // ============================================

  // GET /api/document-templates/:id/versions - Get version history for a template
  api.get("/api/document-templates/:id/versions", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid template ID");
      }

      res.json(await withSavers(org.id, await storage.getDocumentVersions(org.id, id, "template")));
    } catch (error) {
      logger.error("Get template versions error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/document-templates/:id/versions - Create a version snapshot for a template
  api.post("/api/document-templates/:id/versions", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid template ID");
      }

      const template = await storage.getDocumentTemplate(org.id, id);
      if (!template) {
        return Errors.notFound(res, "Template");
      }

      if (!template.isSystemTemplate && template.organizationId !== org.id) {
        return Errors.forbidden(res, "Not authorized to version this template");
      }
      
      const versions = await storage.getDocumentVersions(org.id, id, "template");
      const nextVersion = versions.length > 0 ? Math.max(...versions.map(v => v.version)) + 1 : 1;
      
      const version = await storage.createDocumentVersion({
        organizationId: org.id,
        documentId: id,
        documentType: "template",
        version: nextVersion,
        content: template.content,
        variables: template.variables,
        changes: req.body.changes || `Version ${nextVersion} created`,
        createdBy: user?.id || user?.id || "system",
      });
      
      res.status(201).json(version);
    } catch (error) {
      logger.error("Create template version error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/generated-documents/:id/versions - Get version history for a generated document
  api.get("/api/generated-documents/:id/versions", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid document ID");
      }

      const versions = (await isHiddenDocument(req, id)) ? [] : await storage.getDocumentVersions(org.id, id, "generated");
      res.json(await withSavers(org.id, versions));
    } catch (error) {
      logger.error("Get document versions error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/generated-documents/:id/versions - Create a version snapshot for a generated document
  api.post("/api/generated-documents/:id/versions", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid document ID");
      }

      const doc = await documentFor(req, id);
      if (!doc) {
        return Errors.notFound(res, "Document");
      }
      
      const versions = await storage.getDocumentVersions(org.id, id, "generated");
      const nextVersion = versions.length > 0 ? Math.max(...versions.map(v => v.version)) + 1 : 1;
      
      const version = await storage.createDocumentVersion({
        organizationId: org.id,
        documentId: id,
        documentType: "generated",
        version: nextVersion,
        content: doc.content || "",
        changes: req.body.changes || `Version ${nextVersion} created`,
        createdBy: user?.id || user?.id || "system",
      });
      
      res.status(201).json(version);
    } catch (error) {
      logger.error("Create document version error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/documents/versions/:versionId - Get a specific version
  api.get("/api/documents/versions/:versionId", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const versionId = parseInt(routeParam(req.params.versionId));
      
      if (isNaN(versionId)) {
        return Errors.badRequest(res, "Invalid version ID");
      }

      const version = await storage.getDocumentVersion(org.id, versionId);
      if (!version || (version.documentType === "generated" && (await isHiddenDocument(req, version.documentId)))) {
        return Errors.notFound(res, "Version");
      }

      if (version.organizationId !== org.id) {
        return Errors.forbidden(res, "Not authorized to view this version");
      }

      res.json(version);
    } catch (error) {
      logger.error("Get version error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/documents/versions/:versionId/restore - Restore to a previous version
  api.post("/api/documents/versions/:versionId/restore", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const versionId = parseInt(routeParam(req.params.versionId));
      
      if (isNaN(versionId)) {
        return Errors.badRequest(res, "Invalid version ID");
      }

      const version = await storage.getDocumentVersion(org.id, versionId);
      if (version?.documentType === "generated" && (await isHiddenDocument(req, version.documentId))) {
        return Errors.badRequest(res, "Version not found");
      }

      const result = await storage.restoreDocumentVersion(org.id, versionId, req.user?.id);

      if (!result.success) {
        return Errors.badRequest(res, result.message);
      }
      
      res.json(result);
    } catch (error) {
      logger.error("Restore version error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // GENERATED DOCUMENTS (Phase 4.3-4.5)
  // ============================================

  // GET /api/documents - List generated documents (alias)
  api.get("/api/documents", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = req.query.dealId ? parseInt(req.query.dealId as string) : undefined;
      const propertyId = req.query.propertyId ? parseInt(req.query.propertyId as string) : undefined;
      const status = req.query.status as string | undefined;
      
      const documents = await linkedVisibleTo(org.id, await leadViewerForRequest(req), await storage.getGeneratedDocuments(org.id, { dealId, propertyId, status }));
      res.json(documents);
    } catch (error) {
      logger.error("Get documents error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/documents/generate was REGISTERED HERE and is DELETED (2026-10-07):
  // it never served a request. registerDocumentRoutes (server/routes-documents.ts,
  // mounted earlier in routes.ts) registers the same method+path first and
  // always answers — `{type, entityType, entityId}` → a text promissory note /
  // warranty deed / offer letter, not persisted. The route-shadowing gate missed
  // it because its brace counter ended this registrar's body at a regex literal
  // ~300 lines up (scripts/lib/function-body.mjs).
  //
  // What the dead handler would have done, for the owner deciding whether a
  // template path should be live on this URL: take `{templateId, dealId,
  // propertyId, name, variables}`, load the template (org-owned or system),
  // merge resolveContextVariables() with caller variables into its {{key}}
  // placeholders, and PERSIST a draft generated_documents row (201). That is
  // what POST /api/generated-documents (below) already does, live — with the
  // compliance-warning acknowledgement gate this copy lacked. Behaviour on
  // /api/documents/generate is unchanged by this deletion.

  // GET /api/documents/resolve-context - Preview resolved template variables for a deal/property
  api.get("/api/documents/resolve-context", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = req.query.dealId ? parseInt(req.query.dealId as string) : null;
      const propertyId = req.query.propertyId ? parseInt(req.query.propertyId as string) : null;
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { dealId: dealId || null, propertyId: propertyId || null }))) return Errors.notFound(res, dealId ? "Deal" : "Property");
      const { values } = await resolveContextVariables(org.id, dealId, propertyId, await leadViewerForRequest(req), false);
      res.json(values);
    } catch (error) {
      logger.error("Resolve context error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/generated-documents - List generated documents
  api.get("/api/generated-documents", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = req.query.dealId ? parseInt(req.query.dealId as string) : undefined;
      const propertyId = req.query.propertyId ? parseInt(req.query.propertyId as string) : undefined;
      const status = req.query.status as string | undefined;
      
      const documents = await linkedVisibleTo(org.id, await leadViewerForRequest(req), await storage.getGeneratedDocuments(org.id, { dealId, propertyId, status }));
      res.json(documents);
    } catch (error) {
      logger.error("Get generated documents error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/generated-documents/:id - Get document by ID
  api.get("/api/generated-documents/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid document ID");
      }

      const document = await documentFor(req, id);
      if (!document) {
        return Errors.notFound(res, "Document");
      }

      res.json(document);
    } catch (error) {
      logger.error("Get generated document error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/generated-documents - Generate document from template
  api.post("/api/generated-documents", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const { templateId, dealId, propertyId, name, variables, ackComplianceWarning } = req.body;

      if (!templateId) {
        return Errors.badRequest(res, "Template ID is required");
      }

      const template = await storage.getDocumentTemplate(org.id, templateId);
      // 2026-06-10 (T0-2 sweep): same body-supplied templateId IDOR as
      // /api/documents/generate — enforce org ownership (system templates shared).
      if (!template || (!template.isSystemTemplate && template.organizationId !== org.id)) {
        return Errors.notFound(res, "Template");
      }

      // Auto-resolve context from deal/property, merge with caller-supplied variables
      if (!(await mayOpenRecord(org.id, await leadViewerForRequest(req), { dealId: dealId || null, propertyId: propertyId || null }))) return Errors.notFound(res, dealId ? "Deal" : "Property");
      const known = await resolveContextVariables(org.id, dealId, propertyId, await leadViewerForRequest(req), passesOnThePurchase(template));
      const made = documentFrom(template, known, variables);

      // ── W-1: Wholesaler state-rule compliance gate ─────────────────────
      // Trey's deal-killer: "If RangeMeridian lets me generate and send an
      // assignment-of-contract document in a regulated state without a
      // warning, the platform is materially complicit." Block when the
      // state requires a license; warn (with ack) when restrictions apply
      // but assignment may still be permissible.
      if (isAssignmentTemplate(template)) {
        const gate = await assignmentComplianceGate(
          statesOf(known, variables),
          !!ackComplianceWarning,
          {
            organizationId: org.id,
            userId: user?.id ? String(user.id) : null,
            surface: "generated_document",
            entityType: "document_template",
            entityId: typeof template.id === "number" ? template.id : null,
          },
        );
        if (!gate.ok) {
          const { error, message, statusCode: _statusCode, ...fields } = gate.body;
          return sendErrorWithFields(res, gate.status, error, message, fields);
        }
      }
      if (!made.ok) return Errors.unprocessable(res, missingFieldsMessage(made.missing), { missing: made.missing });

      const document = await storage.createGeneratedDocument({
        organizationId: org.id,
        templateId,
        dealId: dealId || null,
        propertyId: propertyId || null,
        name: name || `${template.name} - ${clock.now().toLocaleDateString()}`,
        type: template.type,
        content: made.content,
        variables: made.variables,
        status: "draft",
        generatedBy: user?.id,
      });

      res.status(201).json(document);
    } catch (error) {
      logger.error("Create generated document error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // PUT /api/generated-documents/:id - Update document
  api.put("/api/generated-documents/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid document ID");
      }

      const existing = await documentFor(req, id);
      if (!existing) {
        return Errors.notFound(res, "Document");
      }

      const user = req.user;
      const { name, content, status, signers } = req.body;

      // §6.2 / §7.6: a seller follow-up draft is created, never edited. A
      // correction is a new draft that supersedes it by reference.
      if (
        existing.type === SELLER_FOLLOW_UP_DRAFT_TYPE &&
        (content !== undefined || name !== undefined || signers !== undefined)
      ) {
        return Errors.unprocessable(res, "A seller follow-up draft cannot be edited — create a new draft that supersedes it.");
      }

      // R2: signed documents are immutable. Reject any update that
      // touches content-bearing fields once the document has reached
      // a frozen status. Renames + status transitions remain allowed
      // (e.g. archive after signing) but the canonical content cannot
      // change without invalidating the signature hash.
      const existingStatus = existing.status ?? "";
      if (IMMUTABLE_DOCUMENT_STATUSES.has(existingStatus)) {
        const attemptedContentChange =
          content !== undefined || signers !== undefined;
        if (attemptedContentChange) {
          logger.warn("Rejected mutation on immutable document", {
            documentId: id,
            organizationId: org.id,
            existingStatus,
            attemptedFields: CONTENT_BEARING_FIELDS.filter(
              (f) => req.body[f] !== undefined,
            ),
          });
          return Errors.forbidden(res, "Signed documents are immutable");
        }
      }

      // The status an edit may set is the operator's own filing of the
      // document, never the signing flow's progress.
      const statusChange = checkOperatorStatusChange(existing.status, status, IMMUTABLE_DOCUMENT_STATUSES);
      if (!statusChange.ok) {
        return Errors.unprocessable(res, statusChange.message);
      }
      // Filing a document that is out for signature as anything else also ends
      // its links, for good: filing it back would otherwise open them again.
      if (status !== undefined && status !== existingStatus) await withdrawFromSigning(db, org.id, id);

      const updated = await storage.updateGeneratedDocument(
        id,
        {
          ...(name && { name }),
          ...(content && { content }),
          ...(status !== undefined && { status }),
          ...(signers && { signers }),
        },
        org.id,
        user?.id,
      );

      res.json(updated);
    } catch (error) {
      logger.error("Update generated document error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // NATIVE E-SIGNATURE SYSTEM (No external service required)
  // ============================================

  // POST /api/signatures - Create a new signature
  api.post("/api/signatures", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const sessionUser = req.user;
      const { documentId, signerName, signerEmail, signerRole, signatureData, signatureType, consentGiven, consentText } = req.body;

      if (!signerName || !signatureData) {
        return Errors.badRequest(res, "Signer name and signature data are required");
      }

      // The document is resolved under the caller's organization BEFORE any
      // write: a documentId that is not one of this org's documents (another
      // org's, or nonexistent) is refused with 404, and no signature row is
      // written against it.
      // §6.2: a seller follow-up draft is prepared text, not a signable
      // document. Refused before any signature is written.
      if (documentId) {
        const targetDoc = await documentFor(req, documentId);
        if (!targetDoc) {
          return Errors.notFound(res, "Document");
        }
        if (targetDoc.type === SELLER_FOLLOW_UP_DRAFT_TYPE) {
          return Errors.unprocessable(res, "A follow-up draft is not a signable document.");
        }
      }

      // ── An operator may sign for themselves, never for a counterparty ─────
      // This route took `signerName`, `signerEmail` and `signatureData` from
      // the request body behind nothing but `isAuthenticated`, so any member of
      // the org could mint a signature attributed to the party across the
      // table. Worse, it then stored `req.ip` and the request's user-agent on
      // that row as the signer's audit trail — so the evidentiary record did
      // not merely fail to prove the counterparty acted, it actively asserted
      // the operator's device and network were theirs.
      //
      // RangeMeridian should assume only the responsibility it needs. Attesting that a
      // counterparty signed, when the only party present was the operator, is
      // not a responsibility it can discharge. The signer-request flow exists
      // for exactly this: it issues a signing link, the signer opens it, and
      // /api/public/sign/:docId records THEIR ip, THEIR user agent, and an
      // E-SIGN §101(c) consent row captured from them.
      const sessionEmail = sessionUser?.email?.trim().toLowerCase() ?? null;
      const claimedEmail = typeof signerEmail === "string" ? signerEmail.trim().toLowerCase() : null;
      if (!sessionEmail || !claimedEmail || claimedEmail !== sessionEmail) {
        return Errors.forbidden(
          res,
          "This endpoint records only the signature of the signed-in user, and the " +
            "signer email must match their account. To collect a signature from " +
            "anyone else, send them a signing link — the public signing route captures " +
            "the signer's own IP, device and E-SIGN consent, which this route cannot.",
        );
      }

      // R2: capture a SHA-256 hash of the document content at the moment
      // this signature is created. Combined with the immutability guard on
      // PUT /api/generated-documents/:id, this provides tamper-evidence:
      // any subsequent mutation of the content will not match the stored hash.
      // The public signing route records the same hash through the same
      // function (services/esign/contentIntegrity.ts).
      //
      // The document is held until the signature and its new status are saved:
      // a withdrawal at the same moment waits, or is seen here and refuses.
      const saved = await withTransaction(async (tx) => {
        const [held] = documentId
          ? await tx.select().from(generatedDocuments)
              .where(and(eq(generatedDocuments.id, Number(documentId)), eq(generatedDocuments.organizationId, org.id)))
              .limit(1).for("update")
          : [];
        if (documentId && !held) return void Errors.notFound(res, "Document");
        // A signature moves the document on, which would put a withdrawn one back out.
        if (held?.status === "cancelled" || held?.status === "archived") {
          return void Errors.conflict(res, `This document is ${held.status}, so it can't be signed.`);
        }
        // One that somebody had signed keeps its status when it is withdrawn.
        // Its expiry is what says so.
        if (held?.expiresAt && held.expiresAt <= clock.now()) {
          return void Errors.conflict(res, "This document was withdrawn, or its time to sign ran out, so it can't be signed.");
        }
        const roster = (held?.signers || []) as RosterSigner[];
        if (held) {
          // Read from the signatures: a signer can be listed by name with no
          // email, and then the roster has nothing to compare with the account.
          const mine = (await storage.getSignatures(org.id, held.id, tx)).some((x) => x.signerEmail?.trim().toLowerCase() === sessionEmail);
          const before = await loadSigningProgress(org.id, held.id, roster, tx);
          if (mine || before.perSigner.some((p) => p.signed && p.signer.email?.trim().toLowerCase() === sessionEmail)) {
            return void Errors.conflict(res, "You have already signed this document.");
          }
          // The day it was completed is the day the last of them signed.
          if (before.allSigned) return void Errors.conflict(res, "Everyone has already signed this document.");
          const refusal = ownSignatureRefusal(before, {
            email: sessionEmail,
            signerName: String(signerName),
            ownNames: [[sessionUser?.firstName, sessionUser?.lastName].filter(Boolean).join(" "), org.name, org.legalEntityName],
          });
          if (refusal?.code === "someone_else") return void Errors.forbidden(res, refusal.message);
          if (refusal) return void Errors.conflict(res, refusal.message);
        }

        const signature = await storage.createSignature({
          organizationId: org.id,
          documentId: documentId || null,
          signerName,
          signerEmail: signerEmail || null,
          signerRole: signerRole || "signer",
          signatureData,
          signatureType: signatureType || "drawn",
          ipAddress: req.ip || (req.headers['x-forwarded-for'] as string) || null,
          userAgent: req.headers['user-agent'] || null,
          consentGiven: consentGiven !== false,
          consentText: consentText || SIGNER_CONSENT_TEXT,
          documentContentHash: hashDocumentContent(held?.content),
        }, tx);

        // Advance document status from the SIGNATURES, never by rewriting the
        // roster. See services/esign/signingProgress.ts: the roster rewrite this
        // block used to perform tripped `acreos_block_signed_doc_mutation_trigger`
        // for every signer after the first, so no multi-signer document could be
        // completed. `statusPatchFor` carries status fields only.
        if (!held) return { signature, allSigned: false };
        const progress = await loadSigningProgress(org.id, held.id, roster, tx);
        await storage.updateGeneratedDocument(held.id, statusPatchFor(progress), org.id, undefined, undefined, tx);
        return { signature, allSigned: progress.allSigned };
      });
      if (!saved) return; // refused above, with nothing saved

      // A linked contract assignment follows its document to `signed`
      // (wholesale walk 2026-12-03, step 8 — the rail never wrote back).
      if (saved.allSigned) await mirrorAssignmentsForDocument(org.id, Number(documentId), "completed");

      res.json({ success: true, signature: saved.signature });
    } catch (error) {
      logger.error("Create signature error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/signatures - List signatures
  api.get("/api/signatures", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const documentId = req.query.documentId ? parseInt(req.query.documentId as string) : undefined;
      
      const signatures = await signaturesFor(req, await storage.getSignatures(org.id, documentId));
      res.json(signatures);
    } catch (error) {
      logger.error("Get signatures error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/signatures/:id - Get a specific signature
  api.get("/api/signatures/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid signature ID");
      }

      const signature = await storage.getSignature(org.id, id);
      if (!signature || (await signaturesFor(req, [signature])).length === 0) {
        return Errors.notFound(res, "Signature");
      }

      res.json(signature);
    } catch (error) {
      logger.error("Get signature error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/generated-documents/:id/signatures - Get signatures for a document
  api.get("/api/generated-documents/:id/signatures", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const documentId = parseInt(routeParam(req.params.id));
      
      if (isNaN(documentId)) {
        return Errors.badRequest(res, "Invalid document ID");
      }

      const document = await documentFor(req, documentId);
      if (!document) {
        return Errors.notFound(res, "Document");
      }

      const signatures = await storage.getDocumentSignatures(org.id, documentId);
      res.json(signatures);
    } catch (error) {
      logger.error("Get document signatures error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // FW-HARLOWE-1 (push-forward 2026-05-08): ESIGN integrity Phase 2 —
  // completion certificate. Returns the legal artifact: doc identity,
  // captured content-hash, hash re-verification (tamper detection), and
  // every signature row with name + email + IP + UA + timestamp +
  // consent text.
  //
  // Harlowe's lead recommendation: "ESIGN content-hash integrity layer +
  // ASC 606 subscription ledger — non-negotiable for acquirer diligence
  // or Series-A." Sam, Wynne, Indira all converged. Post-sign immutability
  // (route-level) + BEFORE-trigger (DB-level, this same migration) +
  // completion certificate (this route) + content-hash re-verification
  // form the four-part ESIGN evidentiary stack.
  //
  // GET /api/generated-documents/:id/completion-certificate
  api.get("/api/generated-documents/:id/completion-certificate", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const documentId = parseInt(routeParam(req.params.id));
      if (isNaN(documentId)) {
        return Errors.badRequest(res, "Invalid document ID");
      }

      const document = await documentFor(req, documentId);
      if (!document) {
        return Errors.notFound(res, "Document");
      }

      const signatures = await storage.getDocumentSignatures(org.id, documentId);
      // One verdict, shared with the sealed PDF (services/esign/contentIntegrity.ts).
      const integrity = assessDocumentIntegrity(document.content, signatures);
      const currentContentHash = integrity.currentContentHash;

      // Tamper detection: a signature records the doc's hash at sign time. If
      // a recorded hash differs from the current content hash, the document
      // was mutated post-signature (a route-level and DB-trigger guard SHOULD
      // make this impossible — this check is belt-and-suspenders). A signature
      // that recorded no hash cannot be checked: its `integrity` is
      // "not_recorded" and its `hashMatchesNow` is null, never false.
      const tamperEvidence = signatures.map((sig: any) => {
        const sigIntegrity = signatureIntegrity(sig.documentContentHash, currentContentHash);
        return {
          signatureId: sig.id,
          signerName: sig.signerName,
          signerEmail: sig.signerEmail,
          signerRole: sig.signerRole,
          signedAt: sig.createdAt,
          ipAddress: sig.ipAddress,
          userAgent: sig.userAgent,
          consentGiven: sig.consentGiven,
          consentText: sig.consentText,
          capturedContentHash: sig.documentContentHash ?? null,
          currentContentHash,
          integrity: sigIntegrity,
          hashMatchesNow: hashMatchesNow(sigIntegrity),
        };
      });

      return res.json({
        documentId: document.id,
        documentName: document.name,
        documentType: document.type,
        documentStatus: document.status,
        currentContentHash,
        signatureCount: signatures.length,
        integrityStatus: integrity.status,
        integrityStatement: integrityStatement(integrity).text,
        allSignatureHashesMatchCurrentContent: allHashesMatchNow(integrity.status),
        signatures: tamperEvidence,
        certificateGeneratedAt: clock.now().toISOString(),
        certificateAuthority: "RangeMeridian",
      });
    } catch (error) {
      logger.error("Completion certificate error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/generated-documents/:id/sealed-pdf — the sealed signed artifact.
  // Composites the agreement + every signature image + full audit trail +
  // a live content-hash integrity attestation into one portable, court-
  // presentable PDF. The bytes' SHA-256 is returned in X-Document-Sha256 so
  // a downloader can record a fingerprint of the exact artifact served. This
  // is the human-readable face of the evidentiary stack (per-signature hash +
  // DB immutability trigger + completion certificate); it adds no new state.
  api.get("/api/generated-documents/:id/sealed-pdf", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const documentId = parseInt(routeParam(req.params.id));
      if (isNaN(documentId)) {
        return Errors.badRequest(res, "Invalid document ID");
      }

      const document = await documentFor(req, documentId);
      if (!document) {
        return Errors.notFound(res, "Document");
      }

      const { generateSealedDocumentPdf } = await import("./services/esign/sealedDocumentPdf");
      const sealed = await generateSealedDocumentPdf({ organizationId: org.id, documentId });

      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="signed-document-${documentId}.pdf"`);
      res.setHeader("X-Document-Sha256", sealed.sha256);
      res.setHeader("X-Document-Integrity-Verified", String(sealed.allHashesMatch));
      // verified | mismatch | not_recorded | no_signatures — "not verified" is
      // not the same finding as "tampered".
      res.setHeader("X-Document-Integrity-Status", sealed.integrityStatus);
      return res.send(sealed.pdf);
    } catch (error) {
      logger.error("Sealed PDF error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/generated-documents/:id/signing-links - the links of a document
  // already out for signature, for whoever still has to sign.
  //
  // A link is not stored anywhere: it is computed from the document, the signer
  // and the signing key, so these are the same links request-signature returned,
  // with the same expiry. Nothing is written or sent. It is a POST so the
  // read-only gate refuses a viewer, exactly as it does for request-signature:
  // a link lets its holder sign.
  api.post("/api/generated-documents/:id/signing-links", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid document ID");
      }
      const document = await documentFor(req, id);
      if (!document) {
        return Errors.notFound(res, "Document");
      }
      if (document.esignProvider !== "native" || !["pending_signature", "partially_signed"].includes(document.status)) {
        return Errors.conflict(res, "This document is not out for signature, so it has no signing links.");
      }
      if (document.expiresAt && document.expiresAt.getTime() <= clock.nowMs()) {
        return Errors.gone(res, "The signing links for this document have expired.");
      }
      const progress = await loadSigningProgress(org.id, id, (document.signers || []) as RosterSigner[]);
      const { makeSigningToken } = await import("./services/signingTokens");
      const base = appOrigin(req, org.id);
      logger.info("Signing links shown again", { documentId: id, organizationId: org.id, userId: req.user?.id });
      res.json({ signingLinks: progress.outstanding.map((s) => signingLink(base, id, s, makeSigningToken(id, s.id))) });
    } catch (error) {
      logger.error("Show signing links error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/generated-documents/:id/withdraw - stop the links of a document
  // out for signature. A POST, so the read-only gate refuses a viewer, as it
  // does for request-signature. Nobody is contacted.
  api.post("/api/generated-documents/:id/withdraw", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid document ID");
      }
      const document = await documentFor(req, id);
      if (!document) {
        return Errors.notFound(res, "Document");
      }
      // An assignment and its document move together: only cancelling the
      // assignment takes its fee off the books as well.
      const [assignment] = await db
        .select({ id: contractAssignments.id })
        .from(contractAssignments)
        .where(and(
          eq(contractAssignments.organizationId, org.id),
          eq(contractAssignments.generatedDocumentId, id),
          inArray(contractAssignments.status, ["draft", "doc_generated", "sent_for_signature"]),
        ))
        .limit(1);
      if (assignment) {
        return Errors.conflict(res, "This contract belongs to an assignment. Cancel the assignment on its deal, and the signing links stop too.");
      }
      const outcome = await withdrawFromSigning(db, org.id, id);
      if (outcome === "signed") {
        return Errors.conflict(res, "Everyone has already signed this document, so it can't be withdrawn.");
      }
      if (outcome === "not_out") {
        return Errors.conflict(res, "This document is not out for signature.");
      }
      logger.info("Document withdrawn from signing", { documentId: id, organizationId: org.id, userId: req.user?.id });
      res.json({ document: await documentFor(req, id) });
    } catch (error) {
      logger.error("Withdraw document error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/generated-documents/:id/request-signature - Request signatures (native system)
  api.post("/api/generated-documents/:id/request-signature", isAuthenticated, getOrCreateOrg, idempotencyMiddleware, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid document ID");
      }

      const document = await documentFor(req, id);
      if (!document) {
        return Errors.notFound(res, "Document");
      }

      // §6.2: a seller follow-up draft is prepared text, not a signable
      // document. Refused before any signer or link is written.
      if (document.type === SELLER_FOLLOW_UP_DRAFT_TYPE) {
        return Errors.unprocessable(res, "A follow-up draft is not a signable document.");
      }

      if (document.status !== "draft") {
        return Errors.badRequest(res, "Document has already been sent or signed");
      }

      // Documents made before blanks were refused can still hold one.
      const blanks = blanksRefusal(document.content);
      if (blanks) return Errors.unprocessable(res, blanks);

      // -----------------------------------------------------------------
      // Pre-dispatch state disclosure gate. Returns HTTP 422 with a
      // `DISCLOSURE_MISSING` payload the client UI uses to prompt the
      // operator.
      // -----------------------------------------------------------------
      {
        const variables = ((document.variables as Record<string, unknown>) || {});
        const state =
          (variables.state as string | undefined) ??
          (variables.State as string | undefined) ??
          (variables.stateCode as string | undefined) ??
          "";
        const docType = (document.type || "").toString();
        try {
          const dCheck = checkDisclosure(state, docType, document.content || "");
          if (!dCheck.ok) {
            const payload = buildDisclosureMissingPayload(dCheck);
            return Errors.validationFailed(res, payload);
          }
        } catch (e) {
          // Unverified registry entry — fail closed at HTTP 422 with the
          // registry's own copy, which the operator (and counsel) needs to
          // act on. Recognised by CLASS: any other throw is a fault, not a
          // missing disclosure, and is rethrown to this route's catch (500,
          // logged). Either way nothing is dispatched.
          if (e instanceof DisclosureRegistryUnverifiedError) {
            return Errors.validationFailed(res, {
              code: "DISCLOSURE_MISSING",
              state,
              docType,
              statute: "registry-incomplete",
              requiredHeading: "<<unverified>>",
              missingHeading: true,
              missingPhrases: [],
              friendlyName: unverifiedDisclosureMessage(e.requirement),
            });
          }
          throw e;
        }
      }

      // -----------------------------------------------------------------
      // Wave D2 — reviewed-content seal (contract chain only).
      //
      // Contracts assembled by the accepted-offer → contract chain carry the
      // sha256 of the exact body a human reviewed and confirmed
      // (services/contracts/contractAssembly.ts). Re-verify it here, at the
      // point of dispatch, so "what goes out is exactly what a person
      // reviewed" is checkable rather than assumed. Documents without a seal
      // (every pre-existing template flow) are untouched — verifyChainReviewSeal
      // returns `sealed: false` and this block is a no-op.
      // -----------------------------------------------------------------
      {
        const { verifyChainReviewSeal } = await import("./services/contracts/contractAssembly");
        const verdict = verifyChainReviewSeal(document.variables, document.content);
        if (verdict.sealed && !verdict.ok) {
          logger.warn("Refused signature dispatch — reviewed-content seal broken", {
            documentId: id,
            organizationId: org.id,
          });
          return Errors.validationFailed(res, verdict.payload);
        }
      }

      // -----------------------------------------------------------------
      // ONLY NOW is a client-supplied field read (CodeQL HIGH, PR #259 —
      // "user-controlled bypass of security check").
      //
      // Everything above this line is a SERVER-side gate: the session, the
      // org-scoped document load, the draft-status check, the state-disclosure
      // registry, and the reviewed-content seal. The body is parsed last, and
      // its refusals live in services/esign/signerRequest.ts — a pure module
      // that cannot reach the token minting below — so no condition over a
      // caller-supplied value stands in front of a sensitive action.
      // `signerRequestOrdering.test.ts` pins this order.
      // -----------------------------------------------------------------
      let parsedSigners: ParsedSigner[];
      try {
        parsedSigners = parseSignerRequest(req.body?.signers);
      } catch (err) {
        return refuseSignerRequest(res, err);
      }

      const issuedAt = clock.nowMs();
      const formattedSigners = parsedSigners.map((signer, index) => ({
        id: `signer-${issuedAt}-${index}`,
        name: signer.name,
        email: signer.email,
        role: signer.role,
        order: index + 1,
      }));

      const updated = await storage.updateGeneratedDocument(id, {
        status: "pending_signature",
        esignProvider: "native",
        esignStatus: "pending",
        signers: formattedSigners,
        sentAt: clock.now(),
        expiresAt: new Date(clock.nowMs() + 30 * 24 * 60 * 60 * 1000),
      }, org.id);
      await mirrorAssignmentsForDocument(org.id, id, "dispatched");

      // Per-signer signing links. The token is an HMAC over (docId,
      // signerId) so each external signer's URL is unique, unforgeable,
      // and safe to email. Operators paste these into their own email /
      // SMS send — we don't auto-email from this endpoint.
      const { makeSigningToken } = await import("./services/signingTokens");
      const base = appOrigin(req, org.id);
      const signingLinks = formattedSigners.map((s) => signingLink(base, id, s, makeSigningToken(id, s.id)));

      res.json({
        success: true,
        message: "Document ready for signature",
        document: updated,
        signingLinks,
      });
    } catch (error) {
      logger.error("Request signature error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // NOTE: Public /api/public/sign/:docId endpoints moved to
  // server/routes-public-sign.ts and registered earlier in routes.ts
  // so they are not captured by the /api catch-all isAuthenticated
  // middleware. Search for registerPublicSignRoutes in routes.ts.

  // POST /api/generated-documents/:id/send-for-signature - Send document for e-signature (legacy)
  api.post("/api/generated-documents/:id/send-for-signature", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid document ID");
      }

      const document = await documentFor(req, id);
      if (!document) {
        return Errors.notFound(res, "Document");
      }

      // §6.2: a seller follow-up draft is prepared text, not a signable
      // document. Refused before any signer or link is written.
      if (document.type === SELLER_FOLLOW_UP_DRAFT_TYPE) {
        return Errors.unprocessable(res, "A follow-up draft is not a signable document.");
      }

      if (document.status !== "draft") {
        return Errors.badRequest(res, "Document has already been sent or signed");
      }

      // Documents made before blanks were refused can still hold one.
      const blanks = blanksRefusal(document.content);
      if (blanks) return Errors.unprocessable(res, blanks);

      // Legacy path: no client caller remains (documents.tsx routes through
      // RequestSignaturesDialog → /request-signature), and it mints no links.
      // It still WRITES the list to a legal record, so it gets the same bounded
      // parse — with the empty list it has always accepted left accepted.
      let legacySigners: ParsedSigner[];
      try {
        legacySigners = parseSignerRequest(req.body?.signers, { allowEmpty: true });
      } catch (err) {
        return refuseSignerRequest(res, err);
      }
      const legacyIssuedAt = clock.nowMs();

      const updated = await storage.updateGeneratedDocument(id, {
        status: "pending_signature",
        esignProvider: "native",
        esignStatus: "pending",
        signers: legacySigners.map((s, index) => ({ ...s, id: `signer-${legacyIssuedAt}-${index}`, order: index + 1 })),
        sentAt: clock.now(),
        expiresAt: new Date(clock.nowMs() + 30 * 24 * 60 * 60 * 1000),
      }, org.id);
      await mirrorAssignmentsForDocument(org.id, id, "dispatched");
      
      res.json({
        success: true,
        message: "Document ready for signature",
        document: updated,
      });
    } catch (error) {
      logger.error("Send for signature error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // ============================================
  // DOCUMENT PACKAGES
  // ============================================

  // GET /api/document-packages - List packages
  api.get("/api/document-packages", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = req.query.dealId ? parseInt(req.query.dealId as string) : undefined;
      const propertyId = req.query.propertyId ? parseInt(req.query.propertyId as string) : undefined;
      const status = req.query.status as string | undefined;
      
      const packages = await linkedVisibleTo(org.id, await leadViewerForRequest(req), await storage.getDocumentPackages(org.id, { dealId, propertyId, status }));
      res.json(packages);
    } catch (error) {
      logger.error("Get document packages error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/document-packages/:id - Get package with documents
  api.get("/api/document-packages/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid package ID");
      }

      const pkg = await packageFor(req, id);
      if (!pkg) {
        return Errors.notFound(res, "Document package");
      }

      res.json(pkg);
    } catch (error) {
      logger.error("Get document package error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/document-packages - Create package
  api.post("/api/document-packages", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const { name, description, dealId, propertyId, documents } = req.body;
      
      if (!name) {
        return Errors.badRequest(res, "Package name is required");
      }
      if (!(await mayPutInPackage(req, { dealId, propertyId, documents }))) return Errors.notFound(res, "Record");
      
      const pkg = await storage.createDocumentPackage({
        organizationId: org.id,
        name,
        description,
        dealId: dealId || null,
        propertyId: propertyId || null,
        documents: documents || [],
        status: "draft",
        createdBy: user?.id || null,
      });
      
      res.status(201).json(pkg);
    } catch (error) {
      logger.error("Create document package error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // PUT /api/document-packages/:id - Update package
  api.put("/api/document-packages/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid package ID");
      }

      const existing = await packageFor(req, id);
      if (!existing) {
        return Errors.notFound(res, "Document package");
      }

      const { name, description, dealId, propertyId, documents, status, sentAt, completedAt } = req.body;
      if (!(await mayPutInPackage(req, { dealId, propertyId, documents }))) return Errors.notFound(res, "Record");
      
      const updated = await storage.updateDocumentPackage(id, {
        name,
        description,
        dealId,
        propertyId,
        documents,
        status,
        sentAt: sentAt ? new Date(sentAt) : undefined,
        completedAt: completedAt ? new Date(completedAt) : undefined,
      }, org.id);
      
      res.json(updated);
    } catch (error) {
      logger.error("Update document package error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // DELETE /api/document-packages/:id - Delete package
  api.delete("/api/document-packages/:id", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid package ID");
      }

      const deleted = (await packageFor(req, id)) && (await storage.deleteDocumentPackage(org.id, id));
      if (!deleted) {
        return Errors.notFound(res, "Document package");
      }
      
      res.json({ success: true, message: "Document package deleted" });
    } catch (error) {
      logger.error("Delete document package error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/document-packages/:id/documents - Add document/template to package
  api.post("/api/document-packages/:id/documents", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid package ID");
      }

      const pkg = await packageFor(req, id);
      if (!pkg) {
        return Errors.notFound(res, "Document package");
      }

      const { templateId, documentId, name } = req.body;

      if (!templateId && !documentId) {
        return Errors.badRequest(res, "Either templateId or documentId is required");
      }
      if (!(await mayPutInPackage(req, { documents: [{ documentId }] }))) return Errors.notFound(res, "Document");
      
      const currentDocs = pkg.documents || [];
      const newOrder = currentDocs.length + 1;
      
      const newDoc = {
        templateId: templateId || 0,
        documentId: documentId || undefined,
        order: newOrder,
        status: "pending",
        name: name || undefined,
      };
      
      const updated = await storage.updateDocumentPackage(id, {
        documents: [...currentDocs, newDoc],
      }, org.id);
      
      res.json(updated);
    } catch (error) {
      logger.error("Add document to package error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // DELETE /api/document-packages/:id/documents/:docIndex - Remove document from package
  api.delete("/api/document-packages/:id/documents/:docIndex", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const id = parseInt(routeParam(req.params.id));
      const docIndex = parseInt(routeParam(req.params.docIndex));
      
      if (isNaN(id) || isNaN(docIndex)) {
        return Errors.badRequest(res, "Invalid package ID or document index");
      }

      const pkg = await packageFor(req, id);
      if (!pkg) {
        return Errors.notFound(res, "Document package");
      }
      
      const currentDocs = pkg.documents || [];
      if (docIndex < 0 || docIndex >= currentDocs.length) {
        return Errors.badRequest(res, "Invalid document index");
      }
      
      const updatedDocs = currentDocs.filter((_, i) => i !== docIndex);
      const reorderedDocs = updatedDocs.map((doc, i) => ({ ...doc, order: i + 1 }));
      
      const updated = await storage.updateDocumentPackage(id, {
        documents: reorderedDocs,
      }, org.id);
      
      res.json(updated);
    } catch (error) {
      logger.error("Remove document from package error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // POST /api/document-packages/:id/generate-all - Generate all documents in package
  api.post("/api/document-packages/:id/generate-all", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const user = req.user;
      const id = parseInt(routeParam(req.params.id));
      
      if (isNaN(id)) {
        return Errors.badRequest(res, "Invalid package ID");
      }

      const pkg = await packageFor(req, id);
      if (!pkg) {
        return Errors.notFound(res, "Document package");
      }

      // What was typed for each template, by its id: two documents may use one
      // field name for different things, so an answer goes only where it was asked.
      const answers = new Map<string, unknown>(Object.entries(req.body?.answers ?? {}));
      const viewer = await leadViewerForRequest(req);
      const currentDocs = pkg.documents || [];
      const generatedDocs: any[] = [];
      
      for (const { documentId, templateId, order, name } of currentDocs) {
        // What stopped this one last time is asked again, not carried over.
        const docItem = { ...(documentId ? { documentId } : {}), templateId, order, ...(name ? { name } : {}) };
        if (documentId) {
          generatedDocs.push({ ...docItem, status: "generated" });
          continue;
        }
        
        const template = await storage.getDocumentTemplate(org.id, templateId);
        // Security: Ensure template belongs to this org or is a system template
        if (!template || (template.organizationId !== null && template.organizationId !== org.id)) {
          generatedDocs.push({ ...docItem, status: "error", reason: "Its template no longer exists." });
          continue;
        }

        // Same answers as POST /api/generated-documents: this path kept its own
        // raw copies of the deal and property over them, so an amount printed as
        // 15000.00 and the address lost its city, state and ZIP.
        const known = await resolveContextVariables(org.id, pkg.dealId, pkg.propertyId, viewer, passesOnThePurchase(template));
        const typed = answers.get(String(templateId));
        const made = documentFrom(template, known, typed);

        // W-1 wholesaler gate — this bulk path generated assignment documents
        // with no state-rule check at all. Same canonical predicate as POST
        // /api/generated-documents; a refused item is reported, not generated.
        if (isAssignmentTemplate(template)) {
          const gate = await assignmentComplianceGate(
            statesOf(known, typed),
            !!req.body?.ackComplianceWarning,
            {
              organizationId: org.id,
              userId: req.user?.id ? String(req.user.id) : null,
              surface: "document_package",
              entityType: "document_template",
              entityId: typeof template.id === "number" ? template.id : null,
            },
          );
          if (!gate.ok) {
            generatedDocs.push({ ...docItem, status: "blocked", reason: gate.body.message, compliance: gate.body });
            continue;
          }
        }
        if (!made.ok) {
          generatedDocs.push({ ...docItem, status: "blocked", reason: missingFieldsMessage(made.missing), missing: made.missing });
          continue;
        }

        const generatedDoc = await storage.createGeneratedDocument({
          organizationId: org.id,
          templateId: template.id,
          dealId: pkg.dealId || undefined,
          propertyId: pkg.propertyId || undefined,
          name: name || template.name,
          type: template.type,
          content: made.content,
          variables: made.variables,
          status: "draft",
          generatedBy: user?.id,
        });
        
        generatedDocs.push({
          ...docItem,
          documentId: generatedDoc.id,
          status: "generated",
        });
      }

      // Complete means every document in it exists. One already sent or signed stays so.
      const made = generatedDocs.filter((d) => d.status === "generated").length;
      const whole = made === generatedDocs.length;
      const updated = await storage.updateDocumentPackage(id, {
        documents: generatedDocs,
        status: pkg.status === "draft" || pkg.status === "complete" ? (whole ? "complete" : "draft") : pkg.status,
      }, org.id);
      
      res.json({
        success: true,
        message: whole ? `Generated ${made} documents` : `Generated ${made} of ${generatedDocs.length} documents`,
        package: updated,
      });
    } catch (error) {
      logger.error("Generate all documents error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/deals/:id/packages - Get packages for a deal
  api.get("/api/deals/:id/packages", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const dealId = parseInt(routeParam(req.params.id));
      
      if (isNaN(dealId)) {
        return Errors.badRequest(res, "Invalid deal ID");
      }
      
      const packages = await linkedVisibleTo(org.id, await leadViewerForRequest(req), await storage.getPackagesByDeal(org.id, dealId));
      res.json(packages);
    } catch (error) {
      logger.error("Get deal packages error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // GET /api/properties/:id/packages - Get packages for a property
  api.get("/api/properties/:id/packages", isAuthenticated, getOrCreateOrg, async (req, res) => {
    try {
      const org = req.organization;
      const propertyId = parseInt(routeParam(req.params.id));
      
      if (isNaN(propertyId)) {
        return Errors.badRequest(res, "Invalid property ID");
      }
      
      const packages = await linkedVisibleTo(org.id, await leadViewerForRequest(req), await storage.getPackagesByProperty(org.id, propertyId));
      res.json(packages);
    } catch (error) {
      logger.error("Get property packages error", error instanceof Error ? error : undefined);
      Errors.internal(res, error);
    }
  });

  // ============================================

}
