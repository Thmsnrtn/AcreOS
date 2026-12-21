/**
 * Founder Setup API — Interactive Platform Configuration
 *
 * Lets the founder input, validate, and store all platform credentials
 * through the setup wizard UI. Credentials are encrypted in the DB and
 * patched into process.env so all existing services pick them up immediately.
 *
 * Endpoints:
 *   GET  /api/founder/setup/status            — all credential statuses
 *   POST /api/founder/setup/save              — save one or more credentials
 *   POST /api/founder/setup/validate/:service — validate credentials for a service
 *   POST /api/founder/setup/wire/:service     — auto-wire service (webhooks, etc.)
 *   POST /api/founder/setup/generate/:type    — generate SESSION_SECRET, ENCRYPTION_KEY, etc.
 *   GET  /api/founder/setup/readiness         — overall readiness score (0-100)
 */

import { Router, type Request, type Response } from "express";
import { getClerkAuth } from "./types/request";
import crypto from "crypto";
import {
  getConfigStatus,
  saveCredential,
  deleteCredential,
  markValidated,
  CREDENTIAL_DEFINITIONS,
  SERVICE_GROUPS,
} from "./services/configManager";
import { isFounderIdentity } from "./services/founder";
import { Errors } from "./utils/errors";
import { routeParam } from "./utils/routeParams";
import { twilioAccountUrl } from "./utils/twilioIds";
import { mapboxToken } from "./utils/mapboxToken";

const router = Router();

// ── Auth guard ────────────────────────────────────────────────────────────────

function requireFounder(req: any, res: any, next: any) {
  const userId = getClerkAuth(req)?.userId ?? req.user?.clerkUserId ?? req.user?.id ?? null;
  const email = req.user?.email ?? null;
  if (!isFounderIdentity({ email, userId })) {
    return Errors.notFound(res, "Resource");
  }
  next();
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/setup/status
// Returns full credential status + per-service summaries
// ─────────────────────────────────────────────────────────────────────────────

router.get("/status", requireFounder, async (req: Request, res: Response) => {
  try {
    const entries = await getConfigStatus();

    const byService: Record<string, { configured: number; total: number; requiredMissing: string[] }> = {};
    for (const entry of entries) {
      if (!byService[entry.service]) {
        byService[entry.service] = { configured: 0, total: 0, requiredMissing: [] };
      }
      byService[entry.service].total++;
      if (entry.hasValue) byService[entry.service].configured++;
      if (entry.isRequired && !entry.hasValue) {
        byService[entry.service].requiredMissing.push(entry.key);
      }
    }

    // Compute overall readiness score
    const required = entries.filter(e => e.isRequired);
    const configuredRequired = required.filter(e => e.hasValue);
    const optional = entries.filter(e => !e.isRequired);
    const configuredOptional = optional.filter(e => e.hasValue);

    const requiredScore = required.length > 0 ? (configuredRequired.length / required.length) * 70 : 70;
    const optionalScore = optional.length > 0 ? (configuredOptional.length / optional.length) * 30 : 30;
    const readinessScore = Math.round(requiredScore + optionalScore);

    const serviceGroups = SERVICE_GROUPS.map(sg => ({
      ...sg,
      ...byService[sg.service],
      allConfigured: (byService[sg.service]?.requiredMissing?.length ?? 0) === 0
        && (byService[sg.service]?.configured ?? 0) > 0,
    }));

    res.json({
      credentials: entries,
      serviceGroups,
      readinessScore,
      isLaunchReady: readinessScore >= 70,
      summary: {
        total: entries.length,
        configured: entries.filter(e => e.hasValue).length,
        requiredTotal: required.length,
        requiredConfigured: configuredRequired.length,
        missingRequired: required.filter(e => !e.hasValue).map(e => e.key),
      },
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/setup/save
// Body: { credentials: { KEY: "value", ... } }
// ─────────────────────────────────────────────────────────────────────────────

router.post("/save", requireFounder, async (req: Request, res: Response) => {
  try {
    const { credentials } = req.body as { credentials: Record<string, string> };
    if (!credentials || typeof credentials !== "object") {
      return Errors.badRequest(res, "credentials object required");
    }

    const defMap = new Map(CREDENTIAL_DEFINITIONS.map(d => [d.key, d]));
    const saved: string[] = [];
    const errors: string[] = [];

    for (const [key, value] of Object.entries(credentials)) {
      if (!value || typeof value !== "string") continue;
      const def = defMap.get(key);
      if (!def) {
        errors.push(`Unknown credential key: ${key}`);
        continue;
      }
      try {
        await saveCredential(key, value.trim(), {
          service: def.service,
          label: def.label,
          isSecret: def.isSecret,
          isRequired: def.isRequired,
        });
        saved.push(key);
      } catch (e: any) {
        errors.push(`${key}: ${e.message}`);
      }
    }

    res.json({ saved, errors });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/setup/delete
// Body: { key: "CREDENTIAL_KEY" }
// ─────────────────────────────────────────────────────────────────────────────

router.post("/delete", requireFounder, async (req: Request, res: Response) => {
  try {
    const requested: unknown = req.body?.key;
    if (typeof requested !== "string" || !requested) return Errors.badRequest(res, "key required");
    // Only a credential this store manages; any other name is refused before
    // anything is cleared (see deleteCredential).
    if (!(await deleteCredential(requested))) return Errors.notFound(res, "Credential");
    res.json({ deleted: requested });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/setup/generate/:type
// Generates secure random values for SESSION_SECRET, FIELD_ENCRYPTION_KEY, MCP_API_KEY
// ─────────────────────────────────────────────────────────────────────────────

router.post("/generate/:type", requireFounder, async (req: Request, res: Response) => {
  try {
    const type = routeParam(req.params.type);
    let value: string;
    let key: string;

    switch (type) {
      case "session-secret":
        value = crypto.randomBytes(48).toString("base64url"); // 64+ chars
        key = "SESSION_SECRET";
        break;
      case "encryption-key":
        value = crypto.randomBytes(32).toString("hex"); // exactly 64 hex chars
        key = "FIELD_ENCRYPTION_KEY";
        break;
      case "mcp-key":
        value = crypto.randomBytes(32).toString("base64url");
        key = "MCP_API_KEY";
        break;
      default:
        return Errors.badRequest(res, `Unknown type: ${type}`);
    }

    res.json({ key, value });
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/setup/validate/:service
// Tests credentials for a specific service by making a real API call
// ─────────────────────────────────────────────────────────────────────────────

router.post("/validate/:service", requireFounder, async (req: Request, res: Response) => {
  const service = routeParam(req.params.service);

  try {
    switch (service) {
      case "stripe": {
        const key = process.env.STRIPE_SECRET_KEY;
        if (!key) return res.json({ status: "error", message: "STRIPE_SECRET_KEY not configured" });
        try {
          const { default: Stripe } = await import("stripe");
          const { STRIPE_API_VERSION } = await import("./stripeClient");
          const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION });
          const account = await stripe.accounts.retrieve();
          await markValidated("STRIPE_SECRET_KEY", "ok", `Connected: ${account.email || account.id}`);
          const isLive = key.startsWith("sk_live_");
          return res.json({
            status: "ok",
            message: `Stripe connected${isLive ? " (LIVE mode)" : " (TEST mode)"}`,
            details: { email: account.email, id: account.id, livemode: isLive },
          });
        } catch (e: any) {
          await markValidated("STRIPE_SECRET_KEY", "error", e.message);
          return res.json({ status: "error", message: `Stripe: ${e.message}` });
        }
      }

      case "openrouter": {
        const key = process.env.AI_INTEGRATIONS_OPENROUTER_API_KEY;
        if (!key) return res.json({ status: "error", message: "AI_INTEGRATIONS_OPENROUTER_API_KEY not configured" });
        try {
          const resp = await fetch("https://openrouter.ai/api/v1/auth/key", {
            headers: { Authorization: `Bearer ${key}` },
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const data = await resp.json() as any;
          await markValidated("AI_INTEGRATIONS_OPENROUTER_API_KEY", "ok", `Credits: $${(data.data?.limit_remaining ?? "?")}`);
          return res.json({ status: "ok", message: "OpenRouter key valid", details: data.data });
        } catch (e: any) {
          await markValidated("AI_INTEGRATIONS_OPENROUTER_API_KEY", "error", e.message);
          return res.json({ status: "error", message: `OpenRouter: ${e.message}` });
        }
      }

      case "openai": {
        const key = process.env.OPENAI_API_KEY || process.env.AI_INTEGRATIONS_OPENAI_API_KEY;
        if (!key) return res.json({ status: "error", message: "OPENAI_API_KEY not configured" });
        try {
          const resp = await fetch("https://api.openai.com/v1/models", {
            headers: { Authorization: `Bearer ${key}` },
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          await markValidated("OPENAI_API_KEY", "ok", "Key valid");
          return res.json({ status: "ok", message: "OpenAI key valid" });
        } catch (e: any) {
          await markValidated("OPENAI_API_KEY", "error", e.message);
          return res.json({ status: "error", message: `OpenAI: ${e.message}` });
        }
      }

      case "aws": {
        const id = process.env.AWS_ACCESS_KEY_ID;
        const secret = process.env.AWS_SECRET_ACCESS_KEY;
        const region = process.env.AWS_REGION || "us-east-1";
        if (!id || !secret) return res.json({ status: "error", message: "AWS credentials not configured" });
        // SES identity list — minimal IAM permission required
        try {
          const { SESClient, ListIdentitiesCommand } = await import("@aws-sdk/client-ses");
          const ses = new SESClient({ region, credentials: { accessKeyId: id, secretAccessKey: secret } });
          const result = await ses.send(new ListIdentitiesCommand({ IdentityType: "Domain", MaxItems: 1 }));
          await markValidated("AWS_ACCESS_KEY_ID", "ok", "SES credentials valid");
          return res.json({ status: "ok", message: "AWS SES credentials valid", details: { identities: result.Identities } });
        } catch (e: any) {
          await markValidated("AWS_ACCESS_KEY_ID", "error", e.message);
          return res.json({ status: "error", message: `AWS SES: ${e.message}` });
        }
      }

      case "mapbox": {
        // The same resolver the reverse-geocode proxy uses, so "valid" here
        // means the feature works (server/utils/mapboxToken.ts).
        const token = mapboxToken.resolve()?.value;
        if (!token) return res.json({ status: "error", message: "Mapbox token not configured" });
        try {
          const resp = await fetch(`https://api.mapbox.com/tokens/v2?access_token=${token}`);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          await markValidated("VITE_MAPBOX_ACCESS_TOKEN", "ok", "Token valid");
          return res.json({ status: "ok", message: "Mapbox token valid" });
        } catch (e: any) {
          await markValidated("VITE_MAPBOX_ACCESS_TOKEN", "error", e.message);
          return res.json({ status: "error", message: `Mapbox: ${e.message}` });
        }
      }

      case "lob": {
        const key = process.env.LOB_API_KEY;
        if (!key) return res.json({ status: "error", message: "LOB_API_KEY not configured" });
        try {
          const resp = await fetch("https://api.lob.com/v1/accounts", {
            headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}` },
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          await markValidated("LOB_API_KEY", "ok", "Lob key valid");
          return res.json({ status: "ok", message: "Lob API key valid" });
        } catch (e: any) {
          await markValidated("LOB_API_KEY", "error", e.message);
          return res.json({ status: "error", message: `Lob: ${e.message}` });
        }
      }

      case "twilio": {
        const sid = process.env.TWILIO_ACCOUNT_SID;
        const token = process.env.TWILIO_AUTH_TOKEN;
        if (!sid || !token) return res.json({ status: "error", message: "Twilio credentials not configured" });
        try {
          const resp = await fetch(twilioAccountUrl(sid), {
            headers: { Authorization: `Basic ${Buffer.from(`${sid}:${token}`).toString("base64")}` },
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const data = await resp.json() as any;
          await markValidated("TWILIO_ACCOUNT_SID", "ok", `Account: ${data.friendly_name}`);
          return res.json({ status: "ok", message: `Twilio: ${data.friendly_name}`, details: { status: data.status } });
        } catch (e: any) {
          await markValidated("TWILIO_ACCOUNT_SID", "error", e.message);
          return res.json({ status: "error", message: `Twilio: ${e.message}` });
        }
      }

      case "redis": {
        const url = process.env.REDIS_URL;
        if (!url) return res.json({ status: "warn", message: "REDIS_URL not configured — background jobs will run in-process" });
        try {
          const IORedis = (await import("ioredis")).default;
          const client = new IORedis(url, {
            maxRetriesPerRequest: 1,
            connectTimeout: 5000,
            lazyConnect: true,
          });
          await client.connect();
          await client.ping();
          client.disconnect();
          await markValidated("REDIS_URL", "ok", "Redis ping OK");
          return res.json({ status: "ok", message: "Redis connected" });
        } catch (e: any) {
          await markValidated("REDIS_URL", "error", e.message);
          return res.json({ status: "error", message: `Redis: ${e.message}` });
        }
      }

      case "sentry": {
        // Not a credential check: there is no Sentry API key to test. It sends
        // one tagged event so the founder can see it arrive in Sentry before
        // launch, instead of waiting for a real production error. It never
        // claims Sentry received the event; only Sentry can show that.
        const { sendSentryCheck, SENTRY_CHECK_TAG } = await import("./utils/sentry");
        const result = await sendSentryCheck();
        switch (result.status) {
          case "not_configured":
            return res.json({ status: "error", message: "SENTRY_DSN is not set on this server, so nothing was sent." });
          case "not_initialized":
            return res.json({ status: "error", message: "SENTRY_DSN is set but Sentry did not start in this process, so nothing was sent. Check the boot log." });
          case "sent":
            return res.json({
              status: "ok",
              message: `Test event ${result.eventId} sent. Find it in Sentry (tag ${SENTRY_CHECK_TAG}) to confirm it arrived.`,
              details: { eventId: result.eventId },
            });
          case "unconfirmed":
            return res.json({
              status: "warn",
              message: `Test event ${result.eventId} was queued but did not finish sending within 5 seconds. Look for it in Sentry; if it is missing, check the DSN and outbound network.`,
              details: { eventId: result.eventId },
            });
        }
        return Errors.internal(res, new Error("unhandled Sentry check result"));
      }

      default:
        return Errors.badRequest(res, `Unknown service: ${service}`);
    }
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/founder/setup/wire/:service
// Auto-wires a service (e.g. creates Stripe webhook pointing to this app)
// ─────────────────────────────────────────────────────────────────────────────

router.post("/wire/:service", requireFounder, async (req: Request, res: Response) => {
  const service = routeParam(req.params.service);

  try {
    switch (service) {
      case "stripe": {
        const key = process.env.STRIPE_SECRET_KEY;
        const appUrl = process.env.APP_URL;
        if (!key) return res.json({ status: "error", message: "STRIPE_SECRET_KEY not configured" });
        if (!appUrl) return res.json({ status: "error", message: "APP_URL not configured — needed to register webhook URL" });

        try {
          const { default: Stripe } = await import("stripe");
          const { STRIPE_API_VERSION } = await import("./stripeClient");
          const stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION });
          const webhookUrl = `${appUrl}/api/stripe/connect/webhook`;
          // The subscription list lives with the dispatcher it must mirror;
          // both the create below and the reconcile of an existing endpoint
          // consume THIS constant, never a restated copy.
          const { STRIPE_CONNECT_WEBHOOK_EVENTS } = await import("./services/stripeConnect");

          // Check if webhook already exists
          const existing = await stripe.webhookEndpoints.list({ limit: 20 });
          // Match on URL *and* Connect-ness. An account endpoint sitting at this
          // URL is not the endpoint we need — it receives no connected-account
          // events — and treating it as "already registered" would leave the
          // dispatcher permanently unfed while reporting success.
          const alreadyExists = existing.data.find(
            (w) => w.url === webhookUrl && (w as { application?: unknown }).application !== undefined,
          );
          const accountEndpointAtSameUrl = existing.data.find(
            (w) => w.url === webhookUrl && !alreadyExists,
          );
          if (accountEndpointAtSameUrl && !alreadyExists) {
            return res.json({
              status: "error",
              message:
                "A Stripe webhook endpoint exists at this URL but is an ACCOUNT endpoint, not a " +
                "Connect endpoint, so it receives nothing from connected accounts — borrower " +
                "payments and refunds would never arrive. Delete it in the Stripe dashboard and " +
                "re-run this step so it can be recreated with connect: true.",
              details: { id: accountEndpointAtSameUrl.id, url: webhookUrl },
            });
          }
          if (alreadyExists) {
            // An existing endpoint is RECONCILED, not just found. This step
            // used to return "already registered" without ever looking at
            // the endpoint's `enabled_events`, so an endpoint created before
            // the dispatcher grew a branch — or edited in the dashboard —
            // stayed unsubscribed forever while setup reported success: the
            // standing assertion (connectEndpointAssertion) kept an open
            // missing_events finding that no re-run of this step could ever
            // clear (the three charge.dispute.* events were exactly that:
            // handled by the dispatcher, expected by the assertion, and
            // absent from the live endpoint since before they were added).
            // Convergence here is additive only: events the endpoint already
            // carries are never removed, so a dashboard addition is not
            // silently unsubscribed by a setup re-run.
            const subscribed = alreadyExists.enabled_events ?? [];
            const missingEvents = subscribed.includes("*")
              ? []
              : STRIPE_CONNECT_WEBHOOK_EVENTS.filter((e) => !subscribed.includes(e));
            if (missingEvents.length === 0) {
              return res.json({
                status: "ok",
                message: "Stripe webhook already registered",
                details: { id: alreadyExists.id, url: webhookUrl },
              });
            }
            await stripe.webhookEndpoints.update(alreadyExists.id, {
              enabled_events: [...new Set([...subscribed, ...STRIPE_CONNECT_WEBHOOK_EVENTS])],
            });
            return res.json({
              status: "ok",
              message: "Stripe webhook already registered — subscription reconciled",
              details: { id: alreadyExists.id, url: webhookUrl, addedEvents: missingEvents },
            });
          }

          // Subscribe to exactly what the Connect dispatcher handles, taken
          // FROM the dispatcher rather than restated here. Stripe delivers
          // nothing outside `enabled_events`, so a hand-kept copy of this
          // list is a silent way to unwire a live handler — which is what had
          // happened: `charge.refunded`, `account.updated`,
          // `checkout.session.completed` and `invoice.paid` were all handled
          // and none were subscribed, while five subscribed events
          // (customer.subscription.created/updated/deleted,
          // invoice.payment_succeeded, charge.dispute.created) had no handler
          // here at all. See STRIPE_CONNECT_WEBHOOK_EVENTS' own note.
          // `connect: true` is what makes this a CONNECT endpoint. Without it
          // Stripe creates an ACCOUNT endpoint, which receives events for
          // AcreOS's own platform account and NOTHING from connected accounts.
          //
          // Every event this dispatcher exists for originates on a connected
          // account: borrower card payments are DIRECT charges on the lender's
          // account, so their checkout.session.completed, payment_intent.* and
          // charge.refunded are connected-account events. Provisioned without
          // this flag, the endpoint answers at /api/stripe/connect/webhook and
          // is never sent a single one of them — the handlers are wired, the
          // subscription list is correct, and nothing is ever delivered.
          //
          // Found 2026-08-20 by an audit of the fix that added charge.refunded
          // to `enabled_events`: subscribing to an event on an endpoint that
          // cannot receive it is a list that looks right. The gate now asserts
          // deliverability rather than the presence of the name.
          const webhook = await stripe.webhookEndpoints.create({
            url: webhookUrl,
            enabled_events: [...STRIPE_CONNECT_WEBHOOK_EVENTS],
            connect: true,
          });

          // Save the signing secret under the CONNECT key, because this is the
          // Connect endpoint's secret and the Connect route verifies against
          // STRIPE_CONNECT_WEBHOOK_SECRET first (server/routes-billing.ts,
          // registerStripeConnectWebhookRoute). It used to be saved under the
          // PLATFORM key, STRIPE_WEBHOOK_SECRET, and that failed twice over on a
          // real deployment: `loadConfigToEnv` never lets a DB value override a
          // real env var, and the platform secret IS a real env var on Fly, so
          // the wired value never reached the Connect route after a restart —
          // while in the running process `saveCredential` patched process.env
          // and the PLATFORM route started verifying subscription events
          // against the Connect secret until the next restart. Found by the
          // P3-4 test-mode settlement proof (2026-11-15).
          //
          // Precedence stays with the operator: where
          // STRIPE_CONNECT_WEBHOOK_SECRET is set in env, `loadConfigToEnv`
          // leaves it alone and the DB copy is inert. The platform key is not
          // written here — this step provisions only the Connect endpoint.
          // Pinned by tests/unit/connectWireStepSavesConnectSecret.test.ts.
          if (webhook.secret) {
            await saveCredential("STRIPE_CONNECT_WEBHOOK_SECRET", webhook.secret, {
              service: "stripe",
              label: "Stripe Connect Webhook Secret",
              isSecret: true,
              isRequired: true,
            });
          }

          return res.json({
            status: "ok",
            message: "Stripe Connect webhook created and its secret saved as STRIPE_CONNECT_WEBHOOK_SECRET",
            details: { id: webhook.id, url: webhookUrl, secret: webhook.secret ? "saved" : "not returned" },
          });
        } catch (e: any) {
          return res.json({ status: "error", message: `Stripe wiring failed: ${e.message}` });
        }
      }

      default:
        return Errors.badRequest(res, `Auto-wiring not available for: ${service}`);
    }
  } catch (err) {
    Errors.internal(res, err);
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/founder/setup/readiness
// Returns readiness score 0-100 with per-service breakdown
// ─────────────────────────────────────────────────────────────────────────────

router.get("/readiness", requireFounder, async (req: Request, res: Response) => {
  try {
    const entries = await getConfigStatus();

    const required = entries.filter(e => e.isRequired);
    const configuredRequired = required.filter(e => e.hasValue);
    const optional = entries.filter(e => !e.isRequired);
    const configuredOptional = optional.filter(e => e.hasValue);

    const requiredScore = required.length > 0 ? (configuredRequired.length / required.length) * 70 : 70;
    const optionalScore = optional.length > 0 ? (configuredOptional.length / optional.length) * 30 : 30;
    const score = Math.round(requiredScore + optionalScore);

    const missingRequired = required.filter(e => !e.hasValue).map(e => ({ key: e.key, label: e.label, service: e.service }));
    const missingOptional = optional.filter(e => !e.hasValue).map(e => ({ key: e.key, label: e.label, service: e.service }));

    res.json({
      score,
      isLaunchReady: score >= 70,
      requiredConfigured: configuredRequired.length,
      requiredTotal: required.length,
      optionalConfigured: configuredOptional.length,
      optionalTotal: optional.length,
      missingRequired,
      missingOptional,
    });
  } catch (err) {
    Errors.internal(res, err);
  }
});

export default router;
