/**
 * Small, pure rules behind the Leases page (`/leases`): which tabs and hints a
 * business type is shown, the state choices on the New lease form, and how a
 * server refusal is put to the operator.
 *
 * Kept out of the page so each rule can be tested on its own and so the page,
 * the Units tab and the tests all read ONE answer.
 */

/** The business type that records nightly stays (the Bookings tab). */
const NIGHTLY_STAY_TYPES: readonly string[] = ["short_term_rental"];

/** The business type that works with park pads (the park-underwrite hint). */
const PARK_TYPES: readonly string[] = ["mobile_home"];

/**
 * Bookings records nightly stays by hand. Only a short-term-rental book uses
 * it; every other rental type has leases, not stays. An unknown business type
 * (still loading, or never set) is not shown the tab — a surface that does not
 * belong to you should not flash on while the page works out who you are.
 */
export function showsBookingsTab(businessType: string | null | undefined): boolean {
  return !!businessType && NIGHTLY_STAY_TYPES.includes(businessType);
}

/** The mobile-home underwrite hint belongs to the mobile-home desk alone. */
export function showsParkUnderwriteHint(businessType: string | null | undefined): boolean {
  return !!businessType && PARK_TYPES.includes(businessType);
}

/** Two-letter codes the lease route accepts (it requires exactly two letters). */
export const LEASE_STATE_CODES = [
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA",
  "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM",
  "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA",
  "WV", "WI", "WY",
] as const;

/** The state to start the form on once a property is chosen, else keep the current one. */
export function stateForProperty(propertyState: string | null | undefined, current: string): string {
  const code = (propertyState ?? "").trim().toUpperCase();
  return (LEASE_STATE_CODES as readonly string[]).includes(code) ? code : current;
}

/** The field names the lease route validates, in the words the form uses. */
const FIELD_WORDS: Record<string, string> = {
  propertyId: "property",
  unitLabel: "unit label",
  unitKind: "slot kind",
  startDate: "start date",
  endDate: "end date",
  monthlyRentCents: "monthly rent",
  securityDepositCents: "security deposit",
  newStartDate: "new start date",
  newEndDate: "new end date",
  newMonthlyRentCents: "new monthly rent",
  hapPortionCents: "housing-voucher portion",
  tenantPortionCents: "tenant portion",
  state: "state",
};

function listWords(words: string[]): string {
  if (words.length <= 1) return words.join("");
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/**
 * One plain sentence for a refused lease request. The server's own message is
 * used whenever it is a sentence a person can act on (the lead-paint rule, a
 * property that is not in this account); when it only says "some fields need a
 * fix" the fields it names are spelled out instead of being dropped.
 */
export function refusalSentence(status: number, body: unknown): string {
  const b = (body && typeof body === "object" ? body : {}) as { message?: unknown; error?: unknown; details?: unknown };
  const issues = Array.isArray(b.details) ? (b.details as Array<{ path?: unknown }>) : [];
  const fields = [
    ...new Set(
      issues
        .map((i) => (Array.isArray(i?.path) ? String(i.path[0] ?? "") : ""))
        .filter(Boolean)
        .map((p) => FIELD_WORDS[p] ?? ""),
    ),
  ].filter(Boolean);
  if (status === 422 && fields.length > 0) {
    return `The lease wasn't saved — please check the ${listWords(fields)}.`;
  }
  const sent = typeof b.message === "string" ? b.message.trim() : "";
  // The route's field-validation stub names no reason; any other 422 (a lease
  // that is not ready to activate, one already active) says exactly what to do.
  const isStub = status === 422 && /^some fields need a fix:?$/i.test(sent);
  if (sent && !isStub) return /[.!?]$/.test(sent) ? sent : `${sent}.`;
  if (status === 422) return "That wasn't accepted — please check the details you entered and try again.";
  if (status === 401) return "You're signed out. Sign back in and try again.";
  if (status === 403) return "Your account doesn't have permission to do that. Ask the account owner.";
  if (status === 404) return "That property or lease isn't in your account any more.";
  if (status === 429) return "That's too many requests at once. Wait a moment and try again.";
  if (status >= 500) return "Something went wrong on our side and nothing was saved. Try again in a moment.";
  return "The request wasn't accepted, so nothing was saved. Try again.";
}

/**
 * Turn a non-OK response into an Error whose message is the plain sentence, to
 * be shown as-is. (`getErrorMessage` would replace any message containing a
 * word like "invalid" or "not found" with a generic line, hiding the reason.)
 */
export async function refusalFrom(res: Response): Promise<LeaseRefusal> {
  const body = await res.json().catch(() => null);
  const code = body?.details?.code;
  return new LeaseRefusal(refusalSentence(res.status, body), typeof code === "string" ? code : null);
}

/** A refused request: the plain sentence, plus the server's reason code when it sent one. */
export class LeaseRefusal extends Error {
  constructor(message: string, readonly code: string | null) {
    super(message);
    this.name = "LeaseRefusal";
  }
}

function csrf(): Record<string, string> {
  const m = document.cookie.match(/(?:^|;\s*)csrf_token=([^;]+)/);
  return { "Content-Type": "application/json", "x-csrf-token": decodeURIComponent(m?.[1] ?? "") };
}

/**
 * POST a lease request and return the parsed body. A refusal comes back as an
 * Error whose message is a plain sentence (see `refusalSentence`), and a
 * request that never reached the server says so — neither is left to a toast
 * that would show a bare status code or a generic line.
 */
export function postJson<T>(url: string, body: unknown): Promise<T> {
  return sendJson("POST", url, body);
}

/** The same for a PUT that replaces a whole record. */
export function putJson<T>(url: string, body: unknown): Promise<T> {
  return sendJson("PUT", url, body);
}

/** The same for a PATCH that changes one thing on a record. */
export function patchJson<T>(url: string, body: unknown): Promise<T> {
  return sendJson("PATCH", url, body);
}

/** The same for a DELETE that takes one record back. */
export function deleteJson<T>(url: string): Promise<T> {
  return sendJson("DELETE", url);
}

async function sendJson<T>(method: "POST" | "PUT" | "PATCH" | "DELETE", url: string, body?: unknown): Promise<T> {
  const res = await fetch(url, { method, credentials: "include", headers: csrf(), body: JSON.stringify(body) }).catch(() => {
    throw new Error("We couldn't reach RangeMeridian, so nothing was saved. Check your connection and try again.");
  });
  if (!res.ok) throw await refusalFrom(res);
  return res.json() as Promise<T>;
}

/** Typed year → a four-digit year that has happened. Blank is "I don't know", never an error. */
export function parseYearBuilt(text: string): { kind: "blank" } | { kind: "invalid" } | { kind: "year"; year: number } {
  const t = text.trim();
  if (t === "") return { kind: "blank" };
  const year = Number(t);
  return /^\d{4}$/.test(t) && year >= 1600 && year <= new Date().getFullYear() ? { kind: "year", year } : { kind: "invalid" };
}

/** Record the year built on the property, through the property's own update route. */
export function saveYearBuilt(propertyId: number, year: number): Promise<unknown> {
  return sendJson("PUT", `/api/properties/${propertyId}`, { yearBuilt: year });
}

/** A refusal's own sentence; anything else gets a safe plain line. */
export function refusalText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "Something went wrong and nothing was saved. Try again.";
}
