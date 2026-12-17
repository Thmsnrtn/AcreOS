/**
 * DEFECT-0235 — a closed deal that stops being a cash sale is retracted in
 * BOTH places it was recorded: the valuation training corpus and the
 * cross-customer market network. The defect was that three paths (reopen,
 * Close & Carry, the close's own re-judgement) each retracted the training
 * label directly and nothing retracted the network contribution.
 *
 * The gate reads the WHOLE server population for the forbidden shape — a
 * direct training retraction anywhere but the one joint function — so a
 * fourth path that retracts one half alone fails here, wherever it is
 * written. And every read of network contributions in the contributor module
 * applies the retraction predicate, counted, so a new reader that forgets it
 * fails too.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = resolve(__dirname, "../..");
const CONTRIBUTOR = "server/services/marketNetworkContributor.ts";

function serverFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "node_modules") serverFiles(p, out);
    } else if (p.endsWith(".ts") && !p.endsWith(".test.ts") && !p.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

const files = serverFiles(resolve(ROOT, "server")).map((p) => ({
  rel: relative(ROOT, p),
  src: stripComments(readFileSync(p, "utf8")),
}));

/** The body of a top-level `export async function name(` in a source text. */
// The body is the first `{` after the parameter list's closing paren that is
// not inside a return-type annotation's angle brackets — a return type such as
// `Promise<{ published: number }>` opens a brace that is not the body.
function functionBody(src: string, name: string): string {
  const start = src.indexOf(`export async function ${name}(`);
  if (start < 0) return "";
  let i = src.indexOf("(", start);
  for (let parens = 0; i < src.length; i++) {
    if (src[i] === "(") parens++;
    else if (src[i] === ")" && --parens === 0) break;
  }
  let open = -1;
  for (let angle = 0, j = i + 1; j < src.length; j++) {
    if (src[j] === "<") angle++;
    else if (src[j] === ">" && src[j - 1] !== "=") angle--;
    else if (src[j] === "{" && angle === 0) { open = j; break; }
  }
  if (open < 0) return "";
  let depth = 0;
  for (let i = open; i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) return src.slice(open, i + 1);
  }
  return "";
}

describe("DEFECT-0235 — the sale is retracted in both places, by one function", () => {
  it("reads the server population (vacuity)", () => {
    expect(files.length).toBeGreaterThan(1100);
    expect(files.some((f) => f.rel === CONTRIBUTOR)).toBe(true);
  });

  it("the body walker skips a return-type annotation (canary)", () => {
    const fixture =
      "export async function f(a: number): Promise<{ n: number }> {\n  return inner(a);\n}\n";
    expect(functionBody(fixture, "f")).toBe("{\n  return inner(a);\n}");
  });

  it("no file retracts the training label of a sale except through retractClosedSale", () => {
    const sites: string[] = [];
    for (const { rel, src } of files) {
      let at = src.indexOf(".retractTrainingTransaction(");
      while (at >= 0) {
        sites.push(rel);
        at = src.indexOf(".retractTrainingTransaction(", at + 1);
      }
    }
    // Exactly one call site in production: inside the joint function.
    expect(sites).toEqual([CONTRIBUTOR]);
    const joint = functionBody(files.find((f) => f.rel === CONTRIBUTOR)!.src, "retractClosedSale");
    expect(joint).toMatch(/\.retractTrainingTransaction\(/);
    expect(joint).toMatch(/\breturn retractNetworkContribution\(orgId, dealId\)/);
  });

  it("every path that un-sells a closed deal calls the joint retraction", () => {
    const src = (rel: string) => files.find((f) => f.rel === rel)!.src;
    // Reopen: the transition hook, leaving `closed`.
    const hook = src("server/services/dealLifecycleEvents.ts");
    const leaving = hook.indexOf('before.status === "closed"');
    expect(leaving).toBeGreaterThan(0);
    expect(hook.slice(leaving, leaving + 400)).toMatch(/retractClosedSale\(orgId, dealId\)/);
    // Close & Carry.
    const notes = src("server/routes-notes.ts");
    const helper = notes.slice(notes.indexOf("async function retractCarriedDealSale("));
    expect(helper.slice(0, 600)).toMatch(/await retractClosedSale\(orgId, dealId\)/);
    // The close's own re-judgement after the write.
    const close = src("server/services/dealCloseEvidence.ts");
    const rejudge = close.indexOf("if (!still.ok)");
    expect(rejudge).toBeGreaterThan(0);
    expect(close.slice(rejudge, rejudge + 400)).toMatch(/await retractClosedSale\(orgId, deal\.id\)/);
  });

  it("every read of network contributions skips retracted rows", () => {
    const src = files.find((f) => f.rel === CONTRIBUTOR)!.src;
    const reads: string[] = [];
    const offenders: string[] = [];
    for (const marker of [".from(marketMetrics)", ".update(marketMetrics)"]) {
      let at = src.indexOf(marker);
      while (at >= 0) {
        // The statement: from the marker to the end of its WHERE (the chain's `;`).
        const chain = src.slice(at, src.indexOf(";", at));
        reads.push(`${marker}@${at}`);
        if (!/liveNetworkContribution\(\)/.test(chain)) offenders.push(`${marker}@${at}`);
        at = src.indexOf(marker, at + 1);
      }
    }
    // already-contributed dedupe, cohort count, served figure, the retraction itself.
    expect(reads.length).toBeGreaterThanOrEqual(4);
    expect(offenders).toEqual([]);
  });
});
