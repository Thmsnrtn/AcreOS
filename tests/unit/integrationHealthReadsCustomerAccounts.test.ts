/**
 * Support's `check_integration_health` answers about the CUSTOMER's own
 * connections, through the one reader that holds them.
 *
 * It used to read AcreOS's platform Stripe key (`process.env.STRIPE_SECRET_KEY`)
 * as if it were the customer's Stripe account, `org.twilioAccountSid` (not a
 * column — so every customer was told their Twilio credentials were missing),
 * and AcreOS's environment Lob/Regrid keys as the customer's. The reader's
 * behaviour is proved on a real database in connectedAccountHealth.realdb;
 * this pins that the handler is that reader's caller and reads nothing else,
 * and that the places it hands the customer are the pinned place registry's.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stripComments } from "../helpers/stripComments";
import { PLACE_TEXT } from "../../server/services/paxPlaces";

const read = (p: string) => readFileSync(p, "utf8");
const SUPPORT_AGENT = stripComments(read("server/ai/supportAgent.ts"));
const READER = stripComments(read("server/services/connectedAccountHealth.ts"));

function caseBody(tool: string): string {
  const start = SUPPORT_AGENT.indexOf(`case "${tool}": {`);
  expect(start, `case "${tool}" not found in supportAgent.ts — repin`).toBeGreaterThan(-1);
  const next = SUPPORT_AGENT.indexOf('\n      case "', start + 1);
  return SUPPORT_AGENT.slice(start, next === -1 ? undefined : next);
}

describe("check_integration_health reads the customer's own accounts", () => {
  const body = caseBody("check_integration_health");

  it("vacuity: the extracted handler is a real body", () => {
    expect(body.length).toBeGreaterThan(300);
    expect(body).toContain("return");
  });

  it("calls the connected-account reader for this org", () => {
    expect(body).toMatch(/readConnectedAccountHealth\(\s*org\.id\b/);
  });

  it("never stands a platform key or a non-column in for the customer's connection", () => {
    for (const forbidden of ["process.env", "twilioAccountSid", "lobApiKey", "regridApiKey", "externalStatusMonitor", "as any"]) {
      expect(body, `handler reads ${forbidden}`).not.toContain(forbidden);
    }
  });

  it("the reader reads no environment key and returns no credential field", () => {
    expect(READER).not.toContain("process.env");
    expect(READER).not.toMatch(/credentialKeyEncrypted\s*[,}]/);
    expect(READER).not.toContain("decrypt(");
    expect(READER).not.toContain("getByokCredential(");
  });

  it("every place it hands the customer comes from the pinned place registry", () => {
    const used = [...READER.matchAll(/PLACE_TEXT\.([A-Za-z]+)/g)].map((m) => m[1]);
    expect(new Set(used)).toEqual(new Set(["stripeConnect", "byok", "mailbox"]));
    for (const k of used) expect(typeof (PLACE_TEXT as Record<string, string>)[k]).toBe("string");
    expect(PLACE_TEXT.stripeConnect).toBe("Settings \u2192 Billing \u2192 Stripe Connect");
  });
});
