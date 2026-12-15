/**
 * Caught-error text reaching the client through `Errors.*` only shrinks.
 *
 * A handler that catches an exception and passes the exception's own text to
 * `Errors.badRequest(res, err.message)` (or any `Errors` helper that takes
 * caller text) turns whatever the thrower wrote into the response body: a
 * driver error naming a column or constraint, a file path, a vendor's raw
 * reply. `Errors.internal(res, err)` is the designed sink for an unknown
 * exception — it maps the typed operational errors and answers everything else
 * generically — and is not counted. Registry: DEFECT-0050 closed the 5xx half
 * of this; this ratchet holds the 4xx half, which nothing measured.
 *
 * This slice is the census and the ratchet, not a sweep: the current sites are
 * recorded in `caughtErrorText.baseline.json`, keyed
 * `file::helper.role::raw|typed`. A NEW site fails; removing one requires
 * lowering its baseline in the same commit (a stale-high entry fails too), so
 * the number only goes down. "typed" means the call sits behind
 * `err instanceof SomeError` for a class other than `Error` — usually a refusal
 * written for the client — and is still counted, separately, so a fix can tell
 * the two apart.
 *
 * Population: every non-test .ts under server/ (parsed, never regex-scanned),
 * and in each file every catch clause, promise rejection handler and
 * error-named function parameter, and every `Errors.*` call. Floors on each;
 * the helper tables are checked against the real `Errors` object so a new
 * helper cannot sit outside them; one canary per extraction shape.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { REPO_ROOT, listServerSources, parseSource, rel } from "../helpers/serverPopulation";
import { analyzeSource, DETAILS_ARG, MESSAGE_ARG, NO_TEXT_HELPERS, type FileReport, type Site } from "../helpers/caughtErrorText";
import baseline from "./caughtErrorText.baseline.json";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const keyOf = (s: Site) => `${s.file}::${s.helper}.${s.role}::${s.typed ? "typed" : "raw"}`;

function analyze(src: string): FileReport {
  return analyzeSource(parseSource("fixture.ts", src), "fixture.ts");
}
const sitesOf = (src: string) => analyze(src).sites;

describe("the detector (canaries — one per shape it relies on)", () => {
  const inCatch = (body: string, binding = "err") => `async function h(req, res) { try { await go(); } catch (${binding}) { ${body} } }`;

  it.each([
    ["bare .message", "return Errors.badRequest(res, err.message);"],
    ["?? fallback", 'return Errors.badRequest(res, err.message ?? "Bad request");'],
    ["|| fallback", 'return Errors.badRequest(res, err.message || "Failed");'],
    ["instanceof ternary", 'return Errors.badRequest(res, err instanceof Error ? err.message : "Bad request");'],
    ["String() fallback", "return Errors.badRequest(res, err instanceof Error ? err.message : String(err));"],
    ["template", "return Errors.badRequest(res, `Upload failed: ${err.message}`);"],
    ["template of the error", "return Errors.badRequest(res, `Upload failed: ${err}`);"],
    ["concatenation", 'return Errors.badRequest(res, "Upload failed: " + err.message);'],
    ["String(err)", "return Errors.badRequest(res, String(err));"],
    ["toString()", "return Errors.badRequest(res, err.toString());"],
    ["bare binding", "return Errors.badRequest(res, err);"],
    ["cast and non-null", "return Errors.badRequest(res, (err as Error)!.message);"],
    ["optional chain", "return Errors.badRequest(res, err?.message);"],
    ["element access", 'return Errors.badRequest(res, err["message"]);'],
    ["nested cause", "return Errors.badRequest(res, err.cause.message);"],
    ["string method", "return Errors.badRequest(res, err.message.slice(0, 200));"],
    ["stack", "return Errors.badRequest(res, err.stack);"],
    ["const alias", "const msg = err instanceof Error ? err.message : String(err); return Errors.badRequest(res, msg);"],
    ["alias of alias", "const m1 = err.message; const m2 = m1.trim(); return Errors.badRequest(res, m2);"],
    ["destructured text", "const { message } = err; return Errors.badRequest(res, message);"],
    ["destructured and renamed", "const { message: why } = err as Error; return Errors.badRequest(res, why);"],
    ["let assigned later", 'let msg = "Failed"; if (x) msg = err.message; return Errors.badRequest(res, msg);'],
    ["alias declared in a nested block", "if (x) { const msg = err.message; return Errors.badRequest(res, msg); }"],
    ["extractor helper", "return Errors.badRequest(res, getErrorMessage(err));"],
    ["inside a nested arrow", "items.forEach((i) => Errors.badRequest(res, err.message));"],
    ["other text helper", "return Errors.unprocessable(res, err.message);"],
    ["conflict helper", "return Errors.conflict(res, err.message);"],
    ["notFound interpolates its entity into the message", "return Errors.notFound(res, err.message);"],
    ["refusedUntil message is argument 2", 'return Errors.refusedUntil(res, "CODE", err.message, { nextStep });'],
  ])("flags %s", (_label, body) => {
    const s = sitesOf(inCatch(body));
    expect(s).toHaveLength(1);
    expect(s[0].role).toBe("message");
    expect(s[0].source).toBe("catch");
  });

  it.each([
    ["details object", 'return Errors.badRequest(res, "Import failed", { reason: err.message });'],
    ["details shorthand of an alias", 'const message = err.message; return Errors.badRequest(res, "Import failed", { message });'],
    ["details as the error", 'return Errors.badRequest(res, "Import failed", err);'],
    ["validationFailed details", "return Errors.validationFailed(res, err.message);"],
    ["limitExceeded details", "return Errors.limitExceeded(res, { reason: \"x\", message: err.message });"],
  ])("flags %s as details", (_label, body) => {
    const s = sitesOf(inCatch(body));
    expect(s).toHaveLength(1);
    expect(s[0].role).toBe("details");
  });

  it("flags a promise .catch handler, a .then rejection handler and an error-forwarding helper", () => {
    expect(sitesOf("p.catch((e) => Errors.badRequest(res, e.message));")[0]?.source).toBe("promise-catch");
    expect(sitesOf("p.catch(function (e) { return Errors.badRequest(res, e.message); });")[0]?.source).toBe("promise-catch");
    expect(sitesOf("p.then(ok, (e) => Errors.badRequest(res, e.message));")[0]?.source).toBe("then-rejected");
    expect(sitesOf("function refuse(res, err: unknown) { Errors.badRequest(res, err.message); }")[0]?.source).toBe("error-param");
    expect(sitesOf("function refuse(res, failure: QuotaError) { Errors.badRequest(res, failure.message); }")[0]?.source).toBe("error-param");
    expect(sitesOf("const h = (err, req, res, next) => Errors.badRequest(res, err.message);")[0]?.source).toBe("error-param");
  });

  it("labels a call behind `instanceof SomeError` as typed, and `instanceof Error` as raw", () => {
    expect(sitesOf(inCatch("if (err instanceof QuotaError) return Errors.badRequest(res, err.message);"))[0]?.typed).toBe(true);
    expect(sitesOf(inCatch("return err instanceof QuotaError ? Errors.badRequest(res, err.message) : Errors.internal(res, err);"))[0]?.typed).toBe(true);
    expect(sitesOf(inCatch("if (!(err instanceof QuotaError)) throw err; return Errors.badRequest(res, err.message);"))[0]?.typed).toBe(true);
    expect(sitesOf(inCatch("if (err instanceof Error) return Errors.badRequest(res, err.message);"))[0]?.typed).toBe(false);
    expect(sitesOf(inCatch("if (!(err instanceof QuotaError)) log(err); return Errors.badRequest(res, err.message);"))[0]?.typed).toBe(false);
  });

  it.each([
    ["the designed sink", "return Errors.internal(res, err);"],
    ["fixed copy", 'return Errors.badRequest(res, "That file could not be read.");'],
    ["the condition of a ternary only", 'return Errors.badRequest(res, err instanceof Error ? "Bad file" : "Bad request");'],
    ["a non-text field", "return Errors.badRequest(res, err.code);"],
    ["zod issue copy", "return Errors.badRequest(res, err.issues[0].message);"],
    ["zod errors copy", 'return Errors.validationFailed(res, err.errors.map((e) => e.message));'],
    ["a structured refusal result", "const r = decide(); return Errors.badRequest(res, r.message);"],
    ["a quoted mention", '// was: Errors.badRequest(res, err.message)\nreturn Errors.badRequest(res, "Failed");'],
    ["a string mention", 'return Errors.badRequest(res, "err.message");'],
    ["shadowed by an inner const", 'if (x) { const err = { message: "Fixed copy" }; return Errors.badRequest(res, err.message); }'],
    ["an alias overwritten with fixed copy", 'let msg = err.message; const msgCopy = "Fixed"; return Errors.badRequest(res, msgCopy);'],
    ["a helper with no text argument", 'return Errors.notFound(res, "Lead");'],
  ])("does not flag %s", (_label, body) => {
    expect(sitesOf(inCatch(body))).toEqual([]);
  });

  it("ends a binding's reach where a nested parameter shadows it", () => {
    // `failure` is not an error-shaped name, so the inner parameter is an ordinary
    // value. (An inner parameter NAMED like an error — `(err) => …` — is read as
    // one in its own right: see the error-param canary.)
    const src = inCatch("items.forEach((failure) => Errors.badRequest(res, failure.message));", "failure");
    expect(sitesOf(src)).toEqual([]);
    expect(sitesOf(inCatch("items.forEach((x) => Errors.badRequest(res, failure.message));", "failure"))).toHaveLength(1);
  });

  it("does not read outside a catch, and a parameter typed string is never the error", () => {
    expect(sitesOf("function f(res, err) { const x = 1; } Errors.badRequest(res, err.message);")).toEqual([]);
    expect(sitesOf("function f(res, error: string) { Errors.badRequest(res, error); }")).toEqual([]);
  });

  it("counts a destructured or bare catch instead of skipping it", () => {
    const r = analyze("try { a(); } catch ({ message }) { Errors.badRequest(res, message); } try { b(); } catch { c(); }");
    expect(r.catchClauses).toBe(2);
    expect(r.patternOrBareCatches).toBe(2);
  });

  it("reports an Errors helper it cannot classify", () => {
    expect(analyze('try { a(); } catch (err) { Errors.somethingNew(res, err.message); }').unknownHelpers).toHaveLength(1);
  });
});

// ── the population ───────────────────────────────────────────────────────────

const FILES = listServerSources();
const reports = FILES.map((f) => analyzeSource(parseSource(f, fs.readFileSync(f, "utf8")), rel(f)));
const SITES = reports.flatMap((r) => r.sites);
const sum = (k: keyof Pick<FileReport, "catchClauses" | "promiseHandlers" | "errorParams" | "errorsCalls" | "errorsCallsInCatch">) =>
  reports.reduce((n, r) => n + r[k], 0);

describe("the population", () => {
  it("is real (floors)", () => {
    expect(FILES.length).toBeGreaterThan(1000);
    expect(sum("catchClauses")).toBeGreaterThan(4000);
    expect(sum("promiseHandlers")).toBeGreaterThan(300);
    expect(sum("errorParams")).toBeGreaterThan(200);
    expect(sum("errorsCalls")).toBeGreaterThan(4000);
    expect(sum("errorsCallsInCatch")).toBeGreaterThan(2000);
    // The census found 226 sites on 2026-12-14; a parser that stopped matching
    // would read as a sudden clean tree.
    //
    // These two floors sit on the population the census exists to SHRINK, so
    // legitimate progress walks toward them. Lowered 2026-12-15 for the census
    // slice wave (slices 16-32): measured 119 sites / 108 from catch on main
    // 3ab138202, and 101 / 90 on the composed tree of the queued slices. The
    // load-bearing vacuity checks are the floors ABOVE (files, catch clauses,
    // Errors.* calls), which census work does not move. Lower these again,
    // naming the wave, when a measured wave approaches them; never delete them.
    expect(SITES.length).toBeGreaterThan(60);
    expect(SITES.filter((s) => s.source === "catch").length).toBeGreaterThan(50);
    expect(SITES.filter((s) => s.source === "error-param").length).toBeGreaterThan(0);
  });

  it("every Errors helper is classified (the tables cover the real object)", () => {
    const file = path.join(REPO_ROOT, "server/utils/errors.ts");
    const sf = parseSource(file, fs.readFileSync(file, "utf8"));
    const helpers: string[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "Errors" && n.initializer) {
        let init: ts.Expression = n.initializer;
        while (ts.isAsExpression(init) || ts.isSatisfiesExpression(init) || ts.isParenthesizedExpression(init)) init = init.expression;
        if (ts.isObjectLiteralExpression(init)) {
          for (const p of init.properties) if (p.name && ts.isIdentifier(p.name)) helpers.push(p.name.text);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
    expect(helpers.length).toBeGreaterThan(15);
    const unclassified = helpers.filter((h) => !(h in MESSAGE_ARG) && !(h in DETAILS_ARG) && !NO_TEXT_HELPERS.has(h));
    expect(unclassified).toEqual([]);
    expect(reports.flatMap((r) => r.unknownHelpers)).toEqual([]);
  });
});

describe("caught-error text through Errors.* only shrinks", () => {
  const current: Record<string, number> = {};
  for (const s of SITES) current[keyOf(s)] = (current[keyOf(s)] ?? 0) + 1;
  const base = baseline as Record<string, number>;

  it("no NEW site hands a caught error's text to the client", () => {
    const grown = Object.entries(current)
      .filter(([k, n]) => n > (base[k] ?? 0))
      .map(([k, n]) => {
        const lines = SITES.filter((s) => keyOf(s) === k).map((s) => s.line).join(", ");
        return `${k}: ${n} (baseline ${base[k] ?? 0}) at line ${lines} — answer with fixed copy, or Errors.internal(res, err) for an unknown error`;
      });
    expect(grown).toEqual([]);
  });

  it("a removed site lowers its baseline in the same commit (no stale headroom)", () => {
    const stale = Object.entries(base)
      .filter(([k, n]) => n > (current[k] ?? 0))
      .map(([k, n]) => `${k}: baseline ${n}, now ${current[k] ?? 0} — lower it in caughtErrorText.baseline.json`);
    expect(stale).toEqual([]);
  });
});
