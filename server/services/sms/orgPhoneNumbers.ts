/**
 * A phone number a customer bought through Settings, on their own Twilio account.
 *
 * The number texts and calls go out from is the third part of the customer's
 * saved Twilio key ("<accountSid>:<authToken>:<phoneNumber>"), and it is the
 * only one: the sender, caller ID, the A2P check and the inbound signature all
 * read it. So "Set default" writes it there. It used to set a flag on our own
 * row that nothing read, and every text went on leaving from the old number.
 *
 * It is also how an incoming text finds its organization, so replacing it must
 * not lose the old one: people texted before the change answer the old number,
 * and some of them answer STOP. Every change of number goes through
 * `saveTwilioConnection`, which keeps the old one as a number of the customer's.
 */
import { connectedTwilioNumbers, getByokCredential, setByokCredential } from "../byok/key-vault";
import type { ByokCredentialMetadata } from "../byok/key-vault";
import { storage } from "../../storage";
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

interface TwilioNumber {
  sid: string;
  phone_number: string;
  friendly_name?: string;
  capabilities?: { sms?: boolean; mms?: boolean; voice?: boolean };
}

async function callTwilio(login: TwilioLogin, url: string, method: "GET" | "POST" | "DELETE", body?: Record<string, string>): Promise<{ status: number; numbers: TwilioNumber[] }> {
  try {
    const res = await fetch(url, {
      method,
      redirect: "manual",
      headers: {
        Authorization: `Basic ${Buffer.from(`${login.accountSid}:${login.authToken}`).toString("base64")}`,
        ...(body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(body ? { body: new URLSearchParams(body).toString() } : {}),
    });
    if (!res.ok) logger.warn(`[Twilio] ${method} on a phone number answered ${res.status}`);
    const numbers = method === "GET" && res.ok ? (await res.json()).incoming_phone_numbers : [];
    if (!Array.isArray(numbers)) throw new Error("no list of numbers in the answer");
    return { status: res.status, numbers };
  } catch (err) {
    logger.error("[Twilio] gave no usable answer", err instanceof Error ? err : undefined);
    return { status: 0, numbers: [] };
  }
}

const numberUrl = (login: TwilioLogin, numberSid: string) => twilioAccountUrl(login.accountSid, "IncomingPhoneNumbers", `${numberSid}.json`);

function sayWhy(status: number, whatDidNotHappen: string): string {
  if (status === 401 || status === 403) return `Twilio didn't accept the saved login, so ${whatDidNotHappen}. Re-enter your Twilio credentials in Settings.`;
  if (status === 0 || status >= 500) return `Twilio didn't answer, so ${whatDidNotHappen}. Try again in a few minutes.`;
  return `Twilio refused, so ${whatDidNotHappen}. The number may be tied to a messaging service or a hold in your Twilio account.`;
}

/** Why a number was not bought, or that nobody can say: an unclear answer may still be a purchase. */
export function whyNotBought(status: number): string {
  if (status === 401 || status === 403) return sayWhy(status, "nothing was bought");
  if (status >= 400 && status < 500 && status !== 408) return "Twilio didn't sell us this number, so nothing was bought. It may have just been taken: search again.";
  return "Twilio didn't give a clear answer, so the number may have been bought. Check your Twilio account before you try again.";
}

/**
 * Give the number back to Twilio. False when the connected account doesn't have
 * it: released there already, or on another account that still bills for it.
 */
export async function releaseFromTwilio(login: TwilioLogin | null, numberSid: string): Promise<boolean> {
  if (!login) {
    throw new PhoneNumberRefused("Twilio isn't connected, so the number wasn't released and Twilio still bills you for it. Connect Twilio in Settings, or release it in your Twilio account.");
  }
  const { status } = await callTwilio(login, numberUrl(login, numberSid), "DELETE");
  if (status === 404) return false;
  if (status >= 200 && status < 300) return true;
  throw new PhoneNumberRefused(sayWhy(status, "the number wasn't released and Twilio still bills you for it"));
}

/**
 * Keep the number being replaced on the customer's list, so a text to it still
 * finds them. Only a number on this Twilio account: a text to any other is
 * signed with a login we no longer hold.
 */
async function keepNumber(organizationId: number, login: TwilioLogin, phoneNumber: string, unchanged: string): Promise<void> {
  const listed = await storage.getProvisionedPhoneNumbers(organizationId);
  if (listed.some((row) => row.status === "active" && sameNumber(row.phoneNumber, phoneNumber))) return;
  const digits = phoneNumber.replace(/\D/g, "");
  const url = new URL(twilioAccountUrl(login.accountSid, "IncomingPhoneNumbers.json"));
  url.searchParams.set("PhoneNumber", digits.length === 10 ? `+1${digits}` : `+${digits}`);
  const { status, numbers } = await callTwilio(login, url.toString(), "GET");
  if (status < 200 || status >= 300) throw new PhoneNumberRefused(sayWhy(status, unchanged));
  const found = numbers.find((n) => sameNumber(n.phone_number, phoneNumber));
  if (!found) return;
  await storage.createProvisionedPhoneNumber({
    organizationId,
    phoneNumber: found.phone_number,
    twilioSid: found.sid,
    friendlyName: found.friendly_name ?? null,
    capabilities: { sms: found.capabilities?.sms ?? false, mms: found.capabilities?.mms ?? false, voice: found.capabilities?.voice ?? false },
    status: "active",
    isDefault: false,
  });
}

/** The one way a customer's Twilio login, and with it their sending number, is changed. */
export async function saveTwilioConnection(
  organizationId: number,
  next: TwilioLogin & { phoneNumber: string },
  unchanged = "nothing was changed",
): Promise<ByokCredentialMetadata> {
  // Asked of every earlier connection to this account, not only a live one:
  // disconnecting first is a change of number too, and so is going to another
  // account and coming back with a new number.
  for (const { accountSid, phoneNumber } of await connectedTwilioNumbers(organizationId)) {
    if (accountSid === next.accountSid && !sameNumber(phoneNumber, next.phoneNumber)) await keepNumber(organizationId, next, phoneNumber, unchanged);
  }
  return setByokCredential({ organizationId, channel: "twilio", plaintext: `${next.accountSid}:${next.authToken}:${next.phoneNumber}` });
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
  const login = { accountSid, authToken };
  const unchanged = "your texts still go out from the old number";
  const { status } = await callTwilio(login, numberUrl(login, number.twilioSid), "POST", { SmsUrl: inboundSmsWebhook(), SmsMethod: "POST" });
  if (status === 404) throw new PhoneNumberRefused("This number isn't on the Twilio account you have connected, so your texts still go out from the old one.");
  if (status < 200 || status >= 300) throw new PhoneNumberRefused(sayWhy(status, unchanged));
  if (!sameNumber(current, number.phoneNumber)) await saveTwilioConnection(organizationId, { ...login, phoneNumber: number.phoneNumber }, unchanged);
}
