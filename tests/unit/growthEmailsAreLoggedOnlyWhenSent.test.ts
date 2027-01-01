/**
 * A growth email that did not go is not logged as sent, and says only what the
 * app knows.
 *
 * `sendEmail` answers `{ success: false }` when a send is refused; it does not
 * throw. Six senders ignored the answer, logged the email and so skipped that
 * account for the whole wait between emails. And the "come back" email counted
 * days since the last recorded activity but called it days since you logged in.
 *
 * The real engine runs; the database, the usage read and the send are stubbed.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { beforeEach, expect, it, vi } from "vitest";
import { revenueProtectionInterventions } from "@shared/schema";

vi.mock("../../server/utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

interface Mail { subject: string; html: string; text: string }
const S = vi.hoisted(() => ({
  ok: true,
  sent: [] as Array<{ subject: string; html: string; text: string }>,
  logged: [] as unknown[],
  lastAt: "" as string,
}));
function chain(rows: unknown[]) {
  const q: Record<string, unknown> = {};
  for (const m of ["from", "where", "limit", "orderBy", "innerJoin", "leftJoin", "groupBy", "having"]) q[m] = () => q;
  q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) => Promise.resolve(rows).then(ok, bad);
  q.catch = () => q;
  return q;
}
vi.mock("../../server/db", () => ({
  db: {
    select: (f: Record<string, unknown> = {}) => {
      const keys = Object.keys(f).sort().join();
      // "Emailed recently?" answers from what has been logged, as the real one does.
      let fromLog = false;
      const rows =
        keys === "lastAt" ? [{ lastAt: S.lastAt }]
        : keys === "orgId,orgName,tier" ? [{ orgId: 1, orgName: "Acme", tier: "pro" }]
        : "email" in f ? [{ email: "owner@example.test", name: "Sam" }]
        : keys === "c" ? [{ c: 2 }]
        : [];
      const q = chain(rows);
      if (keys === "c") {
        q.from = (t: unknown) => { fromLog = t === revenueProtectionInterventions; return q; };
        q.then = (ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) =>
          Promise.resolve([{ c: fromLog ? S.logged.length : 2 }]).then(ok, bad);
      }
      return q;
    },
    insert: () => ({ values: async (v: unknown) => { S.logged.push(v); } }),
  },
}));
vi.mock("../../server/services/emailService", () => ({
  emailService: {
    sendEmail: async (m: Mail) => { S.sent.push(m); return S.ok ? { success: true } : { success: false, error: "provider down" }; },
  },
}));

const run = async () => (await import("../../server/jobs/growthAutomation")).runGrowthAutomation();
beforeEach(() => {
  S.ok = true; S.sent = []; S.logged = [];
  S.lastAt = new Date(Date.now() - 20 * 86_400_000 - 60_000).toISOString();
});

it("a refused email is not logged, and the next run sends it once", async () => {
  S.ok = false;
  await run();
  expect(S.sent).toHaveLength(1);
  expect(S.logged).toEqual([]);

  S.ok = true;
  await run();
  expect(S.sent).toHaveLength(2);
  expect(S.logged).toHaveLength(1);
  await run();
  expect(S.sent).toHaveLength(2);
});

it("the days it gives are described as what they are: days since the last activity", async () => {
  await run();
  const [mail] = S.sent;
  expect(mail.html).toContain("It's been 20 days since the last activity in your account");
  expect(mail.text).toContain("20 days since the last activity in your account");
  expect(mail.html + mail.text).not.toMatch(/logged in/i);
});

it("every sender in the file checks the answer before it logs (parsed, not searched)", () => {
  const file = path.resolve(__dirname, "../../server/jobs/growthAutomation.ts");
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const order: string[] = [];
  const visit = (n: ts.Node): void => {
    ts.forEachChild(n, visit);
    if (!ts.isCallExpression(n)) return;
    const name = ts.isPropertyAccessExpression(n.expression) ? n.expression.name.text : n.expression.getText(sf);
    if (["sendEmail", "requireSent", "logGrowthEmail"].includes(name)) order.push(name);
  };
  visit(sf);
  expect(order).toEqual(Array.from({ length: 6 }, () => ["sendEmail", "requireSent", "logGrowthEmail"]).flat());
});
