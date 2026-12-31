/**
 * Where a tenant lands after paying rent by card, or leaving without paying.
 *
 * They used to land on the landlord's own Leases page, behind a sign-in they do
 * not have. This page needs none, so its address carries a signed code that
 * only says which landlord it is for: no lease, no tenant, no amount. A code
 * that was not made here gets a page that names nobody.
 */
import { escapeHtml } from "../seo/serverHead";
import { plainPage } from "../../utils/plainPage";
import { makeSigningToken, verifySigningToken } from "../signingTokens";

/** What the signature is over, beside the landlord's id. No document has a signer with this name. */
const PURPOSE = "rent-payment-return";

export function rentReturnUrl(origin: string, organizationId: number): string {
  return `${origin}/rent-payment/${organizationId}-${makeSigningToken(organizationId, PURPOSE)}`;
}

/** The landlord a code was made for, or null when it was not made here. */
export function landlordOfRentReturn(code: string): number | null {
  const [, id, signature] = /^(\d{1,9})-(.+)$/.exec(code) ?? [];
  if (!id || !verifySigningToken(Number(id), PURPOSE, signature)) return null;
  return Number(id);
}

/** `landlordName` undefined means the code was not made here: the page then claims nothing. */
export function renderRentReturnPage(p: { landlordName: string | null | undefined; left: boolean }): string {
  const landlord = p.landlordName?.trim() || "your landlord";
  let title = "Thank you";
  let text = `Your card payment to ${landlord} was made through Stripe. It can take a few minutes to show on their records. If you have a question about your rent, contact them directly.`;
  if (p.landlordName === undefined) {
    title = "This page has nothing to show";
    text = "To ask about a rent payment, contact your landlord.";
  } else if (p.left) {
    title = "You left before paying";
    text = `No payment was taken. To pay, open the link ${landlord} sent you again. If it no longer works, ask them for a new one.`;
  }
  return plainPage(title, `<p>${escapeHtml(text)}</p>`);
}
