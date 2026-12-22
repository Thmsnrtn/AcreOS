/**
 * Caught-error text reaching a client through `Errors.*` — the analyzer behind
 * `caughtErrorTextIsNotTheMessage.test.ts`.
 *
 * The shape it measures: a handler catches an exception and hands the
 * exception's own text to an `Errors.<helper>(res, …)` call, so whatever the
 * thrower wrote — a driver error naming a column, a constraint, a file path, a
 * vendor's raw response — becomes the response body's `message` (or sits in
 * its `details`). `Errors.internal(res, err)` is the designed sink for an
 * unknown exception and is NOT counted: it maps known typed errors and answers
 * everything else with a generic body. The defect is choosing a 4xx helper and
 * forwarding the raw text instead.
 *
 * It is a parse, never a regex scan (CLAUDE.md, "prefer a parse to a scan"):
 * the TypeScript compiler builds the tree, so a comment or a string that
 * mentions `err.message` is never a site.
 *
 * Population (what it reads, all of it counted so the test can assert floors):
 *   - every `catch (x) { … }` with an identifier binding;
 *   - every promise rejection handler: `.catch((x) => …)` /
 *     `.catch(function (x) { … })`, and the second argument of `.then(ok, (x) => …)`;
 *   - every `Errors.<helper>(…)` call anywhere in the file (so a call outside
 *     any catch is still counted, and still classified, under "uncaught scope").
 * A catch whose binding is a destructuring pattern, or is absent, cannot carry
 * a whole-error identifier; it is COUNTED in `patternOrBareCatches`, never
 * silently skipped.
 *
 * Taint: inside a catch scope the binding is "the error". A value is the
 * error's TEXT when it is
 *   - `x.message` / `x.stack` / `x.toString()` / `String(x)` / `` `${x}` `` /
 *     `x + "…"` / `JSON.stringify(x)`;
 *   - the bare binding itself in a message or details position (it is coerced
 *     or serialized into the body);
 *   - a `??` / `||` / `&&` / conditional-branch / parenthesis / `as` / `!` /
 *     `?.` / `.slice` / `.trim` / `.substring` / `.replace` / `.split` around
 *     one of the above;
 *   - a local declared or assigned from one of the above (fixed point, in
 *     source order), including `const { message } = err`;
 *   - a call to a known error-text extractor (`getErrorMessage(x)`,
 *     `errorMessage(x)`, …) whose argument is the error.
 * Not text: the condition of a conditional (`x instanceof Error ? … : …`),
 * `x.code` / `x.status` / `x.name` and other non-text fields, and zod's
 * `x.issues[…].message` / `x.errors[…].message` (schema-authored copy).
 *
 * Shadowing is honoured: a nested function parameter, a nested catch binding
 * or a nested `const`/`let` of the same name ends the outer binding's reach.
 */
import ts from "typescript";

/** The `Errors` helpers that take caller-supplied MESSAGE text, and its argument index. */
export const MESSAGE_ARG: Readonly<Record<string, number>> = {
  badRequest: 1,
  // `notFound(res, entity)` interpolates `entity` into the body's message
  // ("We couldn't find that ${entity} …"), so it is caller text too.
  notFound: 1,
  conflict: 1,
  refusedUntil: 2,
  unprocessable: 1,
  notImplemented: 1,
  forbidden: 1,
  gone: 1,
  paymentRequired: 1,
  legalHoldActive: 1,
  serviceUnavailable: 1,
  badGateway: 1,
  gatewayTimeout: 1,
};

/** The `Errors` helpers that take caller-supplied DETAILS, and its argument index. */
export const DETAILS_ARG: Readonly<Record<string, number>> = {
  badRequest: 2,
  conflict: 2,
  refusedUntil: 3,
  unprocessable: 2,
  paymentRequired: 2,
  legalHoldActive: 2,
  validationFailed: 1,
  limitExceeded: 1,
  planLimitReached: 1,
};

/**
 * The raw body writers in `server/utils/errors.ts` that every `Errors.*`
 * helper is built on, and their argument indexes. A route that calls one
 * directly hands the client whatever it puts in `message`, exactly as a 4xx
 * `Errors.*` helper does, so the census reads these calls too (widened
 * 2026-12-21, desk ruling #1043 comment 7897692674). Only a call to the name
 * BOUND to that module's export counts: an import from `server/utils/errors`
 * (under any local name), or the declaration inside that file itself.
 */
export const ERRORS_MODULE = "server/utils/errors.ts";
export const SENDER_ARGS: Readonly<Record<string, { message: number; details: number }>> = {
  sendError: { message: 3, details: 4 },
  // `fields` are spread into the TOP level of the body; read as details.
  sendErrorWithFields: { message: 3, details: 4 },
};

/** Helpers that take no caller text at all, or are the designed sink (`internal`). */
export const NO_TEXT_HELPERS: ReadonlySet<string> = new Set(["unauthorized", "featureUnavailable", "internal"]);

/** Calls that return an error's text when handed the error. */
export const TEXT_EXTRACTORS: ReadonlySet<string> = new Set([
  "String",
  "getErrorMessage",
  "errorMessage",
  "toErrorMessage",
  "errMessage",
  "messageOf",
  "errorText",
]);

/**
 * TYPE-GUARD FUNCTIONS RULED EQUIVALENT TO `err instanceof <class>`.
 *
 * A call `G(err)` to one of these narrows the caught error exactly as
 * `err instanceof C` does — but ONLY when `G` in that file is bound to the
 * registered module's export (a static import or an `await import(…)`
 * destructuring of that module). A same-named function from anywhere else,
 * or a guard applied to something other than the caught error, narrows
 * nothing. The census test checks every entry against its module: the
 * export must exist and declare the type predicate `err is C` for a class
 * declared in that module, and each entry must reclassify at least one real
 * site (an entry that types nothing is a dead exemption).
 *
 * Each entry is a founder ruling, never a census convenience.
 */
export const TYPED_GUARDS: Readonly<Record<string, { module: string; ruling: string }>> = {
  isHouseMailShort: {
    module: "server/services/mail/mailLane.ts",
    ruling:
      "founder ruling 2026-12-15 (#1043 comment 7731629641): the message is authored house-mail copy, written by mailLane.ts shortMessage(), not raw error text",
  },
};

/** The repo-relative .ts path a relative import specifier names, or undefined. */
function resolveSpecifier(file: string, spec: string): string | undefined {
  if (!spec.startsWith(".")) return undefined;
  const parts = file.split("/").slice(0, -1);
  for (const seg of spec.split("/")) {
    if (seg === "." || seg === "") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  const joined = parts.join("/");
  return joined.endsWith(".ts") ? joined : `${joined}.ts`;
}

/** Where a registered guard is bound in a file: everywhere (a static import), or within one function. */
export interface BoundGuards {
  /** Local names bound by a static `import { … } from "<module>"` — file-wide. */
  fileWide: Set<string>;
  /** Local names bound by `const { … } = await import("<module>")` — only inside `scope`. */
  scoped: Array<{ name: string; scope: ts.Node }>;
}

/**
 * The local names in `sf` bound to a registered guard from its registered
 * module. A static import binds file-wide; an `await import(…)` destructuring
 * binds only inside the function that holds it, so a handler that takes the
 * same name from another module is never typed by its neighbour's import.
 */
export function boundTypedGuards(
  sf: ts.SourceFile,
  file: string,
  guards: Readonly<Record<string, { module: string }>> = TYPED_GUARDS,
): BoundGuards {
  const out: BoundGuards = { fileWide: new Set(), scoped: [] };
  const registered = (spec: string, imported: string): boolean => {
    const entry = Object.prototype.hasOwnProperty.call(guards, imported) ? guards[imported] : undefined;
    return !!entry && resolveSpecifier(file, spec) === entry.module;
  };
  const enclosingScope = (n: ts.Node): ts.Node => {
    let p: ts.Node | undefined = n.parent;
    while (p && !isFunctionLike(p) && !ts.isSourceFile(p)) p = p.parent;
    return p ?? sf;
  };
  const walk = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier)) {
      const nb = n.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          if (registered(n.moduleSpecifier.text, (el.propertyName ?? el.name).text)) out.fileWide.add(el.name.text);
        }
      }
    }
    if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer) {
      let init: ts.Expression = unwrap(n.initializer);
      if (ts.isAwaitExpression(init)) init = unwrap(init.expression);
      if (
        ts.isCallExpression(init) &&
        init.expression.kind === ts.SyntaxKind.ImportKeyword &&
        init.arguments.length === 1 &&
        ts.isStringLiteral(init.arguments[0])
      ) {
        const spec = (init.arguments[0] as ts.StringLiteral).text;
        for (const el of n.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          if (registered(spec, imported)) out.scoped.push({ name: el.name.text, scope: enclosingScope(n) });
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

/** Is the identifier `name`, called at `at`, bound to a registered guard there? */
function isBoundGuard(g: BoundGuards, name: string, at: ts.Node): boolean {
  if (g.fileWide.has(name)) return true;
  return g.scoped.some((b) => {
    if (b.name !== name) return false;
    for (let p: ts.Node | undefined = at; p; p = p.parent) if (p === b.scope) return true;
    return false;
  });
}

const TEXT_PROPS = new Set(["message", "stack"]);
const STRING_METHODS = new Set(["slice", "substring", "substr", "trim", "replace", "replaceAll", "split", "toLowerCase", "toUpperCase", "concat", "padEnd", "padStart", "at"]);
const ZOD_COLLECTIONS = new Set(["issues", "errors"]);

export type Role = "message" | "details";

export interface Site {
  file: string;
  line: number;
  helper: string;
  role: Role;
  /** "catch" | "promise-catch" | "then-rejected" — where the error came from. */
  source: string;
  text: string;
  /**
   * The call sits under `if (err instanceof SomeError)` (or the true branch of
   * such a conditional) for a class other than `Error` itself — the thrower is
   * a specific type, usually one whose message is written for the client. Still
   * counted; reported separately so the census can tell the two apart.
   */
  typed: boolean;
  /**
   * Set when `typed` comes from the parameter rule (see `refusalParamOf`): the
   * error arrived as a parameter declared with this refusal class, imported
   * from (or declared in) `module`. The census test checks each one against
   * its module, so the rule cannot be satisfied by a name alone.
   */
  typedBy?: { kind: "param-class"; class: string; module: string };
}

export interface FileReport {
  sites: Site[];
  catchClauses: number;
  patternOrBareCatches: number;
  promiseHandlers: number;
  /** Function parameters read as "the error" (see `isErrorParam`). */
  errorParams: number;
  errorsCalls: number;
  errorsCallsInCatch: number;
  /** Calls to a `SENDER_ARGS` writer bound to `server/utils/errors.ts`. */
  senderCalls: number;
  senderCallsInCatch: number;
  /**
   * Calls to an identifier NAMED like a sender that is not bound to
   * `server/utils/errors.ts` — a local shadow, or an import the binder could
   * not resolve. Counted, never silently skipped, so the test can require it
   * to be empty.
   */
  unboundSenders: { line: number; name: string }[];
  /** `Errors.<helper>` calls whose helper is in none of the tables above — the gate cannot classify them. */
  unknownHelpers: { line: number; helper: string }[];
}

/** Name → whether it holds the caught ERROR itself, or already its TEXT (an alias). */
type Taint = ReadonlyMap<string, "error" | "text">;
type MutableTaint = Map<string, "error" | "text">;

function unwrap(e: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) {
      e = e.expression;
      continue;
    }
    return e;
  }
}

function isErrorRef(e: ts.Expression, t: Taint): boolean {
  const u = unwrap(e);
  return ts.isIdentifier(u) && t.get(u.text) === "error";
}

function isTextAlias(e: ts.Expression, t: Taint): boolean {
  const u = unwrap(e);
  return ts.isIdentifier(u) && t.get(u.text) === "text";
}

function calleeName(c: ts.CallExpression): string | undefined {
  const x = unwrap(c.expression);
  if (ts.isIdentifier(x)) return x.text;
  if (ts.isPropertyAccessExpression(x)) return x.name.text;
  return undefined;
}

/**
 * Is `e` the caught error's TEXT (or, with `allowBare`, the error object itself
 * in a position where it is coerced or serialized into the body)?
 */
export function isErrorText(e: ts.Expression, t: Taint, allowBare: boolean): boolean {
  if (t.size === 0) return false;
  const u = unwrap(e);
  if (ts.isIdentifier(u)) return t.get(u.text) === "text" || (t.get(u.text) === "error" && allowBare);
  if (ts.isPropertyAccessExpression(u)) {
    if (TEXT_PROPS.has(u.name.text)) {
      // `err.message` — but not zod's `err.issues[0].message`
      const base = unwrap(u.expression);
      if (isErrorRef(base, t)) return true;
      if (ts.isElementAccessExpression(base)) {
        const coll = unwrap(base.expression);
        if (ts.isPropertyAccessExpression(coll) && ZOD_COLLECTIONS.has(coll.name.text) && isErrorRef(coll.expression, t)) return false;
      }
      // `err.cause.message`, `err.response.data.message` — still the thrower's text
      return reachesError(base, t);
    }
    return false;
  }
  if (ts.isElementAccessExpression(u)) {
    const arg = u.argumentExpression;
    if (ts.isStringLiteral(arg) && TEXT_PROPS.has(arg.text)) return isErrorRef(u.expression, t) || reachesError(u.expression, t);
    return false;
  }
  if (ts.isCallExpression(u)) {
    const name = calleeName(u);
    const callee = unwrap(u.expression);
    if (name && TEXT_EXTRACTORS.has(name) && ts.isIdentifier(callee)) {
      return u.arguments.some((a) => isErrorRef(a, t) || isErrorText(a, t, false));
    }
    if (name === "stringify" && ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "JSON") {
      return u.arguments.length > 0 && (isErrorRef(u.arguments[0], t) || isErrorText(u.arguments[0], t, false));
    }
    if (ts.isPropertyAccessExpression(callee)) {
      if (name === "toString") return isErrorRef(callee.expression, t) || isErrorText(callee.expression, t, false);
      if (name && STRING_METHODS.has(name)) return isErrorText(callee.expression, t, false);
    }
    return false;
  }
  if (ts.isTemplateExpression(u)) return u.templateSpans.some((s) => isErrorRef(s.expression, t) || isErrorText(s.expression, t, false));
  if (ts.isBinaryExpression(u)) {
    const k = u.operatorToken.kind;
    if (k === ts.SyntaxKind.QuestionQuestionToken || k === ts.SyntaxKind.BarBarToken || k === ts.SyntaxKind.AmpersandAmpersandToken) {
      // `a && b` yields b when a is truthy; `a ?? b` / `a || b` yield a.
      if (k === ts.SyntaxKind.AmpersandAmpersandToken) return isErrorText(u.right, t, allowBare);
      return isErrorText(u.left, t, allowBare) || isErrorText(u.right, t, allowBare);
    }
    if (k === ts.SyntaxKind.PlusToken) {
      return isErrorRef(u.left, t) || isErrorRef(u.right, t) || isErrorText(u.left, t, false) || isErrorText(u.right, t, false);
    }
    if (k === ts.SyntaxKind.CommaToken) return isErrorText(u.right, t, allowBare);
    return false;
  }
  if (ts.isConditionalExpression(u)) return isErrorText(u.whenTrue, t, allowBare) || isErrorText(u.whenFalse, t, allowBare);
  return false;
}

/** Does the property chain `e` start at the caught error (`err.cause`, `err.response.data`)? */
function reachesError(e: ts.Expression, t: Taint): boolean {
  let x = unwrap(e);
  for (;;) {
    if (ts.isIdentifier(x)) return t.get(x.text) === "error";
    if (ts.isPropertyAccessExpression(x)) {
      if (ZOD_COLLECTIONS.has(x.name.text) && isErrorRef(x.expression, t)) return false;
      x = unwrap(x.expression);
      continue;
    }
    if (ts.isElementAccessExpression(x)) {
      x = unwrap(x.expression);
      continue;
    }
    return false;
  }
}

/** Details may carry the text nested in an object or array literal. */
function detailsCarryErrorText(e: ts.Expression, t: Taint): boolean {
  const u = unwrap(e);
  if (isErrorText(u, t, true)) return true;
  if (ts.isObjectLiteralExpression(u)) {
    return u.properties.some((p) => {
      if (ts.isPropertyAssignment(p)) return detailsCarryErrorText(p.initializer, t);
      if (ts.isShorthandPropertyAssignment(p)) return t.has(p.name.text);
      if (ts.isSpreadAssignment(p)) return isErrorRef(p.expression, t);
      return false;
    });
  }
  if (ts.isArrayLiteralExpression(u)) return u.elements.some((el) => detailsCarryErrorText(el as ts.Expression, t));
  return false;
}

/**
 * THE PARAMETER RULE (founder ruling 2026-12-15, #1043 comment 7754622081,
 * item 1(a)): a parameter DECLARED as a non-`Error` refusal class counts as
 * typed, exactly as `err instanceof <that class>` does. `Error`, `unknown`,
 * `any`, an unannotated parameter, a union, a qualified name and every
 * built-in error class stay raw — their message is whatever the thrower wrote.
 *
 * "Refusal class" is read narrowly: the annotation must name a class this
 * file IMPORTS FROM A REPO MODULE (relative, or the `@shared/` alias) or
 * DECLARES ITSELF. A package's error class (`ZodError`, a driver's error) and
 * an unbound name are raw. The census test resolves every class this rule
 * actually uses to a `class … extends …` declaration in its module.
 */
export const PARAM_CLASS_RULING =
  "founder ruling 2026-12-15 (#1043 comment 7754622081, item 1(a)): a parameter typed as a non-Error refusal class counts as typed";

/** Built-in error classes: their text is runtime text, never authored refusal copy. */
export const BUILTIN_ERROR_CLASSES: ReadonlySet<string> = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "EvalError",
  "URIError",
  "AggregateError",
  "DOMException",
]);

/** Repo-relative module a specifier names (relative or `@shared/`), or undefined for a package. */
function repoModuleOf(file: string, spec: string): string | undefined {
  if (spec.startsWith("@shared/")) {
    const rest = spec.slice("@shared/".length);
    return rest.endsWith(".ts") ? `shared/${rest}` : `shared/${rest}.ts`;
  }
  return resolveSpecifier(file, spec);
}

/**
 * Local name → { the class's exported name, its module } for every class name
 * this file binds from a repo module or declares itself. Type-only imports
 * count (an annotation needs no value import).
 */
export function boundClassNames(sf: ts.SourceFile, file: string): Map<string, { class: string; module: string }> {
  const out = new Map<string, { class: string; module: string }>();
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st) && ts.isStringLiteral(st.moduleSpecifier)) {
      const mod = repoModuleOf(file, st.moduleSpecifier.text);
      const nb = st.importClause?.namedBindings;
      if (!mod || !nb || !ts.isNamedImports(nb)) continue;
      for (const el of nb.elements) out.set(el.name.text, { class: (el.propertyName ?? el.name).text, module: mod });
    }
    if (ts.isClassDeclaration(st) && st.name) out.set(st.name.text, { class: st.name.text, module: file });
  }
  return out;
}

/** Does `body` re-declare or reassign `name` anywhere (so the parameter's type no longer describes it)? */
function rebinds(body: ts.Node, name: string): boolean {
  let found = false;
  const scan = (n: ts.Node): void => {
    if (found) return;
    if (ts.isVariableDeclaration(n) && bindingNames(n.name).includes(name)) found = true;
    else if (ts.isParameter(n) && bindingNames(n.name).includes(name)) found = true;
    else if (ts.isCatchClause(n) && n.variableDeclaration && bindingNames(n.variableDeclaration.name).includes(name)) found = true;
    else if (
      ts.isBinaryExpression(n) &&
      n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
      n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
      ts.isIdentifier(unwrap(n.left)) &&
      (unwrap(n.left) as ts.Identifier).text === name
    )
      found = true;
    else ts.forEachChild(n, scan);
  };
  scan(body);
  return found;
}

/**
 * The refusal class parameter `p` of `fn` is declared as, under the parameter
 * rule — or undefined (the parameter stays raw).
 */
export function refusalParamOf(
  p: ts.ParameterDeclaration,
  fn: ts.FunctionLikeDeclaration,
  bound: ReadonlyMap<string, { class: string; module: string }>,
): { class: string; module: string } | undefined {
  if (!ts.isIdentifier(p.name) || !p.type || !ts.isTypeReferenceNode(p.type) || p.type.typeArguments) return undefined;
  if (!ts.isIdentifier(p.type.typeName)) return undefined; // `NodeJS.ErrnoException` and friends
  const local = p.type.typeName.text;
  const b = bound.get(local);
  if (!b || BUILTIN_ERROR_CLASSES.has(local) || BUILTIN_ERROR_CLASSES.has(b.class)) return undefined;
  if (fn.body && rebinds(fn.body, p.name.text)) return undefined;
  return b;
}

/** Names a parameter carries when it is an error handed to a helper to answer. */
export const ERROR_PARAM_NAME = /^(e|ex|err|error|exc|exception|cause|[a-z][A-Za-z0-9]*(Err|Error))$/;

/**
 * A parameter is "the error" when its name says so, or its declared type is
 * `Error` / a class named `…Error`. (A parameter typed `string` or `number` is
 * never an error, whatever it is called.)
 */
function isErrorParam(p: ts.ParameterDeclaration): boolean {
  if (!ts.isIdentifier(p.name)) return false;
  const ty = p.type;
  if (ty) {
    if (ty.kind === ts.SyntaxKind.StringKeyword || ty.kind === ts.SyntaxKind.NumberKeyword || ty.kind === ts.SyntaxKind.BooleanKeyword) return false;
    if (ts.isTypeReferenceNode(ty)) {
      const tn = ty.typeName;
      const name = ts.isIdentifier(tn) ? tn.text : tn.right.text;
      if (/Error$/.test(name)) return true;
    }
  }
  return ERROR_PARAM_NAME.test(p.name.text);
}

/**
 * Is `node` inside the true branch of an `instanceof <non-Error class>` test
 * on the caught error — or of a call to a registered type guard (TYPED_GUARDS)
 * bound in this file and applied to the caught error?
 */
function underTypedGuard(node: ts.Node, t: Taint, guards: BoundGuards): boolean {
  const narrows = (cond: ts.Expression): boolean => {
    let found = false;
    const scan = (n: ts.Node): void => {
      if (found || isFunctionLike(n)) return;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword && isErrorRef(n.left, t)) {
        const cls = unwrap(n.right);
        const name = ts.isIdentifier(cls) ? cls.text : ts.isPropertyAccessExpression(cls) ? cls.name.text : "";
        if (name && name !== "Error") found = true;
      }
      if (ts.isCallExpression(n) && n.arguments.length >= 1 && isErrorRef(n.arguments[0], t)) {
        const callee = unwrap(n.expression);
        if (ts.isIdentifier(callee) && isBoundGuard(guards, callee.text, n)) found = true;
      }
      if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) return;
      ts.forEachChild(n, scan);
    };
    scan(cond);
    return found;
  };
  /** `if (!(err instanceof C)) return …;` earlier in the same block narrows what follows. */
  const exitsUnlessTyped = (st: ts.Statement): boolean => {
    if (!ts.isIfStatement(st) || st.elseStatement) return false;
    const c = unwrap(st.expression);
    if (!ts.isPrefixUnaryExpression(c) || c.operator !== ts.SyntaxKind.ExclamationToken || !narrows(unwrap(c.operand))) return false;
    const then = st.thenStatement;
    const last = ts.isBlock(then) ? then.statements[then.statements.length - 1] : then;
    return !!last && (ts.isReturnStatement(last) || ts.isThrowStatement(last));
  };
  let child: ts.Node = node;
  let n: ts.Node | undefined = node.parent;
  while (n && !isFunctionLike(n) && !ts.isCatchClause(n) && !ts.isSourceFile(n)) {
    if (ts.isBlock(n)) {
      for (const st of n.statements) {
        if (st === child) break;
        if (exitsUnlessTyped(st)) return true;
      }
    }
    if (ts.isIfStatement(n) && n.thenStatement === child && narrows(n.expression)) return true;
    if (ts.isConditionalExpression(n) && n.whenTrue === child && narrows(n.condition)) return true;
    child = n;
    n = n.parent;
  }
  return false;
}

/** What a local initialised from `e` holds: the error itself, its text, or neither. */
function aliasKind(e: ts.Expression, t: Taint): "error" | "text" | undefined {
  if (isErrorRef(e, t)) return "error";
  if (isTextAlias(e, t) || isErrorText(e, t, false)) return "text";
  return undefined;
}

function bindingNames(n: ts.BindingName, out: string[] = []): string[] {
  if (ts.isIdentifier(n)) out.push(n.text);
  else for (const el of n.elements) if (!ts.isOmittedExpression(el)) bindingNames(el.name, out);
  return out;
}

function isFunctionLike(n: ts.Node): n is ts.FunctionLikeDeclaration {
  return ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);
}

/** If `fn` is a rejection handler (`.catch(fn)` or `.then(_, fn)`), its source label. */
function rejectionHandlerSource(fn: ts.Node): string | undefined {
  const call = fn.parent;
  if (!call || !ts.isCallExpression(call)) return undefined;
  const callee = unwrap(call.expression);
  if (!ts.isPropertyAccessExpression(callee)) return undefined;
  if (callee.name.text === "catch" && call.arguments[0] === fn) return "promise-catch";
  if (callee.name.text === "then" && call.arguments[1] === fn) return "then-rejected";
  return undefined;
}

/**
 * Local name → the `SENDER_ARGS` writer it is bound to in `sf`: a named import
 * (aliases honoured) from a specifier resolving to `server/utils/errors.ts`, a
 * `const { sendError } = await import(…)` of it, or — inside that file — the
 * declarations themselves.
 */
export function boundSenders(sf: ts.SourceFile, file: string): Map<string, string> {
  const out = new Map<string, string>();
  if (file === ERRORS_MODULE) for (const name of Object.keys(SENDER_ARGS)) out.set(name, name);
  const fromErrors = (spec: string) => resolveSpecifier(file, spec) === ERRORS_MODULE;
  const walk = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && fromErrors(n.moduleSpecifier.text)) {
      const nb = n.importClause?.namedBindings;
      if (nb && ts.isNamedImports(nb)) {
        for (const el of nb.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (imported in SENDER_ARGS) out.set(el.name.text, imported);
        }
      }
    }
    if (ts.isVariableDeclaration(n) && ts.isObjectBindingPattern(n.name) && n.initializer) {
      let init: ts.Expression = unwrap(n.initializer);
      if (ts.isAwaitExpression(init)) init = unwrap(init.expression);
      if (
        ts.isCallExpression(init) &&
        init.expression.kind === ts.SyntaxKind.ImportKeyword &&
        init.arguments.length === 1 &&
        ts.isStringLiteral(init.arguments[0]) &&
        fromErrors((init.arguments[0] as ts.StringLiteral).text)
      ) {
        for (const el of n.name.elements) {
          if (!ts.isIdentifier(el.name)) continue;
          const imported = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : el.name.text;
          if (imported in SENDER_ARGS) out.set(el.name.text, imported);
        }
      }
    }
    ts.forEachChild(n, walk);
  };
  walk(sf);
  return out;
}

export function analyzeSource(
  sf: ts.SourceFile,
  file: string,
  typedGuards: Readonly<Record<string, { module: string }>> = TYPED_GUARDS,
): FileReport {
  const guards = boundTypedGuards(sf, file, typedGuards);
  const classes = boundClassNames(sf, file);
  /** Function → its parameters that the parameter rule types, by name. */
  const typedParams = new Map<ts.Node, Map<string, { class: string; module: string }>>();
  const report: FileReport = {
    sites: [],
    catchClauses: 0,
    patternOrBareCatches: 0,
    promiseHandlers: 0,
    errorParams: 0,
    errorsCalls: 0,
    errorsCallsInCatch: 0,
    senderCalls: 0,
    senderCallsInCatch: 0,
    unboundSenders: [],
    unknownHelpers: [],
  };
  const senders = boundSenders(sf, file);
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  const pushSite = (node: ts.CallExpression, helper: string, role: Role, arg: ts.Expression, taint: Taint, source: string | undefined): void => {
    const guarded = underTypedGuard(node, taint, guards);
    const byParam = guarded ? undefined : typedByParam(node, arg, taint);
    report.sites.push({
      file,
      line: lineOf(node),
      helper,
      role,
      source: source ?? "uncaught-scope",
      text: arg.getText(sf),
      typed: guarded || !!byParam,
      ...(byParam ? { typedBy: { kind: "param-class" as const, ...byParam } } : {}),
    });
  };

  // `taint` is the set of names currently meaning "the caught error, or its text";
  // `source` labels the innermost catch scope (undefined outside every catch).
  const visit = (node: ts.Node, taint: MutableTaint, source: string | undefined): void => {
    if (ts.isBlock(node)) {
      walkBlock(node, taint, source);
      return;
    }
    if (ts.isCatchClause(node)) {
      report.catchClauses++;
      const decl = node.variableDeclaration;
      const inner = new Map(taint);
      if (decl && ts.isIdentifier(decl.name)) {
        inner.set(decl.name.text, "error");
      } else {
        report.patternOrBareCatches++;
        if (decl) for (const n of bindingNames(decl.name)) inner.delete(n);
      }
      walkBlock(node.block, inner, decl && ts.isIdentifier(decl.name) ? "catch" : source);
      return;
    }

    if (isFunctionLike(node)) {
      const inner = new Map(taint);
      const params = node.parameters.flatMap((p) => bindingNames(p.name));
      for (const n of params) inner.delete(n);
      let src = source;
      const rej = rejectionHandlerSource(node);
      if (rej) {
        report.promiseHandlers++;
        const first = node.parameters[0];
        if (first && ts.isIdentifier(first.name)) {
          inner.set(first.name.text, "error");
          src = rej;
        }
      } else {
        // An error-forwarding helper: `function refuseX(res, err: unknown)`,
        // `(err, req, res, next) => …`. The error arrives as a parameter.
        for (const p of node.parameters) {
          if (ts.isIdentifier(p.name) && isErrorParam(p)) {
            report.errorParams++;
            inner.set(p.name.text, "error");
            src = "error-param";
            const cls = refusalParamOf(p, node, classes);
            if (cls) {
              if (!typedParams.has(node)) typedParams.set(node, new Map());
              typedParams.get(node)!.set(p.name.text, cls);
            }
          }
        }
      }
      if (node.body) {
        if (ts.isBlock(node.body)) walkBlock(node.body, inner, src);
        else visit(node.body, inner, src);
      }
      return;
    }

    if (ts.isCallExpression(node)) {
      const callee = unwrap(node.expression);
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Errors") {
        const helper = callee.name.text;
        report.errorsCalls++;
        if (source) report.errorsCallsInCatch++;
        const known = helper in MESSAGE_ARG || helper in DETAILS_ARG || NO_TEXT_HELPERS.has(helper);
        if (!known) report.unknownHelpers.push({ line: lineOf(node), helper });
        const mi = MESSAGE_ARG[helper];
        if (mi !== undefined && node.arguments[mi] && isErrorText(node.arguments[mi], taint, true)) pushSite(node, helper, "message", node.arguments[mi], taint, source);
        const di = DETAILS_ARG[helper];
        if (di !== undefined && node.arguments[di] && detailsCarryErrorText(node.arguments[di], taint)) pushSite(node, helper, "details", node.arguments[di], taint, source);
      } else if (ts.isIdentifier(callee)) {
        const sender = senders.get(callee.text);
        if (sender) {
          report.senderCalls++;
          if (source) report.senderCallsInCatch++;
          const at = SENDER_ARGS[sender];
          const msg = node.arguments[at.message];
          if (msg && isErrorText(msg, taint, true)) pushSite(node, sender, "message", msg, taint, source);
          const det = node.arguments[at.details];
          if (det && detailsCarryErrorText(det, taint)) pushSite(node, sender, "details", det, taint, source);
        } else if (callee.text in SENDER_ARGS) {
          report.unboundSenders.push({ line: lineOf(node), name: callee.text });
        }
      }
    }

    ts.forEachChild(node, (c) => visit(c, taint, source));
  };

  /**
   * A block is walked statement by statement so declarations made from the
   * error's text taint the names that follow them, and a same-named
   * declaration that is NOT the error's text ends the binding's reach.
   */
  const walkBlock = (block: ts.Block, outer: MutableTaint, source: string | undefined): void => {
    const taint = new Map(outer);
    for (const stmt of block.statements) {
      visitStatement(stmt, taint, source);
    }
  };

  const visitStatement = (stmt: ts.Node, taint: MutableTaint, source: string | undefined): void => {
    if (ts.isVariableStatement(stmt)) {
      for (const d of stmt.declarationList.declarations) {
        if (d.initializer) visit(d.initializer, taint, source);
        const names = bindingNames(d.name);
        const kind = ts.isIdentifier(d.name) && d.initializer ? aliasKind(d.initializer, taint) : undefined;
        for (const n of names) {
          if (kind) taint.set(n, kind);
          else taint.delete(n);
        }
        // `const { message } = err` / `const { message: m } = err` — the text, destructured
        if (ts.isObjectBindingPattern(d.name) && d.initializer && isErrorRef(d.initializer, taint)) {
          for (const el of d.name.elements) {
            const prop = el.propertyName && ts.isIdentifier(el.propertyName) ? el.propertyName.text : ts.isIdentifier(el.name) ? el.name.text : undefined;
            if (prop && TEXT_PROPS.has(prop) && ts.isIdentifier(el.name)) taint.set(el.name.text, "text");
          }
        }
      }
      return;
    }
    if (ts.isBlock(stmt)) {
      walkBlock(stmt, taint, source);
      return;
    }
    // assignments anywhere in this statement: `msg = err.message`
    const scanAssign = (n: ts.Node): void => {
      if (isFunctionLike(n) || ts.isCatchClause(n)) return;
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left)) {
        const kind = aliasKind(n.right, taint);
        if (kind) taint.set(n.left.text, kind);
      }
      ts.forEachChild(n, scanAssign);
    };
    scanAssign(stmt);
    visit(stmt, taint, source);
  };

  visitStatementList(sf.statements, visitStatement);
  return report;

  /**
   * The parameter rule at one site: every tainted name the argument reads must
   * be the caught ERROR itself (never a text alias, whose origin is not kept)
   * and must resolve — innermost binding first — to a parameter the rule types.
   * A catch clause binding the name first, or a function whose parameter of
   * that name is not typed, leaves the site raw. Each name must agree on one
   * class; the first is reported.
   */
  function typedByParam(call: ts.Node, arg: ts.Expression, taint: Taint): { class: string; module: string } | undefined {
    const names = new Set<string>();
    let aliasRead = false;
    const collect = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && taint.has(n.text)) {
        const parent = n.parent;
        const isPropName = parent && ts.isPropertyAccessExpression(parent) && parent.name === n;
        const isKey = parent && ts.isPropertyAssignment(parent) && parent.name === n;
        if (!isPropName && !isKey) {
          if (taint.get(n.text) === "error") names.add(n.text);
          else aliasRead = true;
        }
      }
      if (ts.isShorthandPropertyAssignment(n) && taint.get(n.name.text) === "text") aliasRead = true;
      ts.forEachChild(n, collect);
    };
    collect(arg);
    if (aliasRead || names.size === 0) return undefined;
    let found: { class: string; module: string } | undefined;
    for (const name of names) {
      let hit: { class: string; module: string } | undefined;
      for (let n: ts.Node | undefined = call.parent; n && !ts.isSourceFile(n); n = n.parent) {
        if (ts.isCatchClause(n) && n.variableDeclaration && bindingNames(n.variableDeclaration.name).includes(name)) return undefined;
        if (isFunctionLike(n) && n.parameters.some((p) => bindingNames(p.name).includes(name))) {
          hit = typedParams.get(n)?.get(name);
          break;
        }
      }
      if (!hit) return undefined;
      if (found && (found.class !== hit.class || found.module !== hit.module)) return undefined;
      found = hit;
    }
    return found;
  }

  function visitStatementList(stmts: ts.NodeArray<ts.Statement>, fn: (s: ts.Node, t: MutableTaint, src: string | undefined) => void) {
    const t: MutableTaint = new Map();
    for (const s of stmts) fn(s, t, undefined);
  }
}
