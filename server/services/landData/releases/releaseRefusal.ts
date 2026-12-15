/**
 * The release pointer's refusals, typed.
 *
 * The pointer core (releasePointer.ts) refuses a move it must not make —
 * a corrupt history, a move with no actor or reason, a promotion of a release
 * that was current before, a rollback with nowhere to go. Those used to be
 * plain `Error("refused: …")`, and the founder routes recognised them by the
 * message prefix and sent the message back as the response. A refusal is now
 * a ReleaseRefusedError carrying a closed `code`; a route answers it by CLASS
 * with the fixed copy for that code, never with the thrown text.
 *
 * No database import here, so a test that mocks the store still sees the
 * real class.
 */

export type ReleaseRefusalCode =
  | "history_invalid"
  | "invalid_instant"
  | "missing_actor"
  | "missing_reason"
  | "predates_last"
  | "not_a_release_id"
  | "unknown_release"
  | "promoted_before"
  | "nothing_promoted"
  | "no_earlier_release"
  | "already_current"
  | "never_current";

/** What a route says for each refusal — fixed copy, no thrown text. */
export const RELEASE_REFUSAL_COPY: Readonly<Record<ReleaseRefusalCode, string>> = Object.freeze({
  history_invalid: "The release history failed verification, so nothing was moved.",
  invalid_instant: "The move has no valid time.",
  missing_actor: "A pointer move must name who made it.",
  missing_reason: "A pointer move must say why.",
  predates_last: "A pointer move cannot be dated before the entry before it.",
  not_a_release_id: "That is not a release id.",
  unknown_release: "That release is not stored — a pointer only ever names a stored release.",
  promoted_before: "That release was current before. Return to it with rollback, which keeps its name.",
  nothing_promoted: "Nothing has been promoted yet, so there is nothing to roll back.",
  no_earlier_release: "The current release is the first ever promoted — there is no earlier release to roll back to.",
  already_current: "That release is already current.",
  never_current: "That release was never current — rollback only returns to a release that was.",
});

export class ReleaseRefusedError extends Error {
  /**
   * `message` is the detailed text for logs and tests; it is never sent.
   * `releaseId` is the release the refusal is about, when there is one.
   */
  constructor(
    readonly code: ReleaseRefusalCode,
    message: string,
    readonly releaseId?: string,
  ) {
    super(message);
    this.name = "ReleaseRefusedError";
  }
}
