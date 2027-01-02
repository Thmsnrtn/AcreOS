/**
 * Who a mail campaign goes to, and what it costs. The estimate and the send ask
 * the same two questions here, so the price on the screen is the price charged
 * and nobody is left out without being told why.
 */
import type { Campaign, Lead, Organization } from "@shared/schema";
import { mailCopyHtml, missingMailFacts } from "@shared/outreach/campaignMailMerge";
import { campaignCopyRefusal } from "@shared/outreach/campaignMergeTokens";
import { storage } from "../storage";
import { ProviderNotContactedError } from "./actions/outwardAction";
import { shouldSimulate } from "../utils/simulationMode";
import { DIRECT_MAIL_COSTS } from "./sendPricing";
import type { PreMailDedupeResult } from "./preMailDedupe";

export type CampaignPieceType = "postcard_4x6" | "postcard_6x9" | "postcard_6x11" | "letter_1_page";

/** Leads passed over for one reason, in the customer's words. */
export interface LeftOut {
  reason: string;
  count: number;
  /** Up to ten names; `count` is the whole number. */
  leads: string[];
}

const NAMES_SHOWN = 10;
const RECENT_DAYS = 90;

export function addLeftOut(list: LeftOut[], reason: string, who: { firstName?: string | null; lastName?: string | null } | null): void {
  let row = list.find((r) => r.reason === reason);
  if (!row) list.push((row = { reason, count: 0, leads: [] }));
  row.count++;
  const name = who ? `${who.firstName ?? ""} ${who.lastName ?? ""}`.trim() || "Unnamed lead" : null;
  if (name && row.leads.length < NAMES_SHOWN) row.leads.push(name);
}

/** "3 left out: Already mailed in the last 90 days (2), No complete mailing address (1)". */
export function leftOutSentence(list: readonly LeftOut[]): string {
  const total = list.reduce((sum, r) => sum + r.count, 0);
  return total === 0 ? "" : `${total} left out: ${list.map((r) => `${r.reason} (${r.count})`).join(", ")}`;
}

/**
 * Why one piece was not mailed, for the customer. Our own refusals are said as
 * written. A provider's or a server's raw text is not: it stays on the piece's
 * record and in the log.
 */
export function notMailedReason(err: unknown, unconfirmed: boolean): string {
  if (unconfirmed) {
    return `The mail service did not answer, so this one may have been mailed. It is left out of new mailings for ${RECENT_DAYS} days`;
  }
  if (err instanceof ProviderNotContactedError) return `Not mailed: ${err.message.replace(/\.$/, "")}`;
  const text = err instanceof Error ? err.message : "";
  return /\baddress/i.test(text)
    ? "Not mailed: the mail service refused the address"
    : "Not mailed: the mail service refused this piece";
}

const DEDUPE_REASON: Record<keyof PreMailDedupeResult["skipped"], string> = {
  doNotContact: "Asked not to be mailed",
  missingAddress: "No complete mailing address",
  ownedParcel: "The address is a property you own",
  recentlyMailed: `Already mailed in the last ${RECENT_DAYS} days`,
  returnedMail: "Mail to this address came back",
};

type MailableLead = Lead & { address: string; city: string; state: string; zip: string };
const hasAddress = (l: Lead): l is MailableLead => Boolean(l.address && l.city && l.state && l.zip);

/**
 * The leads a mailing can really go to, out of the ones that were picked.
 * `copy` is every text the piece prints: a lead missing a fact it uses is left
 * out, never mailed a blank.
 */
export async function chooseMailRecipients(organizationId: number, leadIds: number[], copy: string) {
  const leftOut: LeftOut[] = [];
  const complete: MailableLead[] = [];
  for (const lead of await Promise.all(leadIds.map((id) => storage.getLead(organizationId, id)))) {
    if (!lead) {
      addLeftOut(leftOut, "No longer in your leads", null);
      continue;
    }
    if (!hasAddress(lead)) {
      addLeftOut(leftOut, DEDUPE_REASON.missingAddress, lead);
      continue;
    }
    const missing = missingMailFacts(copy, lead);
    if (missing.length > 0) {
      addLeftOut(leftOut, `Missing from the lead: ${missing.join(", ")}`, lead);
      continue;
    }
    complete.push(lead);
  }

  const { runPreMailDedupe } = await import("./preMailDedupe");
  const dedupe = await runPreMailDedupe({
    organizationId,
    leadIds: complete.map((l) => l.id),
    recentMailWindowDays: RECENT_DAYS,
  });
  for (const bucket of Object.keys(DEDUPE_REASON) as Array<keyof typeof DEDUPE_REASON>) {
    for (const lead of dedupe.skipped[bucket]) addLeftOut(leftOut, DEDUPE_REASON[bucket], lead);
  }
  const accepted = new Set(dedupe.acceptedLeads.map((l) => l.id));
  return { recipients: complete.filter((l) => accepted.has(l.id)), leftOut, dedupe };
}

/** The scanner's counts, as the send and the pre-send check report them. */
export function dedupeCounts(dedupe: PreMailDedupeResult) {
  return {
    input: dedupe.totals.input,
    accepted: dedupe.totals.accepted,
    skipped: dedupe.totals.skipped,
    breakdown: {
      ownedParcel: dedupe.skipped.ownedParcel.length,
      recentlyMailed: dedupe.skipped.recentlyMailed.length,
      returnedMail: dedupe.skipped.returnedMail.length,
      doNotContact: dedupe.skipped.doNotContact.length,
      missingAddress: dedupe.skipped.missingAddress.length,
    },
  };
}

/**
 * The letter whose pages price the order: the longest one, so no other lead's
 * letter runs to more pages than were paid for.
 */
export function pricedLetter(copy: string, leads: readonly Lead[]): string {
  const longest = leads.map((l) => mailCopyHtml(copy, l, "letter")).reduce((a, b) => (b.length > a.length ? b : a), "");
  return longest || mailCopyHtml(copy, {}, "letter");
}

/** True when RangeMeridian mail for this org really prints, and so is really charged. */
export function mailReallyPrints(org: Organization): boolean {
  return (org.settings?.mailMode || "test") === "live" && !shouldSimulate("lob", org);
}

export interface MailQuote {
  lane: "own_account" | "house" | "refused";
  /** Why this mail cannot go out as things stand; null when it can. */
  refusal: string | null;
  /** RangeMeridian credits one piece takes, in cents. 0 on the customer's own mail account and in test mode. */
  perPieceCost: number;
  totalCost: number;
  isTestMode: boolean;
  /** Credits that may pay for house mail: the purchased ones. Null when no credits are needed. */
  purchasedCredits: number | null;
  hasEnoughCredits: boolean;
  creditsNeeded: number;
}

/** What a mailing would cost, asked of the lane the send uses. Charges nothing. */
export async function quoteMail(
  org: Organization,
  pieceType: CampaignPieceType,
  count: number,
  /** The letter as it would print. Without one the price is for a one-page letter. */
  letter?: string,
): Promise<MailQuote> {
  const { resolveMailLane, purchasedCreditsAvailable, postcardSpec, letterSpec } = await import("./mail/mailLane");
  const lane = await resolveMailLane(
    org.id,
    pieceType === "letter_1_page"
      ? letterSpec(letter ? { file: letter } : { pages: 1 })
      : postcardSpec(pieceType.replace("postcard_", "")),
    { via: "lob", listedCredits: DIRECT_MAIL_COSTS[pieceType] },
  );
  const prints = mailReallyPrints(org);
  const perPieceCost = lane.lane === "house" && prints ? lane.creditsPerPiece : 0;
  const totalCost = perPieceCost * count;
  const purchasedCredits = perPieceCost > 0 ? await purchasedCreditsAvailable(org.id) : null;
  const creditsNeeded = Math.max(0, totalCost - (purchasedCredits ?? 0));
  return {
    lane: lane.lane,
    refusal: lane.lane === "refused" ? lane.message : null,
    perPieceCost,
    totalCost,
    isTestMode: !prints,
    purchasedCredits,
    hasEnoughCredits: creditsNeeded === 0,
    creditsNeeded,
  };
}

/**
 * Why this campaign cannot be mailed as it is written, or null when it can.
 * Mail is paid for and cannot be recalled, so the send asks this before
 * anything is claimed or charged, and the estimate says it before a price.
 */
export function mailCopyRefusal(
  campaign: Pick<Campaign, "id" | "content" | "subject">,
  pieceType: CampaignPieceType,
): { message: string; details: Record<string, unknown> } | null {
  const content = (campaign.content ?? "").trim();
  const message = (campaign.subject ?? "").trim();
  const isPostcard = pieceType !== "letter_1_page";
  if (!content) {
    return {
      message:
        "This campaign has no content, so there is nothing to print. RangeMeridian will not mail placeholder " +
        "text — add the letter or postcard content to the campaign and send again.",
      details: { campaignId: campaign.id },
    };
  }
  if (isPostcard && !message) {
    return {
      message:
        "This postcard has no subject, which is the message printed on its back. RangeMeridian will not print a " +
        "default message — add a subject to the campaign and send again.",
      details: { campaignId: campaign.id },
    };
  }
  const refusal = campaignCopyRefusal("direct_mail", [
    ["content", content],
    ...(isPostcard ? [["postcard message (subject)", message] as const] : []),
  ]);
  return refusal && { message: refusal.message, details: { campaignId: campaign.id, unfillableTokens: refusal.unfillableTokens, placeholders: refusal.placeholders } };
}
