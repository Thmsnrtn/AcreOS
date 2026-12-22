/**
 * An acquired note's Reg Z scope facts — the operator's own declarations.
 *
 * `isConsumerPurpose` and `collateralIsDwelling` on `acquired_notes` say
 * whether the loan was borrowed for personal, family or household purposes
 * and whether its collateral is a dwelling. The periodic-statement predicate
 * (server/services/periodicStatements/predicate.ts) reads them at Gates 1–2:
 * a note that is not both is out of §1026.41 scope. Like the servicing
 * arrangement, these are records of what the operator declares from the loan
 * documents, not determinations Eighty Chains makes.
 *
 * Data only — browser-safe. Shared by the commit route, the per-note PATCH
 * and the two client controls so the questions cannot drift between them.
 */

export interface NoteScopeDeclaration {
  isConsumerPurpose: boolean;
  collateralIsDwelling: boolean;
}

export const NOTE_SCOPE_QUESTIONS: ReadonlyArray<{
  key: keyof NoteScopeDeclaration;
  legend: string;
  detail: string;
  yesLabel: string;
  noLabel: string;
}> = [
  {
    key: "isConsumerPurpose",
    legend: "Were these loans borrowed for personal, family, or household purposes?",
    detail: "The borrower's purpose when the loan was made, as the loan documents state it — not what the money later went to.",
    yesLabel: "Yes — consumer purpose",
    noLabel: "No — business or other purpose",
  },
  {
    key: "collateralIsDwelling",
    legend: "Is the collateral for these loans a dwelling?",
    detail: "A structure designed to be occupied as a dwelling (a 1-to-4 family home, condo, or manufactured home on the land), as the security instrument describes it.",
    yesLabel: "Yes — secured by a dwelling",
    noLabel: "No — not a dwelling",
  },
];

/** The one sentence that says what the answers turn on — shown beside every control. */
export const NOTE_SCOPE_EFFECT =
  "Eighty Chains prepares periodic statements only for consumer-purpose loans secured by a dwelling. These are your declarations from the loan documents — Eighty Chains does not determine them for you.";

export function isNoteScopeDeclaration(v: unknown): v is NoteScopeDeclaration {
  if (typeof v !== "object" || v === null) return false;
  const d = v as Record<string, unknown>;
  return typeof d.isConsumerPurpose === "boolean" && typeof d.collateralIsDwelling === "boolean";
}
