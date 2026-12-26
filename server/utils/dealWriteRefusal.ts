import type { Response } from "express";
import { Errors } from "./errors";
import { closingBlockedSentence, DealClosingItemsOpenError, DealTransitionRefusedError, DealVersionConflictError } from "../storage/dealRepo";

/**
 * The one answer a route gives when the deal repository refuses a write:
 * because the deal moved on under it (DEFECT-0276 (2)), or because the write
 * would close a deal whose required closing items are open. Returns true when it
 * answered, so a catch block reads:
 *
 *     } catch (err) {
 *       if (answerDealWriteRefusal(res, err)) return;
 *       …
 *     }
 *
 * The first two refusals are 409, not 400 and not 500:
 * - `DealVersionConflictError`: the row is no longer the version the write
 *   was made against (a named version, or the stage the state machine read).
 * - `DealTransitionRefusedError`: every route checks the transition before
 *   it writes, so the repository refusing it means the stage changed between
 *   that check and the write.
 *
 * The third is 400, and its message names what is missing:
 * - `DealClosingItemsOpenError`: the closing gate, which only the repository
 *   runs for most writers, so this is where they answer it.
 *
 * Before this, one route matched the old plain `Error` by its text and
 * answered 400, and every other route that writes a deal answered 500 —
 * telling the customer the server broke when someone else had simply moved
 * the deal first. `tests/unit/dealWriteConflictsAnswer409.test.ts` holds
 * every route that calls the repository's deal writers to this helper.
 */
export function answerDealWriteRefusal(res: Response, err: unknown): boolean {
  if (err instanceof DealVersionConflictError) {
    Errors.conflict(res, err.message, { dealId: err.dealId });
    return true;
  }
  if (err instanceof DealTransitionRefusedError) {
    Errors.conflict(res, `${err.refusal}. The deal changed after you opened it. Reload it and try again.`, { dealId: err.dealId });
    return true;
  }
  if (err instanceof DealClosingItemsOpenError) {
    Errors.badRequest(res, closingBlockedSentence(err.blocked), { blocked: err.blocked });
    return true;
  }
  return false;
}
