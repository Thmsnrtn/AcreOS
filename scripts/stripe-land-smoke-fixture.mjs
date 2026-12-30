#!/usr/bin/env node
/**
 * Suite A (Land note-payment) smoke fixture + verify-post —
 * e2e-smoke-expansion-step0-2026-12.md §6.
 *
 * Three modes:
 *   node scripts/stripe-land-smoke-fixture.mjs setup
 *     Mints a Clerk session token for the smoke user, checks the
 *     smoke org's Stripe Connect status, creates and originates a
 *     FRESH note via the product API, mints its payment link, and writes
 *     the fixture JSON the browser spec consumes.
 *   node scripts/stripe-land-smoke-fixture.mjs verify
 *     Polls the product API until the browser payment posts, then
 *     asserts the API-visible posting facts.
 *   node scripts/stripe-land-smoke-fixture.mjs cleanup
 *     Per-run self-cleanup, the workflow's LAST work step (runs even
 *     when an earlier step failed): confirms the run's note still
 *     carries the fixture's own terms, then (soft-)deletes it, so the smoke org
 *     stops accumulating one note per run against its plan's note
 *     cap. Logic and rationale: scripts/lib/stripe-land-smoke-cleanup.mjs.
 *
 * Why this shape (Step-0 §6, as built):
 * - The browser half needs NO app session: a Stripe payment link
 *   is a public URL. All authenticated work happens here, in Node,
 *   with a fresh Clerk session JWT per API call (session JWTs are
 *   short-lived; minting per call removes the expiry race).
 * - The per-run fixture is a FRESH note every run: note 71 (the
 *   2026-11-30 walk's) is PAID and cannot be replayed, and a smoke
 *   that re-pays a paid note proves nothing. Churn is confined to
 *   the dedicated smoke org by design, and `cleanup` removes each
 *   run's note again. Before cleanup existed, the org reached its
 *   50-note plan cap and setup 429'd on every run (2026-12-13).
 * - Expectations are DERIVED FROM READ-BACKS (the created note's
 *   own monthly payment, the payments list's own split fields),
 *   never from assumed request/response units. Where an expected
 *   API-visible field is absent, this script fails VISIBLY naming
 *   the gap — the first runs are discovery by design (Step-0 §7).
 * - Verify-post is API-scoped ON PURPOSE: the Land defect this
 *   suite exists to catch (payment reached Stripe, never recorded
 *   — cured by #924's org-scoped tenancy check) is exactly "the
 *   payment is/isn't in the ledger", which GET /api/payments
 *   answers. Schedule-row internals stay DB-only and are NOT
 *   claimed here (Step-0 §6 honesty rule).
 *
 * Founder-side prerequisites (named, fail-visibly):
 * - CLERK_SECRET_KEY as a CI secret (UNPROVEN as existing at build;
 *   if absent, setup fails with that exact message).
 * - The smoke org must have a charges-enabled Stripe Connect
 *   integration: a ONE-TIME fixture act (complete Connect
 *   onboarding for the smoke user once, or seed the integration
 *   the way the journey walks did). Until then, setup fails
 *   visibly at the connect-status preflight naming that act.
 * - The org-scoped tenancy cure (#924) is present at the build
 *   ref — verified first-hand in webhookHandlers.ts
 *   (connectedAccountBelongsToOrg) — so this suite is
 *   green-expected, not defect-revealing.
 *
 * Env: STRIPE_LAND_SMOKE_URL (base, default staging),
 * CLERK_SECRET_KEY, E2E_USER_EMAIL,
 * STRIPE_LAND_FIXTURE (fixture JSON path, default
 * stripe-land-fixture.json in cwd).
 */

const BASE = (process.env.STRIPE_LAND_SMOKE_URL || "https://acreos-staging.fly.dev").replace(/\/$/, "");
const FIXTURE_PATH = process.env.STRIPE_LAND_FIXTURE || "stripe-land-fixture.json";
const CLERK_API = "https://api.clerk.com/v1";

const { fixtureNoteCreateBody, fixtureOriginateBody } = await import("./lib/stripe-land-smoke-cleanup.mjs");

/**
 * Write the fixture file. Setup calls this as soon as the note exists,
 * and again once the fixture is complete, so a run that fails between
 * the two still leaves cleanup the id of the note it must remove.
 */
async function writeFixture(data) {
  const { writeFileSync } = await import("node:fs");
  writeFileSync(FIXTURE_PATH, JSON.stringify(data, null, 2));
}

function fail(msg) {
  console.error(`STRIPE-LAND-SMOKE SETUP/VISIBLE FAILURE: ${msg}`);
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
    // whose first call is a mutation must pick the cookie up first.
    // Any authenticated GET issues it; the connect-status read is
    // this suite's canonical first GET.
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
  return { status: res.status, json, text };
}

function centsOf(obj, keys, what) {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    // drizzle numeric() columns serialize as STRINGS on the
    // read-back ("687.10") — the canonical contract for the
    // dollar-denominated fields this helper guards
    // (monthlyPayment, currentBalance / remainingBalance, and
    // the payment amount / principal / interest splits). First
    // real run 47032401819 (2026-12-02) died here: monthlyPayment
    // WAS present, as a string, and the number-only check
    // rejected it. Parse numeric strings; a non-numeric string
    // is not a match and falls through to the next key.
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  fail(`${what}: none of the expected numeric fields [${keys.join(", ")}] present on the read-back (keys seen: ${Object.keys(obj || {}).join(", ")}). First-run discovery: pin the real field name here.`);
}

async function setup() {
  requireEnv();
  // Preflight: the smoke org's Connect integration must be
  // charges-enabled, or the payment-link mint cannot produce a
  // payable link.
  const status = await appFetch("/api/stripe/connect/status");
  if (status.status !== 200) fail(`GET /api/stripe/connect/status -> ${status.status}: ${status.text.slice(0, 300)}`);
  const chargesEnabled = status.json?.chargesEnabled ?? status.json?.charges_enabled ?? status.json?.account?.charges_enabled;
  if (chargesEnabled !== true) {
    fail(`Smoke org's Stripe Connect is not charges-enabled (status read-back: ${JSON.stringify(status.json).slice(0, 300)}). One-time fixture act owed: complete Connect onboarding for the smoke account once (or seed the integration as the journey walks did), then re-run.`);
  }

  // Fresh serviced note, same terms as the 2026-11-30 walk
  // ($53,100 / 9.5% / 120 months -> $687.10/mo) so the smoke's
  // economics match the proven manual journey.
  const created = await appFetch("/api/notes", {
    method: "POST",
    // The body (and the terms cleanup later confirms) lives in the cleanup
    // module, so the create and the confirm cannot drift apart.
    body: JSON.stringify(fixtureNoteCreateBody()),
  });
  if (created.status !== 200 && created.status !== 201) {
    fail(`POST /api/notes -> ${created.status}: ${created.text.slice(0, 300)}`);
  }
  const note = created.json?.note ?? created.json;
  const noteId = Number(note?.id);
  if (!Number.isInteger(noteId) || noteId <= 0) {
    fail(`POST /api/notes returned no valid note id (shape: ${JSON.stringify(created.json).slice(0, 300)}).`);
  }
  // The note exists now. Put its id on disk before any later call can
  // fail, so cleanup can remove it even if setup dies below.
  await writeFixture({ noteId, base: BASE });

  // A new note is pending and takes no payment until it is originated.
  const originated = await appFetch(`/api/notes/${noteId}/originate`, {
    method: "POST",
    body: JSON.stringify(fixtureOriginateBody()),
  });
  if (originated.status !== 200) fail(`POST /api/notes/${noteId}/originate -> ${originated.status}: ${originated.text.slice(0, 300)}`);

  const readBack = await appFetch(`/api/notes/${noteId}`);
  if (readBack.status !== 200) fail(`GET /api/notes/${noteId} -> ${readBack.status}`);
  const noteNow = readBack.json?.note ?? readBack.json;
  const monthlyCents = Math.round(centsOf(noteNow, ["monthlyPaymentCents", "monthlyPayment"], "created note monthly payment") * (noteNow.monthlyPaymentCents != null ? 1 : 100));
  const balanceBeforeCents = Math.round(centsOf(noteNow, ["currentBalanceCents", "currentBalance", "remainingBalanceCents", "remainingBalance"], "created note balance") * (noteNow.currentBalanceCents != null || noteNow.remainingBalanceCents != null ? 1 : 100));

  const link = await appFetch(`/api/stripe/connect/payment-link/${noteId}`);
  if (link.status !== 200) fail(`GET payment-link/${noteId} -> ${link.status}: ${link.text.slice(0, 300)}`);
  const rawUrl = link.json?.paymentLink ?? link.json?.url ?? link.json?.paymentLinkUrl ?? link.json?.link;
  let parsedLink;
  try { parsedLink = new URL(String(rawUrl)); } catch {
    fail(`payment-link response carried no parseable URL (shape: ${JSON.stringify(link.json).slice(0, 300)}).`);
  }
  if (parsedLink.protocol !== "https:") {
    fail(`payment-link URL is not https (host: ${parsedLink.host}). Refusing to hand the browser a non-https payment URL.`);
  }

  // Only validated primitives are written to the fixture file:
  // integer ids/amounts (coerced + checked above and in centsOf)
  // and the URL in its parsed, normalized form.
  const fixture = { noteId, url: parsedLink.href, monthlyCents, balanceBeforeCents, base: BASE };
  await writeFixture(fixture);
  console.log(`fixture written: note ${noteId}, monthly ${monthlyCents}c, balanceBefore ${balanceBeforeCents}c, link host ${parsedLink.host}`);
}

async function verify() {
  requireEnv();
  const { readFileSync } = await import("node:fs");
  let fixture;
  try { fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")); }
  catch { fail(`fixture file ${FIXTURE_PATH} unreadable — setup must run before verify.`); }
  // Validate before ANY use: the values read back are coerced to
  // integers and checked — outbound requests and assertions only
  // ever see validated numbers, never raw file data.
  const noteId = Number(fixture.noteId);
  const monthlyCents = Number(fixture.monthlyCents);
  const balanceBeforeCents = Number(fixture.balanceBeforeCents);
  if (!Number.isInteger(noteId) || noteId <= 0 || !Number.isInteger(monthlyCents) || !Number.isInteger(balanceBeforeCents)) {
    fail(`fixture values failed integer validation (noteId=${fixture.noteId}, monthly=${fixture.monthlyCents}, balance=${fixture.balanceBeforeCents}) — refusing to act on unvalidated file data.`);
  }

  // The browser payment posts asynchronously (Stripe webhook ->
  // org-scoped handler). Poll for the ledger row: its ABSENCE
  // within the budget is exactly the Land defect signature.
  const deadline = Date.now() + 180_000;
  let payment = null;
  while (Date.now() < deadline) {
    const list = await appFetch(`/api/payments?noteId=${noteId}`);
    if (list.status === 200) {
      const rows = Array.isArray(list.json) ? list.json : list.json?.payments ?? list.json?.data ?? [];
      const mine = rows.filter((p) => Number(p.noteId ?? p.note_id) === Number(noteId));
      if (mine.length > 1) fail(`expected exactly ONE payment for note ${noteId}, found ${mine.length} (double-posting signature).`);
      if (mine.length === 1) { payment = mine[0]; break; }
    }
    await new Promise((r) => setTimeout(r, 10_000));
  }
  if (!payment) {
    fail(`no payment posted for note ${noteId} within 180s of the browser payment. This is the Land defect signature (money reached Stripe, never recorded) — treat as a REAL failure, read the webhook logs before any flake language.`);
  }

  const amountCents = Math.round(centsOf(payment, ["amountCents", "amount"], "posted payment amount") * (payment.amountCents != null ? 1 : 100));
  if (amountCents !== monthlyCents) fail(`posted payment amount ${amountCents}c != the note's monthly payment ${monthlyCents}c.`);
  const principalCents = Math.round(centsOf(payment, ["principalCents", "principalAmount", "principal"], "posted payment principal split") * (payment.principalCents != null ? 1 : 100));
  const interestCents = Math.round(centsOf(payment, ["interestCents", "interestAmount", "interest"], "posted payment interest split") * (payment.interestCents != null ? 1 : 100));
  if (principalCents + interestCents !== amountCents) {
    fail(`split does not sum: principal ${principalCents}c + interest ${interestCents}c != amount ${amountCents}c.`);
  }

  const after = await appFetch(`/api/notes/${noteId}`);
  if (after.status !== 200) fail(`GET /api/notes/${noteId} (post) -> ${after.status}`);
  const noteAfter = after.json?.note ?? after.json;
  const balanceAfterCents = Math.round(centsOf(noteAfter, ["currentBalanceCents", "currentBalance", "remainingBalanceCents", "remainingBalance"], "post-payment note balance") * (noteAfter.currentBalanceCents != null || noteAfter.remainingBalanceCents != null ? 1 : 100));
  if (balanceBeforeCents - balanceAfterCents !== principalCents) {
    fail(`balance moved ${balanceBeforeCents - balanceAfterCents}c, expected exactly the principal portion ${principalCents}c.`);
  }
  console.log(`VERIFY-POST PASS: payment ${amountCents}c posted once for note ${noteId}; split ${principalCents}c principal / ${interestCents}c interest sums; balance ${balanceBeforeCents}c -> ${balanceAfterCents}c (delta = principal).`);
}

async function cleanup() {
  requireEnv();
  const { readFileSync } = await import("node:fs");
  let fixture = {};
  try { fixture = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")); }
  catch { console.log(`cleanup: no readable fixture at ${FIXTURE_PATH}, so setup never created a note and there is nothing to clean.`); return; }
  const { cleanupFixture } = await import("./lib/stripe-land-smoke-cleanup.mjs");
  const result = await cleanupFixture(fixture, async (path, init) => {
    const res = await appFetch(path, init);
    return { status: res.status, text: res.text };
  });
  if (!result.complete) {
    fail(`cleanup incomplete, so the smoke org is keeping this run's note (${result.steps.filter((s) => s.outcome === "failed").map((s) => `${s.step}: ${s.detail}`).join("; ")}). This step is separate from the payment verdict above. Fix it, or the org fills to its note cap again.`);
  }
  console.log("cleanup: complete.");
}

const mode = process.argv[2];
if (mode === "setup") await setup();
else if (mode === "verify") await verify();
else if (mode === "cleanup") await cleanup();
else fail(`usage: stripe-land-smoke-fixture.mjs <setup|verify|cleanup>`);
