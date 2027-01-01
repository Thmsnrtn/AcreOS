/**
 * Every route that writes an organization's sending or integration
 * credentials carries a settings-level role gate (auth audit AUTH-2, #1099).
 *
 * A member could replace the org's Twilio account, API keys, BYOK channels,
 * email domains and identities, mail identities, phone numbers and Pax
 * connectors, because those routes ran `isAuthenticated, getOrCreateOrg` and
 * nothing else — so the org's texts and email to borrowers and leads went out
 * through an account the member controlled.
 *
 * POPULATION. The rule is about writes, so the population is every caller of
 * a credential WRITER (CREDENTIAL_WRITERS), found by scanning every .ts file
 * under server/. A route registration whose span calls one is a credential
 * route and must carry a gate; a non-route file that calls one must be listed
 * in NON_ROUTE_CALLERS with why it is not a request path, so a new service
 * wrapper — a route reaching the writer one call away — fails here until it
 * is read. The behaviour through the real routes is proven in
 * teamAuthority.realdb.test.ts.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");

/** Writers of organization credentials, and the file that defines each. */
const CREDENTIAL_WRITERS: Record<string, string> = {
  upsertOrganizationIntegration: "server/storage/integrationsRepo.ts",
  deleteOrganizationIntegration: "server/storage/integrationsRepo.ts",
  createVerifiedEmailDomain: "server/storage/integrationsRepo.ts",
  updateVerifiedEmailDomain: "server/storage/integrationsRepo.ts",
  deleteVerifiedEmailDomain: "server/storage/integrationsRepo.ts",
  createProvisionedPhoneNumber: "server/storage/integrationsRepo.ts",
  updateProvisionedPhoneNumber: "server/storage/integrationsRepo.ts",
  deleteProvisionedPhoneNumber: "server/storage/integrationsRepo.ts",
  createEmailSenderIdentity: "server/storage/mailRepo.ts",
  updateEmailSenderIdentity: "server/storage/mailRepo.ts",
  setDefaultEmailSenderIdentity: "server/storage/mailRepo.ts",
  deleteEmailSenderIdentity: "server/storage/mailRepo.ts",
  createMailSenderIdentity: "server/storage/mailRepo.ts",
  updateMailSenderIdentity: "server/storage/mailRepo.ts",
  setDefaultMailSenderIdentity: "server/storage/mailRepo.ts",
  deleteMailSenderIdentity: "server/storage/mailRepo.ts",
  recordReturnAddressCheck: "server/services/mail/returnAddress.ts",
  upsertPaxConnector: "server/storage/paxRepo.ts",
  deletePaxConnector: "server/storage/paxRepo.ts",
  setByokCredential: "server/services/byok/key-vault.ts",
  revokeByokCredential: "server/services/byok/key-vault.ts",
  saveTwilioCredentials: "server/services/smsService.ts",
  sendFromNumber: "server/services/sms/orgPhoneNumbers.ts",
  saveTwilioConnection: "server/services/sms/orgPhoneNumbers.ts",
};

/** Files that call a writer and register no route: each is read, and why it is not a request path. */
const NON_ROUTE_CALLERS: Record<string, string> = {
  "server/storage/integrationsRepo.ts": "defines the integration writers",
  "server/storage/mailRepo.ts": "defines the identity writers",
  "server/storage/paxRepo.ts": "defines the connector writers",
  "server/services/mail/returnAddress.ts": "defines recordReturnAddressCheck, the one writer of what an address check found; its one route caller is gated",
  "server/storage.ts": "the storage interface and its delegations",
  "server/services/byok/key-vault.ts": "defines the BYOK writers",
  "server/services/smsService.ts": "defines saveTwilioCredentials, which writes through setByokCredential; its one route caller is gated",
  "server/services/sms/orgPhoneNumbers.ts": "defines sendFromNumber and saveTwilioConnection, which write the Twilio login through setByokCredential; every route caller is gated (2026-12-31)",
  "server/services/stripeConnect.ts": "records the Stripe Connect account; reached from /api/stripe/connect/* (requirePermission canManageBilling) and the signed Connect webhook",
  "server/services/connectOnboardingStalls.ts": "a background job updating Connect onboarding status, no request input",
  "server/services/providers/lobBackfill.ts": "one-time migration of stored integration rows into BYOK, no request input",
  "server/services/providers/rapidapiBackfill.ts": "one-time migration of stored integration rows into BYOK, no request input",
  "server/services/providers/regridBackfill.ts": "one-time migration of stored integration rows into BYOK, no request input",
  "server/services/providers/sendgridBackfill.ts": "one-time migration of stored integration rows into BYOK, no request input",
  "server/services/providers/sesBackfill.ts": "one-time migration of stored integration rows into BYOK, no request input",
  "server/services/providers/twilioBackfill.ts": "one-time migration of stored integration rows into BYOK, no request input",
};

/** A gate that refuses member, va and viewer. */
const SETTINGS_GATE = /requirePermission\(\s*["'](canAccessSettings|canManageBilling)["']\s*\)|requireAdminOrAbove\(\)|requireFounder\b/;

const ROUTE_FLOOR = 25;

function serverFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) out.push(p);
    }
  };
  walk(path.join(ROOT, "server"));
  return out;
}

const REGISTRATION = /\b(?:api|app|router)\.(get|post|put|patch|delete)\(\s*["'`]([^"'`]+)["'`]/g;
const calls = (text: string, fn: string) => new RegExp(`\\b${fn}\\s*\\(`).test(text);

type Route = { file: string; line: number; method: string; path: string; head: string; writers: string[] };

function scan() {
  const routes: Route[] = [];
  const callerFiles = new Set<string>();
  const unreadSpans: string[] = [];
  for (const abs of serverFiles()) {
    const rel = path.relative(ROOT, abs).split(path.sep).join("/");
    const src = stripComments(fs.readFileSync(abs, "utf8"));
    const writersHere = Object.keys(CREDENTIAL_WRITERS).filter((w) => calls(src, w));
    if (writersHere.length === 0) continue;
    callerFiles.add(rel);
    const regs = [...src.matchAll(REGISTRATION)];
    regs.forEach((m, i) => {
      const end = i + 1 < regs.length ? regs[i + 1].index! : src.length;
      const span = src.slice(m.index!, end);
      const writers = writersHere.filter((w) => calls(span, w));
      if (writers.length === 0) return;
      // The middleware chain: everything before the handler function.
      const handlerAt = span.search(/\basync\s*\(|\(\s*req\b/);
      if (handlerAt < 0) {
        unreadSpans.push(`${rel}:${src.slice(0, m.index!).split("\n").length}`);
        return;
      }
      routes.push({
        file: rel,
        line: src.slice(0, m.index!).split("\n").length,
        method: m[1].toUpperCase(),
        path: m[2],
        head: span.slice(0, handlerAt),
        writers,
      });
    });
  }
  return { routes, callerFiles, unreadSpans };
}

describe("organization credential writes need a settings-level role (auth audit AUTH-2)", () => {
  const { routes, callerFiles, unreadSpans } = scan();

  it("every writer is still defined where this test says (a rename cannot empty the population)", () => {
    for (const [fn, file] of Object.entries(CREDENTIAL_WRITERS)) {
      const src = fs.readFileSync(path.join(ROOT, file), "utf8");
      expect(new RegExp(`\\b(?:async\\s+)?(?:function\\s+)?${fn}\\s*[(<]`).test(src), `${fn} in ${file}`).toBe(true);
    }
  });

  it("reads the whole population: no registration span it could not parse, and at least the routes it found when written", () => {
    expect(unreadSpans).toEqual([]);
    expect(routes.length).toBeGreaterThanOrEqual(ROUTE_FLOOR);
  });

  it("every route that calls a credential writer carries a settings-level gate", () => {
    const ungated = routes
      .filter((r) => !SETTINGS_GATE.test(r.head))
      .map((r) => `${r.file}:${r.line} ${r.method} ${r.path} → ${r.writers.join(", ")}`);
    expect(ungated).toEqual([]);
  });

  it("every other file that calls a writer has been read and classified", () => {
    const routeFiles = new Set(routes.map((r) => r.file));
    const unclassified = [...callerFiles].filter((f) => !routeFiles.has(f) && !(f in NON_ROUTE_CALLERS));
    expect(unclassified).toEqual([]);
    // And the classification is not stale: each listed file still calls a writer.
    const stale = Object.keys(NON_ROUTE_CALLERS).filter((f) => !callerFiles.has(f));
    expect(stale).toEqual([]);
  });

  it("the gate predicate is not vacuous: it rejects the shapes that were live", () => {
    expect(SETTINGS_GATE.test(`api.post("/api/sms/config", isAuthenticated, getOrCreateOrg, `)).toBe(false);
    expect(SETTINGS_GATE.test(`api.post("/x", isAuthenticated, getOrCreateOrg, requirePermission("canCreateLead"), `)).toBe(false);
    expect(SETTINGS_GATE.test(`api.post("/x", isAuthenticated, getOrCreateOrg, requirePermission("canAccessSettings"), `)).toBe(true);
  });
});
