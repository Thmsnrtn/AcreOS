/**
 * An org email identity is marked VERIFIED only when its domain's SPF policy
 * actually authorizes SendGrid — read as RFC 7208 reads it, not as a substring.
 *
 * Before this, `verifyIdentity` passed SPF for any `v=spf1` TXT that merely
 * contained the text "sendgrid.net", so a domain whose policy did NOT authorize
 * SendGrid was marked verified and registered, and receivers then failed its
 * mail on SPF (G-1 internal review, url-substring class).
 *
 * Driven through the REAL `verifyIdentity` with its own DNS / registration
 * injection seam; the db is an in-memory single identity row. DKIM and DMARC
 * are published correctly in every case, so SPF alone decides the verdict.
 */
import { describe, it, expect, vi, beforeAll, beforeEach } from "vitest";

const state = vi.hoisted(() => ({ row: null as Record<string, unknown> | null, updates: [] as Record<string, unknown>[] }));

vi.mock("../../server/db", () => {
  const db = {
    select() {
      return { from: () => ({ where: () => ({ limit: async () => (state.row ? [state.row] : []) }) }) };
    },
    update() {
      return {
        set(v: Record<string, unknown>) {
          return { where: async () => { state.updates.push(v); } };
        },
      };
    },
  };
  const pool = { on() {}, query: async () => ({ rows: [] }), end: async () => {} };
  return { db, pool, replicaPool: pool, dbReplica: null, dbReadOnly: db, dbReplicaUnsafe: db };
});

import {
  verifyIdentity,
  generateDkimKeypair,
  buildDkimRecordValue,
  buildSpfRecordValue,
} from "../../server/services/orgEmailIdentity";

const DOMAIN = "mail.spf-canary.test";
const SELECTOR = "acreos1";
let dkimTxt: string;

beforeAll(() => {
  const { publicKey } = generateDkimKeypair();
  dkimTxt = buildDkimRecordValue(publicKey);
  state.row = { id: 1, dkimDomain: DOMAIN, dkimSelector: SELECTOR, dkimPublicKey: publicKey, sendgridDomainId: null };
});

beforeEach(() => {
  state.updates.length = 0;
});

/** Verify with `spfRecords` as the apex TXT set; DKIM/DMARC always correct. */
async function verifyWithSpf(spfRecords: string[][]) {
  const register = vi.fn(async () => ({ ok: true, sendgridDomainId: "sg_1" }));
  const result = await verifyIdentity(1, {
    dnsResolveTxt: async (host) => {
      if (host === `${SELECTOR}._domainkey.${DOMAIN}`) return [[dkimTxt]];
      if (host === `_dmarc.${DOMAIN}`) return [["v=DMARC1; p=quarantine"]];
      if (host === DOMAIN) return spfRecords;
      return [];
    },
    registerWithSendGrid: register,
  });
  return { result, register };
}

describe("SPF authorizes SendGrid (RFC 7208, not a substring)", () => {
  it.each([
    ["the record RangeMeridian tells the org to publish", [[buildSpfRecordValue()]]],
    ["include among other mechanisms", [["v=spf1 ip4:192.0.2.1 include:_spf.google.com include:sendgrid.net -all"]]],
    ["explicit + qualifier", [["v=spf1 +include:sendgrid.net ~all"]]],
    ["TXT split into 255-byte chunks", [["v=spf1 include:sendg", "rid.net ~all"]]],
    ["upper case", [["V=SPF1 INCLUDE:SENDGRID.NET ~ALL"]]],
    ["alongside unrelated non-SPF TXT records", [["google-site-verification=abc"], ["v=spf1 include:sendgrid.net ~all"]]],
  ])("verifies: %s", async (_label, records) => {
    const { result, register } = await verifyWithSpf(records);
    expect(result.checks.spf.ok).toBe(true);
    expect(result.status).toBe("verified");
    expect(register).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a lookalike domain", [["v=spf1 include:notsendgrid.net ~all"]]],
    ["a lookalike suffix", [["v=spf1 include:sendgrid.net.attacker.test ~all"]]],
    ["a FAIL-qualified include", [["v=spf1 -include:sendgrid.net ~all"]]],
    ["a softfail-qualified include", [["v=spf1 ~include:sendgrid.net -all"]]],
    ["the name only in a modifier", [["v=spf1 -all exp=explain.sendgrid.net"]]],
    ["a non-SPF TXT naming it", [["sendgrid.net verification token"]]],
    ["a version prefix that is not v=spf1", [["v=spf10 include:sendgrid.net ~all"]]],
    ["two SPF records (permerror, RFC 7208 §4.5)", [["v=spf1 include:sendgrid.net ~all"], ["v=spf1 -all"]]],
    ["no SPF record", []],
  ])("does NOT verify: %s", async (_label, records) => {
    const { result, register } = await verifyWithSpf(records);
    expect(result.checks.spf.ok).toBe(false);
    expect(result.status).toBe("provisioning");
    expect(register).not.toHaveBeenCalled();
    expect(state.updates.at(-1)?.status).toBe("provisioning");
  });
});
