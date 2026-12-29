/**
 * An email to the unsubscribe address in our List-Unsubscribe header. Some mail
 * programs send one when a person presses their Unsubscribe button.
 *
 * The code in the subject says whose address stops. The sender line does not:
 * anybody can write one.
 */
import { logger } from "../utils/logger";
import { honourUnsubscribeToken } from "./emailOptOut";

const UNSUBSCRIBE_ADDRESS = /(?:^|[<\s,:])(?:inbox\+)?unsubscribe@/i;
/** "%20" is the space of our own header, from a mail program that did not decode it. */
const CODE = /(?:^|%20|[^a-f0-9])([a-f0-9]{64})(?![a-f0-9])/i;

/** Null when the email is not addressed to it. Throws when the request could not be written. */
export async function unsubscribeByEmail(
  toAddresses: string[],
  email: { subject?: string; messageId?: string },
): Promise<{ success: boolean; error?: string } | null> {
  if (!toAddresses.some((to) => UNSUBSCRIBE_ADDRESS.test(to))) return null;
  const token = CODE.exec(email.subject ?? "")?.[1].toLowerCase();
  const stopped = token
    ? await honourUnsubscribeToken(token, { reason: "unsubscribe_by_email", how: "They sent an email to unsubscribe.", messageId: email.messageId })
    : null;
  if (stopped) return { success: true };
  logger.warn("Email to the unsubscribe address without a code we issued; nobody was opted out");
  return { success: false, error: "Unknown unsubscribe code" };
}
