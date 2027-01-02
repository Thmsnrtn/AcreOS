/** How a mailing that did not (all) go out is told to the customer: the In-flight tab and the notice say the same thing. */

/** What the ledger shows came back of the credits this mailing was charged. */
export type CreditsReturned = "all" | "some" | "none";

/** Null when the mailing itself was charged nothing up front (your own provider key, or letters charged as they print). */
export function creditsReturnedWords(returned: CreditsReturned | null): string | null {
  if (returned === "all") return "The credits it cost came back.";
  if (returned === "some") return "Some of the credits it cost came back.";
  if (returned === "none") return "The credits it cost have not come back.";
  return null;
}

/** Said when our sender was cut off while handing pieces over. The counts beside it say how many. */
export const PRINTING_UNKNOWN =
  "Our sender was interrupted while handing this mailing to the mail provider, so we can't tell whether the rest was printed. It was not sent again, and what it cost was not returned.";

/** Every sentence of ours about a mailing that stopped says one of these. A provider's or a database's text never does. */
const WE_WROTE_IT = /nothing was (?:mailed|charged|quoted)|Settings → /i;

function plainCause(cause: string): string {
  const text = cause
    .replace(/^MailRouter\.route: (every viable provider failed\. Last error: )?/, "")
    .replace(/^Failed to send (?:letter|postcard): /, "")
    .trim();
  if (text === PRINTING_UNKNOWN) return text;
  if (WE_WROTE_IT.test(text)) return /[.!?]$/.test(text) ? text : `${text}.`;
  if (/^no (viable provider|providers available)/.test(text)) return "No mail provider could take this mailing.";
  // The commonest refusal, and one the customer can fix.
  if (/address.{0,40}(?:undeliverable|not deliverable|invalid|not valid)|(?:undeliverable|invalid).{0,20}address/i.test(text)) {
    return "The mail provider refused an address in this mailing.";
  }
  return "Something went wrong while handing it to the mail provider.";
}

/**
 * The stored reason as the customer reads it. What is stored may be a
 * provider's raw answer or an error of ours, so only sentences we wrote are
 * repeated; anything else becomes a plain one. The raw text stays on the
 * mailing's record and in the log.
 */
export function plainMailFailure(reason: string | null | undefined): string {
  const text = (reason ?? "").trim();
  const partial = /^(?:partially sent: )?(\d+) of (\d+) piece\(s\)/.exec(text);
  if (!partial) return plainCause(text);
  const cause = text.includes(" — ") ? text.slice(text.indexOf(" — ") + 3) : "";
  return `${partial[1]} of ${partial[2]} pieces were mailed. ${plainCause(cause)}`;
}
