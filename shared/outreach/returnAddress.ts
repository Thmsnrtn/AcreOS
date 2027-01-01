/** The parts of a saved return address that are printed on the piece and checked with the mail provider. */
export const RETURN_ADDRESS_FIELDS = [
  "companyName",
  "addressLine1",
  "addressLine2",
  "city",
  "state",
  "zipCode",
  "country",
] as const;

export type ReturnAddress = Record<(typeof RETURN_ADDRESS_FIELDS)[number], string>;

/** Those parts, trimmed; no second line reads as "". */
export function returnAddressOf(identity: {
  [K in keyof ReturnAddress]?: string | null;
}): ReturnAddress {
  const at = (f: keyof ReturnAddress) => (identity[f] ?? "").trim();
  return {
    companyName: at("companyName"),
    addressLine1: at("addressLine1"),
    addressLine2: at("addressLine2"),
    city: at("city"),
    state: at("state"),
    zipCode: at("zipCode"),
    country: at("country"),
  };
}
