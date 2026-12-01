#!/usr/bin/env node
/**
 * Suite A (Land note-payment) smoke fixture + verify-post —
 * e2e-smoke-expansion-step0-2026-12.md §6.
 *
 * Two modes:
 *   node scripts/stripe-land-smoke-fixture.mjs setup
 *     Mints a Clerk session token for the smoke user, checks the
 *     smoke org's Stripe Connect status, creates a FRESH serviced
 *     note via the product API, mints its payment link, and writes
 *     the fixture JSON the browser spec consumes.
 *   node scripts/stripe-land-smoke-fixture.mjs verify
 *     Polls the product API until the browser payment posts, then
 *     asserts the API-visible posting facts.
 *
 * Why this shape (Step-0 §6, as built):
 * - The browser half needs NO app session: a Stripe payment link
 *   is a public URL. All authenticated work happens here, in Node,
 *   with a fresh Clerk session JWT per API call (session JWTs are
 *   short-lived; minting per call removes the expiry race).
 * - The per-run fixture is a FRESH note every run: note 71 (the
 *   2026-11-30 walk's) is PAID and cannot be replayed, and a smoke
 *   that re-pays a paid note proves nothing. Churn is confined to
 *   the dedicated smoke org by design.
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

/** Fresh session JWT per call (Clerk session tokens are short-lived). */
async function appFetch(path, init = {}) {
  const userId = await smokeUserId();
  const session = await clerkFetch(`/sessions`, {
    method: "POST",
    body: JSON.stringify({ user_id: userId }),
  });
  const token = await clerkFetch(`/sessions/${session.id}/tokens`, { method: "POST", body: "{}" });
  const jwt = token?.jwt;
  if (!jwt) fail(`Clerk session token mint returned no jwt (shape: ${JSON.stringify(token).slice(0, 200)}).`);
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${jwt}`,
      Cookie: `__session=${jwt}`,
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: res.status, json, text };
}

function centsOf(obj, keys, what) {
  for (const k of keys) {
    const v = obj?.[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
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
    body: JSON.stringify({
      originalPrincipal: 53100,
      interestRate: 9.5,
      termMonths: 120,
      borrowerName: "Stripe Land Smoke (per-run fixture)",
      status: "performing",
    }),
  });
  if (created.status !== 200 && created.status !== 201) {
    fail(`POST /api/notes -> ${created.status}: ${created.text.slice(0, 300)}`);
  }
  const note = created.json?.note ?? created.json;
  const noteId = Number(note?.id);
  if (!Number.isInteger(noteId) || noteId <= 0) {
    fail(`POST /api/notes returned no valid note id (shape: ${JSON.stringify(created.json).slice(0, 300)}).`);
  }

  const readBack = await appFetch(`/api/notes/${noteId}`);
  if (readBack.status !== 200) fail(`GET /api/notes/${noteId} -> ${readBack.status}`);
  const noteNow = readBack.json?.note ?? readBack.json;
  const monthlyCents = Math.round(centsOf(noteNow, ["monthlyPaymentCents", "monthlyPayment"], "created note monthly payment") * (noteNow.monthlyPaymentCents != null ? 1 : 100));
  const balanceBeforeCents = Math.round(centsOf(noteNow, ["currentBalanceCents", "currentBalance", "remainingBalanceCents", "remainingBalance"], "created note balance") * (noteNow.currentBalanceCents != null || noteNow.remainingBalanceCents != null ? 1 : 100));

  const link = await appFetch(`/api/stripe/connect/payment-link/${noteId}`);
  if (link.status !== 200) fail(`GET payment-link/${noteId} -> ${link.status}: ${link.text.slice(0, 300)}`);
  const rawUrl = link.json?.url ?? link.json?.paymentLinkUrl ?? link.json?.link;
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
  const { writeFileSync } = await import("node:fs");
  writeFileSync(FIXTURE_PATH, JSON.stringify(fixture, null, 2));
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

const mode = process.argv[2];
if (mode === "setup") await setup();
else if (mode === "verify") await verify();
else fail(`usage: stripe-land-smoke-fixture.mjs <setup|verify>`);
