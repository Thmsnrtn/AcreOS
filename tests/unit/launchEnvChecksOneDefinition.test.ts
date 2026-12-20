/**
 * The launch env checks are defined once (server/services/launchEnvChecks.ts)
 * and both founder readiness endpoints read that definition.
 *
 *   - GET /api/founder/readiness: JSON only, no page renders it. It lists
 *     every check, with the same results the inline code gave before the fold.
 *     That is pinned against an oracle copied from the pre-fold handler.
 *   - GET /api/founder/launch-readiness: the list /founder/readiness renders.
 *     It now shows each placed check, complete exactly when the JSON row
 *     passes. That covers Stripe live mode, the webhook secret, field
 *     encryption, the session secret, Redis, Sentry and NODE_ENV. Its AI item
 *     asks for the OpenRouter key, the sole chat provider, not an OpenAI key.
 *
 * Desk direction 2026-12-20 (7888500278): fold, not retire.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { launchEnvChecks } from "../../server/services/launchEnvChecks";

type Env = Record<string, string | undefined>;
type Row = { name: string; status: "pass" | "warn" | "fail"; detail: string };

/** The pre-fold inline body of GET /api/founder/readiness (env part), verbatim in logic. */
function oracle(env: Env): Row[] {
  const checks: Row[] = [];
  checks.push({ name: "Database connection", status: env.DATABASE_URL ? "pass" : "fail",
    detail: env.DATABASE_URL ? "DATABASE_URL is set" : "DATABASE_URL is missing — app will not start" });
  checks.push({ name: "Session secret strength",
    status: !env.SESSION_SECRET ? "fail" : env.SESSION_SECRET.length < 64 ? "warn" : "pass",
    detail: !env.SESSION_SECRET ? "SESSION_SECRET is missing"
      : env.SESSION_SECRET.length < 64 ? `SESSION_SECRET is only ${env.SESSION_SECRET.length} chars (need ≥64)`
      : "SESSION_SECRET is set and strong" });
  checks.push({ name: "Redis (job queue + real-time)", status: env.REDIS_URL ? "pass" : "warn",
    detail: env.REDIS_URL ? "REDIS_URL is set" : "REDIS_URL missing — background jobs and WebSocket pub/sub will not work in multi-instance mode" });
  checks.push({ name: "AI provider (OpenRouter)", status: env.AI_INTEGRATIONS_OPENROUTER_API_KEY ? "pass" : "warn",
    detail: env.AI_INTEGRATIONS_OPENROUTER_API_KEY ? "OpenRouter API key is set (primary AI provider)"
      : "AI_INTEGRATIONS_OPENROUTER_API_KEY missing — all AI features will be unavailable" });
  const hasAnyAI = env.AI_INTEGRATIONS_OPENROUTER_API_KEY || env.AI_INTEGRATIONS_OPENAI_API_KEY || env.OPENAI_API_KEY;
  checks.push({ name: "AI fallback provider", status: hasAnyAI ? "pass" : "fail",
    detail: hasAnyAI ? "At least one AI API key configured" : "No AI API keys found — platform is non-functional without AI" });
  checks.push({ name: "Stripe secret key", status: env.STRIPE_SECRET_KEY ? "pass" : "warn",
    detail: env.STRIPE_SECRET_KEY
      ? (env.STRIPE_SECRET_KEY.startsWith("sk_live_") ? "Stripe LIVE key configured" : "Stripe TEST key configured — switch to live key before charging real users")
      : "STRIPE_SECRET_KEY missing — billing is disabled" });
  checks.push({ name: "Stripe in live mode",
    status: !env.STRIPE_SECRET_KEY ? "warn" : env.STRIPE_SECRET_KEY.startsWith("sk_live_") ? "pass" : "warn",
    detail: env.STRIPE_SECRET_KEY?.startsWith("sk_live_") ? "Stripe is in LIVE mode — real payments will be processed"
      : "Stripe is in TEST mode — no real charges will occur" });
  checks.push({ name: "Stripe webhook secret", status: env.STRIPE_WEBHOOK_SECRET ? "pass" : "warn",
    detail: env.STRIPE_WEBHOOK_SECRET ? "Webhook secret configured" : "STRIPE_WEBHOOK_SECRET missing — subscription events will not be verified" });
  const missingEmailVars: string[] = [];
  if (!env.AWS_ACCESS_KEY_ID) missingEmailVars.push("AWS_ACCESS_KEY_ID");
  if (!env.AWS_SECRET_ACCESS_KEY) missingEmailVars.push("AWS_SECRET_ACCESS_KEY");
  if (!env.AWS_SES_FROM_EMAIL) missingEmailVars.push("AWS_SES_FROM_EMAIL");
  const hasEmail = missingEmailVars.length === 0;
  checks.push({ name: "Email delivery (AWS SES)", status: hasEmail ? "pass" : "warn",
    detail: hasEmail
      ? `AWS SES configured — transactional + campaign sends active (region: ${env.AWS_SES_REGION || env.AWS_REGION || "us-east-1 default"})`
      : `AWS SES not configured — transactional emails (signup confirmation, password reset) will not send. Missing: ${missingEmailVars.join(", ")}` });
  checks.push({ name: "Field encryption key",
    status: !env.FIELD_ENCRYPTION_KEY ? "warn" : env.FIELD_ENCRYPTION_KEY.length < 64 ? "fail" : "pass",
    detail: !env.FIELD_ENCRYPTION_KEY ? "FIELD_ENCRYPTION_KEY missing — PII stored unencrypted"
      : env.FIELD_ENCRYPTION_KEY.length < 64 ? "FIELD_ENCRYPTION_KEY too short — must be 64 hex chars (32 bytes)"
      : "AES-256 field encryption active" });
  checks.push({ name: "Sentry error tracking", status: env.SENTRY_DSN ? "pass" : "warn",
    detail: env.SENTRY_DSN ? "Sentry configured — errors will be captured" : "SENTRY_DSN missing — production errors will not be tracked" });
  checks.push({ name: "Production mode", status: env.NODE_ENV === "production" ? "pass" : "warn",
    detail: env.NODE_ENV === "production" ? "NODE_ENV=production — secure defaults active"
      : `NODE_ENV=${env.NODE_ENV || "unset"} — set to 'production' before launch` });
  return checks;
}

const LONG = "x".repeat(64);
const SHORT = "y".repeat(20);

/** Each var: absent, and every value class the checks distinguish. */
const AXES: Record<string, Array<string | undefined>> = {
  DATABASE_URL: [undefined, "postgres://db"],
  SESSION_SECRET: [undefined, SHORT, "s".repeat(32), "s".repeat(63), LONG],
  REDIS_URL: [undefined, "redis://r"],
  AI_INTEGRATIONS_OPENROUTER_API_KEY: [undefined, "or"],
  AI_INTEGRATIONS_OPENAI_API_KEY: [undefined, "oa"],
  OPENAI_API_KEY: [undefined, "ob"],
  STRIPE_SECRET_KEY: [undefined, "sk_test_abc", "sk_live_abc"],
  STRIPE_WEBHOOK_SECRET: [undefined, "whsec_abc"],
  AWS_ACCESS_KEY_ID: [undefined, "AK"],
  AWS_SECRET_ACCESS_KEY: [undefined, "SK"],
  AWS_SES_FROM_EMAIL: [undefined, "from@example.test"],
  AWS_SES_REGION: [undefined, "eu-west-1"],
  AWS_REGION: [undefined, "us-west-2"],
  FIELD_ENCRYPTION_KEY: [undefined, SHORT, "f".repeat(32), "f".repeat(63), LONG],
  SENTRY_DSN: [undefined, "https://dsn"],
  NODE_ENV: [undefined, "development", "production"],
};

/** Every var at every value with the rest absent, plus all-absent and all-set fixtures. */
function fixtures(): Env[] {
  const out: Env[] = [{}];
  for (const [k, vals] of Object.entries(AXES)) for (const v of vals) out.push({ [k]: v });
  const full: Env = {};
  for (const [k, vals] of Object.entries(AXES)) full[k] = vals[vals.length - 1];
  out.push(full);
  for (const [k, vals] of Object.entries(AXES)) for (const v of vals) out.push({ ...full, [k]: v });
  return out;
}

describe("GET /api/founder/readiness keeps its results (oracle = the pre-fold handler)", () => {
  const all = fixtures();
  it("the fixture set is not vacuous", () => {
    expect(all.length).toBeGreaterThan(70);
  });
  it("every row, in order, matches the oracle for every fixture", () => {
    for (const env of all) expect(launchEnvChecks.rows(env)).toEqual(oracle(env));
  });
});

describe("the launch-readiness page shows the same checks", () => {
  const PLACED = launchEnvChecks.checks.filter((c) => c.launch);

  it("the checks a launch most depends on are on the page, as critical", () => {
    const byKey = new Map(PLACED.map((c) => [c.launch!.key, c.launch!]));
    for (const k of ["stripe_live_mode", "stripe_webhook_secret", "field_encryption_key", "session_secret_strong", "ai_provider_configured"]) {
      expect(byKey.get(k)?.priority, k).toBe("critical");
    }
    for (const k of ["redis_configured", "sentry_configured", "node_env_production"]) expect(byKey.has(k), k).toBe(true);
    expect(PLACED.length).toBe(8);
  });

  it("an item is complete exactly when its JSON row passes, for every fixture", () => {
    for (const env of fixtures()) {
      const rows = new Map(launchEnvChecks.rows(env).map((r) => [r.name, r]));
      const items = launchEnvChecks.items(env);
      expect(items.length).toBe(PLACED.length);
      for (const c of PLACED) {
        const item = items.find((i) => i.key === c.launch!.key)!;
        const row = rows.get(c.name)!;
        expect(item.status, `${c.launch!.key} ${JSON.stringify(env)}`).toBe(row.status === "pass" ? "complete" : "incomplete");
        if (row.status !== "pass") expect(item.helpText).toContain(row.detail);
      }
    }
  });

  it("the AI item wants the OpenRouter key: an OpenAI key alone does not complete it", () => {
    const ai = (env: Env) => launchEnvChecks.items(env).find((i) => i.key === "ai_provider_configured")!.status;
    expect(ai({ OPENAI_API_KEY: "ob", AI_INTEGRATIONS_OPENAI_API_KEY: "oa" })).toBe("incomplete");
    expect(ai({ AI_INTEGRATIONS_OPENROUTER_API_KEY: "or" })).toBe("complete");
  });

  it("a test-mode Stripe key leaves live mode incomplete; a live key completes it", () => {
    const live = (env: Env) => launchEnvChecks.items(env).find((i) => i.key === "stripe_live_mode")!.status;
    expect(live({})).toBe("incomplete");
    expect(live({ STRIPE_SECRET_KEY: "sk_test_abc" })).toBe("incomplete");
    expect(live({ STRIPE_SECRET_KEY: "sk_live_abc" })).toBe("complete");
  });

  it("no secret value reaches a row or an item", () => {
    const SENTINEL = "SENTINEL_VALUE_9f3a";
    const env: Env = {};
    for (const k of Object.keys(AXES)) env[k] = `${SENTINEL}${"z".repeat(70)}`;
    env.STRIPE_SECRET_KEY = `sk_live_${SENTINEL}`;
    env.NODE_ENV = "production";
    // The SES region is not a secret: the JSON route has always echoed it.
    env.AWS_SES_REGION = "eu-west-1";
    env.AWS_REGION = "us-west-2";
    expect(JSON.stringify(launchEnvChecks.rows(env))).not.toContain(SENTINEL);
    expect(JSON.stringify(launchEnvChecks.items(env))).not.toContain(SENTINEL);
    const bad = { ...env, NODE_ENV: SENTINEL };
    // NODE_ENV is not a secret: the JSON route has always echoed it.
    expect(launchEnvChecks.rows(bad).find((r) => r.name === "Production mode")!.detail).toContain(SENTINEL);
    expect(JSON.stringify(launchEnvChecks.rows(bad).filter((r) => r.name !== "Production mode"))).not.toContain(SENTINEL);
  });
});

/** The body of the handler registered for `route` in `file`, comments stripped. */
function handler(file: string, route: string): string {
  const src = stripComments(readFileSync(resolve(__dirname, "../..", file), "utf8"));
  const start = src.indexOf(`"${route}"`);
  expect(start, `${route} in ${file}`).toBeGreaterThan(-1);
  const next = src.slice(start + route.length + 2).search(/\b(app|api|router)\.(get|post|put|patch|delete|use)\(/);
  const body = next === -1 ? src.slice(start) : src.slice(start, start + route.length + 2 + next);
  expect(body.length, `${route} body located`).toBeGreaterThan(200);
  return body;
}

const FOLDED_VARS = [
  "DATABASE_URL", "SESSION_SECRET", "REDIS_URL", "AI_INTEGRATIONS_OPENROUTER_API_KEY",
  "AI_INTEGRATIONS_OPENAI_API_KEY", "OPENAI_API_KEY", "STRIPE_WEBHOOK_SECRET",
  "FIELD_ENCRYPTION_KEY", "SENTRY_DSN", "NODE_ENV", "AWS_SECRET_ACCESS_KEY",
];

describe("both routes adopt the one definition", () => {
  it("GET /api/founder/readiness takes its env rows from launchEnvChecks.rows() and reads no folded var itself", () => {
    const body = handler("server/routes.ts", "/api/founder/readiness");
    expect(body).toContain("launchEnvChecks.rows()");
    for (const v of [...FOLDED_VARS, "STRIPE_SECRET_KEY", "AWS_ACCESS_KEY_ID", "AWS_SES_FROM_EMAIL"]) expect(body, v).not.toContain(v);
  });

  it("GET /api/founder/launch-readiness serves launchEnvChecks.items() and judges no placed var itself", () => {
    const body = handler("server/routes-admin.ts", "/api/founder/launch-readiness");
    expect(body).toContain("launchEnvChecks.items()");
    expect(body).toMatch(/\.\.\.envItems\b/);
    for (const v of FOLDED_VARS) expect(body, v).not.toContain(v);
    expect(body).not.toContain("openai_configured");
  });

  it("no item key on the page is used twice", () => {
    const body = handler("server/routes-admin.ts", "/api/founder/launch-readiness");
    const staticKeys = [...body.matchAll(/\bkey:\s*"([a-z_]+)"/g)].map((m) => m[1]);
    expect(staticKeys.length).toBeGreaterThan(8);
    const all = [...staticKeys, ...launchEnvChecks.items({}).map((i) => i.key)];
    expect(new Set(all).size).toBe(all.length);
  });
});
