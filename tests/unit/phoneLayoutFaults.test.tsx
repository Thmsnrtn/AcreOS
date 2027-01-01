// @vitest-environment jsdom
/**
 * Three faults found by opening every customer page at phone size. jsdom has no
 * layout, so this pins the classes that decide each one; the sizes themselves
 * were measured in a real browser (see the work log entry).
 */
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { Alert, AlertTitle } from "../../client/src/components/ui/alert";

const SRC = path.resolve(__dirname, "../../client/src");

describe("phone layout", () => {
  it("a notice's icon is placed beside its words, over the glass rule that moves every child", async () => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const el = document.createElement("div");
    const root = createRoot(el);
    for (const variant of ["default", "destructive"] as const) {
      await act(async () => root.render(<Alert variant={variant}><svg /><AlertTitle>Cap</AlertTitle></Alert>));
      const classes = el.querySelector("[role=alert]")!.className.split(/\s+/);
      expect(classes).toContain("[&>svg]:!absolute");
      expect(classes).toContain("[&>svg~*]:pl-7");
    }
    await act(async () => root.unmount());
    vi.unstubAllGlobals();
  });

  it("the cookie notice leaves room for the round button over its corner", () => {
    const text = fs.readFileSync(path.join(SRC, "components/cookie-consent-banner.tsx"), "utf8");
    const card = /className="([^"]*)"\s+data-testid="cookie-consent-banner"/.exec(text);
    expect(card, "the notice's card was not found").not.toBeNull();
    expect(card![1].split(/\s+/)).toEqual(expect.arrayContaining(["pr-16", "sm:pr-12"]));
  });

  // A flex row squeezes a button below its own words unless it may not shrink.
  it.each([
    ["pages/auction-worksheet.tsx", "button-toggle-import"],
    ["components/tax/BidDiscipline.tsx", "button-discard-"],
    ["components/sequences-content.tsx", "button-create-sequence"],
    ["pages/settings.tsx", "button-restart-onboarding"],
    ["pages/settings/organization-sections.tsx", "button-toggle-new-goal"],
    ["pages/settings/lead-assignment.tsx", "button-new-rule"],
  ])("%s: %s keeps its full width", (rel, testId) => {
    const file = ts.createSourceFile(rel, fs.readFileSync(path.join(SRC, rel), "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const classes: string[] = [];
    const walk = (n: ts.Node): void => {
      if (ts.isJsxOpeningElement(n) && n.tagName.getText() === "Button") {
        const attr = (key: string) => n.attributes.properties.find((a): a is ts.JsxAttribute => ts.isJsxAttribute(a) && a.name.getText() === key)?.initializer?.getText() ?? "";
        if (attr("data-testid").slice(1).replace(/^`/, "").startsWith(testId)) classes.push(attr("className"));
      }
      ts.forEachChild(n, walk);
    };
    walk(file);
    expect(classes.length, "the button was not found").toBeGreaterThan(0);
    for (const c of classes) expect(c).toMatch(/\bshrink-0\b/);
  });
});
