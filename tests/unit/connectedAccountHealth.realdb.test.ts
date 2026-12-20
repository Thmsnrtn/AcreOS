/**
 * Support's connected-account read, proved on a REAL database.
 *
 * `check_integration_health` used to answer from AcreOS's own platform keys
 * and from a Twilio column that does not exist, so it told every customer
 * their Twilio credentials were missing and never looked at their mailboxes
 * or their own Stripe account. It now reads `readConnectedAccountHealth`,
 * and each case here seeds the records that hold a customer's connections:
 *  - a key that failed its last connection test → needs_reconnect, with the
 *    test's reason and the BYOK place to fix it;
 *  - a key held only in the vault → connected (the vault counts, unread);
 *  - a Stripe account Stripe has not enabled → finish_setup, Stripe place;
 *  - a mailbox in error → needs_reconnect, mailbox place; a mailbox the
 *    customer disconnected (revoked) is not reported at all;
 *  - another org's broken mailbox and key never appear (tenant scope);
 *  - no credential value appears anywhere in the result.
 *
 * Skips without ACREOS_REAL_DATABASE_URL; runs in the CI jobs that build a schema.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { useRealDb, realDbAvailable } from "../helpers/realDb";

useRealDb("connectedAccountHealth");

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const tag = `cah_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const SECRET = `sk_live_${tag}_DO_NOT_ECHO`;
const describeReal = realDbAvailable ? describe : describe.skip;

describeReal("support reads the customer's own connections (real DB)", () => {
  let db: any;
  let schema: typeof import("../../shared/schema");
  let drizzle: typeof import("drizzle-orm");
  let read: typeof import("../../server/services/connectedAccountHealth").readConnectedAccountHealth;
  let places: typeof import("../../server/services/paxPlaces").PLACE_TEXT;
  const orgIds: number[] = [];
  let own = 0;
  let other = 0;
  let empty = 0;

  beforeAll(async () => {
    drizzle = await import("drizzle-orm");
    schema = await import("../../shared/schema");
    ({ db } = await import("../../server/db"));
    ({ readConnectedAccountHealth: read } = await import("../../server/services/connectedAccountHealth"));
    ({ PLACE_TEXT: places } = await import("../../server/services/paxPlaces"));
    for (const side of ["own", "other", "empty"]) {
      const [org] = await db
        .insert(schema.organizations)
        .values({ name: `CAH ${side} ${tag}`, slug: `cah-${side}-${tag}`, ownerId: `cah-${side}-${tag}` })
        .returning();
      orgIds.push(org.id);
    }
    [own, other, empty] = orgIds;

    const oi = schema.organizationIntegrations;
    await db.insert(oi).values([
      // own: Twilio key whose last test failed.
      { organizationId: own, provider: "twilio", isEnabled: true, credentials: { accountSid: "AC" + tag, authToken: SECRET }, validationError: "Authentication failed: token rejected" },
      // own: Stripe account connected, Stripe has not enabled charges.
      { organizationId: own, provider: "stripe_connect", isEnabled: true, credentials: { stripeConnectAccountId: `acct_${tag}` }, settings: { stripeConnectChargesEnabled: false }, validationError: "Pending requirements: external_account" },
      // own: Regrid key present and tested fine.
      { organizationId: own, provider: "regrid", isEnabled: true, credentials: { apiKey: SECRET }, lastValidatedAt: new Date() },
      // own: SendGrid row DISABLED — not a connection.
      { organizationId: own, provider: "sendgrid", isEnabled: false, credentials: { apiKey: SECRET } },
      // other: a failed Twilio key and a healthy Stripe account.
      { organizationId: other, provider: "twilio", isEnabled: true, credentials: { authToken: SECRET }, validationError: "OTHER ORG ERROR" },
      { organizationId: other, provider: "stripe_connect", isEnabled: true, credentials: { stripeConnectAccountId: `acct_o_${tag}` }, settings: { stripeConnectChargesEnabled: true } },
    ] as any);
    // own: Lob key only in the vault.
    await db.insert(schema.byokCredentials).values({
      organizationId: own,
      channel: "lob",
      credentialKeyEncrypted: Buffer.from("not-a-real-envelope"),
      credentialKeyFingerprint: "x4az",
    } as any);
    const mb = schema.connectedMailboxes;
    await db.insert(mb).values([
      { organizationId: own, userId: `u-${tag}`, provider: "gmail", emailAddress: `broken-${tag}@example.com`, status: "error", lastError: "token refresh failed" },
      { organizationId: own, userId: `u-${tag}`, provider: "outlook", emailAddress: `ok-${tag}@example.com`, status: "connected" },
      { organizationId: own, userId: `u-${tag}`, provider: "gmail", emailAddress: `gone-${tag}@example.com`, status: "revoked", revokedAt: new Date() },
      { organizationId: other, userId: `o-${tag}`, provider: "gmail", emailAddress: `other-${tag}@example.com`, status: "error", lastError: "OTHER ORG ERROR" },
    ] as any);
  }, 60_000);

  afterAll(async () => {
    if (!db || orgIds.length === 0) return;
    const { inArray } = drizzle;
    await db.delete(schema.connectedMailboxes).where(inArray(schema.connectedMailboxes.organizationId, orgIds)).catch(() => undefined);
    await db.delete(schema.byokCredentials).where(inArray(schema.byokCredentials.organizationId, orgIds)).catch(() => undefined);
    await db.delete(schema.organizationIntegrations).where(inArray(schema.organizationIntegrations.organizationId, orgIds)).catch(() => undefined);
    await db.delete(schema.organizations).where(inArray(schema.organizations.id, orgIds)).catch(() => undefined);
  }, 60_000);

  const byKind = (h: Awaited<ReturnType<typeof read>>, kind: string) => h.accounts.filter((a) => a.kind === kind);

  it("control: an org with nothing connected reports every rail not_connected and needs nothing", async () => {
    const h = await read(empty);
    expect(h.accounts.map((a) => a.kind).sort()).toEqual(["lob", "regrid", "sendgrid", "stripe_connect", "twilio"]);
    expect(h.accounts.every((a) => a.state === "not_connected")).toBe(true);
    expect(h.needsCustomer).toBe(0);
  });

  it("a key that failed its last test needs the customer to reconnect it, at the BYOK place", async () => {
    const [twilio] = byKind(await read(own), "twilio");
    expect(twilio.state).toBe("needs_reconnect");
    expect(twilio.detail).toBe("Authentication failed: token rejected");
    expect(twilio.fixAt).toBe(places.byok);
  });

  it("a key held only in the vault is connected; a tested key is connected; a disabled row is not", async () => {
    const h = await read(own);
    expect(byKind(h, "lob")[0]).toMatchObject({ state: "connected", fixAt: null });
    expect(byKind(h, "regrid")[0]).toMatchObject({ state: "connected", fixAt: null });
    expect(byKind(h, "regrid")[0].lastVerifiedAt).not.toBeNull();
    expect(byKind(h, "sendgrid")[0].state).toBe("not_connected");
  });

  it("a Stripe account without charges enabled is finish_setup with Stripe's reason, at the Stripe place", async () => {
    const [stripe] = byKind(await read(own), "stripe_connect");
    expect(stripe).toMatchObject({ state: "finish_setup", detail: "Pending requirements: external_account", fixAt: places.stripeConnect });
    const [ok] = byKind(await read(other), "stripe_connect");
    expect(ok).toMatchObject({ state: "connected", fixAt: null });
  });

  it("a mailbox in error needs reconnecting at the mailbox place; a disconnected one is not reported", async () => {
    const boxes = byKind(await read(own), "mailbox");
    expect(boxes.map((b) => b.label).sort()).toEqual([
      `Your Gmail mailbox broken-${tag}@example.com`,
      `Your Outlook mailbox ok-${tag}@example.com`,
    ]);
    const broken = boxes.find((b) => b.label.includes("broken"))!;
    expect(broken).toMatchObject({ state: "needs_reconnect", detail: "token refresh failed", fixAt: places.mailbox });
  });

  it("counts what needs the customer, reads only its own org, and never returns a credential", async () => {
    const h = await read(own);
    expect(h.needsCustomer).toBe(3); // twilio, stripe, gmail
    const json = JSON.stringify(h);
    expect(json).not.toContain("OTHER ORG ERROR");
    expect(json).not.toContain(`other-${tag}`);
    expect(json).not.toContain(SECRET);
    expect(json).not.toContain(`acct_${tag}`);
  });

  it("the filter narrows to one rail", async () => {
    const h = await read(own, "mailbox");
    expect(new Set(h.accounts.map((a) => a.kind))).toEqual(new Set(["mailbox"]));
  });

  it("refuses an org id that is not real", async () => {
    await expect(read(0)).rejects.toThrow(/real organization id/);
  });
});
