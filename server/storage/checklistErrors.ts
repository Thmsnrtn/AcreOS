/**
 * Typed failures for the deal checklist, due-diligence template and deal
 * handoff writes (census slice 7). Routes answer them by CLASS, never by
 * matching the message, so any other fault — a database error, a driver's
 * text — is a logged 500 rather than a 400 carrying the fault's own words.
 *
 * Kept free of database imports so a test that mocks the repository or the
 * handoff service still gets the real classes.
 */

export type ChecklistTarget =
  | "Template"
  | "Property"
  | "Deal"
  | "Checklist"
  | "Checklist item"
  | "Handoff";

/**
 * The template, property, deal, checklist, checklist item or handoff a write
 * names does not exist in the caller's organization. Answered 404.
 *
 * "Checklist item" is D-7a: both checklist-item toggles used to `map` over the
 * items and save the result, so an id that matched nothing answered 200 with
 * nothing changed. They now refuse before writing.
 */
export class ChecklistTargetNotFoundError extends Error {
  constructor(
    readonly entity: ChecklistTarget,
    message: string = `${entity} not found`,
  ) {
    super(message);
    this.name = "ChecklistTargetNotFoundError";
  }
}

/**
 * A handoff cannot be completed while required checklist items are open. A
 * business refusal, not a fault: the route answers 400 with fixed copy and
 * `incompleteLabels` (the org's own checklist labels) as details. The message
 * below is for logs.
 */
export class HandoffIncompleteError extends Error {
  constructor(readonly incompleteLabels: string[]) {
    super(
      `Cannot complete handoff — ${incompleteLabels.length} required checklist item(s) incomplete: ${incompleteLabels.join(", ")}`,
    );
    this.name = "HandoffIncompleteError";
  }
}
