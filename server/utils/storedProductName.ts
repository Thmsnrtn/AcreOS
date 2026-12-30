import { PRODUCT_NAME } from "@shared/brand";

/** Every earlier name of the product, oldest first. */
const EARLIER_NAMES = ["AcreOS", "Eighty Chains"] as const;

/**
 * Stored text written before the product was renamed.
 *
 * Some rows hold a sentence this app wrote itself: a column default, a seeded
 * template note, a seeded flag description, the seeded ad brand profile. Those
 * rows are not rewritten. Reads pass the value through here, and a value that
 * is EXACTLY one we wrote, under any earlier name, is shown with the current
 * name. Anything a person typed or edited, even by one character, comes back
 * unchanged.
 */
const STORED_DEFAULTS: ReadonlyArray<(name: string) => string> = [
  // white_label_configs.footer_text column default
  (name) => `Powered by ${name}`,
  // cc_r_templates.notes, seeded with the generic covenants template
  (name) => `GENERIC TEMPLATE — review with a licensed attorney before recording. ${name} does not warrant fitness for any specific jurisdiction.`,
  // platform_feature_flags.description, seeded for feature_avm
  (name) => `${name} Valuation Model – automated property AVM`,
  // brand_profiles.display_name and one selling point, seeded for our own ads
  (name) => name,
  (name) => `Pax helps investigate records and prepare work inside ${name}`,
];

const RENAMED_DEFAULTS: ReadonlyMap<string, string> = new Map(
  EARLIER_NAMES.flatMap((earlier) => STORED_DEFAULTS.map((text) => [text(earlier), text(PRODUCT_NAME)] as const)),
);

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

/** Pax's signatures as stored on ticket replies written before a rename. */
export const EARLIER_SUPPORT_SIGNATURES: readonly string[] = EARLIER_NAMES.flatMap((name) => [`Pax (${name} Support)`, `${name} Support (AI)`]);
