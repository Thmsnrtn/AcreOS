/**
 * What a mail campaign prints for ONE lead.
 *
 * The stock letters say "Dear {{firstName}} {{lastName}}" and name the county,
 * the state and the parcel number, and mail filled none of them, so no stock
 * letter could be sent at all. These are facts on the lead, so they are filled.
 *
 *   - The state is the LAND's state (`parcelStateOfLead`), not the state the
 *     owner's mail goes to: the letters say "your property in X County, ST".
 *   - The greeting is the one every other letter uses (`salutationName`), so a
 *     trust is greeted by its whole name.
 *   - A lead without a fact its letter needs is reported by
 *     `missingMailFacts` and left out by the send. It is never mailed a blank.
 *
 * Browser-safe and pure.
 */
import { parcelStateOfLead } from "../leads/parcelState";
import { removeCountySuffix } from "../parcel/countySuffix";
import { salutationName } from "../parcel/ownerName";
import { fillMergeTokens, mergeTokensIn, type MergeToken } from "./campaignMergeTokens";
import { escapeHtmlText, isHtmlCopy, plainTextToHtml } from "./plainTextHtml";

export interface MailMergeLead {
  firstName?: string | null;
  lastName?: string | null;
  county?: string | null;
  state?: string | null;
  apn?: string | null;
  propertyAddress?: string | null;
  notes?: string | null;
}

type MailToken = MergeToken<"direct_mail">;

/** What each fact is called when a lead does not have it. */
const FACT_NAME: Record<MailToken, string> = {
  firstName: "name",
  lastName: "last name",
  county: "county",
  state: "state the land is in",
  apn: "parcel number",
};

/** "{{firstName}} {{lastName}}" side by side is one full name. */
const FULL_NAME = /\{\{\s*firstName\s*\}\}[ \t]+\{\{\s*lastName\s*\}\}/g;

function fullName(lead: MailMergeLead): string {
  return [lead.firstName, lead.lastName].map((n) => (n ?? "").trim()).filter(Boolean).join(" ");
}

function mailValues(lead: MailMergeLead): Record<MailToken, string> {
  return {
    firstName: salutationName(lead),
    lastName: (lead.lastName ?? "").trim(),
    // The letters say "{{county}} County"; a list that wrote "Travis County" must not print it twice.
    county: removeCountySuffix((lead.county ?? "").trim()),
    state: parcelStateOfLead(lead) ?? "",
    apn: (lead.apn ?? "").trim(),
  };
}

/** The facts this copy needs that the lead does not have, named for the customer. */
export function missingMailFacts(copy: string, lead: MailMergeLead): string[] {
  const values = mailValues(lead);
  const missing: string[] = [];
  if (!fullName(lead) && copy.search(FULL_NAME) !== -1) missing.push(FACT_NAME.firstName);
  for (const token of mergeTokensIn(copy.replace(FULL_NAME, ""))) {
    if (!Object.prototype.hasOwnProperty.call(values, token)) continue;
    const name = FACT_NAME[token as MailToken];
    if (!values[token as MailToken] && !missing.includes(name)) missing.push(name);
  }
  return missing;
}

/** The message on a postcard's back, greeting the owner by name. */
export function postcardBackHtml(message: string, lead: MailMergeLead): string {
  const greeting = escapeHtmlText(salutationName(lead) || "Property Owner");
  return `<html><body><p>Dear ${greeting},</p>${fillAsHtml(message.trim(), lead)}</body></html>`;
}

/** True when the copy reads differently for different leads. */
export function mailCopyIsPersonal(copy: string): boolean {
  return mergeTokensIn(copy).length > 0;
}

/**
 * How typed words sit on the paper. A letter leaves the top of the page clear:
 * that is where the recipient's address is printed. HTML brings its own layout.
 */
const PAPER = {
  letter: "font-family: Georgia, serif; font-size: 12pt; line-height: 1.5; padding: 3in 1in 1in;",
  postcard: "font-family: Georgia, serif; font-size: 11pt; line-height: 1.4; padding: 0.25in;",
} as const;

/**
 * The HTML printed for one lead. Typed words keep their paragraphs; HTML the
 * customer wrote is printed as written. A PDF or image address is passed on.
 */
export function mailCopyHtml(copy: string, lead: MailMergeLead, piece: keyof typeof PAPER): string {
  const text = copy.trim();
  if (/^https:\/\/\S+$/i.test(text)) return text;
  const html = fillAsHtml(text, lead);
  return isHtmlCopy(text) ? html : `<div style="${PAPER[piece]}">${html}</div>`;
}

/** Fill the facts in, and turn typed words into HTML. Filled facts are always words, never markup. */
function fillAsHtml(text: string, lead: MailMergeLead): string {
  const values = mailValues(lead);
  if (!isHtmlCopy(text)) {
    const filled = fillMergeTokens(text.replace(FULL_NAME, () => fullName(lead)), "direct_mail", values);
    return plainTextToHtml(filled);
  }
  const safe = Object.fromEntries(
    Object.entries(values).map(([k, v]) => [k, escapeHtmlText(v)]),
  ) as Record<MailToken, string>;
  return fillMergeTokens(text.replace(FULL_NAME, () => escapeHtmlText(fullName(lead))), "direct_mail", safe);
}
