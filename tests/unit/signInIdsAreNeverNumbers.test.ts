/**
 * An account's id is a UUID, which is text. Nothing in the server may turn one into a number: the
 * columns that want a number want the person's id on the team
 * (server/services/teamMemberId.ts).
 *
 * Read from the parsed source of every server file, so a comment is never
 * mistaken for code. A conversion is `parseInt`, `Number`, `Number.parseInt` or
 * a unary `+` whose argument names a signed-in person: `user.id`,
 * `req.user?.id`, `userId`, `getUserId(req)`, however it is wrapped.
 */
import { describe, expect, it, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = join(__dirname, "../..");
const CONVERTS = new Set(["parseInt", "Number", "Number.parseInt", "parseFloat", "Number.parseFloat"]);
const PERSON = /\b(user[?!]?\.id|userId|actorId|founderId|founderUserId)\b|\b(getUserId|requireUserId)\(/;

/** Where one still is, and why it reaches no column. */
const EXPLAINED: Record<string, string> = {
  "server/routes-analytics.ts": "offer batches are refused before anything is stored (offerBatchService)",
  "server/routes-investor-verification.ts": "the investor directory is frozen (founder decision 2026-10-20)",
};

function conversions(source: string, file = "x.ts"): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && CONVERTS.has(node.expression.getText(sf)) && node.arguments[0] && PERSON.test(node.arguments[0].getText(sf))) found.push(node.getText(sf));
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.PlusToken && PERSON.test(node.operand.getText(sf))) found.push(node.getText(sf));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function serverFiles(dir = join(ROOT, "server")): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === "node_modules" ? [] : serverFiles(join(dir, e.name))) : /(?<!\.test|\.d)\.ts$/.test(e.name) ? [join(dir, e.name)] : [],
  );
}

describe("an account's id is never turned into a number", () => {
  it("nowhere in the server, except where it is explained", () => {
    const files = serverFiles();
    expect(files.length).toBeGreaterThan(1_000); // the whole server was read
    const found = files.flatMap((f) => conversions(readFileSync(f, "utf8"), f).map((c) => ({ file: relative(ROOT, f), c })));
    expect(found.filter((x) => !EXPLAINED[x.file]).map((x) => `${x.file}: ${x.c}`)).toEqual([]);
    expect([...new Set(found.map((x) => x.file))].sort()).toEqual(Object.keys(EXPLAINED).sort()); // an explained one that is gone leaves the list
  });

  it.each([
    "f({ createdBy: user?.id ? parseInt(user.id) : undefined })",
    "ack(org, id, Number(user.id))",
    "f({ performedBy: userId ? Number(userId) || null : null })",
    "const n = parseInt(String(req.user?.id), 10);",
    "const n = +user.id;",
    "const n = Number.parseInt(getUserId(req), 10);",
    "const n = Number((req as X).user!.id);",
  ])("sees %s", (code) => expect(conversions(code)).toHaveLength(1));

  it.each(["const n = Number(row.users);", "// Number(user.id)\nconst n = 1;", "const n = parseInt(req.query.userIdx as string);", "const n = Number(lead.id);"])("leaves %s alone", (code) => expect(conversions(code)).toEqual([]));
});
