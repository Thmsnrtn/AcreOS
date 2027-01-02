/**
 * Does a document still say what its deal says?
 *
 * A document's words are fixed when it is made, with the values it was made
 * from kept beside them (`variables`). The deal can be corrected afterwards: a
 * new price, a new closing date, the seller's name put right. This compares the
 * two and says, in words, what differs. It changes neither.
 *
 * It answers only what it can know. A value is compared when the document kept
 * it, its own words print it, and the deal has one to compare with; anything
 * else says nothing. A value somebody typed over the deal's while making the
 * document is not a change: it is said only once the deal itself moves on. A signed, filed or withdrawn document is history and is
 * never compared.
 *
 * What it says names amounts and people, so a caller passes only documents the
 * person asking may already see.
 */
import { format, isValid, parse } from "date-fns";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { deals, documentTemplates, generatedDocuments, leads, properties, type GeneratedDocument } from "@shared/schema";
import { centsFromDecimal, formatCents } from "@shared/finance/cents";
import { db, withTransaction, type PrimaryDb } from "../../db";
import { clock } from "../../utils/clock";
import { REVIEW_SEAL_KEY } from "../contracts/contractAssembly";
import { SELLER_FOLLOW_UP_DRAFT_TYPE } from "../wholesale/sellerFollowUps";
import { fieldsIn, storedNameOf } from "./fillTemplate";

type Reader = Pick<PrimaryDb, "select">;
type Lead = typeof leads.$inferSelect;
type Compared = Pick<GeneratedDocument, "id" | "type" | "status" | "expiresAt" | "content" | "variables" | "dealId" | "propertyId" | "templateId">;

/** An amount as it is printed on a document: `$8,500`, or `$8,500.50` when there are cents. */
export const printedAmount = (amount: string | number): string => formatCents(centsFromDecimal(amount)).replace(/\.00$/, "");

/** A person's details under one role: `seller_name`, `seller_email`, ... */
export function partyFields(role: string, lead: Pick<Lead, "firstName" | "lastName" | "email" | "phone" | "address" | "city" | "state" | "zip">): Record<string, string> {
  return {
    [`${role}_name`]: [lead.firstName, lead.lastName].filter(Boolean).join(" "),
    [`${role}_first_name`]: lead.firstName ?? "",
    [`${role}_last_name`]: lead.lastName ?? "",
    [`${role}_email`]: lead.email ?? "",
    [`${role}_phone`]: lead.phone ?? "",
    [`${role}_address`]: [lead.address, lead.city, lead.state, lead.zip].filter(Boolean).join(", "),
  };
}

/**
 * The deal's own price as a document prints it, or null when it has none. An
 * assignment made from a sale deal is about what the purchase contract says, so
 * the sale's price is not its price.
 */
export function dealPrice(deal: { type: string | null; acceptedAmount: string | null; offerAmount: string | null }, forAssignment: boolean): string | null {
  if (forAssignment && deal.type === "disposition") return null;
  return deal.acceptedAmount || deal.offerAmount || null;
}

/**
 * The two parties an assignment cannot be drafted without. The Assignor is the
 * original BUYER, the org's legal entity name and never its display name; the
 * Assignee is the assignment record's end buyer (same rule as the canonical
 * assembler, server/services/contracts/contractAssembly.ts). They are needed
 * whatever the template's own list says about them.
 */
export const ASSIGNMENT_PARTY_HINTS = {
  assignor_name: { label: "Assignor's legal entity name", fixAt: "Settings → Organization → legal entity name" },
  assignee_name: { label: "End buyer (assignee) name", fixAt: "Deal → Assignment → End buyer" },
} as const;

export function isNamedAnAssignment(template: { type?: string | null; name?: string | null }): boolean {
  if (/assign/.test((template.type ?? "").toLowerCase())) return true;
  const name = (template.name ?? "").toLowerCase();
  return /\bassignment\b/.test(name) && /contract|agreement/.test(name);
}

/**
 * Whether the document passes a purchase contract on, so the original seller and
 * price belong on it. Narrower than the state-rule gate on purpose: an ordinary sale
 * contract with an "assignment of this agreement" clause must not name either.
 */
export function passesOnThePurchase(template: { type?: string | null; name?: string | null; content?: string | null }): boolean {
  return isNamedAnAssignment(template) || fieldsIn(template.content ?? "").some((f) => f.toLowerCase() in ASSIGNMENT_PARTY_HINTS);
}

const cents = (text: string): number | null => {
  const amount = text.replace(/[$,\s]/g, "");
  return /^\d+(\.\d{1,2})?$/.test(amount) ? centsFromDecimal(amount) : null;
};
const day = (text: string): Date | null => {
  for (const shape of ["MMMM d, yyyy", "yyyy-MM-dd", "M/d/yyyy"]) {
    const read = parse(text, shape, clock.now());
    if (!isValid(read)) continue;
    // "3/1/27" is this century.
    if (read.getFullYear() < 100) read.setFullYear(read.getFullYear() + 2000);
    return read;
  }
  return null;
};
const longDay = (date: Date): string => format(date, "MMMM d, yyyy");
/** A name or address without what doesn't change it: capitals, spacing, commas and full stops. */
const plain = (text: string): string => text.replace(/[.,]/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

/** Is this value printed in these words, as itself and not as part of a longer number or name? */
function prints(content: string, value: string): boolean {
  const escaped = value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return [value, escaped].some((text) => {
    for (let at = content.indexOf(text); at !== -1; at = content.indexOf(text, at + 1)) {
      const before = content.slice(Math.max(0, at - 1), at);
      if (!/[\p{L}\p{N}]$/u.test(before) && !/^(?:[\p{L}\p{N}]|[.,]\d)/u.test(content.slice(at + text.length))) return true;
    }
    return false;
  });
}

/** What the deal says now, under the names a document keeps its values by. An absent one is not known. */
interface DealNow { purchase_price?: string; accepted_amount?: string; offer_amount?: string; closing_date?: Date; seller_name?: string; seller_address?: string }

/** One difference as a sentence, or null when they agree or it can't be told. */
function difference(field: keyof DealNow, says: string, now: DealNow, it: string): string | null {
  if (field === "closing_date") {
    const written = day(says);
    const current = now.closing_date;
    if (!written || !current || longDay(written) === longDay(current)) return null;
    return `${it} says the closing date is ${longDay(written)}. The deal now says ${longDay(current)}.`;
  }
  const current = now[field];
  if (!current) return null;
  if (field === "seller_name") return plain(says) === plain(current) ? null : `${it} names ${says} as the seller. The deal now says ${current}.`;
  if (field === "seller_address") return plain(says) === plain(current) ? null : `${it} gives the seller's address as ${says}. The deal now says ${current}.`;
  const written = cents(says);
  // No price, and $0, are a deal with no price yet.
  if (written === null || centsFromDecimal(current) === 0 || written === centsFromDecimal(current)) return null;
  return `${it} says ${printedAmount(written / 100)}. The deal now says ${printedAmount(current)}.`;
}

const FIELDS = ["purchase_price", "accepted_amount", "offer_amount", "closing_date", "seller_name", "seller_address"] as const satisfies readonly (keyof DealNow)[];

/** Kept beside a typed value: what the deal said when it was typed over. */
const DEAL_SAID = "deal_said.";

/** What the deal said for each compared value somebody typed over while making a document. Kept with the document. */
export function whatTheDealSaid(known: Readonly<Record<string, string>>, typed: Iterable<readonly [name: string, value: string]>): Record<string, string> {
  const said: Record<string, string> = {};
  for (const [name, value] of typed) {
    const field = FIELDS.find((f) => f === storedNameOf(name));
    if (field && known[field] && known[field] !== value) said[`${DEAL_SAID}${field}`] = known[field];
  }
  return said;
}

/** Not sent yet, or sent and still open to be signed. */
function isStillOpen(document: Compared): boolean {
  if (document.status === "draft") return true;
  if (document.status !== "pending_signature" && document.status !== "partially_signed") return false;
  return !document.expiresAt || document.expiresAt.getTime() > clock.nowMs();
}

const ids = (values: (number | null | undefined)[]): number[] => [...new Set(values.filter((v): v is number => typeof v === "number"))];

/** What each of these documents says that its deal no longer does. A document that agrees, or can't be compared, is not in the answer. */
async function changedTermsOf(organizationId: number, documents: readonly Compared[], reader: Reader = db): Promise<Map<number, string[]>> {
  const changed = new Map<number, string[]>();
  const open = documents.filter((d) => d.dealId && d.content && d.variables && d.type !== SELLER_FOLLOW_UP_DRAFT_TYPE && isStillOpen(d));
  if (open.length === 0) return changed;

  const dealRows = await reader
    .select({
      id: deals.id, type: deals.type, propertyId: deals.propertyId,
      acceptedAmount: deals.acceptedAmount, offerAmount: deals.offerAmount, closingDate: deals.closingDate,
    })
    .from(deals)
    .where(and(eq(deals.organizationId, organizationId), inArray(deals.id, ids(open.map((d) => d.dealId)))));
  const dealById = new Map(dealRows.map((d) => [d.id, d]));
  const propertyOf = (d: Compared) => d.propertyId ?? dealById.get(d.dealId ?? 0)?.propertyId;

  const propertyIds = ids(open.map(propertyOf));
  const sellers = propertyIds.length === 0 ? [] : await reader
    .select({ propertyId: properties.id, lead: leads })
    .from(properties)
    .innerJoin(leads, and(eq(leads.id, properties.sellerId), eq(leads.organizationId, organizationId), isNull(leads.deletedAt)))
    .where(and(eq(properties.organizationId, organizationId), inArray(properties.id, propertyIds)));
  const sellerOf = new Map(sellers.map((s) => [s.propertyId, s.lead]));

  const templateIds = ids(open.map((d) => d.templateId));
  const templates = templateIds.length === 0 ? [] : await reader
    .select({ id: documentTemplates.id, type: documentTemplates.type, name: documentTemplates.name, content: documentTemplates.content })
    .from(documentTemplates)
    .where(and(inArray(documentTemplates.id, templateIds), or(eq(documentTemplates.organizationId, organizationId), isNull(documentTemplates.organizationId))));
  const templateById = new Map(templates.map((t) => [t.id, t]));

  for (const document of open) {
    const deal = dealById.get(document.dealId ?? 0);
    if (!deal) continue;
    const kept = new Map(Object.entries(document.variables ?? {}).map(([name, value]) => [name.toLowerCase(), String(value).trim()]));
    const template = templateById.get(document.templateId ?? 0);
    // Made by the contract chain, its values are what it prints, and its price is the agreed one.
    const fromChain = kept.has(REVIEW_SEAL_KEY);
    if (!fromChain && !template) continue;

    const forAssignment = passesOnThePurchase(template ?? document);
    // On a sale the company is the seller, so the seller on file is somebody else.
    const seller = deal.type !== "disposition" || forAssignment ? sellerOf.get(propertyOf(document) ?? 0) : undefined;
    const now: DealNow = {
      purchase_price: (fromChain ? deal.acceptedAmount : dealPrice(deal, forAssignment)) ?? undefined,
      accepted_amount: deal.acceptedAmount ?? undefined,
      offer_amount: deal.offerAmount ?? undefined,
      closing_date: deal.closingDate ?? undefined,
      ...(seller ? partyFields("seller", seller) : {}),
    };

    // A template document keeps every value known when it was made, printed or not: only the template says which it prints.
    const printed: [keyof DealNow, string | undefined][] = template
      ? fieldsIn(template.content).flatMap((name) => {
          const field = FIELDS.find((f) => f === storedNameOf(name));
          return field ? [[field, kept.get(name.toLowerCase()) ?? kept.get(field)]] : [];
        })
      : FIELDS.map((field) => [field, kept.get(field)]);
    const it = /contract|agreement|assign/.test(document.type.toLowerCase()) ? "This contract" : "This document";
    const sentences = printed.flatMap(([field, says]) => {
      if (!says || !prints(document.content ?? "", says)) return [];
      const said = kept.get(`${DEAL_SAID}${field}`);
      if (said && difference(field, said, now, it) === null) return [];
      return difference(field, says, now, it) ?? [];
    });
    if (sentences.length > 0) changed.set(document.id, [...new Set(sentences)]);
  }
  return changed;
}

/** These documents, each with what it says that its deal no longer does. */
export async function withChangedTerms<T extends Compared>(organizationId: number, documents: T[]): Promise<(T & { changedTerms?: string[] })[]> {
  const changed = await changedTermsOf(organizationId, documents);
  return documents.map((d) => (changed.has(d.id) ? { ...d, changedTerms: changed.get(d.id) } : d));
}

/** The deals whose property has this lead as its seller: where a corrected name or address can leave a contract behind. */
export async function dealsFromSeller(organizationId: number, leadId: number): Promise<number[]> {
  const rows = await db
    .select({ id: deals.id })
    .from(deals)
    .innerJoin(properties, and(eq(properties.id, deals.propertyId), eq(properties.organizationId, organizationId)))
    .where(and(eq(deals.organizationId, organizationId), eq(properties.sellerId, leadId)));
  return rows.map((d) => d.id);
}

/** A draft that did not go out. `details` is for the screen that asks. */
export class DraftNotSentError extends Error {
  constructor(message: string, readonly details?: { code: "CONTRACT_DIFFERS_FROM_DEAL"; changedTerms: string[]; calledOff?: true }) {
    super(message);
    this.name = "DraftNotSentError";
  }
}

/**
 * Send a draft out with `write`, unless it says something its deal no longer
 * does, or the deal was called off, and the person hasn't said to send it as it
 * is written. A release is signed after a deal is called off, so that asks; a
 * deleted deal can't come back, so nothing goes out for one.
 *
 * The deal is held while the two are compared and the draft goes out, so a
 * price saved at the same moment is either seen here, or finds the document
 * already out and is told so.
 */
export async function sendDraft<T>(
  organizationId: number,
  draft: Pick<GeneratedDocument, "id" | "dealId">,
  asWritten: boolean,
  write: (tx: PrimaryDb) => Promise<T>,
): Promise<T> {
  const { dealId } = draft;
  if (!dealId) return write(db);
  return withTransaction(async (tx) => {
    // The deal first, then the document: the order calling a deal off takes them in.
    const [deal] = await tx.select({ status: deals.status }).from(deals).where(and(eq(deals.organizationId, organizationId), eq(deals.id, dealId))).for("share");
    const [now] = await tx.select().from(generatedDocuments)
      .where(and(eq(generatedDocuments.organizationId, organizationId), eq(generatedDocuments.id, draft.id))).for("update");
    if (now?.status !== "draft") throw new DraftNotSentError("This document has already been sent, signed or filed.");
    if (!deal || deal.status === "deleted") throw new DraftNotSentError("The deal this document belongs to was deleted, so it can't be sent for signature.");
    if (!asWritten) {
      const changedTerms = (await changedTermsOf(organizationId, [now], tx)).get(draft.id) ?? [];
      if (deal.status === "cancelled") {
        throw new DraftNotSentError("This deal was called off. Nothing was sent. Send this only if it still needs to be signed.", {
          code: "CONTRACT_DIFFERS_FROM_DEAL", changedTerms: ["This deal was called off.", ...changedTerms], calledOff: true,
        });
      }
      if (changedTerms.length > 0) {
        throw new DraftNotSentError(
          `${changedTerms.join(" ")} Nothing was sent. Make a new one from the deal, or send this one as it is written.`,
          { code: "CONTRACT_DIFFERS_FROM_DEAL", changedTerms },
        );
      }
    }
    return write(tx);
  });
}
