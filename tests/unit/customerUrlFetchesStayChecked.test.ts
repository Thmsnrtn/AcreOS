/**
 * A URL a customer supplies is fetched only after `validateUrl`, and a
 * redirect is never followed past that check (auth audit AUTH-3, #1099).
 *
 * `validateUrl` checks the FIRST hop. Three fetches of customer webhook URLs
 * followed redirects, so a customer's server answering
 * `307 Location: http://<internal>/…` turned AcreOS into a client of its own
 * private network — and `POST /api/webhooks/test` reported that address's
 * status back, a port probe. Closing it found a fourth, worse shape: the MLS
 * connector fetched the org's typed base URL with NO check at all and returned
 * the body.
 *
 * POPULATION: every server file that calls `validateUrl(` is a file that
 * fetches customer-supplied URLs; in each, every `fetch(` whose URL is not a
 * literal `https://` vendor host must say `redirect: "manual"`. A per-file
 * floor proves the walker found each file's fetches.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const DEFINITION = "server/middleware/fileUploadSecurity.ts";

/** Files that fetch customer-supplied URLs, and how many such fetches each held when this was written. */
const EXPECTED_FLOOR: Record<string, number> = {
  "server/routes-integrations.ts": 1,
  "server/jobs/webhookJobHandler.ts": 1,
  "server/services/publicWebhookDispatcher.ts": 1,
  "server/services/teamWebhookDispatcher.ts": 1,
  "server/services/connectors/executor.ts": 2,
  "server/services/agentOrchestration.ts": 1,
  "server/services/webhookDispatcher.ts": 1,
  "server/routes-title-partners.ts": 1,
};

function filesCallingValidateUrl(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ts")) {
        const rel = path.relative(ROOT, p).split(path.sep).join("/");
        if (rel !== DEFINITION && /\bvalidateUrl\s*\(/.test(stripComments(fs.readFileSync(p, "utf8")))) out.push(rel);
      }
    }
  };
  walk(path.join(ROOT, "server"));
  return out.sort();
}

/** Each `fetch(` call's full argument text, with balanced parentheses. */
function fetchCalls(src: string): string[] {
  const out: string[] = [];
  const re = /\bfetch\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    let depth = 0;
    let j = m.index + "fetch".length;
    for (; j < src.length; j++) {
      if (src[j] === "(") depth++;
      else if (src[j] === ")" && --depth === 0) break;
    }
    out.push(src.slice(m.index, j + 1));
  }
  return out;
}
const toFixedVendor = (call: string) => /^fetch\(\s*["'`]https:\/\/[a-z0-9.-]+\.(com|io|net|org)[/"'`$]/i.test(call);
const doesNotFollow = (call: string) => /\bredirect\s*:\s*["']manual["']/.test(call);

describe("customer-supplied URLs stay checked (auth audit AUTH-3)", () => {
  const files = filesCallingValidateUrl();

  it("the population is the files this test was written over, plus any new one (which must be added)", () => {
    for (const f of Object.keys(EXPECTED_FLOOR)) expect(files, f).toContain(f);
  });

  it.each(files)("%s: every fetch of a non-vendor URL refuses to follow a redirect", (file) => {
    const calls = fetchCalls(stripComments(fs.readFileSync(path.join(ROOT, file), "utf8"))).filter((c) => !toFixedVendor(c));
    if (file in EXPECTED_FLOOR) expect(calls.length, "fetches found").toBeGreaterThanOrEqual(EXPECTED_FLOOR[file]);
    expect(calls.filter((c) => !doesNotFollow(c)).map((c) => c.replace(/\s+/g, " ").slice(0, 120))).toEqual([]);
  });

  it("the predicates are not vacuous", () => {
    expect(doesNotFollow(`fetch(url, { method: "POST", headers, body })`)).toBe(false);
    expect(doesNotFollow(`fetch(url, { redirect: "manual" })`)).toBe(true);
    expect(toFixedVendor("fetch('https://api.twilio.com/2010-04-01/Accounts.json', {})")).toBe(true);
    expect(toFixedVendor("fetch(`${baseUrl}/Property?x`, {})")).toBe(false);
    expect(toFixedVendor("fetch(url, {})")).toBe(false);
  });
});

vi.mock("../../server/storage", () => ({
  storage: {
    getPaxConnector: async () => ({ status: "connected", credentialsEncrypted: "x" }),
  },
}));
const mlsCreds = vi.hoisted(() => ({ value: { accessToken: "tok", mlsUrl: "" } as Record<string, string> }));
vi.mock("../../server/services/fieldEncryption", () => ({
  decryptCredentials: () => JSON.stringify(mlsCreds.value),
}));

describe("the MLS connector checks the org's base URL before sending its token there", () => {
  it.each(["http://127.0.0.1:5432", "http://169.254.169.254/latest/meta-data#", "http://localhost/reso", "file:///etc/passwd"])(
    "%s is refused and nothing is fetched",
    async (mlsUrl) => {
      mlsCreds.value = { accessToken: "tok", mlsUrl };
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      const { searchMlsListings } = await import("../../server/services/connectors/executor");
      const r = (await searchMlsListings({ id: 1 } as never, { city: "Austin" })) as { success: boolean; error?: string };
      expect(r.success).toBe(false);
      expect(r.error).toMatch(/not a public address/);
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    },
  );
});
