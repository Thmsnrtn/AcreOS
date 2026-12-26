/**
 * Contact-identity dedupe for lead imports: a row with no parcel number is a
 * person, and this decides whether that person is already a lead.
 *
 * The same email or phone is the same person. The same NAME alone is not: two
 * John Smiths with their own emails are two people, and skipping the second
 * lost them. A name match is a duplicate only when the row brings no email,
 * phone or street address the existing lead lacks, so skipping it loses nothing.
 *
 * Someone who asked not to be contacted is held to more: their name keeps a row
 * out unless the two carry DIFFERENT details of the same kind, because letting
 * the row in makes a new, contactable lead.
 */
import { leadHasOptedOut, type OptOutFlags } from "../leadContactability";

export interface ContactFields {
  firstName?: string | null;
  lastName?: string | null;
  email?: string | null;
  phone?: string | null;
  address?: string | null;
}

/** Why an imported lead row was skipped, in the words the customer reads. Never carries a row's contents. */
export const LEAD_SKIP_REASONS = {
  parcel: "This parcel (APN, state and county) is already one of your leads",
  parcelInFile: "The same parcel appears earlier in the file",
  email: "A lead with this email is already in Eighty Chains",
  phone: "A lead with this phone number is already in Eighty Chains",
  name: "A lead with this name is already in Eighty Chains, and the row has no email, phone or address that lead doesn't have",
  optedOut: "A lead with this name asked not to be contacted",
  suppressed: "An owner at this phone, email or mailing address asked not to be contacted",
} as const;

const text = (v: string | null | undefined): string => (v ?? "").trim().replace(/\s+/g, " ").toLowerCase();
const phone = (v: string | null | undefined): string => {
  const digits = (v ?? "").replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : digits;
};

export function contactDuplicateReason(
  row: ContactFields,
  existing: ContactFields & OptOutFlags,
): (typeof LEAD_SKIP_REASONS)["email" | "phone" | "name" | "optedOut" | "suppressed"] | null {
  const optedOut = leadHasOptedOut(existing);
  const details = [
    [text(row.email), text(existing.email)],
    [phone(row.phone), phone(existing.phone)],
    [text(row.address), text(existing.address)],
  ];
  const same = ([a, b]: string[]) => a !== "" && a === b;
  if (same(details[0])) return optedOut ? LEAD_SKIP_REASONS.suppressed : LEAD_SKIP_REASONS.email;
  if (same(details[1])) return optedOut ? LEAD_SKIP_REASONS.suppressed : LEAD_SKIP_REASONS.phone;

  const sameName = text(row.lastName) !== "" && text(row.firstName) === text(existing.firstName) && text(row.lastName) === text(existing.lastName);
  if (!sameName) return null;
  if (optedOut) return details.some(([a, b]) => a !== "" && b !== "" && a !== b) ? null : LEAD_SKIP_REASONS.optedOut;
  return details.some(([a, b]) => a !== "" && a !== b) ? null : LEAD_SKIP_REASONS.name;
}
