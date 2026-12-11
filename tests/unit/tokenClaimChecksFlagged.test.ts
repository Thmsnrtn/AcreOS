/**
 * Session-token `nbf` and `azp` checks, behind AUTH_TOKEN_CLAIM_CHECKS
 * (server/auth/tokenClaims.ts). G-1 internal review; founder ruling
 * 2026-12-10: flag-gated, proven on staging first, and flag-off must be
 * today's behaviour exactly.
 *
 * What this file proves:
 *   1. FLAG OFF IS TODAY. Every token in the battery, including ones the
 *      checks exist to refuse, is accepted by the fallback check, and the
 *      primary middleware gets no `authorizedParties`. End to end through the
 *      real hydrateUser fallback, a not-yet-valid or foreign-party token still
 *      signs in.
 *   2. FLAG ON MATCHES CLERK. The same signed tokens go through
 *      @clerk/backend's own verifyToken (the primary verifier's code) and
 *      through checkFallbackTokenClaims; the verdicts must agree token by
 *      token, so the fallback cannot drift stricter or looser.
 *   3. FLAG ON IS ENFORCED end to end through the real hydrateUser fallback.
 *   4. POPULATION. Every hand-written signature verifier in server/ is
 *      enumerated: session-token verifiers must call the check, anything
 *      else must say why it is not one. Every clerkMiddleware construction
 *      must pass primaryAuthorizedParties().
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { verifyToken } from "@clerk/backend";
import { stripComments, REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

// Every repo-wide sweep declares its budget (repoSweepsDeclareTheirBudget).
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const H = vi.hoisted(() => ({
  user: { id: "u-1", clerkUserId: "user_claims", email: "claims@example.test" } as Record<string, unknown>,
}));

vi.mock("../../server/db", () => ({
  db: {
    select: () => ({ from: () => ({ where: () => ({ limit: async () => [H.user] }) }) }),
  },
}));
vi.mock("../../server/storage", () => ({ storage: {}, db: {} }));
vi.mock("../../server/services/founder", () => ({
  isFounderEmail: vi.fn(() => false),
  isFounderIdentity: vi.fn(() => false),
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/auth/testAuth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../server/auth/testAuth")>();
  return { ...actual, e2eTestAuthEnabled: () => false, e2eTokenAuthEnabled: () => false };
});
vi.mock("@clerk/express", () => ({
  clerkMiddleware: vi.fn(() => (_req: unknown, _res: unknown, next: () => void) => next()),
  createClerkClient: vi.fn(() => ({
    sessions: { getSessionList: vi.fn(async () => ({ data: [] })) },
    users: { getUser: vi.fn() },
  })),
}));

import { checkFallbackTokenClaims, primaryAuthorizedParties } from "../../server/auth/tokenClaims";
import { isAuthenticated } from "../../server/auth/clerkAuth";

// ── Keys and tokens ────────────────────────────────────────────────────────

const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = publicKey.export({ type: "spki", format: "pem" }).toString();
const APP = "https://app.example.test";
const OTHER = "https://evil.example.test";

/**
 * The header a real Clerk session token carries. @clerk/backend >= 3.36
 * rejects a token whose `cat` is neither the session-token nor the JWT-template
 * category ("Invalid session token category"), so a header without it is not a
 * session token and the parity test would compare against a verdict Clerk never
 * reaches on a real session.
 */
const SESSION_TOKEN_CATEGORY = "cl_B7d4PD111AAA";
const JWT_TEMPLATE_CATEGORY = "cl_B7d4PD222AAA";
const M2M_TOKEN_CATEGORY = "cl_B7d4PD333AAA";

/** `cat: null` signs a header with no category at all. */
function headerB64(cat: string | null = SESSION_TOKEN_CATEGORY): string {
  const header: Record<string, unknown> = { alg: "RS256", typ: "JWT" };
  if (cat !== null) header.cat = cat;
  return Buffer.from(JSON.stringify(header)).toString("base64url");
}

/** The fallback check's input for a token with this header category. */
function tok(payload: Record<string, unknown>, cat: string | null = SESSION_TOKEN_CATEGORY) {
  return { headerB64: headerB64(cat), payload };
}

function sign(payload: Record<string, unknown>, cat: string | null = SESSION_TOKEN_CATEGORY): string {
  const h = headerB64(cat);
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const s = crypto.createSign("RSA-SHA256").update(`${h}.${p}`).sign(privateKey, "base64url");
  return `${h}.${p}.${s}`;
}

const nowS = () => Math.floor(Date.now() / 1000);

/**
 * Each token declares which check, if any, it must be refused for. Both
 * verifiers must agree with the declaration, so the parity test cannot pass on
 * a token Clerk refused for an unrelated reason. Every token carries at most
 * one defect, except the last: a wrong category AND a future nbf, which pins
 * that the category is checked first, as verifyToken does.
 */
type Refusal = null | "cat" | "nbf" | "nbf_type" | "azp";
function battery(): Array<{ label: string; claims: Record<string, unknown>; cat?: string | null; refusedFor: Refusal }> {
  const n = nowS();
  const base = { sub: "user_claims", iat: n, exp: n + 300 };
  return [
    { label: "listed azp, past nbf", claims: { ...base, nbf: n - 10, azp: APP }, refusedFor: null },
    { label: "listed azp, no nbf", claims: { ...base, azp: APP }, refusedFor: null },
    { label: "nbf just inside the skew", claims: { ...base, nbf: n + 20, azp: APP }, refusedFor: null },
    { label: "nbf beyond the skew", claims: { ...base, nbf: n + 600, azp: APP }, refusedFor: "nbf" },
    { label: "nbf not a number", claims: { ...base, nbf: "soon", azp: APP }, refusedFor: "nbf_type" },
    { label: "foreign azp", claims: { ...base, nbf: n - 10, azp: OTHER }, refusedFor: "azp" },
    { label: "missing azp", claims: { ...base, nbf: n - 10 }, refusedFor: "azp" },
    { label: "azp with trailing slash", claims: { ...base, nbf: n - 10, azp: `${APP}/` }, refusedFor: "azp" },
    { label: "JWT-template category", claims: { ...base, nbf: n - 10, azp: APP }, cat: JWT_TEMPLATE_CATEGORY, refusedFor: null },
    { label: "no category", claims: { ...base, nbf: n - 10, azp: APP }, cat: null, refusedFor: "cat" },
    { label: "machine-token category", claims: { ...base, nbf: n - 10, azp: APP }, cat: M2M_TOKEN_CATEGORY, refusedFor: "cat" },
    { label: "unknown category", claims: { ...base, nbf: n - 10, azp: APP }, cat: "cl_other", refusedFor: "cat" },
    { label: "wrong category AND future nbf", claims: { ...base, nbf: n + 600, azp: APP }, cat: M2M_TOKEN_CATEGORY, refusedFor: "cat" },
  ];
}

/** @clerk/backend's TokenVerificationErrorReason for each refusal. */
const CLERK_REASON: Record<Exclude<Refusal, null>, string> = {
  cat: "token-invalid",
  nbf: "token-not-active-yet",
  nbf_type: "token-verification-failed",
  azp: "token-invalid-authorized-parties",
};
/** checkFallbackTokenClaims' reason for each refusal. */
const FALLBACK_REASON: Record<Exclude<Refusal, null>, string> = {
  cat: "not_a_session_token",
  nbf: "not_yet_valid",
  nbf_type: "nbf_not_a_number",
  azp: "unauthorized_party",
};

const OFF_ENVS: Array<Record<string, string | undefined>> = [
  { CLERK_AUTHORIZED_PARTIES: APP },
  { AUTH_TOKEN_CLAIM_CHECKS: "", CLERK_AUTHORIZED_PARTIES: APP },
  { AUTH_TOKEN_CLAIM_CHECKS: "off", CLERK_AUTHORIZED_PARTIES: APP },
  { AUTH_TOKEN_CLAIM_CHECKS: "false", CLERK_AUTHORIZED_PARTIES: APP },
  { AUTH_TOKEN_CLAIM_CHECKS: "0", CLERK_AUTHORIZED_PARTIES: APP },
];
const ON_ENV = { AUTH_TOKEN_CLAIM_CHECKS: "on", CLERK_AUTHORIZED_PARTIES: APP };

// ── 1. Flag off is today ───────────────────────────────────────────────────

describe("flag off: today's behaviour exactly", () => {
  it("the fallback check accepts every token in the battery, and a non-number nbf", () => {
    for (const env of OFF_ENVS) {
      for (const { label, claims, cat } of battery()) {
        expect({ env, label, v: checkFallbackTokenClaims(tok(claims, cat), Date.now(), env) }).toEqual({
          env,
          label,
          v: { ok: true },
        });
      }
      expect(checkFallbackTokenClaims(tok({ nbf: "soon" }), Date.now(), env)).toEqual({ ok: true });
      // Flag off reads nothing, not even a header that does not parse.
      expect(checkFallbackTokenClaims({ headerB64: "%%%", payload: {} }, Date.now(), env)).toEqual({ ok: true });
    }
  });

  it("the primary middleware is given no authorizedParties", () => {
    for (const env of OFF_ENVS) expect(primaryAuthorizedParties(env)).toBeUndefined();
    // On with an empty list is also no azp check, matching Clerk.
    expect(primaryAuthorizedParties({ AUTH_TOKEN_CLAIM_CHECKS: "on" })).toBeUndefined();
    expect(primaryAuthorizedParties({ AUTH_TOKEN_CLAIM_CHECKS: "on", CLERK_AUTHORIZED_PARTIES: " , " })).toBeUndefined();
    expect(primaryAuthorizedParties(ON_ENV)).toEqual([APP]);
    expect(primaryAuthorizedParties({ ...ON_ENV, CLERK_AUTHORIZED_PARTIES: `${APP}/, ${OTHER}` })).toEqual([APP, OTHER]);
  });
});

// ── 2. Flag on agrees with Clerk's own verifier ────────────────────────────

describe("flag on: the fallback agrees with @clerk/backend verifyToken token by token", () => {
  it("both refuse exactly the declared tokens, for the declared claim", async () => {
    const rows: Array<{ label: string; clerk: string; fallback: string }> = [];
    for (const { label, claims, cat, refusedFor } of battery()) {
      let clerk = "accepted";
      try {
        await verifyToken(sign(claims, cat), { jwtKey: PEM, authorizedParties: [APP], clockSkewInMs: 30_000 });
      } catch (e) {
        clerk = String((e as { reason?: string }).reason ?? (e as Error).message);
      }
      const v = checkFallbackTokenClaims(tok(claims, cat), Date.now(), ON_ENV);
      const fallback = v.ok ? "accepted" : v.reason;
      rows.push({ label, clerk, fallback });
      expect({ label, clerk, fallback }).toEqual({
        label,
        clerk: refusedFor ? CLERK_REASON[refusedFor] : "accepted",
        fallback: refusedFor ? FALLBACK_REASON[refusedFor] : "accepted",
      });
    }
    // Vacuity: both verdicts occur, and every refusal kind is exercised.
    expect(rows.some((r) => r.clerk === "accepted")).toBe(true);
    for (const reason of Object.values(CLERK_REASON)) expect(rows.map((r) => r.clerk)).toContain(reason);
  });

  it("names the reason", () => {
    const n = nowS();
    expect(checkFallbackTokenClaims(tok({ nbf: n + 600, azp: APP }), Date.now(), ON_ENV)).toEqual({ ok: false, reason: "not_yet_valid" });
    expect(checkFallbackTokenClaims(tok({ nbf: "soon", azp: APP }), Date.now(), ON_ENV)).toEqual({ ok: false, reason: "nbf_not_a_number" });
    expect(checkFallbackTokenClaims(tok({ azp: OTHER }), Date.now(), ON_ENV)).toEqual({ ok: false, reason: "unauthorized_party" });
    expect(checkFallbackTokenClaims(tok({ azp: APP }, null), Date.now(), ON_ENV)).toEqual({ ok: false, reason: "not_a_session_token" });
    // A header that does not parse to an object is not a session token.
    for (const h of ["%%%", Buffer.from("null").toString("base64url"), Buffer.from("[]").toString("base64url"), Buffer.from('"x"').toString("base64url")]) {
      expect(checkFallbackTokenClaims({ headerB64: h, payload: { azp: APP } }, Date.now(), ON_ENV)).toEqual({ ok: false, reason: "not_a_session_token" });
    }
    // On, with no list: nbf and the category are still checked, azp is not (Clerk's rule).
    const onNoList = { AUTH_TOKEN_CLAIM_CHECKS: "on" };
    expect(checkFallbackTokenClaims(tok({ azp: OTHER }), Date.now(), onNoList)).toEqual({ ok: true });
    expect(checkFallbackTokenClaims(tok({ nbf: n + 600 }), Date.now(), onNoList).ok).toBe(false);
    expect(checkFallbackTokenClaims(tok({}, M2M_TOKEN_CATEGORY), Date.now(), onNoList).ok).toBe(false);
  });
});

// ── 3. End to end through the real hydrateUser fallback ────────────────────

function run(token: string): Promise<{ status: number | null; next: boolean }> {
  return new Promise((resolve) => {
    const res: any = {
      statusCode: null as number | null,
      status(c: number) {
        this.statusCode = c;
        return this;
      },
      json() {
        resolve({ status: this.statusCode, next: false });
        return this;
      },
    };
    const req: any = { headers: { cookie: `__session_abc=${token}` } };
    isAuthenticated(req, res, (err?: unknown) => resolve({ status: err ? 500 : null, next: !err }));
  });
}

describe("end to end: the real hydrateUser JWT fallback", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.CLERK_JWT_KEY = PEM;
    delete process.env.AUTH_TOKEN_CLAIM_CHECKS;
    delete process.env.CLERK_AUTHORIZED_PARTIES;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  const n = () => nowS();
  const good = () => sign({ sub: "user_claims", iat: n(), exp: n() + 300, nbf: n() - 10, azp: APP });
  const early = () => sign({ sub: "user_claims", iat: n(), exp: n() + 300, nbf: n() + 600, azp: APP });
  const foreign = () => sign({ sub: "user_claims", iat: n(), exp: n() + 300, nbf: n() - 10, azp: OTHER });
  const machine = () => sign({ sub: "user_claims", iat: n(), exp: n() + 300, nbf: n() - 10, azp: APP }, M2M_TOKEN_CATEGORY);
  const uncategorised = () => sign({ sub: "user_claims", iat: n(), exp: n() + 300, nbf: n() - 10, azp: APP }, null);

  it("flag off: not-yet-valid, foreign-party and non-session tokens still sign in, as today", async () => {
    process.env.CLERK_AUTHORIZED_PARTIES = APP;
    expect(await run(good())).toEqual({ status: null, next: true });
    expect(await run(early())).toEqual({ status: null, next: true });
    expect(await run(foreign())).toEqual({ status: null, next: true });
    expect(await run(machine())).toEqual({ status: null, next: true });
    expect(await run(uncategorised())).toEqual({ status: null, next: true });
  });

  it("flag on: each is refused, and a good token still signs in", async () => {
    process.env.AUTH_TOKEN_CLAIM_CHECKS = "on";
    process.env.CLERK_AUTHORIZED_PARTIES = APP;
    expect(await run(good())).toEqual({ status: null, next: true });
    expect(await run(early())).toEqual({ status: 401, next: false });
    expect(await run(foreign())).toEqual({ status: 401, next: false });
    expect(await run(machine())).toEqual({ status: 401, next: false });
    expect(await run(uncategorised())).toEqual({ status: 401, next: false });
  });
});

// ── 4. Population ──────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, "../..");

function serverFiles(dir = path.join(ROOT, "server")): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === "__tests__") continue;
      out.push(...serverFiles(p));
    } else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name)) {
      out.push(p);
    }
  }
  return out;
}

const rel = (p: string) => path.relative(ROOT, p).split(path.sep).join("/");

/**
 * Every hand-written signature or JWT verification in server/. A session-token
 * verifier must call checkFallbackTokenClaims; anything else says why it is
 * not one. Adding a verifier without listing it here fails the population test.
 */
const VERIFIERS: Record<string, { session: true } | { session: false; reason: string }> = {
  "server/auth/clerkAuth.ts": { session: true },
  "server/websocket.ts": { session: true },
  "server/middleware/snsVerification.ts": {
    session: false,
    reason: "AWS SNS message signatures (SES event webhooks), not a user session token",
  },
  "server/routes-sendgrid-events.ts": {
    session: false,
    reason: "SendGrid Event Webhook ECDSA signatures, not a user session token",
  },
};

const VERIFY_SHAPE = /\bcreateVerify\s*\(|\bcrypto\.verify\s*\(|\bjwtVerify\s*\(|\bjwt\.verify\s*\(|\bverifyToken\s*\(/;

describe("population: every hand-written verifier is enumerated", () => {
  const files = serverFiles();
  const code = new Map(files.map((f) => [rel(f), stripComments(fs.readFileSync(f, "utf8"))]));

  it("reads a real population", () => {
    expect(files.length).toBeGreaterThan(1500);
  });

  it("every verification site is in VERIFIERS, and every entry still verifies", () => {
    const found = [...code].filter(([, src]) => VERIFY_SHAPE.test(src)).map(([f]) => f).sort();
    expect(found).toEqual(Object.keys(VERIFIERS).sort());
  });

  it("each session verifier calls checkFallbackTokenClaims with the header it verified the signature over", () => {
    for (const [file, entry] of Object.entries(VERIFIERS)) {
      if (!entry.session) continue;
      const src = code.get(file) ?? "";
      expect({
        file,
        calls: /checkFallbackTokenClaims\(\s*\{\s*headerB64\s*,\s*payload\s*\}/.test(src),
        signedOverSameHeader: /\.update\(\s*headerB64\s*\+/.test(src),
      }).toEqual({ file, calls: true, signedOverSameHeader: true });
    }
  });

  it("every clerkMiddleware construction passes primaryAuthorizedParties()", () => {
    const sites = [...code].filter(([, src]) => /\bclerkMiddleware\s*\(\s*\{/.test(src));
    expect(sites.length).toBeGreaterThanOrEqual(1);
    for (const [file, src] of sites) {
      const call = src.slice(src.search(/\bclerkMiddleware\s*\(\s*\{/));
      const options = call.slice(0, call.indexOf("});") + 3);
      expect({ file, wired: /primaryAuthorizedParties\(\)/.test(src) && /\bauthorizedParties\b/.test(options) }).toEqual({
        file,
        wired: true,
      });
    }
  });
});
