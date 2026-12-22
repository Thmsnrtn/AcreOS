#!/usr/bin/env node
/**
 * Subscription checkout smoke (staging, Stripe TEST mode) — the paid-plan
 * path a first customer walks: a brand-new account, the Starter monthly
 * price from the public catalog, Stripe Checkout, the platform webhook,
 * and the plan landing on the org.
 *
 * Why it exists: the founder's live $49 charge (K9) is the first time the
 * SUBSCRIPTION path would ever have been exercised end to end. The land and
 * buy-and-hold smokes prove Stripe test mode works on staging, but only for
 * Connect payments (/api/stripe/connect/webhook). Nothing proved the
 * platform path: POST /api/stripe/checkout -> checkout.stripe.com ->
 * /api/stripe/webhook -> processSubscriptionCheckoutCompleted /
 * processSubscriptionUpdated -> the org's tier. This suite does, before a
 * real card is used.
 *
 * Modes:
 *   setup    creates a FRESH Clerk user in the staging (test) Clerk instance,
 *            lets the product provision its org on the first authenticated
 *            call, reads the public plan catalog, picks Starter monthly, and
 *            creates the Checkout session through the product API. Writes the
 *            fixture JSON the browser spec consumes.
 *   verify   polls the product API until the org carries the paid plan, then
 *            reads the live subscription back through the product.
 *   cleanup  cancels the test subscription through the product's own
 *            self-serve cancel, then deletes the run's Clerk user. Runs even
 *            when an earlier step failed.
 *
 * Safety rails (each fails the run before anything is paid):
 *   - BASE must be the staging host (or localhost). Never production.
 *   - The Checkout URL must be a checkout.stripe.com session whose id starts
 *     cs_test_: a live-mode session is refused, so the browser can never pay
 *     with real money even if staging were misconfigured with live keys.
 *
 * What this leaves behind on purpose: the run's org row in the staging
 * database (orgs are not deleted by the product) and its test-mode Stripe
 * customer, whose subscription cleanup sets to cancel at period end.
 *
 * Env: STRIPE_SUBSCRIPTION_SMOKE_URL (default staging), CLERK_SECRET_KEY
 * (staging Clerk, a test instance), STRIPE_SUBSCRIPTION_FIXTURE (default
 * stripe-subscription-fixture.json), SUBSCRIPTION_SMOKE_EMAIL_DOMAIN
 * (default example.com), GITHUB_RUN_ID (names the run's user).
 *
 * The account's address uses Clerk's "+clerk_test" subaddress, which Clerk
 * treats as a test address in a development instance. Clerk rejects
 * reserved TLDs such as .test as invalid.
 */

const BASE = (process.env.STRIPE_SUBSCRIPTION_SMOKE_URL || "https://acreos-staging.fly.dev").replace(/\/$/, "");
const FIXTURE_PATH = process.env.STRIPE_SUBSCRIPTION_FIXTURE || "stripe-subscription-fixture.json";
const CLERK_API = "https://api.clerk.com/v1";
const EMAIL_DOMAIN = process.env.SUBSCRIPTION_SMOKE_EMAIL_DOMAIN || "example.com";
const ALLOWED_HOSTS = new Set(["acreos-staging.fly.dev", "localhost", "127.0.0.1"]);
/** The plan the founder's live test buys: Starter, monthly, $49. */
const EXPECTED = { tier: "starter", interval: "month", unitAmount: 4900 };

function fail(msg) {
  console.error(`STRIPE-SUBSCRIPTION-SMOKE VISIBLE FAILURE: ${msg}`);
  process.exit(1);
}

function step(name, detail) {
  console.log(`STEP PASS: ${name}${detail ? ` (${detail})` : ""}`);
}

function guardBase() {
  let host;
  try { host = new URL(BASE).hostname; } catch { fail(`STRIPE_SUBSCRIPTION_SMOKE_URL is not a URL.`); }
  if (!ALLOWED_HOSTS.has(host)) {
    fail(`refusing to run against ${host}: this smoke creates accounts and test subscriptions, so it runs on staging or localhost only, never production.`);
  }
}

function requireEnv() {
  guardBase();
  if (!process.env.CLERK_SECRET_KEY) fail("CLERK_SECRET_KEY is not set (the staging Clerk secret, a test instance).");
  if (process.env.CLERK_SECRET_KEY.startsWith("sk_live_")) {
    fail("CLERK_SECRET_KEY is a LIVE Clerk key. This smoke creates and deletes users, so it runs only on the staging (test) Clerk instance.");
  }
}

/** Exported for the unit test: a Checkout URL the browser may pay on. */
export function testModeCheckoutUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return { ok: false, reason: "not a URL" }; }
  if (u.protocol !== "https:") return { ok: false, reason: "not https" };
  if (u.hostname !== "checkout.stripe.com") return { ok: false, reason: `host is ${u.hostname}, not checkout.stripe.com` };
  const id = u.pathname.split("/").find((part) => part.startsWith("cs_"));
  if (!id) return { ok: false, reason: "no Checkout session id in the path" };
  if (!id.startsWith("cs_test_")) return { ok: false, reason: "the session is not a test-mode session (cs_test_)" };
  return { ok: true, sessionId: id, href: u.href };
}

/** Exported for the unit test: the Starter monthly $49 price in the catalog. */
export function pickStarterMonthly(catalog) {
  const rows = Array.isArray(catalog) ? catalog : [];
  const seen = [];
  for (const product of rows) {
    for (const price of product?.prices ?? []) {
      const tier = String(price?.metadata?.tier ?? price?.metadata?.plan ?? product?.metadata?.tier ?? "").toLowerCase();
      const interval = price?.recurring?.interval ?? null;
      seen.push(`${product?.name ?? "?"}:${tier || "-"}:${interval ?? "one-time"}:${price?.unit_amount ?? "?"}`);
      if (price?.active === false) continue;
      if (tier === EXPECTED.tier && interval === EXPECTED.interval && price?.unit_amount === EXPECTED.unitAmount) {
        return { priceId: String(price.id), productName: String(product?.name ?? ""), seen };
      }
    }
  }
  return { priceId: null, seen };
}

async function clerkFetch(path, init = {}, { allow404 = false } = {}) {
  const res = await fetch(`${CLERK_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${process.env.CLERK_SECRET_KEY}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  if (allow404 && res.status === 404) return null;
  if (!res.ok) fail(`Clerk API ${init.method || "GET"} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return json;
}

// --- CSRF double-submit, as in scripts/stripe-land-smoke-fixture.mjs ---
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const cookieJar = new Map();

function setCookieValues(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const combined = headers.get("set-cookie");
  return combined ? combined.split(/, (?=[^;,=]+?=)/) : [];
}

function absorbCookies(res) {
  for (const raw of setCookieValues(res.headers)) {
    const pair = raw.split(";", 1)[0];
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (value === "") cookieJar.delete(name);
    else cookieJar.set(name, value);
  }
}

function csrfToken() {
  const raw = cookieJar.get("csrf_token");
  if (!raw) return "";
  try { return decodeURIComponent(raw); } catch { return raw; }
}

let userIdForRun = null;

/** A fresh Clerk session JWT per call (session tokens are short-lived). */
async function appFetch(path, init = {}) {
  const method = (init.method || "GET").toUpperCase();
  if (MUTATING_METHODS.has(method) && !csrfToken()) await appFetch("/api/organization");
  if (!userIdForRun) fail("internal: no Clerk user for this run.");
  const session = await clerkFetch(`/sessions`, { method: "POST", body: JSON.stringify({ user_id: userIdForRun }) });
  const token = await clerkFetch(`/sessions/${session.id}/tokens`, { method: "POST", body: "{}" });
  const jwt = token?.jwt;
  if (!jwt) fail(`Clerk session token mint returned no jwt.`);
  const cookieParts = [`__session=${jwt}`];
  for (const [name, value] of cookieJar) if (name !== "__session") cookieParts.push(`${name}=${value}`);
  const headers = {
    Authorization: `Bearer ${jwt}`,
    Cookie: cookieParts.join("; "),
    "Content-Type": "application/json",
    ...(init.headers || {}),
  };
  if (MUTATING_METHODS.has(method)) {
    const csrf = csrfToken();
    if (csrf) headers["x-csrf-token"] = csrf;
  }
  const res = await fetch(`${BASE}${path}`, { ...init, method, headers });
  absorbCookies(res);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

async function readFixture() {
  const { readFileSync } = await import("node:fs");
  try { return JSON.parse(readFileSync(FIXTURE_PATH, "utf8")); } catch { return null; }
}

async function writeFixture(data) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(FIXTURE_PATH, JSON.stringify(data, null, 2));
}

async function setup() {
  requireEnv();
  const runTag = String(process.env.GITHUB_RUN_ID || Date.now()).replace(/[^0-9a-z]/gi, "").slice(0, 24);
  const email = `checkout-smoke-${runTag}+clerk_test@${EMAIL_DOMAIN}`;

  // 1. Signup: a brand-new account in the staging Clerk instance.
  const user = await clerkFetch(`/users`, {
    method: "POST",
    body: JSON.stringify({
      email_address: [email],
      first_name: "Checkout",
      last_name: "Smoke",
      skip_password_requirement: true,
    }),
  });
  if (!user?.id) fail(`Clerk user create returned no id.`);
  userIdForRun = user.id;
  // On disk before anything else can fail, so cleanup can delete the user.
  await writeFixture({ clerkUserId: user.id, base: BASE });

  // 2. First authenticated call: the product provisions the org.
  const org = await appFetch("/api/organization");
  if (org.status !== 200 || !org.json?.id) fail(`GET /api/organization -> ${org.status}: ${org.text.slice(0, 300)}`);
  const before = { tier: org.json.subscriptionTier, status: org.json.subscriptionStatus, trialUsed: org.json.trialUsed };
  if (before.tier === EXPECTED.tier) fail(`a brand-new org already reads tier "${before.tier}" — the smoke could not tell a paid plan from the default.`);
  step("signup provisions a new org", `org ${org.json.id}, tier ${before.tier}, trialUsed ${before.trialUsed}`);

  // 3. The public plan catalog carries Starter monthly at $49.
  const catalog = await appFetch("/api/stripe/products");
  if (catalog.status !== 200) fail(`GET /api/stripe/products -> ${catalog.status}: ${catalog.text.slice(0, 300)}`);
  const picked = pickStarterMonthly(catalog.json);
  if (!picked.priceId) {
    fail(`the plan catalog has no active Starter monthly $49 price. Prices seen: ${picked.seen.join(", ") || "none"}. On staging that means the test-mode Stripe account has no acreos_product-tagged Starter product (scripts/setup-stripe-subscription-products.ts).`);
  }
  step("plan catalog lists Starter monthly $49", `${picked.productName}, ${picked.priceId}`);

  // 4. Checkout session through the product.
  const checkout = await appFetch("/api/stripe/checkout", {
    method: "POST",
    headers: { "Idempotency-Key": `sub-smoke-${runTag}` },
    body: JSON.stringify({ priceId: picked.priceId }),
  });
  if (checkout.status !== 200) fail(`POST /api/stripe/checkout -> ${checkout.status}: ${checkout.text.slice(0, 300)}`);
  if (checkout.json?.existingSubscription) fail(`a brand-new org was sent to the billing portal as if it already had a subscription.`);
  const url = testModeCheckoutUrl(checkout.json?.url);
  if (!url.ok) fail(`refusing to pay: the Checkout URL failed the test-mode check (${url.reason}).`);
  step("checkout session created in test mode", url.sessionId.slice(0, 16) + "…");

  await writeFixture({
    clerkUserId: user.id,
    base: BASE,
    orgId: Number(org.json.id),
    priceId: picked.priceId,
    url: url.href,
    before,
  });
}

async function verify() {
  requireEnv();
  const fixture = await readFixture();
  if (!fixture?.clerkUserId || !fixture?.orgId) fail(`fixture ${FIXTURE_PATH} is missing or incomplete; setup must run first.`);
  userIdForRun = String(fixture.clerkUserId);

  // 5. The webhook lands the plan on the org (asynchronous).
  const deadline = Date.now() + 180_000;
  let org = null;
  while (Date.now() < deadline) {
    const read = await appFetch("/api/organization");
    if (read.status === 200 && read.json?.subscriptionTier === EXPECTED.tier && read.json?.subscriptionStatus === "active") {
      org = read.json;
      break;
    }
    org = read.json;
    await new Promise((r) => setTimeout(r, 10_000));
  }
  if (org?.subscriptionTier !== EXPECTED.tier || org?.subscriptionStatus !== "active") {
    fail(`180s after the test payment the org reads tier "${org?.subscriptionTier}", status "${org?.subscriptionStatus}". The payment reached Stripe but the plan did not land: check that staging's Stripe TEST account has a webhook endpoint for ${BASE}/api/stripe/webhook sending checkout.session.completed and customer.subscription.*, and that its signing secret is staging's STRIPE_WEBHOOK_SECRET.`);
  }
  step("webhook puts the org on the paid plan", `tier ${org.subscriptionTier}, status ${org.subscriptionStatus}`);

  // 6. The subscription Stripe holds, read back through the product.
  const sub = await appFetch("/api/stripe/subscription");
  if (sub.status !== 200) fail(`GET /api/stripe/subscription -> ${sub.status}: ${sub.text.slice(0, 300)}`);
  const s = sub.json?.subscription;
  if (!s) fail(`the product reads no active subscription at Stripe for this org.`);
  const priceIds = (s.items?.data ?? []).map((i) => i?.price?.id);
  if (!priceIds.includes(fixture.priceId)) fail(`the subscription's prices (${priceIds.join(", ")}) do not include the price bought (${fixture.priceId}).`);
  if (s.livemode !== false) fail(`the subscription is not a test-mode subscription (livemode=${s.livemode}).`);
  if (s.status !== "active") fail(`the subscription status is "${s.status}", expected "active" (a new org's checkout carries no Stripe trial, so the first $49 is charged at once).`);
  step("Stripe holds one active test-mode subscription on the Starter price", `status ${s.status}`);

  // 7. The plan's limits are the ones the org now gets.
  const usage = await appFetch("/api/usage/status");
  if (usage.status !== 200) fail(`GET /api/usage/status -> ${usage.status}: ${usage.text.slice(0, 300)}`);
  if (usage.json?.tier !== EXPECTED.tier) fail(`usage limits are still computed for tier "${usage.json?.tier}".`);
  step("plan limits unlocked", `usage tier ${usage.json.tier}`);
}

async function cleanup() {
  guardBase();
  const fixture = await readFixture();
  if (!fixture?.clerkUserId) { console.log("cleanup: no fixture, so setup created nothing."); return; }
  if (!process.env.CLERK_SECRET_KEY) fail("cleanup: CLERK_SECRET_KEY is not set.");
  userIdForRun = String(fixture.clerkUserId);
  const problems = [];

  // 8. The product's own self-serve cancel (ends at period end).
  if (fixture.orgId) {
    const cancel = await appFetch("/api/subscription/cancel", { method: "POST", body: JSON.stringify({}) });
    if (cancel.status === 200 && cancel.json?.cancelled === true) step("self-serve cancel accepted", `ends ${cancel.json.endsAt ?? "?"}`);
    else if (cancel.status === 400) console.log("cleanup: no subscription to cancel (payment never completed).");
    else if (cancel.status === 200 && cancel.json?.portalUrl) {
      // The org never recorded a subscription id, so the product offers the
      // portal instead. Not a cleanup failure: verify already failed on it.
      console.log("cleanup: the org has a Stripe customer but no recorded subscription, so nothing was cancelled here. Any test subscription Stripe holds stays in test mode.");
    }
    else problems.push(`cancel -> ${cancel.status}: ${cancel.text.slice(0, 200)}`);
  }

  // The run's Clerk user goes away; its org row stays in the staging DB.
  await clerkFetch(`/users/${encodeURIComponent(userIdForRun)}`, { method: "DELETE" }, { allow404: true });
  console.log("cleanup: run's Clerk user deleted.");
  if (problems.length) fail(`cleanup incomplete: ${problems.join("; ")}`);
}

const mode = process.argv[2];
const isMain = import.meta.url === `file://${process.argv[1]}`;
if (isMain) {
  if (mode === "setup") await setup();
  else if (mode === "verify") await verify();
  else if (mode === "cleanup") await cleanup();
  else fail(`usage: stripe-subscription-smoke-fixture.mjs <setup|verify|cleanup>`);
}
