/**
 * A dispatch request the queue will not take as given — the caller can fix it.
 *
 * Import-free on purpose: the route answers it by `instanceof` with its own
 * copy, and a test that replaces the queue module can still throw the real
 * class. Everything else enqueueDispatch throws (an insert that returned no
 * id, a conflict with no row behind it, a driver error) is a fault, not a
 * refusal, and is answered as one.
 */
export type DispatchInputRule = "cost_not_positive" | "cost_over_ceiling" | "timeout_not_positive" | "prompt_empty";

export class DispatchInputRefusal extends Error {
  constructor(
    readonly rule: DispatchInputRule,
    message: string,
  ) {
    super(message);
    this.name = "DispatchInputRefusal";
  }
}
