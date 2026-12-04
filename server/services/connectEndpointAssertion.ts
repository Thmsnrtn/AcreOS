/**
 * Standing assertion that the Stripe CONNECT webhook endpoint is what the
 * code expects (P-14 B-6).
 *
 * ── THE DEFECT CLASS ───────────────────────────────────────────────────────
 * Everything borrower-side money posting depends on one Stripe webhook
 * endpoint that is configured in Stripe, not in this repo: it must exist at
 * `${APP_URL}/api/stripe/connect/webhook`, be a CONNECT endpoint (an
 * account endpoint at the same URL receives nothing from connected
 * accounts), be enabled, and be subscribed to every event
 * `StripeConnectService.handleWebhookEvent` dispatches on
 * (`STRIPE_CONNECT_WEBHOOK_EVENTS`). The repo gates the provisioning code,
 * but a dashboard edit, a disabled endpoint or a rotated APP_URL changes
 * the LIVE endpoint with every gate green, and the first symptom is a
 * borrower payment that never posts. This module reads the live endpoint
 * list (read-only) and compares it with the code's own expectation.
 *
 * ── WHAT IT NEVER DOES ─────────────────────────────────────────────────────
 * Reads only: `webhookEndpoints.list`. It never creates, updates or deletes
 * an endpoint and never touches a connected account. Unconfigured
 * (no STRIPE_SECRET_KEY / APP_URL) is reported as "unconfigured", never as
 * healthy and never as drift. A failed read is reported as "unreadable" and
 * is never read as "no endpoint" (which would page for a Stripe outage).
 *
 * The comparator is pure; the Stripe read and the alert are injected so the
 * behaviour is provable without a network.
 */
import { logger } from "../utils/logger";
import { STRIPE_CONNECT_WEBHOOK_EVENTS } from "./stripeConnect";

const CONNECT_ENDPOINT_PATH = "/api/stripe/connect/webhook";
const CONNECT_ENDPOINT_ALERT_SOURCE = "connect_endpoint_assertion";

/** The slice of a Stripe WebhookEndpoint this assertion reads. */
export interface ObservedEndpoint {
  id: string;
  url: string;
  status: string;
  enabled_events: readonly string[];
  /**
   * The ID of the associated Connect application. Stripe's own type is
   * `string | null` and the property is ALWAYS present: null on an ACCOUNT
   * endpoint, an id on a Connect endpoint. Presence alone proves nothing.
   */
  application?: unknown;
}

export type DriftKind =
  | "no_endpoint"
  | "account_endpoint_only"
  | "disabled"
  | "missing_events";

export interface ConnectEndpointDrift {
  kind: DriftKind;
  /** critical = borrower payments are not arriving; warning = some events are not. */
  severity: "critical" | "warning";
  detail: string;
  endpointId?: string;
  missingEvents?: string[];
}

function expectedConnectEndpointUrl(appUrl: string): string {
  return `${appUrl.replace(/\/+$/, "")}${CONNECT_ENDPOINT_PATH}`;
}

/**
 * Pure comparison of the observed endpoints with the code's expectation.
 * Returns the drifts found; an empty array means the endpoint is as expected.
 * A wildcard subscription ("*") satisfies every event.
 */
function assertConnectEndpoint(
  observed: readonly ObservedEndpoint[],
  opts: { appUrl: string; expectedEvents?: readonly string[] },
): ConnectEndpointDrift[] {
  const url = expectedConnectEndpointUrl(opts.appUrl);
  const expected = opts.expectedEvents ?? STRIPE_CONNECT_WEBHOOK_EVENTS;
  const atUrl = observed.filter((e) => e.url === url);
  // Connect only when Stripe names the Connect application. `application` is
  // null on an account endpoint (never absent), so a presence test admits it.
  const connect = atUrl.filter((e) => typeof e.application === "string" && e.application.length > 0);

  if (atUrl.length === 0) {
    return [{
      kind: "no_endpoint",
      severity: "critical",
      detail: `No Stripe webhook endpoint exists at ${url}. Connected-account events (borrower payments, refunds, disputes, account updates) are not being delivered.`,
    }];
  }
  if (connect.length === 0) {
    return [{
      kind: "account_endpoint_only",
      severity: "critical",
      detail: `A Stripe webhook endpoint exists at ${url} but it is an ACCOUNT endpoint, not a Connect endpoint, so it receives nothing from connected accounts.`,
      endpointId: atUrl[0].id,
    }];
  }
  const enabled = connect.filter((e) => e.status === "enabled");
  if (enabled.length === 0) {
    return [{
      kind: "disabled",
      severity: "critical",
      detail: `The Stripe Connect endpoint at ${url} is not enabled (status "${connect[0].status}"). Stripe is not delivering to it.`,
      endpointId: connect[0].id,
    }];
  }
  // Any enabled Connect endpoint at the URL that covers every expected event
  // is healthy; otherwise report the best candidate's gap.
  const gaps = enabled.map((e) => ({
    endpoint: e,
    missing: e.enabled_events.includes("*") ? [] : expected.filter((ev) => !e.enabled_events.includes(ev)),
  }));
  if (gaps.some((g) => g.missing.length === 0)) return [];
  const best = gaps.reduce((a, b) => (b.missing.length < a.missing.length ? b : a));
  return [{
    kind: "missing_events",
    severity: "warning",
    detail: `The Stripe Connect endpoint at ${url} is not subscribed to: ${best.missing.join(", ")}. Stripe delivers nothing outside enabled_events, so the matching handlers never fire.`,
    endpointId: best.endpoint.id,
    missingEvents: best.missing,
  }];
}

export type ConnectEndpointAssertionResult =
  | { status: "unconfigured"; reason: string }
  | { status: "unreadable"; reason: string }
  | { status: "ok"; checked: number }
  | { status: "drift"; drifts: ConnectEndpointDrift[]; raised: number };

export interface ConnectEndpointAssertionDeps {
  appUrl: () => string | undefined;
  /** Reads the account's webhook endpoints; undefined when Stripe is not configured. */
  listEndpoints: () => Promise<ObservedEndpoint[] | undefined>;
  raise: (input: {
    severity: "critical" | "warning";
    source: string;
    title: string;
    detail: string;
    dedupeKey: string;
    domain: "reliability";
    citedReason: string;
    metadata: Record<string, unknown>;
  }) => Promise<unknown>;
}

const defaultDeps: ConnectEndpointAssertionDeps = {
  appUrl: () => process.env.APP_URL,
  listEndpoints: async () => {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) return undefined;
    const { default: Stripe } = await import("stripe");
    const { STRIPE_API_VERSION } = await import("../stripeClient");
    const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION, maxNetworkRetries: 2 });
    const all = await stripe.webhookEndpoints.list({ limit: 100 }).autoPagingToArray({ limit: 1000 });
    return all.map((w) => ({
      id: w.id,
      url: w.url,
      status: w.status,
      enabled_events: w.enabled_events,
      application: (w as { application?: unknown }).application,
    }));
  },
  raise: async (input) => {
    const { raiseAlert } = await import("./alertSpine");
    return raiseAlert(input);
  },
};

/** One assertion pass. Never throws: every outcome is a typed result. */
export async function runConnectEndpointAssertion(
  deps: ConnectEndpointAssertionDeps = defaultDeps,
): Promise<ConnectEndpointAssertionResult> {
  const appUrl = deps.appUrl();
  if (!appUrl) return { status: "unconfigured", reason: "APP_URL is not set" };

  let observed: ObservedEndpoint[] | undefined;
  try {
    observed = await deps.listEndpoints();
  } catch (err) {
    logger.warn("[connectEndpointAssertion] could not read Stripe webhook endpoints", {
      metadata: { error: String(err) },
    });
    return { status: "unreadable", reason: String(err).slice(0, 200) };
  }
  if (!observed) return { status: "unconfigured", reason: "STRIPE_SECRET_KEY is not set" };

  const drifts = assertConnectEndpoint(observed, { appUrl });
  if (drifts.length === 0) return { status: "ok", checked: observed.length };

  let raised = 0;
  for (const d of drifts) {
    try {
      await deps.raise({
        severity: d.severity,
        source: CONNECT_ENDPOINT_ALERT_SOURCE,
        title: `Stripe Connect webhook endpoint drift: ${d.kind}`,
        detail: d.detail,
        dedupeKey: `connect_endpoint:${d.kind}`,
        domain: "reliability",
        citedReason:
          "The Connect webhook endpoint must exist, be a Connect endpoint, be enabled and subscribe to every event handleWebhookEvent dispatches on (STRIPE_CONNECT_WEBHOOK_EVENTS).",
        metadata: { kind: d.kind, endpointId: d.endpointId, missingEvents: d.missingEvents },
      });
      raised += 1;
    } catch (err) {
      logger.error("[connectEndpointAssertion] raising the drift alert failed", err instanceof Error ? err : undefined, {
        metadata: { kind: d.kind },
      });
    }
  }
  return { status: "drift", drifts, raised };
}
