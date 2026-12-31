/**
 * The property status vocabulary (leaf module, no imports), as listed on
 * `properties.status` in shared/schema.ts.
 */
export const PROPERTY_STATUSES = [
  "prospect",
  "due_diligence",
  "offer_sent",
  "under_contract",
  "owned",
  "listed",
  "sold",
] as const;
export type PropertyStatus = (typeof PROPERTY_STATUSES)[number];

export const PROPERTY_STATUS_LABELS: Record<PropertyStatus, string> = {
  prospect: "Prospect",
  due_diligence: "Due diligence",
  offer_sent: "Offer sent",
  under_contract: "Under contract",
  owned: "Owned",
  listed: "Listed",
  sold: "Sold",
};

/**
 * Values the Properties page wrote until 2026-12-21 that were never statuses:
 * "available" by the add form and the bulk menu, "closing" by the bulk menu.
 * Both mean "not bought yet". Readers must not strand those rows; nothing may
 * write these again.
 */
const LEGACY_PRE_HELD_PROPERTY_STATUSES = ["available", "closing"] as const;

/**
 * The status a person or a file means: "Owned", "Under Contract" and
 * "due-diligence" are the stored "owned", "under_contract" and
 * "due_diligence". Null when it is none of ours, so the caller can say so
 * instead of storing a word no filter or total looks for.
 */
export function readPropertyStatus(typed: string): PropertyStatus | null {
  const word = typed.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if ((LEGACY_PRE_HELD_PROPERTY_STATUSES as readonly string[]).includes(word)) return "prospect";
  return PROPERTY_STATUSES.find((s) => s === word) ?? null;
}

/** In the acquisition pipeline, not yet held. */
const PRE_HELD_PROPERTY_STATUSES = ["prospect", "due_diligence", "offer_sent", "under_contract"] as const;

/** Every stored value that becomes "owned" when the purchase closes. */
export const BECOMES_OWNED_ON_CLOSE: readonly string[] = [
  ...PRE_HELD_PROPERTY_STATUSES,
  ...LEGACY_PRE_HELD_PROPERTY_STATUSES,
];

export type PursueOrPass = "pursue" | "pass";

/** Whether Pursue / Pass still means anything: only before a contract. */
export function canPursueOrPass(status: string | null | undefined): boolean {
  return ["prospect", "due_diligence", "offer_sent", ...LEGACY_PRE_HELD_PROPERTY_STATUSES].includes(status ?? "");
}

/**
 * The status a Pursue / Pass click leaves the property in. Pass goes back to
 * "prospect": the vocabulary has no "passed", and the decision itself is kept
 * with the due-diligence data. An offer already out is not rewritten by either.
 */
export function statusAfterDecision(status: string, decision: PursueOrPass): string {
  if (status === "offer_sent") return status;
  return decision === "pursue" ? "due_diligence" : "prospect";
}
