/**
 * Can this workflow make the org send — or spend?
 *
 * A workflow runs on the org's behalf. A `send_email` step emails a contact
 * from the org's connected account; a `run_agent_skill` step can run any
 * registered skill, and the registry holds skills that send email, start a
 * collection sequence or spend credits on enrichment. Building or running a
 * workflow with such a step is the same act as sending a campaign, so the
 * server lets only roles that may create a campaign do it, and the workflow
 * builder says so before the click.
 *
 * Every step is presumed to send UNLESS it is one of the steps that act only
 * inside AcreOS. That is the allowlist the rule rests on: a step type added
 * later is treated as sending until someone decides otherwise here.
 * Conditional steps are read through both branches. Anything that is not a
 * well-formed list of steps is presumed to send (refuse when unsure).
 *
 * Browser-safe: the workflow builder imports it too, so the screen and the
 * server read the same rule.
 */

/** Step types that act only inside AcreOS: no message leaves, no credit is spent. */
const WORKFLOW_INTERNAL_ACTION_TYPES: ReadonlySet<string> = new Set([
  "create_task",
  "update_record",
  "send_notification", // an in-app notification to the org's own team
  "delay",
]);

export function workflowCanSend(actions: unknown): boolean {
  if (actions === undefined || actions === null) return false;
  if (!Array.isArray(actions)) return true;
  for (const step of actions) {
    if (!step || typeof step !== "object") return true;
    const { type, config } = step as { type?: unknown; config?: unknown };
    if (type === "conditional") {
      const branches = (config ?? {}) as { ifTrue?: unknown; ifFalse?: unknown };
      if (workflowCanSend(branches.ifTrue) || workflowCanSend(branches.ifFalse)) return true;
      continue;
    }
    if (typeof type !== "string" || !WORKFLOW_INTERNAL_ACTION_TYPES.has(type)) return true;
  }
  return false;
}
