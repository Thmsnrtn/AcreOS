/**
 * No customer surface may name MLS as a data source.
 *
 * AcreOS has no MLS / RESO / IDX feed on any customer-facing path. Residential
 * comps come from ATTOM (a property-data vendor, not an MLS). CmaPanel once
 * told operators to run a CMA from "your connected ATTOM / MLS data" — an
 * overclaim.
 *
 * PARSE-BASED: every client source file is parsed with the TypeScript
 * compiler and only the text a customer can READ is inspected — string
 * literals, template text and JSX text. Comments are never visited, so the
 * comment recording why a phrase was removed cannot trip the gate.
 *
 * Forbidden shape: MLS presented as where data comes from (ATTOM / MLS,
 * MLS data / feed / comps / listings / source, connected MLS, from the MLS).
 * Allowed: MLS as a posting CHANNEL the operator lists on, a lead-source
 * option, or a competitor reference ("before the MLS does") — those do not
 * claim AcreOS reads an MLS.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// This gate parses every client source file; under the coverage run it does
// not fit the suite's 30s default, and a killed gate reports nothing.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const CLIENT = path.join(ROOT, "client/src");

const MLS_AS_DATA_SOURCE =
  /ATTOM\s*\/\s*MLS|MLS\s*\/\s*ATTOM|\bMLS\s+(data|feed|comps?|listings?|source|aggregations?|records?)\b|\b(connected|your|from the|from|via)\s+MLS\b|\bRESO\b|\bIDX\b/i;

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(ts|tsx)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Customer-readable text of one source: string literals + template text + JSX text. */
function readableText(file: string, src: string): string[] {
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, kind);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) out.push(n.text);
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n)) out.push(n.text);
    else if (ts.isJsxText(n)) out.push(n.text.replace(/\s+/g, " "));
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const findings = (file: string, src: string) =>
  readableText(file, src).filter((t) => MLS_AS_DATA_SOURCE.test(t));

describe("no customer surface names MLS as a data source", () => {
  const files = walk(CLIENT);

  it("vacuity: the scan reads a real population, including CmaPanel", () => {
    expect(files.length).toBeGreaterThan(500);
    const cma = path.join(CLIENT, "components/deals/CmaPanel.tsx");
    expect(files).toContain(cma);
    expect(readableText(cma, fs.readFileSync(cma, "utf8")).join(" ")).toMatch(/ATTOM/);
  });

  it("no client file's readable text claims an MLS / RESO / IDX data source", () => {
    const bad: string[] = [];
    for (const f of files) {
      for (const t of findings(f, fs.readFileSync(f, "utf8"))) {
        bad.push(`${path.relative(ROOT, f)}: "${t.trim().slice(0, 90)}"`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("canary: the predicate catches each shape in JSX text, a JSX attribute and a plain literal", () => {
    expect(findings("a.tsx", "const A=()=><p>from your connected ATTOM / MLS data</p>;")).toHaveLength(1);
    expect(findings("b.tsx", 'const B=()=><X headline="Connect your MLS feed" />;')).toHaveLength(1);
    expect(findings("c.ts", 'export const c = `Pull comps via RESO`;')).toHaveLength(1);
  });

  it("canary: a comment recording the removal, and MLS as a channel or competitor, are not findings", () => {
    expect(findings("d.tsx", "// was: ATTOM / MLS data\nconst D=()=><p>ATTOM property data</p>;")).toEqual([]);
    expect(findings("e.ts", 'export const e = { mls: "MLS" };')).toEqual([]);
    expect(findings("f.ts", 'export const f = "Reach owners before the MLS does";')).toEqual([]);
  });
});
