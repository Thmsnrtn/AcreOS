/**
 * URL bearer secrets never reach a log line, a trace span or an error report.
 *
 * Some request URLs carry the credential itself: a borrower portal access
 * token in the path, a signer token in `?t=`, an OAuth `?code=`. Request URLs
 * are logged in many places (the global `/api` request logger, timeout and
 * signature-failure warnings, the sunset logger, the OpenTelemetry server
 * span, Sentry's request context). G-1 internal review (2026-12-08) found the
 * secret reaching logs through two of those sites while the handler behind
 * them was carefully redacting it.
 *
 * The cure is one redactor (`server/utils/urlSecrets.ts`) on the shared paths
 * every one of those sites already passes through. This file pins:
 *
 *   1. THE POPULATION. Every route registration in `server/` whose path has a
 *      param named like a token or secret, and every `req.query.<name>` read
 *      whose name is secret-shaped, must be listed in the registry. Adding a
 *      seventh token route without listing it is what goes red. Floors stop a
 *      parser that quietly matches nothing from reading as "all covered".
 *   2. NO STALE ENTRIES. Every registry template is still a registered route.
 *   3. BEHAVIOUR. Each listed template and query name is masked by
 *      `redactPII`, and the real logger writes no secret — including on a
 *      `__pii_safe` line, which waives the PII patterns and nothing else.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { REPO_SWEEP_TIMEOUT_MS, stripComments } from "../helpers/stripComments";
import { URL_SECRET_REGISTRY, redactUrlSecrets } from "../../server/utils/urlSecrets";

const {
  pathRoutes: SECRET_PATH_ROUTES,
  secretParam: SECRET_PARAM,
  queryNames: SECRET_QUERY_NAMES,
  marker: REDACTED_URL_SECRET,
} = URL_SECRET_REGISTRY;
import { redactPII } from "../../server/utils/logger";

// THIS FILE SWEEPS server/. Declared, not inherited (see stripComments.ts).
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const SECRET = "SeCrEtVaLuE0123456789";

function serverFiles(dir = path.join(ROOT, "server")): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...serverFiles(p));
    else if (/\.ts$/.test(e.name) && !/\.(test|spec)\.ts$/.test(e.name)) out.push(p);
  }
  return out;
}

/** A query name is secret-shaped when it names a token, secret, signature or
 * one-time code — or is the single letter `t`, the signer-token convention. */
const SECRET_QUERY_SHAPE = /^(t|code|sig|signature)$|token|secret/i;

/** Secret-SHAPED names that are not secrets, by exact name, each with why.
 * Adding one here is a claim someone can check. */
const NOT_A_SECRET: Record<string, string> = {
  pageToken: "the mailbox list pagination cursor (routes-mailbox.ts), not a credential",
};

const REGISTRATION = /\.(?:get|post|put|patch|delete|all|use)\(\s*(["'`])((?:(?!\1)[^\\\n])*)\1/g;

type Scan = {
  files: number;
  registrations: number;
  /** template-literal paths with `${…}`: counted, never silently skipped */
  unparsed: string[];
  secretRoutes: Map<string, string[]>;
  secretQueryNames: Map<string, string[]>;
  allPaths: Set<string>;
};

let cached: Scan | null = null;
function scan(): Scan {
  if (cached) return cached;
  const s: Scan = {
    files: 0,
    registrations: 0,
    unparsed: [],
    secretRoutes: new Map(),
    secretQueryNames: new Map(),
    allPaths: new Set(),
  };
  for (const file of serverFiles()) {
    const src = stripComments(fs.readFileSync(file, "utf8"));
    const rel = path.relative(ROOT, file);
    s.files++;
    for (const m of src.matchAll(REGISTRATION)) {
      const p = m[2];
      if (!p.startsWith("/")) continue;
      s.registrations++;
      if (m[1] === "`" && p.includes("${")) {
        s.unparsed.push(`${rel}: ${p}`);
        continue;
      }
      s.allPaths.add(p);
      const params = [...p.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((x) => x[1]);
      if (params.some((n) => SECRET_PARAM.test(n))) {
        s.secretRoutes.set(p, [...(s.secretRoutes.get(p) ?? []), rel]);
      }
    }
    for (const m of src.matchAll(/req\.query(?:\.([A-Za-z_$][\w$]*)|\[\s*["']([^"']+)["']\s*\])/g)) {
      const name = m[1] ?? m[2];
      if (SECRET_QUERY_SHAPE.test(name)) {
        s.secretQueryNames.set(name, [...(s.secretQueryNames.get(name) ?? []), rel]);
      }
    }
  }
  cached = s;
  return s;
}

/** A registry template covers a registered path if it IS that path, or — for
 * a path registered on a router — ends with it (the registry holds the
 * mounted path). */
function covered(registered: string): boolean {
  return SECRET_PATH_ROUTES.some((t) => t === registered || t.endsWith(registered));
}

describe("URL secrets: the population is the registry", () => {
  it("reads the whole route surface (floors)", () => {
    const s = scan();
    expect(s.files).toBeGreaterThan(1500);
    expect(s.registrations).toBeGreaterThan(2500);
    // Measured 2026-12-10: 4 distinct token-bearing route templates, 5 registrations.
    expect(s.secretRoutes.size).toBeGreaterThanOrEqual(4);
    // Measured 2026-12-10: `t` (public signing) and `code` (OAuth callback).
    expect(s.secretQueryNames.size).toBeGreaterThanOrEqual(2);
  });

  it("every token-bearing route registration is listed in SECRET_PATH_ROUTES", () => {
    const missing = [...scan().secretRoutes.entries()]
      .filter(([p]) => !covered(p))
      .map(([p, files]) => `${p}  (${files.join(", ")})`);
    expect(missing, "add the MOUNTED template to SECRET_PATH_ROUTES in server/utils/urlSecrets.ts").toEqual([]);
  });

  it("every secret-shaped query read is listed in SECRET_QUERY_NAMES", () => {
    const missing = [...scan().secretQueryNames.keys()].filter(
      (n) => !SECRET_QUERY_NAMES.includes(n) && !(n in NOT_A_SECRET),
    );
    expect(missing, "add the name to SECRET_QUERY_NAMES in server/utils/urlSecrets.ts").toEqual([]);
  });

  it("no registry template is stale", () => {
    const { allPaths } = scan();
    const stale = SECRET_PATH_ROUTES.filter((t) => ![...allPaths].some((p) => p === t || t.endsWith(p)));
    expect(stale).toEqual([]);
  });

  it("no token-bearing path is hidden in an unparsed template literal", () => {
    const hidden = scan().unparsed.filter((u) => /token|secret/i.test(u));
    expect(hidden).toEqual([]);
  });
});

function sample(template: string): string {
  return template.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_m, n: string) => (SECRET_PARAM.test(n) ? SECRET : "42"));
}

describe("URL secrets: behaviour", () => {
  it.each(SECRET_PATH_ROUTES.map((t) => [t]))("masks the secret in %s, bare and as a full URL", (t) => {
    for (const input of [sample(t), `https://acreos.io${sample(t)}?x=1`, JSON.stringify({ path: sample(t) })]) {
      const out = redactPII(input);
      expect(out).not.toContain(SECRET);
      expect(out).toContain(REDACTED_URL_SECRET);
    }
  });

  it.each(SECRET_QUERY_NAMES.map((n) => [n]))("masks the query value of %s", (n) => {
    const out = redactPII(`/api/x/1?a=1&${n}=${SECRET}&b=2`);
    expect(out).not.toContain(SECRET);
    expect(out).toContain(`${n}=${REDACTED_URL_SECRET}`);
    expect(out).toContain("a=1");
    expect(out).toContain("b=2");
  });

  it("leaves ordinary paths and text unchanged", () => {
    for (const s of ["/api/leads/12", "/api/portal", "GET /api/deals/7?page=2", "no url here", ""]) {
      expect(redactUrlSecrets(s)).toBe(s);
    }
  });
});

describe("URL secrets: the real logger writes none (production JSON lines)", () => {
  // The production serialiser writes every top-level option into the JSON
  // line; the dev formatter prints only the message and metadata. The leak
  // lived in the production form, so that is the form read here.
  const lines: string[] = [];
  const capture = (...a: unknown[]) => {
    lines.push(a.map(String).join(" "));
  };
  const savedEnv = process.env.NODE_ENV;
  afterEach(() => {
    vi.restoreAllMocks();
    lines.length = 0;
    process.env.NODE_ENV = savedEnv;
    vi.resetModules();
  });

  async function productionLogger() {
    process.env.NODE_ENV = "production";
    vi.resetModules();
    return (await import("../../server/utils/logger")).logger;
  }

  it("on an ordinary line, a __pii_safe line, top-level extras, an Error and an error", async () => {
    const log = await productionLogger();
    vi.spyOn(console, "log").mockImplementation(capture);
    vi.spyOn(console, "warn").mockImplementation(capture);
    vi.spyOn(console, "error").mockImplementation(capture);
    const portal = sample(SECRET_PATH_ROUTES[0]);
    log.info("HTTP Request", { metadata: { method: "POST", path: portal } });
    log.info(`hit ${portal}`, { metadata: { __pii_safe: true, path: portal, url: `/api/public/sign/1?t=${SECRET}` } });
    // The sunset logger's shape: the URL as a TOP-LEVEL extra, not metadata.
    log.warn("Sunset endpoint accessed after sunset date", { path: `${portal}?t=${SECRET}`, ip: "203.0.113.9" });
    log.info("wrapped", { error: new Error(`fetch ${portal} failed`) });
    log.error(`failed at ${portal}`, new Error(`upstream rejected ${portal}`));
    expect(lines.length).toBe(5);
    for (const l of lines) {
      expect(l).not.toContain(SECRET);
      // Vacuity: the line did carry the URL, masked — not dropped.
      expect(l).toContain(REDACTED_URL_SECRET);
      expect(() => JSON.parse(l)).not.toThrow();
    }
  });

  it("scrubs PII in a top-level extra too", async () => {
    const log = await productionLogger();
    vi.spyOn(console, "warn").mockImplementation(capture);
    log.warn("lookup", { who: "someone@example.com" });
    expect(lines[0]).not.toContain("someone@example.com");
    expect(lines[0]).toContain("[redacted-email]");
  });
});
