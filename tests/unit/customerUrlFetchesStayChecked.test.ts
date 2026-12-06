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
/** The pinned client's own module: it defines safePinnedPost, it does not call it on a customer URL. */
const PINNED_DEFINITION = "server/services/mail/safeFetch.ts";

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
        // A file is in the population if it checks a customer URL either way:
        // `validateUrl` (then fetch), or the pinned client, which checks and
        // sends in one step. A file that moved from the first to the second
        // stays in, so its floor still proves the call is there.
        if (rel === DEFINITION || rel === PINNED_DEFINITION) continue;
        if (/\b(?:validateUrl|safePinnedPost)\s*\(/.test(stripComments(fs.readFileSync(p, "utf8")))) out.push(rel);
      }
    }
  };
  walk(path.join(ROOT, "server"));
  return out.sort();
}

/**
 * Each outbound call's full argument text, with balanced parentheses: every
 * `fetch(`, and every `safePinnedPost(` — the pinned client (services/mail/
 * safeFetch.ts), which resolves once, connects only to the checked address
 * and never follows a redirect by construction. A file that moved from fetch
 * to the pinned client still counts toward its floor, so the floor cannot be
 * met by a file whose customer-URL call silently vanished.
 */
function fetchCalls(src: string): string[] {
  const out: string[] = [];
  const re = /\b(?:fetch|safePinnedPost)\(/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src))) {
    let depth = 0;
    let j = m.index + m[0].length - 1;
    for (; j < src.length; j++) {
      if (src[j] === "(") depth++;
      else if (src[j] === ")" && --depth === 0) break;
    }
    out.push(src.slice(m.index, j + 1));
  }
  return out;
}
const toFixedVendor = (call: string) => /^fetch\(\s*["'`]https:\/\/[a-z0-9.-]+\.(com|io|net|org)[/"'`$]/i.test(call);
const doesNotFollow = (call: string) => call.startsWith("safePinnedPost(") || /\bredirect\s*:\s*["']manual["']/.test(call);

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

  it("POST /api/webhooks/test posts through the pinned client (a per-file floor alone is met by the file's other fetches)", () => {
    const src = stripComments(fs.readFileSync(path.join(ROOT, "server/routes-integrations.ts"), "utf8"));
    const start = src.indexOf('"/api/webhooks/test"');
    expect(start, "route registration found").toBeGreaterThan(0);
    const next = src.indexOf("api.", start + 1);
    const handler = src.slice(start, next > start ? next : undefined);
    expect(fetchCalls(handler).map((c) => c.split("(")[0])).toEqual(["safePinnedPost"]);
  });

  it("the predicates are not vacuous", () => {
    expect(doesNotFollow(`fetch(url, { method: "POST", headers, body })`)).toBe(false);
    expect(doesNotFollow(`fetch(url, { redirect: "manual" })`)).toBe(true);
    expect(doesNotFollow(`safePinnedPost(url, { body, headers, timeoutMs: 1 })`)).toBe(true);
    expect(fetchCalls(`await safePinnedPost(url, { body: f(x), headers })`)).toEqual([`safePinnedPost(url, { body: f(x), headers })`]);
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
