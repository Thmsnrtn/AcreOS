/**
 * The founder-ask refusals, kept in a db-free module so a route can answer
 * them by class rather than by searching the thrown text.
 *
 *   not_found        → no ask with that id (404)
 *   not_open         → the ask is already answered, timed out or superseded (409)
 *   stale_version    → the card changed after it was shown (409)
 *   version_required → a yes/no or acting ask was answered without naming the
 *                      version that was shown (400)
 *   invalid_answer   → the answer does not fit the ask's format (400)
 *   reason_required  → a supersede without a reason (400)
 *   lost_race        → the guarded write matched no open row: the ask was
 *                      answered, superseded or rewritten between the read and
 *                      the write, so nothing was recorded (409)
 *
 * The thrown message is unchanged from the plain Error it replaces, so a
 * caller that logs it keeps the same words.
 */
export type FounderAskRefusalCode =
  | "not_found"
  | "not_open"
  | "stale_version"
  | "version_required"
  | "invalid_answer"
  | "reason_required"
  | "lost_race";

export class FounderAskRefusal extends Error {
  constructor(
    readonly code: FounderAskRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "FounderAskRefusal";
  }
}

/** Fixed copy a route answers with, one line per refusal. */
export const FOUNDER_ASK_REFUSAL_COPY: Record<FounderAskRefusalCode, string> = {
  not_found: "There is no ask with that id.",
  not_open: "This ask is no longer open, so it cannot be answered or superseded.",
  stale_version: "This ask changed after it was shown. Reload it and review the current version.",
  version_required: "This ask must be answered against the version that was shown. Reload it and answer again.",
  invalid_answer: "That answer does not fit the ask's answer format.",
  reason_required: "A reason is required to supersede an ask.",
  lost_race: "This ask was answered, superseded or changed elsewhere, so nothing was recorded. Reload and review.",
};

/**
 * Thrown AFTER an approval was recorded, when the approved move could not be
 * enqueued. This is not a refusal: the ask is answered, and the action it
 * approved has not been queued. A route answers it with fixed copy that says
 * both halves, so a reader never retries an answer that already landed.
 */
export class ApprovedAskNotQueuedError extends Error {
  readonly code = "recorded_not_queued" as const;
  constructor(
    readonly askId: number,
    message: string,
  ) {
    super(message);
    this.name = "ApprovedAskNotQueuedError";
  }
}

export const APPROVED_ASK_NOT_QUEUED_COPY =
  "Your answer was recorded, but the approved action could not be queued, so it has not run. The failure was logged.";
