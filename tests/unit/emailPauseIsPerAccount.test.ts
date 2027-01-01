/**
 * An email account that keeps failing is left alone for a minute. That pause
 * was one for the whole app, and a refused address counted towards it: three
 * bad addresses from one customer within two minutes stopped every customer's
 * email and our own receipts for a minute. An email caught by it was recorded
 * as "may have gone out", so it could never be sent again under its key
 * (2027-01-01).
 *
 * Real send path and real once-only boundary. Stand-ins: SES, the stored keys,
 * and the one table the boundary writes.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const H = vi.hoisted(() => ({
  /** Whose account each message left through, by access key. */
  through: [] as string[],
  say: {} as Record<string, Error | undefined>,
  rows: new Map<string, { id: number; status: string; requestHash: unknown; externalId: string | null; attempts: number }>(),
}));
vi.mock("@aws-sdk/client-ses", () => {
  class Command {
    constructor(public input: unknown) {}
  }
  return {
    SESClient: class {
      key: string;
      constructor(c: { credentials: { accessKeyId: string } }) {
        this.key = c.credentials.accessKeyId;
      }
      async send() {
        H.through.push(this.key);
        const error = H.say[this.key];
        if (error) throw error;
        return { MessageId: `m${H.through.length}` };
      }
    },
    SendEmailCommand: Command, SendRawEmailCommand: Command, GetSendQuotaCommand: Command,
  };
});
// Accounts 1 and 2 send through their own; 3 has none, so ours carries it.
vi.mock("../../server/services/providers/sesCredential", () => ({
  readSesVaultBag: async (orgId: number) => (orgId <= 2 ? { accessKeyId: `own-${orgId}`, secretAccessKey: "s", fromEmail: `a@own-${orgId}.test` } : null),
}));
vi.mock("../../server/storage", () => ({
  storage: new Proxy({}, { get: (_t, prop) => async () => (prop === "getVerifiedEmailDomains" ? [] : undefined) }),
  db: {},
}));
vi.mock("../../server/services/trust/ownerSuppression", async () => (await import("../helpers/ownerSuppressionAllowAll")).ownerSuppressionAllowAll);
vi.mock("../../server/services/orgEmailIdentity", () => ({ getIdentityForSend: async () => null }));
vi.mock("../../server/services/emailSuppressions", () => ({ filterSuppressed: async (allowed: string[]) => ({ allowed, suppressed: [] }), isSuppressed: async () => false }));
vi.mock("../../server/services/emailWarmup", () => ({ reserveSend: async () => ({ ok: true }) }));
vi.mock("../../server/services/unsubscribeTokens", () => ({ issueToken: async () => "tok", buildUnsubscribeUrl: () => "https://app.example.test/u/tok", buildUnsubscribeMailto: () => "u@example.test" }));
vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../server/db", () => ({ db: {} }));
// The boundary's rule in two lines: it runs again only after a proven "not sent".
vi.mock("../../server/services/actions/outwardAction", () => ({
  withOutwardAction: async (a: { idempotencyKey: string }, exec: () => Promise<{ status: string; result?: unknown; error?: Error }>) => {
    const before = H.rows.get(a.idempotencyKey);
    if (before && before.status !== "failed") throw new Error(`refused: ${before.status}`);
    const r = await exec();
    H.rows.set(a.idempotencyKey, { id: 1, status: r.status, requestHash: null, externalId: null, attempts: 1 });
    if (r.status !== "succeeded") throw r.error;
    return r.result;
  },
}));

import { emailService } from "../../server/services/emailService";
import { setSimulatedClockOffset } from "../../server/utils/clock";
import { emailCircuitBreakers, stripeCircuitBreaker } from "../../server/utils/circuitBreaker";

const OURS = "platform-key";
const failure = (name: string, message: string) => Object.assign(new Error(message), { name });
const send = (organizationId: number | undefined, more: object = {}) =>
  emailService.sendEmail({ to: "seller@example.com", subject: "About your parcel", html: "<p>Hi</p>", purpose: "system", transactional: true, retryConfig: { maxRetries: 0 }, organizationId, ...more });
const times = async (n: number, organizationId?: number) => {
  for (let i = 0; i < n; i++) await send(organizationId);
};

beforeEach(() => {
  process.env.AWS_ACCESS_KEY_ID = OURS;
  process.env.AWS_SECRET_ACCESS_KEY = "test-only";
  process.env.AWS_SES_FROM_EMAIL = "no-reply@example.test";
  H.through.length = 0;
  H.say = {};
  H.rows.clear();
  emailCircuitBreakers.reset();
  setSimulatedClockOffset(0);
});

describe("one customer's email trouble stays theirs", () => {
  it("an account that is down is paused; another customer's, and ours, go on", async () => {
    H.say["own-1"] = failure("ECONNRESET", "read ECONNRESET");
    await times(5, 1);
    expect(H.through).toEqual(["own-1", "own-1", "own-1"]); // then left alone
    expect((await send(2)).success).toBe(true);
    expect((await send(3)).success).toBe(true);
    expect((await send(undefined)).success).toBe(true);
    expect(H.through.slice(3)).toEqual(["own-2", OURS, OURS]);
  });

  it("ours being down does not stop a customer who sends through their own", async () => {
    H.say[OURS] = failure("ECONNRESET", "read ECONNRESET");
    await times(4);
    expect((await send(3)).success).toBe(false); // it goes through ours
    expect((await send(1)).success).toBe(true);
    expect(H.through).toEqual([OURS, OURS, OURS, "own-1"]);
  });

  it.each([
    ["a refused address", failure("MessageRejected", "Address blacklisted")],
    ["an unverified sender", failure("MessageRejected", "Email address is not verified")],
  ])("%s is about that message: it never pauses the account", async (_what, error) => {
    H.say[OURS] = error;
    await times(6);
    expect(H.through).toHaveLength(6);
    H.say = {};
    expect((await send(3)).success).toBe(true);
  });

  it("being told to slow down does pause it", async () => {
    H.say[OURS] = failure("Throttling", "Maximum sending rate exceeded");
    await times(5);
    expect(H.through).toHaveLength(3);
  });
});

describe("an email that meets the pause", () => {
  const pause = async () => {
    H.say[OURS] = failure("ECONNRESET", "read ECONNRESET");
    await times(3);
    H.through.length = 0;
  };

  it("was not sent, says so plainly, and can be sent later under the same key", async () => {
    await pause();
    const first = await send(3, { idempotencyKey: "receipt:1" });
    expect(H.through).toEqual([]);
    expect(first.success).toBe(false);
    expect(first).toMatchObject({ errorType: "rate_limit", attempts: 0 });
    expect(first.error).toBe("The email account failed several times in a row, so sending is paused for a minute. This email was not sent. Try again shortly.");
    expect(H.rows.get("receipt:1")?.status).toBe("failed");
    H.say = {};
    setSimulatedClockOffset(61_000);
    expect((await send(3, { idempotencyKey: "receipt:1" })).success).toBe(true);
    expect(H.through).toEqual([OURS]);
  });

  it("but not if an earlier try of the same email may have gone out", async () => {
    H.say[OURS] = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET", name: "ECONNRESET" });
    const r = await send(3, { idempotencyKey: "receipt:2", retryConfig: { maxRetries: 5, baseDelayMs: 1, maxDelayMs: 2 } });
    // Three tries reached SES and opened the pause; the fourth was not made.
    expect(H.through).toHaveLength(3);
    expect(r).toMatchObject({ success: false, errorType: "network_error", attempts: 3 });
    expect(H.rows.get("receipt:2")?.status).toBe("ambiguous");
  });
});

describe("Stripe", () => {
  const refuse = (statusCode?: number) => stripeCircuitBreaker.call(async () => Promise.reject(Object.assign(new Error("no"), { statusCode }))).catch(() => undefined);
  beforeEach(() => stripeCircuitBreaker.reset());

  it("one request it will not accept does not pause billing for everyone", async () => {
    for (let i = 0; i < 6; i++) await refuse(400);
    expect(stripeCircuitBreaker.currentState).toBe("CLOSED");
  });
  it.each([500, 429, undefined])("Stripe in trouble (%s) does", async (status) => {
    for (let i = 0; i < 3; i++) await refuse(status);
    expect(stripeCircuitBreaker.currentState).toBe("OPEN");
  });
});
