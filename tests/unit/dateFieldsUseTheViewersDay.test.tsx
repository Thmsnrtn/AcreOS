// @vitest-environment jsdom
/**
 * "Today" in the app is the day it is where the person is.
 *
 * Date fields filled themselves in with `new Date().toISOString().slice(0, 10)`,
 * the UTC day. From late afternoon or evening in the US that is tomorrow: a
 * payment recorded on December 31 was offered January 1, the next tax year.
 *
 * The first test shows the real dialog on that evening. The second reads every
 * client source and refuses any cut of a UTC timestamp down to its day, except
 * the named ones, which cut a stored calendar date and not the clock.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { NoteRecordPaymentModal } from "../../client/src/components/note-record-payment-modal";
import type { AcquiredNote } from "../../client/src/pages/note-detail";
import { dayForInput, todayForInput } from "../../client/src/lib/calendar-date";
import { REPO_ROOT, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** `file#receiver`: a day cut from a stored date, never from the clock. */
const STORED_DATES: Record<string, string> = {
  "client/src/components/carry-note-dialog.tsx#d": "a month added to the typed closing date, all in UTC",
  "client/src/components/carry-note-dialog.tsx#new Date(deal.closingDate)": "the deal's stored closing date",
  "client/src/components/analytics-content.tsx#projDate": "a month label counted from the last day the server reported",
  "client/src/pages/field-note-detail.tsx#new Date(publishedAt)": "the post's stored publish date",
};

const unwrap = (e: ts.Expression): ts.Expression =>
  ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e) ? unwrap(e.expression) : e;

function clientSources(dir = path.join(REPO_ROOT, "client/src")): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === "__tests__" ? [] : clientSources(p);
    return /\.tsx?$/.test(e.name) && !/\.(test|spec|d)\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** Receivers whose UTC timestamp is cut to its date part. */
function dayCuts(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const consts = new Map<string, ts.Expression>();
  const out: string[] = [];
  /** The date a UTC timestamp string is made from, straight or through a variable. */
  const stamped = (e: ts.Expression): ts.Expression | null => {
    const x = unwrap(e);
    if (ts.isIdentifier(x)) return consts.has(x.text) ? stamped(consts.get(x.text)!) : null;
    if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && /^(toISOString|toJSON)$/.test(x.expression.name.text)) return x.expression.expression;
    return null;
  };
  const walk = (n: ts.Node, visit: (n: ts.Node) => void) => { visit(n); ts.forEachChild(n, (c) => walk(c, visit)); };
  walk(sf, (n) => {
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && !ts.isIdentifier(unwrap(n.initializer))) consts.set(n.name.text, n.initializer);
  });
  walk(sf, (n) => {
    if (!ts.isCallExpression(n) || !ts.isPropertyAccessExpression(n.expression)) return;
    const how = n.expression.name.text;
    const [first, second] = n.arguments;
    const cuts = how === "split"
      ? !!first && ts.isStringLiteralLike(first) && first.text === "T"
      : /^(slice|substring|substr)$/.test(how) && !!second && ts.isNumericLiteral(second) && Number(second.text) <= 10;
    const date = cuts ? stamped(n.expression.expression) : null;
    if (date) out.push(date.getText(sf));
  });
  return out;
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("today is the viewer's day", () => {
  it("a payment recorded on the evening of December 31 is offered December 31", async () => {
    // 8 pm in Chicago. The suite's clock zone is whatever runs it, so say it.
    vi.stubEnv("TZ", "America/Chicago");
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-01T02:00:00Z") });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ payments: [] }), { headers: { "Content-Type": "application/json" } })));
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const note = { id: "n1", noteNumber: "N-1", payerName: "Ada", currentBalanceCents: 5_000_000, unappliedBalanceCents: 0, status: "performing" } as AcquiredNote;
    try {
      await act(async () => {
        root.render(React.createElement(QueryClientProvider, { client: new QueryClient() }, React.createElement(NoteRecordPaymentModal, { open: true, onOpenChange: () => {}, note })));
      });
      expect(document.querySelector<HTMLInputElement>('input[type="date"]')?.value).toBe("2026-12-31");
      expect(todayForInput()).toBe("2026-12-31");
      expect(dayForInput(1)).toBe("2027-01-01");
      expect(dayForInput(-31)).toBe("2026-11-30");
      // Across the March clock change, where a day is 23 hours.
      expect(dayForInput(90, new Date("2027-01-01T02:00:00Z"))).toBe("2027-03-31");
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
      vi.unstubAllEnvs();
    }
  });

  it("no page cuts the clock down to the UTC day", () => {
    const files = clientSources();
    expect(files.length).toBeGreaterThan(700);
    const found = files.flatMap((f) => dayCuts(f, fs.readFileSync(f, "utf8")).map((r) => `${rel(f)}#${r}`));
    expect([...new Set(found)].sort()).toEqual(Object.keys(STORED_DATES).sort());
  });

  it("the reader sees every way of writing it", () => {
    for (const cut of [
      "new Date().toISOString().slice(0, 10)",
      'new Date().toISOString().split("T")[0]',
      "new Date().toISOString().substring(0, 10)",
      "new Date().toJSON().slice(0, 10)",
      "(new Date().toISOString()).slice(0, 7)",
    ]) expect(dayCuts("x.tsx", `const day = ${cut};`), cut).toEqual(["new Date()"]);
    expect(dayCuts("x.tsx", "const now = new Date().toISOString(); const day = now.slice(0, 10);")).toEqual(["new Date()"]);
    expect(dayCuts("x.tsx", "const day = new Date(Date.now() - 5).toISOString().slice(0, 10);")).toEqual(["new Date(Date.now() - 5)"]);
    expect(dayCuts("x.tsx", '// new Date().toISOString().slice(0, 10)\nconst a = "2026-01-01T00:00".slice(0, 10); const b = new Date().toISOString();')).toEqual([]);
  });
});
