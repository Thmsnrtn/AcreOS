/**
 * Stored text written before the product was renamed.
 *
 * Some rows hold a sentence this app wrote itself: a column default, a seeded
 * template note, a seeded flag description, the seeded ad brand profile. Those
 * rows are not rewritten. Reads pass the value through here, and a value that
 * is EXACTLY one we wrote is shown with the current name. Anything a person
 * typed or edited, even by one character, comes back unchanged.
 */
const RENAMED_DEFAULTS: ReadonlyMap<string, string> = new Map([
  // white_label_configs.footer_text column default
  ["Powered by AcreOS", "Powered by Eighty Chains"],
  // cc_r_templates.notes, seeded with the generic covenants template
  [
    "GENERIC TEMPLATE — review with a licensed attorney before recording. AcreOS does not warrant fitness for any specific jurisdiction.",
    "GENERIC TEMPLATE — review with a licensed attorney before recording. Eighty Chains does not warrant fitness for any specific jurisdiction.",
  ],
  // platform_feature_flags.description, seeded for feature_avm
  ["AcreOS Valuation Model – automated property AVM", "Eighty Chains Valuation Model – automated property AVM"],
  // brand_profiles.display_name and one selling point, seeded for our own ads
  ["AcreOS", "Eighty Chains"],
  [
    "Pax helps investigate records and prepare work inside AcreOS",
    "Pax helps investigate records and prepare work inside Eighty Chains",
  ],
]);

/** The stored text, or the current wording when it is exactly an old default of ours. */
export function currentStoredText<T extends string | null | undefined>(stored: T): T | string {
  return typeof stored === "string" ? (RENAMED_DEFAULTS.get(stored) ?? stored) : stored;
}

/** Our own ad brand profile with its seeded name and selling points brought up to date. */
export function currentBrandNames<P extends { displayName: string; usps: string[] }>(profile: P): P {
  return {
    ...profile,
    displayName: currentStoredText(profile.displayName),
    usps: profile.usps.map((usp) => currentStoredText(usp)),
  };
}

/** Pax's signature as stored on ticket replies written before the rename. */
export const EARLIER_SUPPORT_SIGNATURES = ["Pax (AcreOS Support)", "AcreOS Support (AI)"] as const;
