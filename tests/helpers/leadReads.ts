/**
 * Every read of the `leads` table in a server source file, found by PARSING
 * the file (TypeScript compiler API), in all three shapes a read takes here:
 *
 *   - "builder": a Drizzle builder reading the table — `.from(leads)` and the
 *     joins (`.innerJoin(leads, …)`, `.leftJoin`, `.rightJoin`, `.fullJoin`) —
 *     under whatever local name the file imported the table as;
 *   - "query":   Drizzle's relational API, `<db>.query.leads.findMany/findFirst`;
 *   - "raw":     a string or template literal holding SQL that reads the table
 *     (`FROM leads` / `JOIN leads`, quoted or not).
 *
 * A parse never visits a comment, so a commented-out read is not a read, and a
 * read named in prose inside a comment cannot be mistaken for one (CLAUDE.md,
 * "a gate reads its own documentation as the defect").
 *
 * For each read the helper builds the SPAN its soft-delete predicate may live
 * in, and decides whether that span carries an IS NULL predicate on the
 * soft-delete column (`leads.deleted_at`, DEFECT-0266/0273):
 *
 *   - the whole builder chain the read belongs to (`db.select()…from(leads)
 *     …where(…)…`) — a chain ENDS at its outermost call, so a sibling query in
 *     a `Promise.all` cannot lend it a predicate;
 *   - the declarations of locals the chain uses (`const conds = [...]`,
 *     `conds.push(...)`), and — when the chain is itself bound to a local
 *     (`let q = db.select().from(leads)`) — every later statement that
 *     re-assigns or extends that local (`q = q.where(...)`);
 *   - the bodies of same-file functions the chain calls (`where(liveScope(id))`).
 *
 * Merely naming the column is not the predicate: `isNotNull(leads.deletedAt)`
 * is the opposite filter, and `select({ deletedAt: leads.deletedAt })` filters
 * nothing.
 */
import ts from "typescript";

export type LeadReadShape = "builder" | "query" | "raw";

export interface LeadRead {
  shape: LeadReadShape;
  /** 1-based line of the read. */
  line: number;
  /** Outermost named function around the read — the unit an allowlist names. */
  owner: string;
  /** The text the predicate may live in. */
  span: string;
  /** Does the span carry an IS NULL predicate on the soft-delete column? */
  live: boolean;
}

const JOIN_METHODS = new Set(["from", "innerJoin", "leftJoin", "rightJoin", "fullJoin"]);
const QUERY_METHODS = new Set(["findMany", "findFirst"]);
/** SQL reading the table: `FROM leads`, `JOIN "leads"`, `from public.leads`. */
const RAW_READ = /\b(FROM|JOIN)\s+(?:"?public"?\.)?"?leads"?(?![\w"])/gi;
const SQL_KEYWORDS = new Set([
  "where", "join", "inner", "left", "right", "full", "cross", "on", "group", "order", "limit",
  "offset", "having", "union", "returning", "set", "using", "for", "window", "natural", "lateral",
]);

function isSchemaModule(spec: string): boolean {
  return /(^|\/|@)shared\/schema(\/|$)|(^|\/)schema$/.test(spec);
}

/** Local names this file gave the `leads` table, and namespace aliases of the schema module. */
function leadBindings(sf: ts.SourceFile): { names: Set<string>; namespaces: Set<string> } {
  const names = new Set<string>();
  const namespaces = new Set<string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier)) continue;
    if (!isSchemaModule(st.moduleSpecifier.text)) continue;
    const b = st.importClause?.namedBindings;
    if (!b) continue;
    if (ts.isNamespaceImport(b)) namespaces.add(b.name.text);
    else
      for (const el of b.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (imported === "leads") names.add(el.name.text);
      }
  }
  return { names, namespaces };
}

function isLeadsTable(e: ts.Expression, b: { names: Set<string>; namespaces: Set<string> }): boolean {
  e = unwrapExpr(e);
  if (ts.isIdentifier(e)) return b.names.has(e.text);
  if (ts.isPropertyAccessExpression(e) && e.name.text === "leads" && ts.isIdentifier(e.expression)) {
    return b.namespaces.has(e.expression.text);
  }
  return false;
}

function unwrapExpr(e: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isSatisfiesExpression(e)) {
      e = e.expression;
      continue;
    }
    return e;
  }
}

/** The outermost expression of the call/property chain `n` belongs to. */
function chainTop(n: ts.Node): ts.Node {
  let cur = n;
  for (;;) {
    const p = cur.parent;
    if (!p) return cur;
    if (ts.isPropertyAccessExpression(p) && p.expression === cur) { cur = p; continue; }
    if (ts.isCallExpression(p) && p.expression === cur) { cur = p; continue; }
    if (ts.isNonNullExpression(p) || ts.isParenthesizedExpression(p) || ts.isAsExpression(p)) { cur = p; continue; }
    return cur;
  }
}

function enclosingBody(n: ts.Node): ts.Node {
  let p: ts.Node | undefined = n.parent;
  while (p) {
    if (ts.isFunctionLike(p) && (p as ts.FunctionLikeDeclaration).body) return (p as ts.FunctionLikeDeclaration).body!;
    if (ts.isSourceFile(p)) return p;
    p = p.parent;
  }
  return n.getSourceFile();
}

/**
 * The unit an allowlist names: the nearest route registration around the node
 * (`GET /api/leads/:id`), else the outermost named function or method, else
 * the nearest named arrow (`<module>` at top level).
 */
export function ownerOf(node: ts.Node): string {
  let outermost: string | null = null;
  let nearest: string | null = null;
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && /^(get|post|put|patch|delete|all)$/.test(n.expression.name.text) && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]))
      return `${n.expression.name.text.toUpperCase()} ${n.arguments[0].text}`;
    let name: string | null = null;
    if ((ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) && n.name && (ts.isIdentifier(n.name) || ts.isStringLiteral(n.name))) {
      name = n.name.text;
      outermost = name;
    } else if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isVariableDeclaration(n.parent) && ts.isIdentifier(n.parent.name)) name = n.parent.name.text;
    else if ((ts.isArrowFunction(n) || ts.isFunctionExpression(n)) && ts.isPropertyAssignment(n.parent) && (ts.isIdentifier(n.parent.name) || ts.isStringLiteral(n.parent.name))) name = n.parent.name.text;
    if (name && !nearest) nearest = name;
  }
  return outermost ?? nearest ?? "<module>";
}

/** Same-file function bodies, by name (declarations and `const f = () => …`). */
function localFunctions(sf: ts.SourceFile): Map<string, ts.Node> {
  const out = new Map<string, ts.Node>();
  const visit = (n: ts.Node) => {
    if (ts.isFunctionDeclaration(n) && n.name && n.body) out.set(n.name.text, n.body);
    else if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && (ts.isArrowFunction(n.initializer) || ts.isFunctionExpression(n.initializer)))
      out.set(n.name.text, n.initializer.body);
    else if (ts.isMethodDeclaration(n) && n.name && ts.isIdentifier(n.name) && n.body) out.set(n.name.text, n.body);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/**
 * The text a read's predicate may live in: the read's own node, plus locals it
 * uses (declaration + statements that extend them), plus statements that
 * extend the local the read is bound to, plus same-file helpers it calls.
 */
function spanOf(sf: ts.SourceFile, node: ts.Node, fns: Map<string, ts.Node>): string {
  return spanParts(sf, node, fns).join("\n");
}

/** [the node's own text, ...the expansions] */
function spanParts(sf: ts.SourceFile, node: ts.Node, fns: Map<string, ts.Node>): string[] {
  const parts: string[] = [node.getText(sf)];
  const body = enclosingBody(node);
  const seen = new Set<string>();

  /** Declarations of `name` in the enclosing body, and statements that extend it. */
  const statementsUsing = (name: string): ts.Node[] => {
    const out: ts.Node[] = [];
    const visit = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name && n.initializer) {
        out.push(n.initializer);
      } else if (ts.isExpressionStatement(n) && extends_(n.expression, name)) {
        out.push(n);
        return;
      }
      ts.forEachChild(n, visit);
    };
    visit(body);
    return out;
  };

  // Follow locals transitively (`whereClause = and(...conditions)`, then
  // `conditions = [...]`, then `conditions.push(...)`), to a bounded depth.
  const expand = (n: ts.Node, depth: number) => {
    if (depth > 4) return;
    const visit = (c: ts.Node) => {
      if (ts.isIdentifier(c) && !seen.has(c.text) && !(ts.isPropertyAccessExpression(c.parent) && c.parent.name === c)) {
        seen.add(c.text);
        const fn = fns.get(c.text);
        if (fn && ts.isCallExpression(c.parent) && c.parent.expression === c) {
          parts.push(fn.getText(sf));
        } else {
          for (const t of statementsUsing(c.text)) {
            parts.push(t.getText(sf));
            expand(t, depth + 1);
          }
        }
      }
      ts.forEachChild(c, visit);
    };
    visit(n);
  };
  expand(node, 0);

  // Bound to a local: `let q = db.select().from(leads); … q = q.where(…)`.
  let bind: ts.Node = node;
  while (bind.parent && (ts.isAwaitExpression(bind.parent) || ts.isParenthesizedExpression(bind.parent) || ts.isAsExpression(bind.parent))) bind = bind.parent;
  const decl = bind.parent;
  if (decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name) && decl.initializer === bind) {
    seen.add(decl.name.text);
    for (const t of statementsUsing(decl.name.text)) {
      parts.push(t.getText(sf));
      expand(t, 1);
    }
  }
  return parts;
}

/**
 * Does this statement EXTEND the local `name` — re-assign it (`q = q.where(…)`,
 * `where = and(where, …)`) or call a method on it (`conds.push(…)`)? A
 * statement that merely mentions it does not: otherwise a sibling query that
 * reads the same `orgId` would lend its predicate to this one.
 */
function extends_(e: ts.Expression, name: string): boolean {
  e = unwrapExpr(e);
  if (ts.isAwaitExpression(e)) e = unwrapExpr(e.expression);
  if (ts.isBinaryExpression(e) && e.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && e.operatorToken.kind <= ts.SyntaxKind.LastAssignment) {
    const l = unwrapExpr(e.left);
    return ts.isIdentifier(l) && l.text === name;
  }
  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
    const o = unwrapExpr(e.expression.expression);
    return ts.isIdentifier(o) && o.text === name;
  }
  return false;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * An IS NULL predicate on the soft-delete column, for the given table names
 * (builder spans) — `isNull(leads.deletedAt)` or `sql\`${leads.deletedAt} IS NULL\``,
 * or, for a relational query's callback, `isNull(<param>.deletedAt)`.
 */
export function builderSpanIsLive(span: string, tableNames: string[], relational = false): boolean {
  const names = tableNames.map(escapeRe).join("|") || "leads";
  const target = relational ? "\\w+" : `(?:${names})`;
  const re = new RegExp(
    `isNull\\(\\s*${target}\\.deletedAt\\s*\\)|\\$\\{\\s*${target}\\.deletedAt\\s*\\}\\s*IS\\s+NULL`,
    "i",
  );
  return re.test(span);
}

/**
 * In raw SQL: `<alias>.deleted_at IS NULL`, `leads.deleted_at IS NULL`, a bare
 * `deleted_at IS NULL`, or an interpolated `${leads.deletedAt} IS NULL`.
 */
export function rawSpanIsLive(span: string, alias: string | null, tableNames: string[]): boolean {
  const quals = ["leads", ...(alias ? [alias] : [])].map(escapeRe).join("|");
  const re = new RegExp(`(?:(?<![\\w.])"?(?:${quals})"?\\.|(?<![\\w."]))"?deleted_at"?\\s+IS\\s+NULL`, "i");
  return re.test(span) || builderSpanIsLive(span, tableNames);
}

/**
 * One raw read's own clause: from its FROM/JOIN to the close of the subquery
 * it sits in (an unbalanced `)`), or to the end of the literal. Two
 * `FROM leads` in one statement are two reads, and one predicate does not
 * cover both.
 */
export function rawSegment(sql: string, at: number): string {
  let depth = 0;
  for (let i = at; i < sql.length; i++) {
    const c = sql[i];
    if (c === "(") depth++;
    else if (c === ")") {
      if (depth === 0) return sql.slice(at, i);
      depth--;
    }
  }
  return sql.slice(at);
}

function rawAlias(sql: string, at: number, matchLen: number): string | null {
  const rest = sql.slice(at + matchLen);
  const m = /^\s+(?:AS\s+)?"?([A-Za-z_]\w*)"?/i.exec(rest);
  if (!m) return null;
  return SQL_KEYWORDS.has(m[1].toLowerCase()) ? null : m[1];
}

/** All reads of `leads` in one source text. */
export function leadReadsIn(fileName: string, text: string): LeadRead[] {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const b = leadBindings(sf);
  const tableNames = [...b.names, ...[...b.namespaces].map((ns) => `${ns}.leads`)];
  const fns = localFunctions(sf);
  const out: LeadRead[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  const visit = (n: ts.Node) => {
    // builder: .from(leads) / .xJoin(leads, …)
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && JOIN_METHODS.has(n.expression.name.text) && n.arguments[0] && isLeadsTable(n.arguments[0], b)) {
      const callee = unwrapExpr(n.expression.expression);
      if (!(ts.isIdentifier(callee) && callee.text === "Array")) {
        const top = chainTop(n);
        const span = spanOf(sf, top, fns);
        out.push({ shape: "builder", line: lineOf(n), owner: ownerOf(n), span, live: builderSpanIsLive(span, tableNames) });
      }
    }
    // relational: <x>.query.leads.findMany(...)
    if (
      ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && QUERY_METHODS.has(n.expression.name.text) &&
      ts.isPropertyAccessExpression(n.expression.expression) && n.expression.expression.name.text === "leads" &&
      ts.isPropertyAccessExpression(n.expression.expression.expression) && n.expression.expression.expression.name.text === "query"
    ) {
      const span = spanOf(sf, n, fns);
      out.push({ shape: "query", line: lineOf(n), owner: ownerOf(n), span, live: builderSpanIsLive(span, tableNames, true) });
    }
    // raw SQL in a string or template literal
    if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n) || ts.isTemplateExpression(n)) {
      const sql = n.getText(sf);
      // SQL, not prose: a tool description saying "emails from leads" reads
      // nothing. A literal is SQL when it is a `sql` tagged template or it
      // carries a statement keyword.
      const tagged = ts.isTaggedTemplateExpression(n.parent) && /\bsql\b/.test(n.parent.tag.getText(sf));
      if (!tagged && !/\b(SELECT|DELETE|UPDATE|EXISTS)\b/i.test(sql)) return;
      RAW_READ.lastIndex = 0;
      let m: RegExpExecArray | null;
      const holder = ts.isTaggedTemplateExpression(n.parent) ? n.parent : n;
      const expansions = spanParts(sf, holder, fns).slice(1);
      while ((m = RAW_READ.exec(sql))) {
        const alias = rawAlias(sql, m.index, m[0].length);
        const span = [rawSegment(sql, m.index), ...expansions].join("\n");
        out.push({ shape: "raw", line: lineOf(n), owner: ownerOf(n), span, live: rawSpanIsLive(span, alias, tableNames) });
      }
      return; // a template's substitutions are visited as part of the literal
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
