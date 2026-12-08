/**
 * ATTOM is called only through the provider registry.
 *
 * The registry is where a paid lookup meets the tier filter, the circuit
 * breaker, the licence-aware cache, the org's own key or its credit pool, and
 * (for AcreOS-funded lookups) the founder's platform data budget. A raw
 * request to ATTOM elsewhere skips all of it and spends on AcreOS's key with
 * no cap. The county job did exactly that, for up to 200 counties a night,
 * and so did the blind-offer wizard's county comps route.
 *
 * PREDICATE: a string or template literal naming ATTOM's API path family
 * (`/propertyapi/`, which every ATTOM data endpoint sits under) or its API
 * hosts with a path. Literals are read with the TypeScript parser, so a
 * comment describing a removed call is never a hit (CLAUDE.md, fourth law).
 *
 * POPULATION: every non-test .ts file under server/ and shared/, walked from
 * disk — a new file is in it without anyone adding it. Floors guard the walk.
 *
 * KNOWN_DIRECT: two older direct callers this change did not touch (title
 * search and zoning). They are debt: the register may only shrink, and an
 * entry whose file no longer matches fails as stale.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "fs";
import { join, relative, resolve } from "path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/stripComments";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
const ALLOWED = new Set(["server/services/providers/attom-provider.ts"]);
const KNOWN_DIRECT: Record<string, string> = {
  "server/services/titleSearchService.ts": "property detail by APN for title search, platform key",
  "server/services/zoningService.ts": "zoning fallback, platform key",
};
const KNOWN_DIRECT_BASELINE = 2;

const ATTOM_REQUEST = /\/propertyapi\/|api(?:\.gateway)?\.attomdata\.com\/(?!docs\b)\S/i;

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === "__tests__") continue;
      out.push(...walk(full));
    } else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts") && !/\.test\.ts$/.test(e.name)) {
      out.push(full);
    }
  }
  return out;
}

/** Every string and template-literal text in the file, comments never visited. */
function literalsOf(source: string, name = "f.ts"): string[] {
  const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteralLike(n)) out.push(n.text);
    else if (ts.isTemplateExpression(n)) {
      out.push(n.head.text);
      for (const span of n.templateSpans) out.push(span.literal.text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const callsAttom = (src: string) => literalsOf(src).some((l) => ATTOM_REQUEST.test(l));

const files = [...walk(join(ROOT, "server")), ...walk(join(ROOT, "shared"))];
const hits = files.filter((f) => callsAttom(readFileSync(f, "utf8"))).map((f) => relative(ROOT, f).replace(/\\/g, "/"));

describe("ATTOM only through the provider registry", () => {
  it("reads the whole population", () => {
    expect(files.length).toBeGreaterThan(1500);
  });

  it("the sanctioned provider still matches (the predicate is live)", () => {
    expect(hits).toContain("server/services/providers/attom-provider.ts");
  });

  it("no file outside the provider issues an ATTOM request, beyond the registered debt", () => {
    const unexpected = hits.filter((h) => !ALLOWED.has(h) && !(h in KNOWN_DIRECT));
    expect(unexpected, "call ATTOM through providerRegistry.lookup (see server/services/countyLandSales.ts)").toEqual([]);
  });

  it("the debt register is exact and only shrinks", () => {
    const stale = Object.keys(KNOWN_DIRECT).filter((k) => !hits.includes(k));
    expect(stale, "stale entries — remove them and lower KNOWN_DIRECT_BASELINE").toEqual([]);
    expect(Object.keys(KNOWN_DIRECT).length).toBe(KNOWN_DIRECT_BASELINE);
    expect(KNOWN_DIRECT_BASELINE).toBeLessThanOrEqual(2);
  });

  it("the county job and the county comps route are clean", () => {
    expect(hits).not.toContain("server/jobs/countyAssessorIngest.ts");
    expect(hits).not.toContain("server/routes-data-intelligence.ts");
  });

  it("predicate: a request is a hit, a comment or a docs link is not", () => {
    expect(callsAttom('const u = new URL("https://api.gateway.attomdata.com/propertyapi/v1.0.0/saleshistory/detail");')).toBe(true);
    expect(callsAttom("const p = `/propertyapi/v1.0.0/sale/snapshot?x=${y}`;")).toBe(true);
    expect(callsAttom('const b = "https://api.attomdata.com/property/detail";')).toBe(true);
    expect(callsAttom('// used to fetch "https://api.gateway.attomdata.com/propertyapi/..." here')).toBe(false);
    expect(callsAttom('const docs = "https://api.gateway.attomdata.com/docs";')).toBe(false);
    expect(callsAttom('const home = "https://api.gateway.attomdata.com";')).toBe(false);
  });
});
