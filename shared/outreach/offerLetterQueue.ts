/**
 * Whether an offer letter may join the mail queue.
 *
 * A queued letter is REAL mail: the offer-mail worker
 * (server/services/settlementRail/offerMailTransport.ts) drains the queue every
 * five minutes, prints and mails each letter, and the customer pays for it. A
 * letter the worker could only bounce, or would never pick up, is refused here,
 * before the click on the Offers page and again at the server.
 *
 * Browser-safe: the page and the routes ask the same function.
 */
import { mergeMailCopy } from "../parcel/ownerName";

export interface QueueableOfferLetter {
  letterContent?: string | null;
  deliveryMethod?: string | null;
}

const PLACEHOLDER = /\{\{[^{}]*\}\}|\{[^{}]*\}|\[[^\[\]\n]+\]/g;

/**
 * Placeholders still in the text that nothing fills in, so they would print
 * exactly as written ("{{owner_name}}", "[Your Name]"). Decided by running the
 * merge the printed letter goes through, never by a second list of its fields.
 */
function unfilledLetterPlaceholders(text: string): string[] {
  const filler = { name: "x", city: "x", state: "x", price: "x" };
  return [...new Set(text.match(PLACEHOLDER) ?? [])].filter((token) => mergeMailCopy(token, filler, { html: false }) !== "x");
}

/** Why this letter cannot be queued, in words for the customer; null when it can. */
export function offerLetterQueueRefusal(letter: QueueableOfferLetter): string | null {
  if (letter.deliveryMethod === "email") {
    return "Eighty Chains doesn't email offer letters, so this one would wait in the queue and never go out. Create the offer for direct mail to have it mailed.";
  }
  if (!(letter.letterContent ?? "").trim()) {
    return "This letter has no text yet, so there is nothing to mail. Write the letter first, then queue it.";
  }
  const unfilled = unfilledLetterPlaceholders(letter.letterContent ?? "");
  if (unfilled.length > 0) {
    return `This letter still has ${unfilled.join(", ")}, which Eighty Chains does not fill in, so it would print exactly like that. Replace it with the real words first.`;
  }
  return null;
}
