/**
 * Twilio account URLs are built ONE way, and that way refuses a hostile value.
 *
 * Eighteen call sites used to interpolate an Account SID (and, on some, a
 * country code or a resource SID) straight into a template string on
 * api.twilio.com. The host was fixed, but the path was not: a value carrying
 * "/", "..", "?" or "#" re-aims the request at another Twilio resource under
 * the caller's credentials. Four of those values came from a request; the
 * rest from stored or platform credentials.
 *
 * The cure is one builder, `twilioAccountUrl` in server/utils/twilioIds.ts,
 * which refuses any SID or segment that is not a shape Twilio uses. This gate
 * holds three things:
 *   1. the builder refuses the hostile shapes and accepts the real ones;
 *   2. POPULATION: no file in server/ or shared/ other than the builder spells
 *      a Twilio account URL by hand — so an 19th call site cannot quietly
 *      bypass it — with a floor on files read and on adopted call sites;
 *   3. a canary per shape the scan relies on, so a scan that stops matching
 *      reads as red, not as clean.
 */
import { describe, it, expect, vi } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });
import {
  isTwilioAccountSid,
  twilioAccountUrl,
  twilioCountryCode,
} from "../../server/utils/twilioIds";

const ROOT = join(__dirname, "..", "..");
const SID = "AC" + "0123456789abcdef".repeat(2);
const BUILDER_FILE = "server/utils/twilioIds.ts";

describe("twilioAccountUrl — the one builder", () => {
  it("builds the account resource and sub-resources", () => {
    expect(twilioAccountUrl(SID)).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}.json`);
    expect(twilioAccountUrl(SID, "Messages.json")).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`,
    );
    expect(twilioAccountUrl(SID, "AvailablePhoneNumbers", "US", "Local.json")).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${SID}/AvailablePhoneNumbers/US/Local.json`,
    );
    expect(twilioAccountUrl(SID, "IncomingPhoneNumbers", "PN" + "a".repeat(32) + ".json")).toMatch(
      /\/IncomingPhoneNumbers\/PNa{32}\.json$/,
    );
  });

  it.each([
    ["a traversal in the SID", `${SID}/../../Accounts`],
    ["a query in the SID", `${SID}?x=1`],
    ["a fragment in the SID", `${SID}#x`],
    ["an encoded slash in the SID", `${SID}%2F..`],
    ["a SID one hex short", SID.slice(0, -1)],
    ["a non-AC SID", "SK" + "0".repeat(32)],
    ["an array (a repeated query key)", [SID, SID]],
    ["undefined (an unset env var)", undefined],
  ])("refuses %s", (_label, sid) => {
    expect(isTwilioAccountSid(sid)).toBe(false);
    expect(() => twilioAccountUrl(sid)).toThrow();
  });

  it.each([
    ["a traversal", ".."],
    ["a slash", "US/../X"],
    ["a query", "Local.json?x=1"],
    ["an encoded slash", "US%2F.."],
    ["an empty segment", ""],
  ])("refuses a segment carrying %s", (_label, seg) => {
    expect(() => twilioAccountUrl(SID, "AvailablePhoneNumbers", seg, "Local.json")).toThrow();
  });

  it("country codes: absent → US, two letters upper-cased, anything else refused", () => {
    expect(twilioCountryCode(undefined)).toBe("US");
    expect(twilioCountryCode("")).toBe("US");
    expect(twilioCountryCode("ca")).toBe("CA");
    expect(twilioCountryCode("US/../X")).toBeNull();
    expect(twilioCountryCode("USA")).toBeNull();
    expect(twilioCountryCode(["US", "CA"])).toBeNull();
  });
});

// ── Population ────────────────────────────────────────────────────────────────

/** A Twilio ACCOUNT url spelled by hand: the base followed by a path. */
const HAND_BUILT_MARK = "api.twilio.com/2010-04-01/Accounts/";
const isHandBuilt = (code: string): boolean => code.includes(HAND_BUILT_MARK);
const BUILDER_CALL = /\btwilioAccountUrl\(/g;

function walk(dir: string, out: string[]): void {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(name)) out.push(full);
  }
}

function scan(): { files: number; handBuilt: string[]; adoptedCalls: number } {
  const files: string[] = [];
  walk(join(ROOT, "server"), files);
  walk(join(ROOT, "shared"), files);
  const handBuilt: string[] = [];
  let adoptedCalls = 0;
  for (const file of files) {
    const rel = relative(ROOT, file);
    const code = stripComments(readFileSync(file, "utf8"));
    if (rel === BUILDER_FILE) continue;
    if (isHandBuilt(code)) handBuilt.push(rel);
    adoptedCalls += (code.match(BUILDER_CALL) ?? []).length;
  }
  return { files: files.length, handBuilt, adoptedCalls };
}

describe("population — no Twilio account URL is built by hand", () => {
  it(
    "every Twilio account URL in server/ and shared/ goes through twilioAccountUrl",
    () => {
      const { files, handBuilt, adoptedCalls } = scan();
      // Floors: the walk read the tree, and the builder is really adopted.
      // 18 call sites were converted on 2026-12-09; the count may grow.
      expect(files).toBeGreaterThan(1500);
      expect(adoptedCalls).toBeGreaterThanOrEqual(18);
      expect(handBuilt, "build the URL with twilioAccountUrl (server/utils/twilioIds.ts)").toEqual([]);
    },
    REPO_SWEEP_TIMEOUT_MS,
  );

  // Canaries: one per shape the scan relies on.
  it("canary: a hand-built template URL in code is seen", () => {
    const code = stripComments("const u = `https://api.twilio.com/2010-04-01/Accounts/${sid}.json`;");
    expect(isHandBuilt(code)).toBe(true);
  });
  it("canary: a hand-built concatenated URL in code is seen", () => {
    const code = stripComments('const u = "https://api.twilio.com/2010-04-01/Accounts/" + sid + ".json";');
    expect(isHandBuilt(code)).toBe(true);
  });
  it("canary: the same URL named in a comment is not a finding", () => {
    const code = stripComments("// was `https://api.twilio.com/2010-04-01/Accounts/${sid}.json`\nconst u = 1;");
    expect(isHandBuilt(code)).toBe(false);
  });
});

// ── The two public rate-limit keys ───────────────────────────────────────────

describe("public parcel rate-limit keys read a session id only from a single string", () => {
  it.each([
    ["server/routes-public-parcel-report.ts", "reportRequestKey"],
    ["server/routes-public-parcel-check.ts", "parcelCheckKey"],
  ])("%s :: %s", (file, fn) => {
    const code = stripComments(readFileSync(join(ROOT, file), "utf8"));
    const start = code.indexOf(`function ${fn}(`);
    expect(start, `${fn} not found in ${file}`).toBeGreaterThan(-1);
    const body = code.slice(start, code.indexOf("\n}\n", start));
    expect(body).toContain('typeof req.query.sid === "string"');
    expect(body).not.toMatch(/req\.query\.sid as string/);
    expect(body).toMatch(/sid\.length <= 64/);
  });
});
