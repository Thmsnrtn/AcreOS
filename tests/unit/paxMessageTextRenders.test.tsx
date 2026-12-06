// @vitest-environment jsdom
/**
 * PaxMessageText turns the light markdown a model writes into real elements —
 * and does so SAFELY, because model text is untrusted.
 *
 * Origin: on staging a customer asked Pax which lead to call first. The answer
 * was good and was shown with its marks visible — literal `**…**`, a literal
 * `---` line. Every customer chat surface printed model text raw.
 *
 * Mutations recorded (reverted after each red run):
 *   - render the `hr` block as plain text → the <hr> assertion goes red.
 *   - drop the `classifyHref` scheme check (accept any href) → the
 *     `javascript:` case goes red.
 *   - replace the `**` branch with a literal pass-through → <strong> red.
 */
import { afterEach, describe, expect, it } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PaxMessageText } from "../../client/src/components/pax/PaxMessageText";

let root: Root | null = null;
let host: HTMLElement | null = null;

function render(content: string, streaming = false): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => {
    root!.render(<PaxMessageText content={content} streaming={streaming} />);
  });
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
});

const STAGING_ANSWER = [
  "**Call Carla Nguyen (OH) first — she replied yesterday and her window closes Friday.**",
  "",
  "Why her:",
  "- She is the only seller who answered in the last 48 hours",
  "- Her parcel is 12 acres with road frontage",
  "- *Asking price* is below your comps",
  "",
  "---",
  "",
  "**Critical note:** her county records a lien, so confirm title before you offer.",
].join("\n");

describe("PaxMessageText — the staging answer", () => {
  it("shows no literal formatting marks", () => {
    const el = render(STAGING_ANSWER);
    const text = el.textContent ?? "";
    expect(text).not.toContain("**");
    expect(text).not.toContain("---");
    expect(text).toContain("Call Carla Nguyen (OH) first");
  });

  it("uses real <strong>, <hr>, <ul>/<li> and <em>", () => {
    const el = render(STAGING_ANSWER);
    expect(el.querySelectorAll("strong").length).toBe(2);
    expect(el.querySelector("hr")).not.toBeNull();
    expect(el.querySelectorAll("ul > li").length).toBe(3);
    expect(el.querySelector("em")?.textContent).toBe("Asking price");
  });

  it("keeps single newlines as line breaks", () => {
    const el = render("line one\nline two");
    expect(el.querySelectorAll("p").length).toBe(1);
    expect(el.querySelectorAll("br").length).toBe(1);
  });
});

describe("PaxMessageText — blocks", () => {
  it("ordered lists with one nested level", () => {
    const el = render("1. first\n2. second\n  - nested a\n  - nested b\n3. third");
    expect(el.querySelectorAll("ol > li").length).toBe(3);
    expect(el.querySelectorAll("ol > li > ul > li").length).toBe(2);
  });

  it("accepts • bullets", () => {
    expect(render("• one\n• two").querySelectorAll("ul > li").length).toBe(2);
  });

  it("headings render at chat scale, not as page headings", () => {
    const el = render("## Next steps\nbody");
    expect(el.querySelector("h1,h2,h3")).toBeNull();
    expect(el.textContent).not.toContain("##");
    expect(el.querySelector('[role="heading"]')?.textContent).toBe("Next steps");
  });

  it("fenced code is preserved verbatim, marks inside untouched", () => {
    const el = render("```\nconst a = **b**;\n```");
    expect(el.querySelector("pre code")?.textContent).toBe("const a = **b**;");
    expect(el.querySelector("strong")).toBeNull();
  });

  it("inline code and snake_case words stay intact", () => {
    const el = render("use `lead_id` with my_snake_case_name and 5 * 3 * 2");
    expect(el.querySelector("code")?.textContent).toBe("lead_id");
    expect(el.textContent).toContain("my_snake_case_name");
    expect(el.textContent).toContain("5 * 3 * 2");
    expect(el.querySelector("em")).toBeNull();
  });
});

describe("PaxMessageText — untrusted input renders inert", () => {
  it("raw HTML is literal text, never an element", () => {
    const el = render('<img src=x onerror=alert(1)> and <script>alert(1)</script> <b>x</b>');
    expect(el.querySelector("img, script, b")).toBeNull();
    expect(el.querySelector("[onerror]")).toBeNull();
    expect(el.textContent).toContain("<img src=x onerror=alert(1)>");
    expect(el.textContent).toContain("<script>alert(1)</script>");
  });

  it.each([
    "[x](javascript:alert(1))",
    "[x](JaVaScRiPt:alert(1))",
    "[x](data:text/html,<script>alert(1)</script>)",
    "[x](mailto:a@b.co?bcc=evil@x.co)",
    "[x](//evil.example/steal)",
    "[x](/\\evil.example)",
    "[x](vbscript:msgbox(1))",
  ])("%s is not a link", (src) => {
    const el = render(src);
    expect(el.querySelector("a")).toBeNull();
    expect(el.querySelector("[href]")).toBeNull();
    expect(el.textContent).toContain("[x]");
  });

  it("safe links: https gets noopener, in-app path stays in-app", () => {
    const el = render("[docs](https://example.com/a?b=1) and [lead](/leads/42)");
    const [ext, internal] = Array.from(el.querySelectorAll("a"));
    expect(ext.getAttribute("href")).toBe("https://example.com/a?b=1");
    expect(ext.getAttribute("target")).toBe("_blank");
    expect(ext.getAttribute("rel")).toBe("noopener noreferrer");
    expect(internal.getAttribute("href")).toBe("/leads/42");
    expect(internal.getAttribute("target")).toBeNull();
  });

  it("no element carries an inline event handler", () => {
    const el = render('**a** <a href="javascript:alert(1)" onclick="x()">c</a> [y](https://e.co)');
    for (const n of Array.from(el.querySelectorAll("*"))) {
      for (const a of Array.from(n.attributes)) expect(a.name.startsWith("on")).toBe(false);
    }
    expect(el.querySelectorAll("a").length).toBe(1);
  });
});

describe("PaxMessageText — partial / streaming input never throws", () => {
  const PARTIALS = [
    "", "*", "**", "***", "**bold", "**bold*", "`", "`code", "```", "```ts\nconst", "[", "[x", "[x]", "[x](", "[x](http",
    "[x](https://a.co", "- ", "-", "1.", "1. ", "#", "## ", "---", "_", "__a", "a_", "\n\n\n", "> q", "**a** **b", "*a **b* c**",
  ];

  it.each(PARTIALS)("%j does not throw (final and streaming)", (src) => {
    expect(() => render(src, false)).not.toThrow();
    act(() => root?.unmount());
    host?.remove();
    expect(() => render(src, true)).not.toThrow();
  });

  it("every prefix of the staging answer renders in streaming mode", () => {
    for (let n = 0; n <= STAGING_ANSWER.length; n += 7) {
      const el = render(STAGING_ANSWER.slice(0, n), true);
      expect(el.textContent ?? "").not.toContain("**");
      act(() => root?.unmount());
      host?.remove();
    }
  });

  it("streaming auto-closes an unclosed ** so the raw mark never shows", () => {
    const el = render("**Call Carla", true);
    expect(el.textContent).toBe("Call Carla");
    expect(el.querySelector("strong")?.textContent).toBe("Call Carla");
  });

  it("final (non-streaming) text keeps an unclosed ** as literal text", () => {
    expect(render("**Call Carla", false).textContent).toBe("**Call Carla");
  });
});
