/**
 * What a campaign response is, in one place.
 *
 * A response is a LOGGED reply: a distinct lead the campaign was sent to who
 * has a reply on record inside the window after the send. Nothing infers a
 * reply from an edit to the lead. Eighty Chains cannot see a call to the customer's
 * own phone, so a count of zero means "none logged", never "nobody replied":
 * surfaces say that instead of printing a 0% rate.
 *
 * Product default recorded 2026-12-21 (docs/company/next-moves/
 * 2026-12-21-counts-that-mean-what-they-say.md). The query is
 * `server/storage/campaignReplies.ts`.
 */

/** A reply counts for a send when it is logged within this many days after it. */
export const CAMPAIGN_REPLY_WINDOW_DAYS = 30;

/** Shown where a count would be when no reply has been logged. */
export const NO_REPLIES_LOGGED = "None logged";

/** One plain sentence saying what is counted. */
export function campaignRepliesCountedSentence(): string {
  return (
    "Responses are counted only when they are logged: a text or email that comes back into Eighty Chains, " +
    `or a call result you record from your phone, within ${CAMPAIGN_REPLY_WINDOW_DAYS} days of the send.`
  );
}

/** "3.2%", or null when no reply is logged or nothing was sent: no rate is known. */
export function campaignReplyRate(replies: number, sent: number): number | null {
  return replies > 0 && sent > 0 ? (replies / sent) * 100 : null;
}
