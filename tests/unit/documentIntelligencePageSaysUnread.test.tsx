// @vitest-environment jsdom
/**
 * The document page, given a failed analysis, shows the failure and a retry,
 * and given an unread document says so. Neither shows "No significant risks".
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import DocumentIntelligencePage from "@/pages/document-intelligence";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@/components/property-combobox", () => ({ PropertyCombobox: () => null }));

type Answer = { status: number; body: unknown };
const FAILED: Answer = { status: 502, body: { error: "BAD_GATEWAY", message: "The analysis didn't finish.", statusCode: 502 } };
const UNREAD: Answer = { status: 422, body: { error: "UNPROCESSABLE", message: "Not read.", details: { code: "document_not_read" }, statusCode: 422 } };

let root: Root;
let host: HTMLElement;
let calls: string[];
let answer: (url: string) => Answer;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const byId = (id: string) => document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const text = () => document.body.textContent ?? "";

function type(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function openResults() {
  await act(async () => {
    root.render(<QueryClientProvider client={new QueryClient()}><DocumentIntelligencePage /></QueryClientProvider>);
  });
  const inputs = [...document.querySelectorAll<HTMLInputElement>("form input")];
  await act(async () => { type(inputs[0], "PSA"); type(inputs.find((i) => i.type === "url")!, "https://files.test/psa.png"); });
  await act(async () => { document.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await flush();
  const tab = [...document.querySelectorAll<HTMLElement>('[role="tab"]')].find((t) => t.textContent === "Analysis results")!;
  await act(async () => { tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 })); });
  await flush();
}

beforeEach(() => {
  calls = [];
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    calls.push(String(url));
    const a = String(url).endsWith("/upload") ? { status: 200, body: { document: { id: 5 } } } : answer(String(url));
    return new Response(JSON.stringify(a.body), { status: a.status });
  }));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

it("a failed analysis is shown as a failure, with a retry that asks again", async () => {
  answer = () => FAILED;
  await openResults();
  expect(byId("document-intelligence-results-error")!.textContent).toContain("The analysis didn't finish.");
  expect(text()).not.toContain("No significant risks detected");
  const before = calls.length;
  answer = (url) => ({ status: 200, body: url.endsWith("/risks") ? { risks: [{ issue: "No signature", severity: "high" }] } : url.endsWith("/key-terms") ? { terms: [] } : { summary: "A sale." } });
  await act(async () => { byId("document-intelligence-results-error-retry-button")!.click(); });
  await flush();
  expect(calls.length).toBe(before + 3);
  expect(text()).toContain("No signature");
});

it("a document nothing has read offers to run the analysis", async () => {
  answer = (url) => (url.endsWith("/process") ? { status: 200, body: { analysis: {} } } : UNREAD);
  await openResults();
  expect(byId("document-intelligence-not-read")!.textContent).toContain("hasn't been analyzed yet");
  expect(text()).not.toContain("No significant risks detected");
  await act(async () => { byId("document-intelligence-run-analysis")!.click(); });
  await flush();
  expect(calls).toContain("/api/document-intelligence/documents/5/process");
});

it("a key term says how important it is, not a made-up kind", async () => {
  const term = { term: "Purchase Price", value: "$5,000", importance: "high" };
  answer = (url) => ({ status: 200, body: url.endsWith("/key-terms") ? { terms: [term] } : url.endsWith("/risks") ? { risks: [] } : { summary: "A sale." } });
  await openResults();
  expect(text()).toContain("Purchase Price");
  expect(text()).toContain("high importance");
  expect(document.querySelector('[aria-label="Extracted key terms"]')!.textContent).not.toContain("clause");
});
