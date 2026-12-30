/**
 * The environment checks a launch depends on, written once.
 *
 * Two founder endpoints used to judge the same environment separately:
 *   - GET /api/founder/readiness (server/routes.ts): a pass/warn/fail list
 *     of env checks. No page renders it.
 *   - GET /api/founder/launch-readiness (server/routes-admin.ts): the list the
 *     /founder/readiness page renders.
 * So the checks a founder most needs before taking money (Stripe in live
 * mode, the webhook secret, the field-encryption key) were on the JSON no
 * page reads, and the page's AI item asked for an OpenAI key while OpenRouter
 * is the sole chat provider (secretsValidation.ts).
 *
 * Every check is defined here. The JSON route lists every one, and the page
 * shows each one that has a `launch` placement. Both read the same `evaluate`,
 * so they cannot disagree. Desk direction: fold, not retire (2026-12-20).
 *
 * Values are only ever tested for presence, length or prefix. No value is
 * returned, logged or echoed.
 */

export type EnvCheckStatus = "pass" | "warn" | "fail";

export interface EnvCheckResult {
  status: EnvCheckStatus;
  detail: string;
}

type Env = Record<string, string | undefined>;

export type LaunchPriority = "critical" | "core" | "launch" | "growth";

export interface EnvCheck {
  /** The name the JSON route has always used. */
  name: string;
  evaluate: (env: Env) => EnvCheckResult;
  /** Where the check sits on the launch-readiness page. Absent: JSON route only. */
  launch?: {
    key: string;
    label: string;
    description: string;
    priority: LaunchPriority;
    helpText: string;
  };
}

/** Exactly the vars getPlatformCredentials() needs to send; region defaults to us-east-1. */
const SES_VARS = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SES_FROM_EMAIL"] as const;

const set = (env: Env, name: string) => !!env[name];

const ENV_CHECKS: readonly EnvCheck[] = [
  {
    name: "Database connection",
    evaluate: (env) => set(env, "DATABASE_URL")
      ? { status: "pass", detail: "DATABASE_URL is set" }
      : { status: "fail", detail: "DATABASE_URL is missing — app will not start" },
  },
  {
    name: "Session secret strength",
    evaluate: (env) => {
      const s = env.SESSION_SECRET;
      if (!s) return { status: "fail", detail: "SESSION_SECRET is missing" };
      if (s.length < 64) return { status: "warn", detail: `SESSION_SECRET is only ${s.length} chars (need ≥64)` };
      return { status: "pass", detail: "SESSION_SECRET is set and strong" };
    },
    launch: {
      key: "session_secret_strong",
      label: "Session secret is strong",
      description: "Signs every session cookie; a short or missing secret makes sessions forgeable",
      priority: "critical",
      helpText: "Set SESSION_SECRET to at least 64 random characters (a Fly secret)",
    },
  },
  {
    name: "Redis (job queue + real-time)",
    evaluate: (env) => set(env, "REDIS_URL")
      ? { status: "pass", detail: "REDIS_URL is set" }
      : { status: "warn", detail: "REDIS_URL missing — background jobs and WebSocket pub/sub will not work in multi-instance mode" },
    launch: {
      key: "redis_configured",
      label: "Redis job queue",
      description: "Background jobs and real-time updates across more than one machine",
      priority: "core",
      helpText: "Set REDIS_URL (a Fly secret)",
    },
  },
  {
    name: "AI provider (OpenRouter)",
    evaluate: (env) => set(env, "AI_INTEGRATIONS_OPENROUTER_API_KEY")
      ? { status: "pass", detail: "OpenRouter API key is set (primary AI provider)" }
      : { status: "warn", detail: "AI_INTEGRATIONS_OPENROUTER_API_KEY missing — all AI features will be unavailable" },
    launch: {
      key: "ai_provider_configured",
      label: "AI provider (OpenRouter)",
      description: "The sole chat provider: lead scoring, Pax, deal analysis and support all call it",
      priority: "critical",
      helpText: "Set AI_INTEGRATIONS_OPENROUTER_API_KEY (a Fly secret)",
    },
  },
  {
    name: "AI fallback provider",
    evaluate: (env) =>
      set(env, "AI_INTEGRATIONS_OPENROUTER_API_KEY") || set(env, "AI_INTEGRATIONS_OPENAI_API_KEY") || set(env, "OPENAI_API_KEY")
        ? { status: "pass", detail: "At least one AI API key configured" }
        : { status: "fail", detail: "No AI API keys found — platform is non-functional without AI" },
  },
  {
    name: "Stripe secret key",
    evaluate: (env) => {
      const k = env.STRIPE_SECRET_KEY;
      if (!k) return { status: "warn", detail: "STRIPE_SECRET_KEY missing — billing is disabled" };
      return {
        status: "pass",
        detail: k.startsWith("sk_live_")
          ? "Stripe LIVE key configured"
          : "Stripe TEST key configured — switch to live key before charging real users",
      };
    },
  },
  {
    name: "Stripe in live mode",
    evaluate: (env) => env.STRIPE_SECRET_KEY?.startsWith("sk_live_")
      ? { status: "pass", detail: "Stripe is in LIVE mode — real payments will be processed" }
      : { status: "warn", detail: "Stripe is in TEST mode — no real charges will occur" },
    launch: {
      key: "stripe_live_mode",
      label: "Stripe in live mode",
      description: "A test-mode key takes no real money: subscriptions succeed and nothing is charged",
      priority: "critical",
      helpText: "Swap STRIPE_SECRET_KEY to the live key on the day you open signups, not before",
    },
  },
  {
    name: "Stripe webhook secret",
    evaluate: (env) => set(env, "STRIPE_WEBHOOK_SECRET")
      ? { status: "pass", detail: "Webhook secret configured" }
      : { status: "warn", detail: "STRIPE_WEBHOOK_SECRET missing — subscription events will not be verified" },
    launch: {
      key: "stripe_webhook_secret",
      label: "Stripe webhook secret",
      description: "Without it subscription events cannot be verified, so plan changes and failed payments never reach RangeMeridian",
      priority: "critical",
      helpText: "Set STRIPE_WEBHOOK_SECRET to the signing secret of the endpoint in Stripe",
    },
  },
  {
    name: "Email delivery (AWS SES)",
    evaluate: (env) => {
      const missing = SES_VARS.filter((v) => !set(env, v));
      return missing.length === 0
        ? { status: "pass", detail: `AWS SES configured — transactional + campaign sends active (region: ${env.AWS_SES_REGION || env.AWS_REGION || "us-east-1 default"})` }
        : { status: "warn", detail: `AWS SES not configured — transactional emails (signup confirmation, password reset) will not send. Missing: ${missing.join(", ")}` };
    },
  },
  {
    name: "Field encryption key",
    evaluate: (env) => {
      const k = env.FIELD_ENCRYPTION_KEY;
      if (!k) return { status: "warn", detail: "FIELD_ENCRYPTION_KEY missing — PII stored unencrypted" };
      if (k.length < 64) return { status: "fail", detail: "FIELD_ENCRYPTION_KEY too short — must be 64 hex chars (32 bytes)" };
      return { status: "pass", detail: "AES-256 field encryption active" };
    },
    launch: {
      key: "field_encryption_key",
      label: "Field encryption key",
      description: "Encrypts personal data at rest; without it that data is stored in the clear",
      priority: "critical",
      helpText: "Set FIELD_ENCRYPTION_KEY to 64 hex characters (32 bytes). Set it once: rotating it needs a re-encryption",
    },
  },
  {
    name: "Sentry error tracking",
    evaluate: (env) => set(env, "SENTRY_DSN")
      ? { status: "pass", detail: "Sentry configured — errors will be captured" }
      : { status: "warn", detail: "SENTRY_DSN missing — production errors will not be tracked" },
    launch: {
      key: "sentry_configured",
      label: "Sentry error tracking",
      description: "Server errors are captured; without it a production failure leaves no record",
      priority: "core",
      helpText: "Set SENTRY_DSN (a Fly secret)",
    },
  },
  {
    name: "Production mode",
    evaluate: (env) => env.NODE_ENV === "production"
      ? { status: "pass", detail: "NODE_ENV=production — secure defaults active" }
      : { status: "warn", detail: `NODE_ENV=${env.NODE_ENV || "unset"} — set to 'production' before launch` },
    launch: {
      key: "node_env_production",
      label: "Production mode",
      description: "Secure cookies and production defaults only switch on with NODE_ENV=production",
      priority: "launch",
      helpText: "Set NODE_ENV=production on the production app",
    },
  },
];

/** The JSON route's rows, in its historical order. */
function envCheckRows(env: Env = process.env): Array<{ name: string } & EnvCheckResult> {
  return ENV_CHECKS.map((c) => ({ name: c.name, ...c.evaluate(env) }));
}

/** The launch-readiness page's rows: complete only when the same check passes. */
function launchEnvItems(env: Env = process.env) {
  return ENV_CHECKS.flatMap((c) => {
    if (!c.launch) return [];
    const r = c.evaluate(env);
    return [{
      key: c.launch.key,
      label: c.launch.label,
      description: c.launch.description,
      priority: c.launch.priority,
      status: r.status === "pass" ? ("complete" as const) : ("incomplete" as const),
      section: "section-config",
      helpText: r.status === "pass" ? c.launch.helpText : `${r.detail}. ${c.launch.helpText}`,
    }];
  });
}

export const launchEnvChecks = {
  checks: ENV_CHECKS,
  rows: envCheckRows,
  items: launchEnvItems,
};
