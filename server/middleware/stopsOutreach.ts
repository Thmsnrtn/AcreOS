/**
 * Stopping outreach is always allowed.
 *
 * While an account is read-only (a paused subscription, a payment far past
 * due) its changes are refused, and that used to include turning off the very
 * sequence the customer wanted to stop. Held work goes out when the account is
 * back, so a customer who cannot stop it is only being made to wait for it.
 *
 * The exemption is for the STOPPING direction only. Most of these paths also
 * start or edit, so the path is not enough: the body must say exactly "stop"
 * and nothing else. `{ isActive: false }` passes; `{ isActive: true }`, an
 * empty body on a toggle, or `{ isActive: false, name: "…" }` does not.
 *
 * Each rule is a verified mutating route. Who may use it is still decided by
 * the route's own permission checks, which run after this.
 */
import type { Request } from "express";
import { z } from "zod";

/** Nothing in the body that could do more than stop: at most a reason. */
const reasonOnly = z.object({ reason: z.string().optional() }).strict();
const turnOff = z.object({ isActive: z.literal(false) }).strict();

interface StopRule {
  method: "POST" | "PUT" | "PATCH";
  /** `:id` stands for one number; every other segment must match exactly. */
  path: string;
  body: z.ZodType;
}

const STOP_RULES: readonly StopRule[] = [
  { method: "PUT", path: "/api/sequences/:id", body: turnOff },
  { method: "POST", path: "/api/enrollments/:id/pause", body: reasonOnly },
  { method: "POST", path: "/api/enrollments/:id/cancel", body: reasonOnly },
  { method: "PUT", path: "/api/campaigns/:id", body: z.object({ status: z.literal("paused") }).strict() },
  { method: "PUT", path: "/api/workflows/:id", body: turnOff },
  { method: "POST", path: "/api/workflows/:id/toggle", body: turnOff },
  { method: "POST", path: "/api/scheduled-tasks/:id/pause", body: reasonOnly },
  // A mailing still waiting, and an offer letter taken back out of the queue.
  {
    method: "POST",
    path: "/api/outreach/mail/cancel/:id",
    body: z.object({ reason: z.string().optional(), shipmentDebitKey: z.string().optional() }).strict(),
  },
  { method: "PUT", path: "/api/offer-letters/:id", body: z.object({ status: z.literal("draft") }).strict() },
  // Do not contact: the button on the lead, and the plain field.
  {
    method: "PATCH",
    path: "/api/leads/:id/consent",
    body: z.object({
      tcpaConsent: z.literal(false),
      optOutReason: z.string().optional(),
      consentSource: z.string().optional(),
    }).strict(),
  },
  { method: "PUT", path: "/api/leads/:id", body: z.object({ doNotContact: z.literal(true) }).strict() },
  {
    method: "POST",
    path: "/api/leads/bulk-update",
    body: z.object({ ids: z.array(z.number()), updates: z.object({ doNotContact: z.literal(true) }).strict() }).strict(),
  },
  // The customer's own Pause button for everything Pax runs.
  { method: "POST", path: "/api/pax/pause", body: z.object({ until: z.string(), timeZone: z.string().optional() }).strict() },
];

function pathMatches(path: string, pattern: string): boolean {
  const actual = path.replace(/\/$/, "").split("/");
  const want = pattern.split("/");
  return want.length === actual.length && want.every((seg, i) => (seg === ":id" ? /^\d+$/.test(actual[i]) : seg === actual[i]));
}

/** Does this request stop outreach and do nothing else? */
export function requestOnlyStopsOutreach(req: Pick<Request, "method" | "baseUrl" | "path" | "body">): boolean {
  // Inside a mounted router (`/api/pax`) `path` is only what follows the mount.
  const path = `${req.baseUrl ?? ""}${req.path ?? ""}`;
  return STOP_RULES.some(
    (rule) => rule.method === req.method && pathMatches(path, rule.path) && rule.body.safeParse(req.body ?? {}).success,
  );
}
