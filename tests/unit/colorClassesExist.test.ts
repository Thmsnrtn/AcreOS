/**
 * A color class that Tailwind does not know produces no CSS and no error.
 *
 * On 2026-12-30 about 210 classes named `acr-warning` and `acr-success` had
 * never existed, so an insurance lapse, a payment due in days or a refused row
 * looked like ordinary text, and two status dots on the founder's Controls page
 * were invisible. Others asked for an opacity Tailwind has no step for
 * (`bg-background/97`), which left two map panels with no background, and some
 * wrapped a hex color in `hsl()`, which browsers discard.
 *
 * Every class in client source that names an `acr-` color, or a color with an
 * opacity, is run through the app's own Tailwind configuration here.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const load = createRequire(import.meta.url);
const { createContext } = load("tailwindcss/lib/lib/setupContextUtils");
const { generateRules } = load("tailwindcss/lib/lib/generateRules");
const tailwind = createContext(load("tailwindcss/resolveConfig")(load("tailwindcss/loadConfig")(path.join(ROOT, "tailwind.config.ts"))));
const makesCss = (name: string): boolean => generateRules(new Set([name]), tailwind).length > 0;

const UTILITY = "(?:text|bg|border(?:-[lrtbxyse])?|ring(?:-offset)?|fill|stroke|from|via|to|divide|outline|shadow|accent|caret|decoration|placeholder)";
const CLASS = new RegExp(
  `(?<=["'\`\\s])(?:[a-z0-9-]+:|\\[[^\\]\\s]+\\]:)*!?${UTILITY}-(?:acr-[a-z0-9-]+(?:\\/[0-9.]+|\\/\\[[0-9.]+\\])?|[a-z][a-z0-9-]*\\/[0-9.]+)(?=["'\`\\s])`,
  "g",
);

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(p) : /\.tsx?$/.test(e.name) ? [p] : [];
  });
}
const sources = sourceFiles(path.join(ROOT, "client/src")).map((file) => ({
  file: path.relative(ROOT, file),
  text: stripComments(fs.readFileSync(file, "utf8")),
}));
const css = stripComments(fs.readFileSync(path.join(ROOT, "client/src/index.css"), "utf8"));

/** Classes in `text` that produce nothing, neither from Tailwind nor from index.css. */
const dropped = (text: string): string[] =>
  [...new Set(text.match(CLASS) ?? [])].filter(
    (name) => !makesCss(name) && !css.includes(`.${name.replace(/^(?:[a-z0-9-]+:)+/, "").replace("/", "\\/")}`),
  );

describe("a color written in the client is a color the app has", () => {
  it("every acr- color class, and every color with an opacity, produces CSS", () => {
    const used = new Set(sources.flatMap((s) => s.text.match(CLASS) ?? []));
    expect(used.size, "the scan stopped finding classes").toBeGreaterThan(350);
    expect(sources.flatMap((s) => dropped(s.text).map((name) => `${s.file}: ${name}`))).toEqual([]);
  });

  it("notices each shape that was wrong", () => {
    expect(dropped(`"text-xs text-acr-wrning"`)).toEqual(["text-acr-wrning"]);
    expect(dropped("`p-2 hover:bg-background/97 ${x}`")).toEqual(["hover:bg-background/97"]);
    expect(dropped(`'dark:border-acr-nope/40'`)).toEqual(["dark:border-acr-nope/40"]);
    expect(dropped(`"text-acr-warning bg-acr-success/10 border-acr-warn/[0.35]"`)).toEqual([]);
  });

  it("the second names mean the same color as the first", () => {
    const value = (name: string) => JSON.stringify(generateRules(new Set([name]), tailwind).map(([, node]: [unknown, { nodes: unknown }]) => String(node)))
      .replaceAll("warning", "warn").replaceAll("success", "pos");
    for (const [a, b] of [["text-acr-warning", "text-acr-warn"], ["bg-acr-warning/10", "bg-acr-warn/10"], ["text-acr-success", "text-acr-pos"], ["border-acr-success/40", "border-acr-pos/40"]]) {
      expect(value(a), a).toBe(value(b));
    }
  });

  it("no acr- variable is wrapped in hsl(), and every one named in code is defined", () => {
    const named = sources.flatMap((s) => [...s.text.matchAll(/var\((--acr-[a-z0-9-]+)\s*[,)]/g)].map((m) => ({ file: s.file, name: m[1] })));
    expect(named.length).toBeGreaterThan(150);
    expect(named.filter(({ name }) => !css.includes(`${name}:`))).toEqual([]);
    expect(sources.filter((s) => /hsla?\(\s*var\(--acr-/.test(s.text)).map((s) => s.file)).toEqual([]);
  });
});
