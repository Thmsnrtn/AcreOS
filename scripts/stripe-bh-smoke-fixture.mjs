#!/usr/bin/env node
/**
 * Suite B (Buy-and-Hold rent-collection) smoke fixture + verify —
 * e2e-smoke-expansion-step0-2026-12.md §6, built to Suite A's
 * landed shape (scripts/stripe-land-smoke-fixture.mjs).
 *
 * Modes (the workflow runs setup -> spec -> verify; the SPEC
 * shells the interleave modes between its serial browser tests,
 * because B2's checkout cannot be minted until B1 has posted and
 * B3's remainder does not exist until B2 has posted):
 *   setup     Connect preflight; create a FRESH property + active
 *             lease in the smoke org via the product API; generate
 *             its scheduled charges; read the ledger back and pick
 *             the two case charges; mint the B1 checkout; write
 *             the fixture JSON.
 *   mint-b2   Mint the B2 partial checkout (50000c).
 *   verify-b1 POST the app's rent-checkout/verify for B1's session
 *             (the browser-return half of the ONE posting rule),
 *             then assert the ledger: charge 1 paid in full,
 *             charge 2 untouched.
 *   verify-b2 Verify-endpoint for B2; assert isPartial and the
 *             ledger: charge 2 paidCents 50000, balanceCents
 *             exactly 70000.
 *   mint-b3   Derive charge 2's remaining balance from a fresh
 *             ledger read-back and mint a checkout for exactly it.
 *   verify-b3 NO verify call — poll the ledger until the WEBHOOK
 *             half of the posting rule posts B3's remainder on its
 *             own; assert charge 2 fully paid across exactly two
 *             applied payments (50000 + 70000).
 *   verify    Workflow-final, read-only re-assertion of the whole
 *             end state (the workflow owns a ledger assertion of
 *             its own, per the Suite A doctrine).
 *   cleanup   Per-run self-cleanup, the workflow's LAST step (runs
 *             even when an earlier step failed): ends the run's
 *             lease and soft-deletes its property so the smoke org
 *             stops accumulating one of each per run. Logic and
 *             rationale: scripts/lib/stripe-bh-smoke-cleanup.mjs.
 *
 * The cases (Step-0 §6):
 *   B1 full    — one monthly charge (120000c) paid in full through
 *                a Stripe Checkout session; posting confirmed via
 *                the verify endpoint + ledger read-back.
 *   B2 partial — 50000c paid against the next 120000c charge;
 *                verify reports isPartial; the charge's balance is
 *                exactly 70000c.
 *   B3 webhook — the 70000c remainder paid through Checkout with
 *                NO verify call; the Connect webhook alone must
 *                post it (ledger polling is the only witness).
 * Together they cover the rent posting rule's three shapes:
 * verify-posted full, verify-posted partial, webhook-posted
 * remainder — the paths the org-146 journey walked by hand
 * (onboarding + three rents, 2026-12-01) turned into a regression
 * net.
 *
 * Fixture economics: monthly rent 120000c ($1,200) set by THIS
 * script at lease creation and confirmed from the read-back —
 * expectations are derived from read-backs (the lease's stored
 * monthlyRentCents, each charge's amountCents/paidCents/
 * balanceCents, the mint responses' outstandingCents), never from
 * assumed units. Where an expected API-visible field is absent,
 * the script fails VISIBLY naming the gap — the first runs are
 * discovery by design (Step-0 §7).
 *
 * Case-charge selection: the lease starts on the 1st of the month
 * two months back, so at least two whole monthly periods are
 * generatable whatever the planner's current-month edge behavior
 * is; the fixture takes the two EARLIEST charges from the ledger
 * read-back (sorted by chargedForMonth) and asserts each is a
 * fresh full-rent charge. A third charge, if the planner posts
 * one, is ignored by the case assertions.
 *
 * Rate-limit resilience (2026-12-03 cure): the five post-deploy
 * smoke suites fire against staging inside the same ~2-minute
 * window, all sharing the one E2E smoke user / org, and the
 * app's rate limiter can trip a ledger read-back mid-poll — twice
 * on 2026-12-03 (two heads, both at ~19s into verify-b3's
 * webhook-wait poll, plus verify-all ~2s later; both settled
 * re-runs passed 4/4 with no code change). The ledger read-back
 * helper below therefore retries transient statuses (429 and
 * 5xx) with bounded backoff, honoring Retry-After when the app
 * sends one, and logs every retry — a cured 429 is visible in
 * the run log, never silent. Assertions are untouched: a
 * transient status that persists past the retry budget fails
 * the step exactly as an immediate failure did before.
 *
 * Verify POST (2026-12-04 cure): the same limiter tripped the
 * verify POST at step B2 twice on 2026-12-04. That one mutation
 * is now retried on HTTP 429 ONLY, with the same bounded policy
 * (scripts/lib/bounded-retry.mjs) — see verifyCase for why that
 * is safe. No other mutation is retried.
 *
 * Founder-side prerequisites (named, fail-visibly — the same pair
 * as Suite A, by analogy):
 * - CLERK_SECRET_KEY as a CI secret (UNPROVEN as existing at
 *   build; if absent, setup fails with that exact message).
 * - The smoke org must have a usable card processor (the mint
 *   refuses otherwise — resolveOrgCardProcessor): a ONE-TIME
 *   fixture act, complete Connect onboarding for the smoke user
 *   once. Until then, setup fails visibly at the connect-status
 *   preflight naming that act.
 * - Per-run churn (one property + one lease + its charges) is
 *   confined to the dedicated smoke org by design, and the run's
 *   own `cleanup` step ends the lease and soft-deletes the property
 *   afterwards; if cleanup ever stops working and the org's plan
 *   property limit is reached, property creation fails visibly with
 *   the API's own message.
 *
 * Env: STRIPE_BH_SMOKE_URL (base, default staging),
 * CLERK_SECRET_KEY, E2E_USER_EMAIL,
 * STRIPE_BH_FIXTURE (fixture JSON path, default
 * stripe-bh-fixture.json in cwd).
 */

import { isRateLimitedStatus, isTransientStatus, withBoundedRetry } from "./lib/bounded-retry.mjs";

const BASE = (process.env.STRIPE_BH_SMOKE_URL || "https://acreos-staging.fly.dev").replace(/\/$/, "");
const FIXTURE_PATH = process.env.STRIPE_BH_FIXTURE || "stripe-bh-fixture.json";
const CLERK_API = "https://api.clerk.com/v1";
const RENT_CENTS = 120000;
const PARTIAL_CENTS = 50000;

function fail(msg) {
  console.error(`STRIPE-BH-SMOKE VISIBLE FAILURE: ${msg}`);
  process.exit(1);
}

function requireEnv() {
  if (!process.env.CLERK_SECRET_KEY) {
    fail("CLERK_SECRET_KEY is not set. Founder-side prerequisite: add the staging Clerk secret key as a CI secret named CLERK_SECRET_KEY (existence UNPROVEN at build). Nothing else can proceed — the fixture cannot mint a session without it.");
  }
  if (!process.env.E2E_USER_EMAIL) {
    fail("E2E_USER_EMAIL is not set (the smoke account's email).");
  }
}

async function clerkFetch(path, init = {}) {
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
  if (!res.ok) fail(`Clerk API ${init.method || "GET"} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
  return json;
}

let cachedUserId = null;
async function smokeUserId() {
  if (cachedUserId) return cachedUserId;
  const users = await clerkFetch(`/users?email_address=${encodeURIComponent(process.env.E2E_USER_EMAIL)}`);
  const list = Array.isArray(users) ? users : users?.data;
  if (!list?.length) fail(`No Clerk user found for E2E_USER_EMAIL — the smoke account does not exist in this Clerk instance.`);
  cachedUserId = list[0].id;
  return cachedUserId;
}

// --- CSRF double-submit (mirrors tests/journey/drivers/staging.ts) ---
// The API's csrfProtection (server/middleware/csrf.ts) issues a
// csrf_token cookie on safe-method responses and requires every
// mutating request to echo it as the x-csrf-token header — there is
// no Bearer-auth exemption, so this script's raw fetch must run the
// same cookie-jar dance the product's client and the journey staging
// driver run. (Found by seat 2 successor-7, 2026-12-02: both suites
// passed session-mint + the Connect preflight, then died at their
// first mutation with 403 "CSRF token validation failed".)
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const cookieJar = new Map();

function setCookieValues(headers) {
  if (typeof headers.getSetCookie === "function") return headers.getSetCookie();
  const combined = headers.get("set-cookie");
  if (!combined) return [];
  return combined.split(/, (?=[^;,=]+?=)/);
}

function parseSetCookie(raw) {
  const pair = raw.split(";", 1)[0];
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  return { name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim() };
}

/** Absorb a response's Set-Cookie headers into the jar. */
function absorbCookies(res) {
  for (const raw of setCookieValues(res.headers)) {
    const cookie = parseSetCookie(raw);
    if (!cookie) continue;
    if (cookie.value === "") cookieJar.delete(cookie.name);
    else cookieJar.set(cookie.name, cookie.value);
  }
}

/**
 * The jar's csrf_token, decoded the way the product's client decodes
 * it (decodeURIComponent, raw value if the encoding is somehow
 * malformed).
 */
function csrfToken() {
  const raw = cookieJar.get("csrf_token");
  if (!raw) return "";
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Fresh session JWT per call (Clerk session tokens are short-lived). */
async function appFetch(path, init = {}) {
  const method = (init.method || "GET").toUpperCase();
  if (MUTATING_METHODS.has(method) && !csrfToken()) {
    // Bootstrap: the csrf_token cookie only arrives on a safe-method
    // response, and each fixture mode is a separate process — a mode
    // whose first call is a mutation (mint-b2 / verify-b1 /
    // verify-b2) must pick the cookie up first. Any authenticated
    // GET issues it; the connect-status read is this suite's
    // canonical first GET.
    await appFetch("/api/stripe/connect/status");
  }
  const userId = await smokeUserId();
  const session = await clerkFetch(`/sessions`, {
    method: "POST",
    body: JSON.stringify({ user_id: userId }),
  });
  const token = await clerkFetch(`/sessions/${session.id}/tokens`, { method: "POST", body: "{}" });
  const jwt = token?.jwt;
  if (!jwt) fail(`Clerk session token mint returned no jwt (shape: ${JSON.stringify(token).slice(0, 200)}).`);
  // The Cookie header: this call's session JWT first (it is the
  // call's identity and always wins), then every jar cookie the
  // server has set — including csrf_token, which the double-submit
  // check compares against the header below.
  const cookieParts = [`__session=${jwt}`];
  for (const [name, value] of cookieJar) {
    if (name === "__session") continue;
    cookieParts.push(`${name}=${value}`);
  }
  const headers = {
    Authorization: `Bearer ${jwt}`,
    Cookie: cookieParts.join("; "),
    "Content-Type": "application/json",
    ...(init.headers || {}),
  };
  // Double-submit: mirror the csrf_token cookie into the header on
  // mutating requests only, as the product's client does.
  if (MUTATING_METHODS.has(method)) {
    const csrf = csrfToken();
    if (csrf) headers["x-csrf-token"] = csrf;
  }
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    method,
    headers,
  });
  absorbCookies(res);
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  // retryAfter rides along for the ledger read-back's bounded
  // retry (below); every other consumer ignores it.
  return { status: res.status, json, text, retryAfter: res.headers.get("retry-after") };
}

function centsOf(obj, keys, what) {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
  }
  fail(`${what}: none of the expected numeric fields [${keys.join(", ")}] present on the read-back (keys seen: ${Object.keys(obj || {}).join(", ")}). First-run discovery: pin the real field name here.`);
}

async function writeFixture(fixture) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(FIXTURE_PATH, JSON.stringify(fixture, null, 2));
}

async function readFixture() {
  const { readFileSync } = await import("node:fs");
  let fixture;
  try { fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")); }
  catch { fail(`fixture file ${FIXTURE_PATH} unreadable — setup must run before this mode.`); }
  // Validate before ANY use: outbound requests and assertions only
  // ever see validated values, never raw file data.
  if (typeof fixture.leaseId !== "string" || fixture.leaseId.length === 0) {
    fail(`fixture leaseId failed validation (${fixture.leaseId}) — refusing to act on unvalidated file data.`);
  }
  for (const k of ["chargeB1Id", "chargeB2Id"]) {
    if (typeof fixture[k] !== "string" || fixture[k].length === 0) {
      fail(`fixture ${k} failed validation (${fixture[k]}) — refusing to act on unvalidated file data.`);
    }
  }
  if (!Number.isInteger(fixture.rentCents) || fixture.rentCents <= 0) {
    fail(`fixture rentCents failed validation (${fixture.rentCents}) — refusing to act on unvalidated file data.`);
  }
  return fixture;
}

function checkedCheckout(resp, what) {
  if (resp.status !== 200 && resp.status !== 201) {
    fail(`${what} -> ${resp.status}: ${resp.text.slice(0, 300)}`);
  }
  const url = resp.json?.url;
  let parsed;
  try { parsed = new URL(String(url)); } catch {
    fail(`${what} response carried no parseable checkout URL (shape: ${JSON.stringify(resp.json).slice(0, 300)}).`);
  }
  if (parsed.protocol !== "https:") {
    fail(`${what} URL is not https (host: ${parsed.host}). Refusing to hand the browser a non-https payment URL.`);
  }
  const sessionId = resp.json?.sessionId;
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    fail(`${what} response carried no sessionId (shape: ${JSON.stringify(resp.json).slice(0, 300)}).`);
  }
  return { url: parsed.href, sessionId, amountCents: centsOf(resp.json, ["amountCents"], `${what} amount`), outstandingCents: centsOf(resp.json, ["outstandingCents"], `${what} outstanding`) };
}

// --- Ledger read-back retry (2026-12-03 cure) ---
// ledger() is this fixture's ONLY read-back poll helper: setup,
// the mint-b2 cross-check, every verify mode and verify-b3's
// webhook-wait poll all read the ledger through it. It used to
// fail on ANY non-200, so one rate-limiter trip (HTTP 429)
// during the concurrent post-deploy smoke window killed the
// suite even with the product behavior under test healthy —
// twice on 2026-12-03, both times ~19s into verify-b3's poll
// (runs 47127475969 and 47149679202; both settled re-runs then
// passed 4/4). A ledger GET is idempotent, so retrying a
// transient status is safe; mutations never pass through here
// and are NOT retried. The budget is bounded two ways (retry
// count AND total wait), every retry is logged, and a transient
// status that outlives the budget fails with the same visible
// failure as before — no assertion is weakened.
const LEDGER_MAX_RETRIES = 5;
const LEDGER_RETRY_BUDGET_MS = 60_000;

async function ledger(fixture) {
  const path = `/api/leases/${encodeURIComponent(fixture.leaseId)}/ledger`;
  const { res, retries, waitedMs } = await withBoundedRetry(() => appFetch(path), {
    isRetryable: isTransientStatus,
    maxRetries: LEDGER_MAX_RETRIES,
    budgetMs: LEDGER_RETRY_BUDGET_MS,
    onRetry: ({ status, retry, maxRetries, delayMs }) =>
      console.log(`ledger read-back: GET ledger -> ${status}${status === 429 ? " (rate limited)" : " (transient)"}; retry ${retry}/${maxRetries} in ${delayMs}ms`),
  });
  if (res.status !== 200) {
    fail(`GET ledger -> ${res.status}: ${res.text.slice(0, 300)}${retries > 0 ? ` [ledger read-back: ${retries} transient-status retries over ${waitedMs}ms did not clear it]` : ""}`);
  }
  const charges = Array.isArray(res.json?.charges) ? res.json.charges : null;
  if (!charges) fail(`ledger read-back carried no charges array (shape: ${JSON.stringify(res.json).slice(0, 300)}).`);
  return { charges, totals: res.json?.totals ?? {} };
}

function chargeById(charges, id, what) {
  const c = charges.find((x) => String(x.id) === String(id));
  if (!c) fail(`${what}: charge ${id} absent from the ledger read-back (${charges.length} charges present).`);
  return c;
}

function firstOfMonthUtc(offsetMonths) {
  const now = new Date();
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + offsetMonths, 1));
  return d.toISOString().slice(0, 10);
}

async function setup() {
  requireEnv();
  // Preflight: the smoke org's Connect integration must be
  // charges-enabled, or the rent-checkout mint will refuse (the
  // landlord must have a usable card processor).
  const status = await appFetch("/api/stripe/connect/status");
  if (status.status !== 200) fail(`GET /api/stripe/connect/status -> ${status.status}: ${status.text.slice(0, 300)}`);
  const chargesEnabled = status.json?.chargesEnabled ?? status.json?.charges_enabled ?? status.json?.account?.charges_enabled;
  if (chargesEnabled !== true) {
    fail(`Smoke org's Stripe Connect is not charges-enabled (status read-back: ${JSON.stringify(status.json).slice(0, 300)}). One-time fixture act owed: complete Connect onboarding for the smoke account once, then re-run.`);
  }

  // Fresh property for this run (post-1978 construction keeps the
  // federal lead-paint gate out of the fixture's way).
  const prop = await appFetch("/api/properties", {
    method: "POST",
    body: JSON.stringify({
      apn: `BHSMOKE-${Date.now()}`,
      county: "Middlesex",
      state: "MA",
      address: "1 Stripe Smoke Way",
      city: "Marlborough",
      zip: "01752",
      sizeAcres: "0.25",
      yearBuilt: 2001,
    }),
  });
  if (prop.status !== 200 && prop.status !== 201) {
    fail(`POST /api/properties -> ${prop.status}: ${prop.text.slice(0, 300)}`);
  }
  const propertyId = Number(prop.json?.id ?? prop.json?.property?.id);
  if (!Number.isInteger(propertyId) || propertyId <= 0) {
    fail(`POST /api/properties returned no valid property id (shape: ${JSON.stringify(prop.json).slice(0, 300)}).`);
  }

  // Record the property the moment it exists: if anything below fails,
  // the workflow's cleanup step must still be able to remove it.
  await writeFixture({ propertyId, base: BASE });

  // Fresh active lease, rent $1,200/mo, starting the 1st of the
  // month two months back (two whole generatable periods).
  const lease = await appFetch("/api/leases", {
    method: "POST",
    body: JSON.stringify({
      propertyId,
      unitLabel: "Smoke Unit 1",
      status: "active",
      startDate: firstOfMonthUtc(-2),
      monthlyRentCents: RENT_CENTS,
      rentDueDayOfMonth: 1,
      state: "MA",
      notes: "Stripe BH smoke (per-run fixture)",
    }),
  });
  if (lease.status !== 200 && lease.status !== 201) {
    fail(`POST /api/leases -> ${lease.status}: ${lease.text.slice(0, 300)}`);
  }
  const leaseRow = lease.json?.lease ?? lease.json;
  const leaseId = leaseRow?.id;
  if (typeof leaseId !== "string" || leaseId.length === 0) {
    fail(`POST /api/leases returned no valid lease id (shape: ${JSON.stringify(lease.json).slice(0, 300)}).`);
  }
  const rentCents = centsOf(leaseRow, ["monthlyRentCents"], "created lease monthly rent");
  if (rentCents !== RENT_CENTS) {
    fail(`lease read-back monthly rent ${rentCents}c != the ${RENT_CENTS}c this fixture set — the server did not store the fixture's terms.`);
  }

  const gen = await appFetch("/api/rent-charges/generate-scheduled", {
    method: "POST",
    body: JSON.stringify({ leaseId, throughDate: new Date().toISOString().slice(0, 10) }),
  });
  if (gen.status !== 200) fail(`POST generate-scheduled -> ${gen.status}: ${gen.text.slice(0, 300)}`);

  const fixture = { propertyId, leaseId, rentCents, base: BASE };
  // Same reason: the lease id is on disk before anything can fail.
  await writeFixture(fixture);
  const { charges } = await ledger(fixture);
  const sorted = [...charges].sort((a, b) => String(a.chargedForMonth).localeCompare(String(b.chargedForMonth)));
  const fresh = sorted.filter((c) => c.amountCents === rentCents && c.balanceCents === rentCents && c.paidCents === 0);
  if (fresh.length < 2) {
    fail(`expected at least TWO fresh full-rent charges on the new lease's ledger, found ${fresh.length} (all charges: ${sorted.map((c) => `${c.chargedForMonth}:${c.amountCents}/${c.paidCents}/${c.balanceCents}`).join(", ")}). The planner's period behavior is the discovery — read generate-scheduled's response and the planner before any flake language.`);
  }
  fixture.chargeB1Id = String(fresh[0].id);
  fixture.chargeB2Id = String(fresh[1].id);

  // B1 checkout: exactly charge 1's amount (allocation is
  // oldest-first, so this cures charge 1 and nothing else).
  const mint = await appFetch(`/api/leases/${encodeURIComponent(leaseId)}/rent-checkout`, {
    method: "POST",
    body: JSON.stringify({ amountCents: rentCents }),
  });
  const b1 = checkedCheckout(mint, "POST rent-checkout (B1)");
  if (b1.amountCents !== rentCents) fail(`B1 mint amount ${b1.amountCents}c != charge amount ${rentCents}c.`);
  fixture.b1 = b1;
  await writeFixture(fixture);
  console.log(`fixture written: lease ${leaseId}, rent ${rentCents}c, charges B1=${fixture.chargeB1Id} B2=${fixture.chargeB2Id}, B1 checkout host ${new URL(b1.url).host}`);
}

async function mintB2() {
  requireEnv();
  const fixture = await readFixture();
  const mint = await appFetch(`/api/leases/${encodeURIComponent(fixture.leaseId)}/rent-checkout`, {
    method: "POST",
    body: JSON.stringify({ amountCents: PARTIAL_CENTS }),
  });
  const b2 = checkedCheckout(mint, "POST rent-checkout (B2 partial)");
  if (b2.amountCents !== PARTIAL_CENTS) fail(`B2 mint amount ${b2.amountCents}c != the partial ${PARTIAL_CENTS}c.`);
  // Cross-check the mint's outstanding against the ledger's own
  // read-back — two witnesses, one figure. The mint's
  // outstandingCents is LEASE-WIDE: the product derives it as the
  // sum over ALL of the lease's charges of
  // max(0, amount + lateFee - paid) per charge
  // (rentCollection.ts totalOutstandingCents — derived, never
  // the stored balanceCents). This fixture's setup generates
  // THREE monthly charges (lease starts two months back,
  // generate-scheduled through today) and tracks only the two
  // earliest as the case charges, so the honest comparison is
  // against the same derivation summed over every charge on the
  // ledger read-back — NOT charge 2's balance alone (round 6:
  // run 47051409552's mint returned 240000c = Nov 120000 + Dec
  // 120000 with Oct cured, and failed the old charge-2-only
  // check even though the product's figure was correct).
  const { charges } = await ledger(fixture);
  const c2 = chargeById(charges, fixture.chargeB2Id, "mint-b2");
  if (!(c2.balanceCents > 0)) {
    fail(`mint-b2: charge 2 carries no open balance (${c2.balanceCents}c) — there is nothing for the B2 partial to collect.`);
  }
  const derivedOutstanding = charges.reduce(
    (sum, c) => sum + Math.max(0, c.amountCents + (c.lateFeeCents ?? 0) - c.paidCents),
    0,
  );
  if (b2.outstandingCents !== derivedOutstanding) {
    const breakdown = charges
      .map((c) => `${c.chargedForMonth}: amount ${c.amountCents} + lateFee ${c.lateFeeCents ?? 0} - paid ${c.paidCents} = ${Math.max(0, c.amountCents + (c.lateFeeCents ?? 0) - c.paidCents)}`)
      .join(", ");
    fail(`B2 mint outstanding ${b2.outstandingCents}c != ledger-derived lease-wide outstanding ${derivedOutstanding}c (per-charge: ${breakdown}) — the two read-backs disagree before any money moves.`);
  }
  fixture.b2 = b2;
  await writeFixture(fixture);
  console.log(`B2 checkout minted: partial ${PARTIAL_CENTS}c against outstanding ${b2.outstandingCents}c, host ${new URL(b2.url).host}`);
}

// --- Verify POST: rate-limit retry (2026-12-04 cure) ---
// The verify POST is the one mutation in this fixture that is retried,
// and only on HTTP 429. Twice on 2026-12-04 the suite died at step B2
// on `POST …/rent-checkout/verify -> 429` (occurrence records
// smoke-adjudication-bh-d6917b51-2026-12.md and
// smoke-adjudication-bh-5317b6f0-2026-12.md) with the product healthy.
// Retrying it is safe for two independent reasons: the route's handler
// never answers 429 itself, so a 429 here is the rate limiter refusing
// the request BEFORE the handler ran and nothing was posted; and the
// endpoint is idempotent — a session that already posted reports
// `already_recorded`, which the assertion below already accepts. A 5xx
// is NOT retried: it proves nothing about whether the handler ran. The
// checkout mints and every other mutation are still never retried.
const VERIFY_MAX_RETRIES = 4;
const VERIFY_RETRY_BUDGET_MS = 60_000;

async function verifyCase(fixture, sessionId, what) {
  const path = `/api/leases/${encodeURIComponent(fixture.leaseId)}/rent-checkout/verify`;
  const { res, retries, waitedMs } = await withBoundedRetry(
    () => appFetch(path, { method: "POST", body: JSON.stringify({ sessionId }) }),
    {
      isRetryable: isRateLimitedStatus,
      maxRetries: VERIFY_MAX_RETRIES,
      budgetMs: VERIFY_RETRY_BUDGET_MS,
      onRetry: ({ status, retry, maxRetries, delayMs }) =>
        console.log(`${what} verify: POST verify -> ${status} (rate limited, nothing posted); retry ${retry}/${maxRetries} in ${delayMs}ms`),
    },
  );
  if (res.status !== 200) {
    fail(`${what} verify -> ${res.status}: ${res.text.slice(0, 300)}${retries > 0 ? ` [verify: ${retries} rate-limit retries over ${waitedMs}ms did not clear it]` : ""}`);
  }
  if (retries > 0) console.log(`${what} verify: cleared after ${retries} rate-limit ${retries === 1 ? "retry" : "retries"} (${waitedMs}ms).`);
  const outcome = res.json?.outcome;
  if (outcome !== "posted" && outcome !== "already_recorded") {
    fail(`${what} verify outcome "${outcome}" — expected posted (or already_recorded if the webhook raced first). Full read-back: ${JSON.stringify(res.json).slice(0, 300)}`);
  }
  if (outcome === "already_recorded") {
    console.log(`${what}: verify reports already_recorded — the webhook half posted first; the ledger assertions below are the real claim.`);
  }
  return res.json;
}

async function verifyB1() {
  requireEnv();
  const fixture = await readFixture();
  const sessionId = fixture.b1?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) fail("fixture carries no B1 sessionId — setup must run first.");
  const v = await verifyCase(fixture, sessionId, "B1");
  const amount = centsOf(v, ["amountCents"], "B1 verify amount");
  if (amount !== fixture.rentCents) fail(`B1 verify amount ${amount}c != full rent ${fixture.rentCents}c.`);
  if (v.isPartial !== false) fail(`B1 verify isPartial=${v.isPartial} — a full payment must not report partial.`);
  const { charges } = await ledger(fixture);
  const c1 = chargeById(charges, fixture.chargeB1Id, "verify-b1");
  const c2 = chargeById(charges, fixture.chargeB2Id, "verify-b1");
  if (c1.paidCents !== fixture.rentCents || c1.balanceCents !== 0) {
    fail(`B1 ledger: charge 1 paid ${c1.paidCents}c / balance ${c1.balanceCents}c — expected ${fixture.rentCents}c / 0.`);
  }
  if (c2.paidCents !== 0 || c2.balanceCents !== fixture.rentCents) {
    fail(`B1 ledger: charge 2 was touched (paid ${c2.paidCents}c / balance ${c2.balanceCents}c) — B1's payment must cure charge 1 only.`);
  }
  console.log(`B1 PASS: full ${fixture.rentCents}c posted via verify; charge 1 paid in full; charge 2 untouched.`);
}

async function verifyB2() {
  requireEnv();
  const fixture = await readFixture();
  const sessionId = fixture.b2?.sessionId;
  if (typeof sessionId !== "string" || !sessionId) fail("fixture carries no B2 sessionId — mint-b2 must run first.");
  const v = await verifyCase(fixture, sessionId, "B2");
  const amount = centsOf(v, ["amountCents"], "B2 verify amount");
  if (amount !== PARTIAL_CENTS) fail(`B2 verify amount ${amount}c != the partial ${PARTIAL_CENTS}c.`);
  if (v.isPartial !== true) fail(`B2 verify isPartial=${v.isPartial} — a 50000c payment against a ${fixture.rentCents}c charge MUST report partial.`);
  const { charges } = await ledger(fixture);
  const c2 = chargeById(charges, fixture.chargeB2Id, "verify-b2");
  const expectedBalance = fixture.rentCents - PARTIAL_CENTS;
  if (c2.paidCents !== PARTIAL_CENTS || c2.balanceCents !== expectedBalance) {
    fail(`B2 ledger: charge 2 paid ${c2.paidCents}c / balance ${c2.balanceCents}c — expected ${PARTIAL_CENTS}c / exactly ${expectedBalance}c.`);
  }
  console.log(`B2 PASS: partial ${PARTIAL_CENTS}c posted via verify with isPartial; charge 2 balance exactly ${expectedBalance}c.`);
}

async function mintB3() {
  requireEnv();
  const fixture = await readFixture();
  // The remainder is DERIVED from the ledger read-back, never
  // assumed: whatever charge 2 still shows as its balance is what
  // B3 collects (asserted equal to the B2 expectation first).
  const { charges } = await ledger(fixture);
  const c2 = chargeById(charges, fixture.chargeB2Id, "mint-b3");
  const expectedBalance = fixture.rentCents - PARTIAL_CENTS;
  if (c2.balanceCents !== expectedBalance) {
    fail(`mint-b3: charge 2 balance ${c2.balanceCents}c != the expected remainder ${expectedBalance}c — B2's end state is not what B3 must collect.`);
  }
  const mint = await appFetch(`/api/leases/${encodeURIComponent(fixture.leaseId)}/rent-checkout`, {
    method: "POST",
    body: JSON.stringify({ amountCents: c2.balanceCents }),
  });
  const b3 = checkedCheckout(mint, "POST rent-checkout (B3 remainder)");
  if (b3.amountCents !== c2.balanceCents) fail(`B3 mint amount ${b3.amountCents}c != charge 2 balance ${c2.balanceCents}c.`);
  fixture.b3 = b3;
  await writeFixture(fixture);
  console.log(`B3 checkout minted: remainder ${b3.amountCents}c (derived from ledger read-back), host ${new URL(b3.url).host}`);
}

async function verifyB3() {
  requireEnv();
  const fixture = await readFixture();
  if (typeof fixture.b3?.sessionId !== "string" || !fixture.b3.sessionId) {
    fail("fixture carries no B3 sessionId — mint-b3 must run first.");
  }
  // NO verify call in this mode — that is the case. The Connect
  // webhook is the only posting path left open; the ledger is the
  // only witness. Absence within the budget = the webhook half of
  // the posting rule is broken; treat as a REAL failure.
  const deadline = Date.now() + 180_000;
  let c2 = null;
  while (Date.now() < deadline) {
    const { charges } = await ledger(fixture);
    c2 = chargeById(charges, fixture.chargeB2Id, "verify-b3");
    if (c2.balanceCents === 0 && c2.paidCents === fixture.rentCents) break;
    c2 = null;
    await new Promise((r) => setTimeout(r, 10_000));
  }
  if (!c2) {
    fail(`charge 2 did not reach fully-paid within 180s of the B3 browser payment WITHOUT any verify call — the webhook posting path did not post the remainder. Read the webhook logs before any flake language.`);
  }
  const applied = (c2.payments ?? []).map((p) => p.appliedToThisChargeCents).filter((n) => typeof n === "number").sort((a, b) => a - b);
  const expected = [PARTIAL_CENTS, fixture.rentCents - PARTIAL_CENTS].sort((a, b) => a - b);
  if (applied.length !== 2 || applied[0] !== expected[0] || applied[1] !== expected[1]) {
    fail(`B3 ledger: charge 2's applied payments are [${applied.join(", ")}] — expected exactly two postings [${expected.join(", ")}] (the B2 partial + the B3 remainder).`);
  }
  console.log(`B3 PASS: remainder posted by the WEBHOOK alone (no verify call); charge 2 fully paid across exactly two postings ${expected[0]}c + ${expected[1]}c.`);
}

async function verifyAll() {
  requireEnv();
  const fixture = await readFixture();
  const { charges, totals } = await ledger(fixture);
  const c1 = chargeById(charges, fixture.chargeB1Id, "verify(all)");
  const c2 = chargeById(charges, fixture.chargeB2Id, "verify(all)");
  for (const [label, c] of [["charge 1 (B1)", c1], ["charge 2 (B2+B3)", c2]]) {
    if (c.paidCents !== fixture.rentCents || c.balanceCents !== 0) {
      fail(`verify(all): ${label} paid ${c.paidCents}c / balance ${c.balanceCents}c — expected ${fixture.rentCents}c / 0.`);
    }
  }
  if (typeof totals.totalPaidCents === "number" && totals.totalPaidCents < 2 * fixture.rentCents) {
    fail(`verify(all): ledger totals.totalPaidCents ${totals.totalPaidCents}c < the ${2 * fixture.rentCents}c the three cases paid.`);
  }
  console.log(`VERIFY-ALL PASS: lease ${fixture.leaseId} — B1 full, B2 partial (isPartial, balance exactly ${fixture.rentCents - PARTIAL_CENTS}c), B3 webhook-only remainder; both case charges paid in full.`);
}

async function cleanup() {
  requireEnv();
  const { readFileSync } = await import("node:fs");
  let fixture = {};
  try { fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")); }
  catch { console.log(`cleanup: no readable fixture at ${FIXTURE_PATH} — setup never wrote one, nothing to clean.`); return; }
  const { cleanupFixture } = await import("./lib/stripe-bh-smoke-cleanup.mjs");
  const result = await cleanupFixture(fixture, async (path, init) => {
    const res = await appFetch(path, init);
    return { status: res.status, text: res.text };
  });
  if (!result.complete) {
    fail(`cleanup incomplete — the smoke org is keeping this run's fixture (${result.steps.filter((s) => s.outcome === "failed").map((s) => `${s.step}: ${s.detail}`).join("; ")}). This step is separate from the payment verdict above; fix it or the org accumulates again.`);
  }
  console.log("cleanup: complete.");
}

const mode = process.argv[2];
if (mode === "setup") await setup();
else if (mode === "mint-b2") await mintB2();
else if (mode === "verify-b1") await verifyB1();
else if (mode === "verify-b2") await verifyB2();
else if (mode === "mint-b3") await mintB3();
else if (mode === "verify-b3") await verifyB3();
else if (mode === "verify") await verifyAll();
else if (mode === "cleanup") await cleanup();
else fail(`usage: stripe-bh-smoke-fixture.mjs <setup|mint-b2|verify-b1|verify-b2|mint-b3|verify-b3|verify|cleanup>`);
