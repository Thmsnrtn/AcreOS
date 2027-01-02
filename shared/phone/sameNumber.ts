/**
 * Whether two phone numbers are one line, however each is written.
 *
 * Consent to be called or texted belongs to the number it was given for, so a
 * record whose number changes loses it (services/consentStamp.ts for leads,
 * PATCH /api/tenants/:id for tenants). "(214) 555-0100" and "+1 214-555-0100"
 * are the same line: reformatting a number is not a new one.
 */
export function phoneLast10(phone: string | null | undefined): string {
  return (phone ?? "").replace(/\D/g, "").slice(-10);
}

export function isSameNumber(a: string | null | undefined, b: string | null | undefined): boolean {
  return phoneLast10(a) === phoneLast10(b);
}
