/**
 * Request-scoped marker for a customer Pax turn, read by the allowance
 * enforcement (aiAllowance.enforceAiAllowance) deep inside the AI call chain.
 *
 * Founder decision 2026-10-17 (docs/company/founder-decisions-2026-10-12.md):
 * past the shared monthly AI allowance, PURCHASED credits fund a platform-key
 * Pax turn (metered at the existing per-turn price), as does the org's own
 * key. A Pax turn route mounts `paxTurnScope()`; once the turn has passed its
 * credit check on the org's own balance, the handler calls `markPaxTurn`, and
 * the allowance then lets the call run on the platform key while the handler
 * charges the turn. Any other customer AI call past the allowance (no meter of
 * its own) is still refused, so credits are never a free pass for unmetered
 * features.
 *
 * The scope is `AsyncLocalStorage.run` per request — NOT `enterWith`, which
 * under Express leaks the store into later requests on the same server.
 * Without a scope, `markPaxTurn` does nothing and the wall stays shut (fails
 * closed). Dependency-free on purpose: aiAllowance imports it.
 *
 * The scope also remembers whether the turn delivered anything the route
 * itself cannot see: a tool that changed something, or a document answer the
 * service produced (paxMessageCount.ts, founder ruling 24).
 */
import { AsyncLocalStorage } from "node:async_hooks";

interface PaxTurnMark {
  orgId: number | null;
  creditFunded: boolean;
  delivered: boolean;
}

const store = new AsyncLocalStorage<PaxTurnMark>();

/** Run `fn` in a Pax-turn scope of its own: a turn with no request, such as a scheduled prompt. */
export function inPaxTurnScope<T>(fn: () => T): T {
  return store.run({ orgId: null, creditFunded: false, delivered: false }, fn);
}

/** Route middleware: one Pax-turn scope for this request. */
export function paxTurnScope() {
  return (_req: unknown, _res: unknown, next: () => void): void => inPaxTurnScope(next);
}

/** Mark this request's scope as a Pax turn for `orgId`. No scope → no-op. */
export function markPaxTurn(orgId: number, creditFunded: boolean): void {
  const mark = store.getStore();
  if (!mark) return;
  mark.orgId = orgId;
  mark.creditFunded = creditFunded;
}

/** The Pax-turn mark for `orgId` in the current request scope, if any. */
export function paxTurnMarkFor(orgId: number): { creditFunded: boolean } | null {
  const mark = store.getStore();
  return mark && mark.orgId === orgId ? { creditFunded: mark.creditFunded } : null;
}

/** This turn changed something, filed an ask, or produced an answer. No scope → no-op. */
export function notePaxDelivery(): void {
  const mark = store.getStore();
  if (mark) mark.delivered = true;
}

/** Whether anything was noted by `notePaxDelivery` in the current request. */
export function paxTurnDelivered(): boolean {
  return store.getStore()?.delivered === true;
}

/**
 * Run `fn` OUTSIDE any Pax-turn scope. Fire-and-forget work a turn starts
 * (memory extraction, quality scoring) must not inherit the turn's credit
 * mark: only the turn itself is credit-funded. Wrap the SCHEDULING call
 * (`detachedFromPaxTurn(() => setImmediate(...))`) so the callback captures
 * the exited context.
 */
export function detachedFromPaxTurn<T>(fn: () => T): T {
  return store.exit(fn);
}
