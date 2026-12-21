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
 * error-named function parameter, every `Errors.*` call, and — widened
 * 2026-12-21 (desk ruling #1043 comment 7897692674) — every direct call to the
 * raw body writers `sendError` / `sendErrorWithFields` bound to
 * `server/utils/errors.ts`. Those 315 calls had never been read: a route that
 * wrote `sendError(res, 400, "BAD_REQUEST", err.message)` was invisible to a
 * census of `Errors.*`. Measured on main 8941be850 the widening added 40 sites
 * (23 keys) to the baseline: a population change, recorded, not a raise. Floors on each;
 * the helper tables are checked against the real `Errors` object so a new
 * helper cannot sit outside them; one canary per extraction shape.
 */
import { describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";
import { stripComments } from "../helpers/stripComments";
import { REPO_ROOT, listServerSources, parseSource, rel } from "../helpers/serverPopulation";
import { analyzeSource, boundSenders, BUILTIN_ERROR_CLASSES, SENDER_ARGS, DETAILS_ARG, MESSAGE_ARG, NO_TEXT_HELPERS, PARAM_CLASS_RULING, TYPED_GUARDS, type FileReport, type Site } from "../helpers/caughtErrorText";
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

  describe("a registered type guard (TYPED_GUARDS) narrows only when bound to its module", () => {
    // A fixture placed where a route file lives, so `./services/mail/mailLane`
    // resolves to the registered module.
    const at = "server/routes-fixture.ts";
    const typedOf = (src: string) => analyzeSource(parseSource(at, src), at).sites.map((x) => x.typed);
    const handler = (body: string) => `async function h(req, res) { try { await go(); } catch (chargeErr) { ${body} } }`;
    const exitUnless = "if (!isHouseMailShort(chargeErr)) throw chargeErr; return Errors.paymentRequired(res, chargeErr.message);";

    it("a static import from the registered module → typed", () => {
      expect(typedOf(`import { isHouseMailShort } from "./services/mail/mailLane";\n${handler(exitUnless)}`)).toEqual([true]);
    });
    it("an `await import(module)` destructuring → typed", () => {
      const src = `async function h(req, res) { const { isHouseMailShort } = await import("./services/mail/mailLane"); try { await go(); } catch (chargeErr) { ${exitUnless} } }`;
      expect(typedOf(src)).toEqual([true]);
    });
    it("an `await import(module)` binds only inside its own function", () => {
      const real = `async function a(req, res) { const { isHouseMailShort } = await import("./services/mail/mailLane"); try { await go(); } catch (chargeErr) { ${exitUnless} } }`;
      const shim = `async function b(req, res) { const { isHouseMailShort } = await import("./services/mail/shim"); try { await go(); } catch (chargeErr) { ${exitUnless} } }`;
      expect(typedOf(`${real}\n${shim}`)).toEqual([true, false]);
    });
    it("the positive form (`if (guard(err)) return …`) → typed", () => {
      expect(typedOf(`import { isHouseMailShort } from "./services/mail/mailLane";\n${handler("if (isHouseMailShort(chargeErr)) return Errors.paymentRequired(res, chargeErr.message);")}`)).toEqual([true]);
    });
    it("the same name from ANOTHER module → raw", () => {
      expect(typedOf(`import { isHouseMailShort } from "./services/mail/elsewhere";\n${handler(exitUnless)}`)).toEqual([false]);
      expect(typedOf(`function isHouseMailShort(e) { return true; }\n${handler(exitUnless)}`)).toEqual([false]);
    });
    it("an unregistered guard, even from the same module → raw", () => {
      const body = "if (!isSomethingElse(chargeErr)) throw chargeErr; return Errors.paymentRequired(res, chargeErr.message);";
      expect(typedOf(`import { isSomethingElse } from "./services/mail/mailLane";\n${handler(body)}`)).toEqual([false]);
    });
    it("the guard applied to something other than the caught error → raw", () => {
      const body = "if (!isHouseMailShort(other)) throw chargeErr; return Errors.paymentRequired(res, chargeErr.message);";
      expect(typedOf(`import { isHouseMailShort } from "./services/mail/mailLane";\n${handler(body)}`)).toEqual([false]);
    });
    it("a negated guard that does not exit → raw", () => {
      const body = "if (!isHouseMailShort(chargeErr)) log(chargeErr); return Errors.paymentRequired(res, chargeErr.message);";
      expect(typedOf(`import { isHouseMailShort } from "./services/mail/mailLane";\n${handler(body)}`)).toEqual([false]);
    });
    it("an aliased import (`{ isHouseMailShort as short }`) → typed under its local name", () => {
      const body = "if (!short(chargeErr)) throw chargeErr; return Errors.paymentRequired(res, chargeErr.message);";
      expect(typedOf(`import { isHouseMailShort as short } from "./services/mail/mailLane";\n${handler(body)}`)).toEqual([true]);
    });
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

  describe("the parameter rule: a parameter declared as a refusal class is typed (founder ruling 7754622081, 1(a))", () => {
    const at = "server/routes-fixture.ts";
    const imp = 'import { DispositionRefusal } from "./services/wholesale/disposition";\n';
    const run = (src: string) => analyzeSource(parseSource(at, src), at).sites;
    const typedOf = (src: string) => run(src).map((x) => x.typed);

    it("a class imported from a repo module → typed, and names its class and module", () => {
      const s = run(`${imp}function refuse(res, err: DispositionRefusal) { return Errors.notFound(res, err.message); }`);
      expect(s.map((x) => x.typed)).toEqual([true]);
      expect(s[0].typedBy).toEqual({ kind: "param-class", class: "DispositionRefusal", module: "server/services/wholesale/disposition.ts" });
    });
    it("a type-only import, an aliased import and the @shared alias → typed", () => {
      expect(typedOf('import type { DispositionRefusal } from "./services/wholesale/disposition";\nfunction r(res, err: DispositionRefusal) { Errors.conflict(res, err.message); }')).toEqual([true]);
      const aliased = run('import { DispositionRefusal as Refusal } from "./services/wholesale/disposition";\nfunction r(res, err: Refusal) { Errors.conflict(res, err.message); }');
      expect(aliased[0].typedBy?.class).toBe("DispositionRefusal");
      expect(run('import { LaneRefusal } from "@shared/lanes/refusal";\nfunction r(res, err: LaneRefusal) { Errors.conflict(res, err.message); }')[0].typedBy?.module).toBe("shared/lanes/refusal.ts");
    });
    it("a class declared in the same file → typed", () => {
      expect(typedOf("class QuotaRefusal extends Error {}\nfunction r(res, err: QuotaRefusal) { Errors.badRequest(res, err.message); }")).toEqual([true]);
    });
    it("reaches through a nested arrow that does not rebind the name", () => {
      expect(typedOf(`${imp}function r(res, err: DispositionRefusal) { items.forEach(() => Errors.badRequest(res, err.message)); }`)).toEqual([true]);
    });

    it.each([
      ["unknown", "function r(res, err: unknown) { Errors.badRequest(res, err.message); }"],
      ["Error", "function r(res, err: Error) { Errors.badRequest(res, err.message); }"],
      ["any", "function r(res, err: any) { Errors.badRequest(res, err.message); }"],
      ["no annotation", "function r(res, err) { Errors.badRequest(res, err.message); }"],
      ["Error, even imported under another name", 'import { Error as Refusal } from "./errors";\nfunction r(res, err: Refusal) { Errors.badRequest(res, err.message); }'],
      ["Error, even imported from a repo module", 'import { Error } from "./errors";\nfunction r(res, err: Error) { Errors.badRequest(res, err.message); }'],
      ["a built-in error class", "function r(res, err: TypeError) { Errors.badRequest(res, err.message); }"],
      ["a built-in error class declared locally by that name", "class RangeError extends Error {}\nfunction r(res, err: RangeError) { Errors.badRequest(res, err.message); }"],
      ["an unbound class name", "function r(res, err: QuotaError) { Errors.badRequest(res, err.message); }"],
      ["a package's error class", 'import { ZodError } from "zod";\nfunction r(res, err: ZodError) { Errors.badRequest(res, err.message); }'],
      ["a union with Error", `${imp}function r(res, err: DispositionRefusal | Error) { Errors.badRequest(res, err.message); }`],
      ["a qualified name", "function r(res, err: NodeJS.ErrnoException) { Errors.badRequest(res, err.message); }"],
      ["a generic", `${imp}function r(res, err: DispositionRefusal<string>) { Errors.badRequest(res, err.message); }`],
      ["the parameter reassigned", `${imp}function r(res, err: DispositionRefusal, other: unknown) { err = other as any; Errors.badRequest(res, err.message); }`],
      ["the parameter re-declared inside as another error", `${imp}function r(res, err: DispositionRefusal, cause: unknown) { { const err = cause; Errors.badRequest(res, err.message); } }`],
      ["a nested catch binding the same name", `${imp}function r(res, err: DispositionRefusal) { try { go(); } catch (err) { Errors.badRequest(res, err.message); } }`],
      ["a nested function's own error parameter", `${imp}function r(res, err: DispositionRefusal) { items.forEach((err) => Errors.badRequest(res, err.message)); }`],
      ["the text read through an alias", `${imp}function r(res, err: DispositionRefusal) { const m = err.message; Errors.badRequest(res, m); }`],
      ["a second, untyped error parameter", `${imp}function r(res, err: DispositionRefusal, cause: unknown) { Errors.badRequest(res, cause.message); }`],
      ["typed text mixed with an alias of an untyped error", `${imp}function r(res, err: DispositionRefusal, cause: unknown) { const m = cause.message; Errors.badRequest(res, err.message + m); }`],
      ["text mixing a typed and an untyped error", `${imp}function r(res, err: DispositionRefusal, cause: unknown) { Errors.badRequest(res, err.message + cause.message); }`],
    ])("%s → raw", (_label, src) => {
      const s = run(src);
      expect(s).toHaveLength(1);
      expect(s[0].typed).toBe(false);
      expect(s[0].typedBy).toBeUndefined();
    });

    it("a caught error is never typed by the rule, even when named like a typed parameter elsewhere", () => {
      expect(typedOf(`${imp}function r(res, err: DispositionRefusal) {}\nasync function h(req, res) { try { go(); } catch (err) { return Errors.badRequest(res, err.message); } }`)).toEqual([false]);
    });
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

  describe("the raw body writers (sendError / sendErrorWithFields), bound to server/utils/errors.ts", () => {
    // A fixture placed where a route file lives, so "./utils/errors" resolves
    // to the real module.
    const at = "server/routes-fixture.ts";
    const run = (src: string) => analyzeSource(parseSource(at, src), at);
    const imp = 'import { Errors, sendError, sendErrorWithFields } from "./utils/errors";\n';
    const handler = (body: string) => `${imp}async function h(req, res) { try { await go(); } catch (err) { ${body} } }`;

    it("flags the caught error's text as sendError's message", () => {
      const s = run(handler('return sendError(res, 400, "BAD_REQUEST", err.message);')).sites;
      expect(s.map((x) => [x.helper, x.role, x.typed])).toEqual([["sendError", "message", false]]);
    });
    it("flags it as details, and sendErrorWithFields' fields as details", () => {
      expect(run(handler('return sendError(res, 409, "CONFLICT", "Conflict", { why: err.message });')).sites.map((x) => [x.helper, x.role])).toEqual([["sendError", "details"]]);
      expect(run(handler('return sendErrorWithFields(res, 402, "PAY", "Pay first", { reason: err.message });')).sites.map((x) => [x.helper, x.role])).toEqual([["sendErrorWithFields", "details"]]);
      expect(run(handler('return sendErrorWithFields(res, 402, "PAY", err.message, {});')).sites.map((x) => [x.helper, x.role])).toEqual([["sendErrorWithFields", "message"]]);
    });
    it("reads a call through an alias and an `await import` of the module", () => {
      const aliased = `import { sendError as fail } from "./utils/errors";\nasync function h(req, res) { try { await go(); } catch (err) { fail(res, 400, "X", err.message); } }`;
      expect(run(aliased).sites.map((x) => x.helper)).toEqual(["sendError"]);
      const dyn = `async function h(req, res) { const { sendError } = await import("./utils/errors"); try { await go(); } catch (err) { sendError(res, 400, "X", err.message); } }`;
      expect(run(dyn).sites.map((x) => x.helper)).toEqual(["sendError"]);
    });
    it("fixed copy is no site, and a call behind `instanceof SomeError` is typed", () => {
      expect(run(handler('return sendError(res, 400, "BAD_REQUEST", "Send a whole number.");')).sites).toEqual([]);
      expect(run(handler('if (err instanceof QuotaError) return sendError(res, 409, "Q", err.message);')).sites.map((x) => x.typed)).toEqual([true]);
    });
    it("counts every bound call (in and out of a catch), and an unbound sender by name, never silently", () => {
      const r = run(`${imp}sendError(res, 400, "X", "fixed");\nasync function h(req, res) { try { await go(); } catch (err) { sendError(res, 400, "X", "fixed"); } }`);
      expect(r.senderCalls).toBe(2);
      expect(r.senderCallsInCatch).toBe(1);
      const local = run(`function sendError(res, s, c, m) {}\nasync function h(req, res) { try { await go(); } catch (err) { sendError(res, 400, "X", err.message); } }`);
      expect(local.sites).toEqual([]);
      expect(local.senderCalls).toBe(0);
      expect(local.unboundSenders.map((u) => u.name)).toEqual(["sendError"]);
      const other = run(`import { sendError } from "./utils/elsewhere";\nasync function h(req, res) { try { await go(); } catch (err) { sendError(res, 400, "X", err.message); } }`);
      expect(other.sites).toEqual([]);
      expect(other.unboundSenders).toHaveLength(1);
    });
    it("inside server/utils/errors.ts the declarations themselves are bound", () => {
      const sf = parseSource("server/utils/errors.ts", "export function sendError() {}\nexport function sendErrorWithFields() {}");
      expect([...boundSenders(sf, "server/utils/errors.ts").keys()].sort()).toEqual(Object.keys(SENDER_ARGS).sort());
    });
  });

  it("reports an Errors helper it cannot classify", () => {
    expect(analyze('try { a(); } catch (err) { Errors.somethingNew(res, err.message); }').unknownHelpers).toHaveLength(1);
  });
});

// ── the population ───────────────────────────────────────────────────────────

const FILES = listServerSources();
const reports = FILES.map((f) => analyzeSource(parseSource(f, fs.readFileSync(f, "utf8")), rel(f)));
const SITES = reports.flatMap((r) => r.sites);
const sum = (k: keyof Pick<FileReport, "catchClauses" | "promiseHandlers" | "errorParams" | "errorsCalls" | "errorsCallsInCatch" | "senderCalls" | "senderCallsInCatch">) =>
  reports.reduce((n, r) => n + r[k], 0);

describe("the population", () => {
  it("is real (floors)", () => {
    expect(FILES.length).toBeGreaterThan(1000);
    expect(sum("catchClauses")).toBeGreaterThan(4000);
    expect(sum("promiseHandlers")).toBeGreaterThan(300);
    expect(sum("errorParams")).toBeGreaterThan(200);
    expect(sum("errorsCalls")).toBeGreaterThan(4000);
    expect(sum("errorsCallsInCatch")).toBeGreaterThan(2000);
    // The raw body writers (widened 2026-12-21): measured 315 bound calls, 62
    // inside a catch, on main 8941be850. Floors well below, so a binder that
    // stopped resolving the import reads as a failure, not a clean tree.
    expect(sum("senderCalls")).toBeGreaterThan(250);
    expect(sum("senderCallsInCatch")).toBeGreaterThan(40);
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

  it("every call named like a raw body writer is bound to server/utils/errors.ts (none read as clean by being unresolved)", () => {
    const unbound = reports.flatMap((r, i) => r.unboundSenders.map((u) => `${rel(FILES[i])}:${u.line} ${u.name}`));
    expect(unbound).toEqual([]);
  });

  it("per file, the parse reads every raw body writer call a comment-stripped scan finds (no member silently dropped)", () => {
    // The scan is the cross-check, never the gate: it cannot tell a call from
    // a string, but on this tree they agree, and a file where the parse finds
    // fewer calls than the text holds is a file the census stopped reading.
    const disagree: string[] = [];
    let filesWithCalls = 0;
    FILES.forEach((f, i) => {
      const code = stripComments(fs.readFileSync(f, "utf8"));
      const named = (code.match(/(?<![\w.$])sendError(?:WithFields)?\s*\(/g) ?? []).length;
      const declared = (code.match(/function\s+sendError(?:WithFields)?\s*\(/g) ?? []).length;
      if (named - declared > 0) filesWithCalls++;
      if (named - declared !== reports[i].senderCalls) disagree.push(`${rel(FILES[i])}: scan ${named - declared}, parse ${reports[i].senderCalls}`);
    });
    expect(disagree).toEqual([]);
    expect(filesWithCalls).toBeGreaterThan(80);
  });
});

describe("every registered type guard is what its ruling says it is", () => {
  for (const [name, entry] of Object.entries(TYPED_GUARDS)) {
    it(`${name}: exported from ${entry.module} as a type predicate on a class declared there`, () => {
      const file = path.join(REPO_ROOT, entry.module);
      const sf = parseSource(file, fs.readFileSync(file, "utf8"));
      const classes = new Map<string, ts.ClassDeclaration>();
      let guard: ts.FunctionDeclaration | undefined;
      const visit = (n: ts.Node) => {
        if (ts.isClassDeclaration(n) && n.name) classes.set(n.name.text, n);
        if (ts.isFunctionDeclaration(n) && n.name?.text === name) guard = n;
        ts.forEachChild(n, visit);
      };
      visit(sf);
      expect(guard, `${name} is not declared in ${entry.module}`).toBeDefined();
      expect(guard!.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)).toBe(true);
      const ret = guard!.type;
      expect(ret && ts.isTypePredicateNode(ret), `${name} must declare \`err is C\``).toBe(true);
      const predicateType = (ret as ts.TypePredicateNode).type;
      expect(predicateType && ts.isTypeReferenceNode(predicateType)).toBe(true);
      const cls = ((predicateType as ts.TypeReferenceNode).typeName as ts.Identifier).text;
      expect(cls).not.toBe("Error");
      const decl = classes.get(cls);
      expect(decl, `${cls} must be declared in ${entry.module}`).toBeDefined();
      const ext = decl!.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression;
      expect(ext && ts.isIdentifier(ext) ? ext.text : undefined).toBe("Error");
      expect(entry.ruling).toMatch(/^founder ruling \d{4}-\d{2}-\d{2} /);
    });

    it(`${name}: reclassifies at least one real site (no dead exemption)`, () => {
      const without = { ...TYPED_GUARDS } as Record<string, { module: string }>;
      delete without[name];
      let reclassified = 0;
      FILES.forEach((f, i) => {
        const typedWith = reports[i].sites.filter((x) => x.typed).length;
        if (typedWith === 0) return;
        const typedWithout = analyzeSource(parseSource(f, fs.readFileSync(f, "utf8")), rel(f), without).sites.filter((x) => x.typed).length;
        reclassified += typedWith - typedWithout;
      });
      expect(reclassified).toBeGreaterThan(0);
    });
  }
});

describe("every class the parameter rule types by is a real refusal class in its module", () => {
  const used = new Map<string, { class: string; module: string; sites: string[] }>();
  for (const r of reports)
    for (const s of r.sites)
      if (s.typedBy) {
        const k = `${s.typedBy.module}::${s.typedBy.class}`;
        if (!used.has(k)) used.set(k, { class: s.typedBy.class, module: s.typedBy.module, sites: [] });
        used.get(k)!.sites.push(`${s.file}:${s.line}`);
      }

  it(`the rule is in use (no dead rule) — ${PARAM_CLASS_RULING}`, () => {
    expect(used.size).toBeGreaterThan(0);
  });

  for (const [k, u] of used) {
    it(`${k}: a class declared there, extending a class other than a bare built-in name`, () => {
      expect(fs.existsSync(path.join(REPO_ROOT, u.module)), `${u.module} (used by ${u.sites.join(", ")})`).toBe(true);
      const sf = parseSource(u.module, fs.readFileSync(path.join(REPO_ROOT, u.module), "utf8"));
      const decl = sf.statements.find((st): st is ts.ClassDeclaration => ts.isClassDeclaration(st) && st.name?.text === u.class);
      expect(decl, `class ${u.class} in ${u.module}`).toBeDefined();
      expect(BUILTIN_ERROR_CLASSES.has(u.class)).toBe(false);
      const ext = decl!.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
      expect(ext, `${u.class} extends something`).toBeDefined();
    });
  }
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
