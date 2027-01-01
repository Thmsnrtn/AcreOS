// @vitest-environment jsdom
/**
 * Both Pax composers — the side rail and the Pax page — send what was
 * attached, and when no answer comes they show the server's reason and give
 * the question back. The rail used to print "How can I help?" over a stopped
 * turn; the page showed nothing at all.
 *
 * The real components are rendered; `fetch` is the only thing stubbed.
 */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const T = vi.hoisted(() => ({ toasts: [] as Array<{ title?: string; description?: string }> }));
vi.mock("../../client/src/hooks/use-toast", () => {
  const toast = (t: { title?: string; description?: string }) => T.toasts.push(t);
  return { toast, useToast: () => ({ toast, toasts: [], dismiss: () => undefined }) };
});
vi.mock("../../client/src/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1" }, isFounder: false, isLoading: false }) }));
vi.mock("../../client/src/contexts/pax-rail-context", () => ({
  usePaxRail: () => ({
    isOpen: true, setOpen: () => undefined, toggle: () => undefined,
    pendingContext: null, clearPendingContext: () => undefined,
    activeConversationId: null, setActiveConversationId: () => undefined,
  }),
}));

import { queryClient } from "../../client/src/lib/queryClient";
import { TooltipProvider } from "../../client/src/components/ui/tooltip";
import { PaxCopilotRail } from "../../client/src/components/pax-copilot-rail";
import { PaxKnowledgePanel } from "../../client/src/components/pax-knowledge-panel";
import { PaxProjectPanel } from "../../client/src/components/pax-project-panel";
import CommandCenterPage from "../../client/src/pages/command-center";

const PAUSED = "Pax is briefly paused platform-wide for the day. Please try again tomorrow.";
type Sent = { url: string; body: { message?: string; files?: Array<{ name: string; content: string; mimeType: string }> } };
let sent: Sent[];
let answer: () => Response;
let voiceAvailable: boolean;

/** A turn's stream, cut into the given pieces: a chunk may end mid-line. */
function stream(...pieces: string[]): Response {
  const enc = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(c) {
        for (const p of pieces) c.enqueue(enc.encode(p));
        c.close();
      },
    }),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}
const ev = (e: Record<string, unknown>) => `data: ${JSON.stringify(e)}\n\n`;
const refusal = (status: number, body: Record<string, unknown>) =>
  new Response(JSON.stringify({ statusCode: status, ...body }), { status, headers: { "Content-Type": "application/json" } });

function respond(url: string, method: string): Response {
  if (url.includes("/api/ai/chat/stream")) return answer();
  if (url.includes("/api/ai/voice-input")) return Response.json({ available: voiceAvailable });
  if (url.includes("/api/assistant/classify-intent")) return refusal(500, { error: "INTERNAL", message: "classifier down" });
  if (url.includes("/api/assistant/suggestions")) return Response.json({ suggestions: [], tier: "pro" });
  if (url.endsWith("/api/ai/conversations") && method === "POST") return Response.json({ id: 41, title: "New" });
  if (/\/api\/ai\/conversations\/\d+/.test(url)) return Response.json({ conversation: { id: 41 }, messages: [] });
  if (url.endsWith("/api/ai/projects")) return Response.json([{ id: 3, name: "Lots", description: null, fileCount: 0, isActive: true, createdAt: "2026-12-01" }]);
  return Response.json([]);
}

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  window.matchMedia = ((q: string) => ({
    matches: false, media: q, addEventListener: () => undefined, removeEventListener: () => undefined,
    addListener: () => undefined, removeListener: () => undefined, onchange: null, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  Element.prototype.scrollIntoView = () => undefined;
  URL.createObjectURL = () => "blob:x";
  URL.revokeObjectURL = () => undefined;
  class Quiet { observe() {} unobserve() {} disconnect() {} close() {} addEventListener() {} removeEventListener() {} }
  vi.stubGlobal("ResizeObserver", Quiet);
  vi.stubGlobal("IntersectionObserver", Quiet);
  vi.stubGlobal("EventSource", Quiet);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

beforeEach(() => {
  sent = [];
  T.toasts.length = 0;
  voiceAvailable = false;
  answer = () => stream(ev({ type: "content", content: "Hello" }), ev({ type: "done" }));
  queryClient.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (init?.method === "POST" && typeof init.body === "string") sent.push({ url, body: JSON.parse(init.body) });
    return respond(url, init?.method ?? "GET");
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const settle = async () => {
  for (let i = 0; i < 12; i++) await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
};
async function render(el: React.ReactElement) {
  act(() => root.render(<QueryClientProvider client={queryClient}><TooltipProvider>{el}</TooltipProvider></QueryClientProvider>));
  await settle();
}
const q = <E extends HTMLElement>(selector: string): E => {
  const el = document.querySelector<E>(selector);
  if (!el) throw new Error(`not rendered: ${selector}`);
  return el;
};
async function type(selector: string, value: string) {
  const el = q<HTMLTextAreaElement>(selector);
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function pick(selector: string, files: File[]) {
  const el = q<HTMLInputElement>(selector);
  Object.defineProperty(el, "files", { value: files, configurable: true });
  await act(async () => { el.dispatchEvent(new Event("change", { bubbles: true })); });
}
const turns = () => sent.filter((s) => s.url.includes("/api/ai/chat/stream")).map((s) => s.body);

const SURFACES = [
  {
    name: "the side rail", element: <PaxCopilotRail />,
    box: 'textarea[aria-label="Message to Pax"]', send: '[data-testid="pax-rail-send"]', file: '[data-testid="pax-rail-file-input"]',
  },
  {
    name: "the Pax page", element: <CommandCenterPage />,
    box: '[data-testid="input-message"]', send: '[data-testid="button-send-message"]', file: '[data-testid="input-file-upload"]',
  },
];

describe.each(SURFACES)("$name", ({ element, box, send, file }) => {
  const ask = async (text: string) => {
    await render(element);
    if (text) await type(box, text);
    await act(async () => q(send).click());
    await settle();
  };
  const boxValue = () => q<HTMLTextAreaElement>(box).value;

  it.each([
    ["a stream error", () => stream(ev({ type: "error", error: PAUSED })), PAUSED],
    ["an error in the other field, split across chunks", () => stream('data: {"type":"err', 'or","content":"AI request failed. Please try again."}\n\n'), "AI request failed. Please try again."],
    ["a refusal before the answer", () => refusal(429, { error: "LIMIT_EXCEEDED", message: PAUSED, details: { message: PAUSED } }), PAUSED],
    ["a stream that just stops", () => stream(ev({ type: "thinking_start" })), "Pax stopped before finishing this answer."],
    ["an answer cut off half way", () => stream(ev({ type: "content", content: "The first" })), "Pax stopped before finishing this answer."],
    ["a finished turn with no words", () => stream(ev({ type: "done" })), "Pax finished without an answer."],
    ["a dropped connection", () => { throw new TypeError("Failed to fetch"); }, "The connection dropped"],
  ])("%s: the reason is shown and the question comes back", async (_n, how, says) => {
    answer = how;
    await ask("How many acres is lot 9?");
    expect(turns()).toHaveLength(1);
    expect(document.body.textContent).toContain(says);
    expect(document.body.textContent).not.toContain("How can I help?");
    expect(boxValue()).toBe("How many acres is lot 9?");
  });

  it("a refusal that names its next step shows it as a link", async () => {
    answer = () => refusal(402, {
      error: "PAX_CREDITS_REQUIRED", message: "This message needs credits.",
      details: { nextStep: { label: "Add credits", href: "/settings#billing" } },
    });
    await ask("hi");
    expect(document.body.textContent).toContain("This message needs credits.");
    expect(q<HTMLAnchorElement>('a[href="/settings#billing"]').textContent).toBe("Add credits");
  });

  it("an answered turn leaves the box empty and shows no failure", async () => {
    await ask("hi");
    expect(boxValue()).toBe("");
    expect(document.body.textContent).not.toMatch(/Pax (stopped|finished without)/);
  });

  it("a picture and a CSV go out with their type, with no typed words needed, and come back on failure", async () => {
    answer = () => stream(ev({ type: "error", error: PAUSED }));
    await render(element);
    await pick(file, [new File(["x"], "plat.png", { type: "image/png" }), new File(["a,b"], "leads.csv", { type: "" })]);
    await act(async () => q(send).click());
    await settle();
    const [body] = turns();
    expect(body.message).toBe("Please look at the attached files.");
    expect(body.files).toEqual([
      { name: "plat.png", mimeType: "image/png", content: expect.stringMatching(/^data:image\/png;base64,/) },
      { name: "leads.csv", mimeType: "", content: expect.stringMatching(/;base64,/) },
    ]);
    expect(boxValue()).toBe("");
    expect(document.body.textContent).toContain("leads.csv");
    await act(async () => q(send).click());
    await settle();
    expect(turns()[1].files).toHaveLength(2);
  });

  it("a file Pax cannot read is refused in words when it is picked", async () => {
    await render(element);
    await pick(file, [new File(["x"], "book.xlsx"), new File(["ok"], "notes.txt", { type: "text/plain" })]);
    expect(T.toasts).toEqual([
      expect.objectContaining({ title: "Not attached", description: "Pax can't read book.xlsx. Save it as a CSV and attach that." }),
    ]);
    expect(document.body.textContent).toContain("notes.txt");
    expect(document.body.textContent).not.toContain("book.xlsx");
  });
});

describe("a picture attached in the side rail", () => {
  const rail = SURFACES[0];
  const png = (name: string) => new File([name], name, { type: "image/png" });
  let opened: string[];
  let drawn: string[];
  let links: number;
  beforeEach(() => {
    opened = []; drawn = []; links = 0;
    URL.createObjectURL = () => { links++; return "blob:x"; };
    HTMLCanvasElement.prototype.getContext = (() => ({
      clearRect: () => undefined,
      drawImage: (p: { name: string }, ...at: number[]) => drawn.push(`${p.name} ${at.join(",")}`),
    })) as unknown as HTMLCanvasElement["getContext"];
    vi.stubGlobal("createImageBitmap", async (f: File) => {
      opened.push(f.name);
      if (f.name === "broken.png") throw new Error("not a picture");
      return { name: f.name, width: 400, height: 200, close: () => undefined };
    });
  });

  it("is drawn once, square, and typing does not open it again", async () => {
    await render(rail.element);
    await pick(rail.file, [png("plat.png")]);
    await settle();
    expect(drawn).toEqual(["plat.png 100,0,200,200,0,0,48,48"]);
    await type(rail.box, "What is this?");
    await type(rail.box, "What is this lot?");
    await settle();
    expect(opened).toEqual(["plat.png"]);
    expect(links).toBe(0);
  });

  it("one the browser cannot open shows a paperclip and keeps its name", async () => {
    await render(rail.element);
    await pick(rail.file, [png("broken.png")]);
    await settle();
    expect(document.querySelector("canvas")).toBeNull();
    expect(document.body.textContent).toContain("broken.png");
  });

  it("removing one of two leaves the other's picture", async () => {
    await render(rail.element);
    await pick(rail.file, [png("one.png"), png("two.png")]);
    await settle();
    await act(async () => q('[aria-label="Remove one.png"]').click());
    await settle();
    expect(document.querySelectorAll("canvas")).toHaveLength(1);
    expect(drawn.at(-1)).toContain("two.png");
  });
});

describe("controls that are only there when they work", () => {
  it("the microphone shows when the server can transcribe, and not otherwise", async () => {
    await render(<PaxCopilotRail />);
    expect(document.querySelector('[aria-label="Voice input"]')).toBeNull();
    queryClient.clear();
    voiceAvailable = true;
    act(() => root.unmount());
    root = createRoot(container);
    await render(<PaxCopilotRail />);
    expect(document.querySelector('[aria-label="Voice input"]')).not.toBeNull();
  });

  it("the Pax page has no image-mode button", async () => {
    await render(<CommandCenterPage />);
    q('[data-testid="button-attach-file"]');
    expect(document.querySelector('[data-testid="button-image-mode"]')).toBeNull();
    expect(document.querySelector('[aria-label*="image mode" i]')).toBeNull();
  });
});

describe("knowledge and project uploads say why a file was not added", () => {
  const files = [new File(["x"], "plat.png", { type: "image/png" }), new File(["ok"], "criteria.txt", { type: "" })];

  it("knowledge", async () => {
    await render(<PaxKnowledgePanel open onClose={() => undefined} />);
    await pick('input[aria-label="Knowledge base files"]', files);
    await settle();
    expect(T.toasts[0]).toMatchObject({ title: "Not added", description: expect.stringContaining("can't keep a picture here (plat.png)") });
    expect(sent.filter((s) => s.url.endsWith("/api/ai/knowledge"))).toHaveLength(1);
  });

  it("projects", async () => {
    await render(<PaxProjectPanel open onClose={() => undefined} activeProjectId={3} onSelectProject={() => undefined} />);
    await pick('input[aria-label="Project files"]', files);
    await settle();
    expect(T.toasts[0]).toMatchObject({ title: "Not added", description: expect.stringContaining("can't keep a picture here (plat.png)") });
    expect(sent.filter((s) => s.url.endsWith("/api/ai/projects/3/files"))).toHaveLength(1);
  });
});

describe("the rail's live notes follow the company on screen", () => {
  it("another company gets its own stream, and the last one's notes are gone", async () => {
    const streams: Array<{ open: boolean; onmessage?: (e: { data: string }) => void }> = [];
    vi.stubGlobal("EventSource", class { open = true; constructor() { streams.push(this); } close() { this.open = false; } });
    const say = (i: number, title: string) => act(async () => streams[i].onmessage!({ data: JSON.stringify({ id: i + 1, type: "x", severity: "high", title, description: "d", createdAt: "2026-12-01" }) }));
    const company = (id: number) => act(async () => { queryClient.setQueryData(["/api/organization"], { id }); await new Promise((r) => setTimeout(r, 20)); });
    await company(1);
    await render(<PaxCopilotRail />);
    await company(1);
    expect(streams.filter((x) => x.open)).toHaveLength(1);
    const first = streams.findIndex((x) => x.open);
    await say(first, "Alder note");
    expect(document.body.textContent).toContain("Alder note");
    await company(2);
    expect(streams[first].open).toBe(false);
    expect(streams.filter((x) => x.open)).toHaveLength(1);
    expect(document.body.textContent).not.toContain("Alder note");
    await say(streams.findIndex((x) => x.open), "Birch note");
    expect(document.body.textContent).toContain("Birch note");
  });
});
