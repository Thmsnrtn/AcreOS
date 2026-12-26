/** @vitest-environment jsdom */
/**
 * A swipeable card's action labels ("View", "Snooze") rest at opacity 0 behind
 * the card. The render rescue in index.css lands anything stuck at opacity 0 at
 * full opacity after 1.6 seconds, so both labels printed through every decision
 * card on Today (seen in a browser, 2026-12-22).
 *
 * This renders the real card and asks the real stylesheet's rescue selector
 * which elements it takes: never the labels, still a stranded entrance.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Check, Clock } from "lucide-react";
import { SwipeableCard } from "@/components/mobile/SwipeableCard";
import { stripComments } from "../helpers/stripComments";

const css = stripComments(readFileSync(resolve(__dirname, "../../client/src/index.css"), "utf8"));
const rescue = [...css.matchAll(/([^{}]+)\{[^{}]*animation:\s*acr-render-rescue[^{}]*\}/g)].map((m) => m[1]!.trim());

let host: HTMLElement;
let root: Root;
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("main");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe("swipe labels stay hidden until the card is swiped", () => {
  it("the rescue takes neither label, and still takes a stranded entrance", () => {
    expect(rescue.length, "no rescue rule found in index.css").toBeGreaterThan(0);
    act(() =>
      root.render(
        <>
          <SwipeableCard
            leftAction={{ icon: Check, label: "View", tone: "brand", onAction: () => undefined }}
            rightAction={{ icon: Clock, label: "Snooze", tone: "warn", onAction: () => undefined }}
          >
            <p>Call the seller back</p>
          </SwipeableCard>
          <div data-testid="stranded" style={{ opacity: 0 }} />
        </>,
      ),
    );
    const rescued = (el: Element) => rescue.some((selector) => el.matches(selector));
    for (const label of ["View", "Snooze"]) {
      const layer = [...host.querySelectorAll("span")].find((x) => x.textContent === label)!.parentElement!;
      expect(layer.style.opacity, `${label} does not rest hidden`).toBe("0");
      expect(rescued(layer), `${label} is forced visible`).toBe(false);
    }
    expect(rescued(host.querySelector('[data-testid="stranded"]')!)).toBe(true);
  });
});
