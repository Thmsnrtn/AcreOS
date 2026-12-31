/**
 * A phone number a customer bought through Settings, on their own Twilio account.
 *
 * The number texts and calls go out from is the third part of the customer's
 * saved Twilio key ("<accountSid>:<authToken>:<phoneNumber>"), and it is the
 * only one: the sender, caller ID, the A2P check and the inbound signature all
 * read it. So "Set default" writes it there. It used to set a flag on our own
 * row that nothing read, and every text went on leaving from the old number.
 */
import { getByokCredential, setByokCredential } from "../byok/key-vault";
import { twilioAccountUrl } from "../../utils/twilioIds";
import { appOrigin } from "../../utils/appOrigin";
import { logger } from "../../utils/logger";

/** Why Twilio's side of a request did not happen, in words the customer can act on. */
export class PhoneNumberRefused extends Error {}

/** Where Twilio delivers a text sent to one of the customer's numbers. */
export function inboundSmsWebhook(): string {
  return `${appOrigin()}/api/webhooks/twilio/sms`;
}

export function sameNumber(a: string | null | undefined, b: string | null | undefined): boolean {
  const last10 = (v: string | null | undefined) => (v ?? "").replace(/\D/g, "").slice(-10);
  return last10(a).length === 10 && last10(a) === last10(b);
}

interface TwilioLogin {
  accountSid: string;
  authToken: string;
}

async function callTwilio(login: TwilioLogin, numberSid: string, method: "POST" | "DELETE", body?: Record<string, string>): Promise<number> {
  try {
    const res = await fetch(twilioAccountUrl(login.accountSid, "IncomingPhoneNumbers", `${numberSid}.json`), {
      method,
      redirect: "manual",
      headers: {
        Authorization: `Basic ${Buffer.from(`${login.accountSid}:${login.authToken}`).toString("base64")}`,
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}),
    });
    if (!res.ok) logger.warn(`[Twilio] ${method} on a phone number answered ${res.status}`);
    return res.status;
  } catch (err) {
    logger.error("[Twilio] could not be reached", err instanceof Error ? err : undefined);
    return 0;
  }
}

function sayWhy(status: number, whatDidNotHappen: string): string {
  if (status === 401 || status === 403) return `Twilio didn't accept the saved login, so ${whatDidNotHappen}. Re-enter your Twilio credentials in Settings.`;
  if (status === 0 || status >= 500) return `Twilio didn't answer, so ${whatDidNotHappen}. Try again in a few minutes.`;
  return `Twilio refused, so ${whatDidNotHappen}. The number may be tied to a messaging service or a hold in your Twilio account.`;
}

/** Give the number back to Twilio. Resolves only once it is gone there; a number already gone counts. */
export async function releaseFromTwilio(login: TwilioLogin | null, numberSid: string): Promise<void> {
  if (!login) {
    throw new PhoneNumberRefused("Twilio isn't connected, so the number wasn't released and Twilio still bills you for it. Connect Twilio in Settings, or release it in your Twilio account.");
  }
  const status = await callTwilio(login, numberSid, "DELETE");
  if ((status >= 200 && status < 300) || status === 404) return;
  throw new PhoneNumberRefused(sayWhy(status, "the number wasn't released and Twilio still bills you for it"));
}

/** Send texts and calls from this number, and take the replies to it. */
export async function sendFromNumber(organizationId: number, number: { phoneNumber: string; twilioSid: string | null }): Promise<void> {
  const key = await getByokCredential({ organizationId, channel: "twilio" });
  const [accountSid, authToken, current, ...rest] = (key ?? "").split(":");
  if (!accountSid || !authToken || !current || rest.length > 0) {
    throw new PhoneNumberRefused("Twilio isn't connected. Connect it in Settings first, then choose the number.");
  }
  if (!number.twilioSid) {
    throw new PhoneNumberRefused("We don't have Twilio's record of this number, so texts can't be sent from it. Enter it with your Twilio credentials instead.");
  }
  // Asks Twilio first: this is what proves the number is on the connected
  // account, and it is where replies to it are pointed at us.
  const status = await callTwilio({ accountSid, authToken }, number.twilioSid, "POST", { SmsUrl: inboundSmsWebhook(), SmsMethod: "POST" });
  if (status === 404) throw new PhoneNumberRefused("This number isn't on the Twilio account you have connected, so your texts still go out from the old one.");
  if (status < 200 || status >= 300) throw new PhoneNumberRefused(sayWhy(status, "your texts still go out from the old number"));
  if (!sameNumber(current, number.phoneNumber)) {
    await setByokCredential({ organizationId, channel: "twilio", plaintext: `${accountSid}:${authToken}:${number.phoneNumber}` });
  }
}
