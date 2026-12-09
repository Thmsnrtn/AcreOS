/**
 * Settings → Privacy: "This action can't be undone" is a note, not an alert.
 *
 * role="alert" is an assertive live region: a screen reader interrupts
 * whatever it is reading to announce it, the moment it renders. This warning
 * rendered on every visit to Settings → Privacy — before the customer had
 * asked to delete anything — so it barked a destructive-sounding message at
 * every screen-reader user who opened their settings. It is static guidance
 * that sits beside the button it describes; role="note" says exactly that.
 *
 * Parsed, not scanned: the explanatory comment in the page names role="alert",
 * and a substring check would read that record as the defect.
 *
 * MUTATION PROBES (each went RED):
 *   · role="note" → role="alert" on the warning box;
 *   · add aria-live="assertive" to it;
 *   · wrap the warning in a <div role="alert">.
 */
import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const FILE = path.resolve(__dirname, "../../client/src/pages/privacy-settings.tsx");
const LIVE = (name: string, value: string) =>
  (name === "role" && (value === "alert" || value === "alertdialog" || value === "status")) ||
  (name === "aria-live" && value !== "off");

describe("the privacy erasure warning is not a live region", () => {
  const sf = ts.createSourceFile(FILE, fs.readFileSync(FILE, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const texts: ts.JsxText[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isJsxText(n) && /can.t be undone/i.test(n.text)) texts.push(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);

  it("finds the warning it guards (vacuity)", () => {
    expect(texts.length, "the 'can't be undone' warning was reworded or moved; re-aim this test").toBe(1);
  });

  it("no ancestor of the warning is role=alert / status or aria-live", () => {
    const live: string[] = [];
    let roleNote = false;
    for (let n: ts.Node | undefined = texts[0]; n; n = n.parent) {
      if (!ts.isJsxElement(n)) continue;
      for (const a of n.openingElement.attributes.properties) {
        if (!ts.isJsxAttribute(a) || !a.initializer || !ts.isStringLiteral(a.initializer)) continue;
        const name = a.name.getText(sf);
        const value = a.initializer.text;
        if (LIVE(name, value)) live.push(`${name}="${value}" on <${n.openingElement.tagName.getText(sf)}>`);
        if (name === "role" && value === "note") roleNote = true;
      }
    }
    expect(live, "the static erasure warning is announced as a live region on every render").toEqual([]);
    expect(roleNote, "the warning box should carry role=\"note\"").toBe(true);
  });
});
