/**
 * Founder ruling 2026-12-17B item 6: the false "your existing property records
 * are unchanged" timeout message goes.
 *
 * - The BULK fetch writes as it goes, so its failure copy never says
 *   "unchanged", whatever the error.
 * - The SINGLE-property fetch says "unchanged" only when the server ANSWERED
 *   with an error (it writes last, after a successful lookup). When the
 *   request never came back (browser timeout, abort, dropped connection) it
 *   says it could not confirm.
 *
 * The hooks must actually USE these functions (a canonical copy function the
 * hook does not call proves nothing), so the adoption is checked on the
 * parsed hook: each mutation's onError reaches its copy function, and no
 * string literal in either hook's onError claims "unchanged".
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  bulkParcelFetchFailureCopy,
  requestNeverAnswered,
  singleParcelFetchFailureCopy,
} from "../../client/src/lib/parcelFetchCopy";

const timeout = Object.assign(new Error("signal timed out"), { name: "TimeoutError" });
const abort = Object.assign(new Error("The operation was aborted."), { name: "AbortError" });
const dropped = new TypeError("Failed to fetch");
const answered = Object.assign(new Error("500: Internal error"), { name: "ApiError", status: 500 });

describe("what a failed parcel fetch may say about the records", () => {
  it("the bulk fetch never claims the records are unchanged, whatever the error", () => {
    for (const msg of ["signal timed out", "500: Internal error", "", "Failed to fetch"]) {
      const copy = bulkParcelFetchFailureCopy(msg);
      expect(copy).not.toMatch(/unchanged/i);
      expect(copy).toMatch(/couldn't confirm/i);
      expect(copy).toMatch(/run it again/i);
    }
  });

  it("a request that never came back is told apart from one the server answered", () => {
    expect(requestNeverAnswered(timeout)).toBe(true);
    expect(requestNeverAnswered(abort)).toBe(true);
    expect(requestNeverAnswered(dropped)).toBe(true);
    expect(requestNeverAnswered(answered)).toBe(false);
    expect(requestNeverAnswered(new Error("x"))).toBe(false);
    expect(requestNeverAnswered(null)).toBe(false);
  });

  it("the single fetch says 'unchanged' only when the server answered", () => {
    expect(singleParcelFetchFailureCopy("500: Internal error", answered)).toMatch(/unchanged/);
    for (const e of [timeout, abort, dropped]) {
      const copy = singleParcelFetchFailureCopy(e.message, e);
      expect(copy).not.toMatch(/unchanged/i);
      expect(copy).toMatch(/couldn't confirm/i);
    }
  });
});

describe("the hooks use the copy (adoption, read from the parsed hook)", () => {
  const file = path.resolve(__dirname, "../../client/src/hooks/use-parcels.ts");
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);

  /** The onError property of the useMutation call inside the named hook. */
  function onErrorOf(hook: string): ts.Node {
    let out: ts.Node | null = null;
    sf.forEachChild((n) => {
      if (!ts.isFunctionDeclaration(n) || n.name?.text !== hook) return;
      n.forEachChild(function walk(c): void {
        if (ts.isPropertyAssignment(c) && ts.isIdentifier(c.name) && c.name.text === "onError") out = c.initializer;
        ts.forEachChild(c, walk);
      });
    });
    expect(out, `${hook}: onError not found`).not.toBeNull();
    return out!;
  }
  function calls(node: ts.Node): string[] {
    const names: string[] = [];
    node.forEachChild(function walk(c): void {
      if (ts.isCallExpression(c) && ts.isIdentifier(c.expression)) names.push(c.expression.text);
      ts.forEachChild(c, walk);
    });
    return names;
  }
  function literals(node: ts.Node): string[] {
    const out: string[] = [];
    node.forEachChild(function walk(c): void {
      if (ts.isStringLiteralLike(c)) out.push(c.text);
      if (ts.isTemplateExpression(c)) {
        out.push(c.head.text);
        for (const s of c.templateSpans) out.push(s.literal.text);
      }
      ts.forEachChild(c, walk);
    });
    return out;
  }

  it("the bulk hook's onError renders bulkParcelFetchFailureCopy and refreshes the list", () => {
    const onError = onErrorOf("useFetchAllParcels");
    expect(calls(onError)).toContain("bulkParcelFetchFailureCopy");
    expect(onError.getText(sf)).toMatch(/invalidateQueries/);
  });

  it("the single hook's onError renders singleParcelFetchFailureCopy and refreshes the property", () => {
    const onError = onErrorOf("useFetchPropertyParcel");
    expect(calls(onError)).toContain("singleParcelFetchFailureCopy");
    expect(onError.getText(sf)).toMatch(/invalidateQueries/);
  });

  it("neither writer hook's onError carries its own 'unchanged' literal", () => {
    for (const hook of ["useFetchAllParcels", "useFetchPropertyParcel"]) {
      const lits = literals(onErrorOf(hook));
      expect(lits.length, `${hook}: no literals read (vacuity)`).toBeGreaterThan(0);
      expect(lits.filter((l) => /unchanged/i.test(l)), hook).toEqual([]);
    }
  });

  it("the bulk hook sends the answer's continueAfterId back on the next click", () => {
    const src = sf.getFullText();
    expect(src).toMatch(/continueAfter\.current\s*=\s*data\.continueAfterId/);
    expect(src).toMatch(/afterId:\s*continueAfter\.current/);
  });
});
