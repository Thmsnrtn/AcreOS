// @vitest-environment jsdom
/**
 * A ⌘K action does something on arrival. `/deals?action=close-won` and
 * `/tasks?action=new` opened a page that never read the parameter.
 *
 * Every parameter a palette link carries is listed below with the page that
 * answers it; a new one fails until it is wired and listed.
 */
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { navigate } from "wouter/use-browser-location";
import { PALETTE_VERBS } from "@/data/cmdk-verbs-data";
import { useCreateDialog } from "@/hooks/use-create-dialog";
import TasksPage from "@/pages/tasks";
import LeadsPage from "@/pages/leads";
import { stripComments } from "../helpers/stripComments";

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u1", email: "" }, isLoading: false, isAuthenticated: true, isFounder: false }) }));
vi.mock("@/components/page-shell", () => ({ PageShell: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 10)); });
const dialog = () => document.querySelector('[role="dialog"]');
const render = (ui: React.ReactElement) => act(async () => {
  root.render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{ui}</QueryClientProvider>);
});

beforeEach(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as unknown as typeof window.matchMedia;
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal("fetch", vi.fn(async () => new Response("[]", { status: 200 })));
  root = createRoot(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

describe("palette links", () => {
  /** page → the file whose create dialog answers `?action=new`. */
  const OPENS_CREATE: Record<string, string> = {
    "/leads": "client/src/pages/leads.tsx",
    "/properties": "client/src/pages/properties.tsx",
    "/deals": "client/src/pages/deals.tsx",
    "/tasks": "client/src/pages/tasks.tsx",
  };
  const withParams = PALETTE_VERBS.filter((v) => v.path.includes("?"));

  it("the registry was read", () => {
    expect(PALETTE_VERBS.length).toBeGreaterThan(10);
    expect(withParams.length).toBeGreaterThan(3);
  });

  it.each(withParams.map((v) => [v.id, v.path]))("%s: %s is answered by its page", (_id, path) => {
    const [page, query] = path.split("?");
    if (page === "/settings") {
      expect([...new URLSearchParams(query).keys()]).toEqual(["tab"]);
      return;
    }
    expect(query, "a parameter no page is known to read").toBe("action=new");
    expect(OPENS_CREATE[page], page).toBeDefined();
    expect(stripComments(readFileSync(OPENS_CREATE[page], "utf8"))).toMatch(/\[isCreateOpen, setIsCreateOpen\] = useCreateDialog\(/);
  });

  it("no entry claims an action that needs a chosen record", () => {
    const ids = PALETTE_VERBS.map((v) => v.id);
    expect(ids).not.toContain("verb:deal-close-won");
    expect(ids).toContain("verb:new-task");
  });
});

describe("/tasks?action=new", () => {
  it("opens the create dialog on arrival, and again when already on the page", async () => {
    navigate("/tasks?action=new");
    await render(<TasksPage />);
    await flush();
    expect(dialog()?.textContent).toContain("Create task");
    expect(window.location.search).toBe("?action=new"); // kept while open: a page mounted twice must still find it

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await flush();
    expect(dialog()).toBeNull();
    expect(window.location.pathname + window.location.search).toBe("/tasks");

    await act(async () => navigate("/tasks?action=new"));
    await flush();
    expect(dialog()?.textContent).toContain("Create task");
  });

  it("plain /tasks opens no dialog", async () => {
    navigate("/tasks");
    await render(<TasksPage />);
    await flush();
    expect(dialog()).toBeNull();
  });
});

describe("/leads?action=new on a phone", () => {
  const width = window.innerWidth;
  beforeEach(() => { Object.defineProperty(window, "innerWidth", { value: 390, configurable: true, writable: true }); });
  afterEach(() => { Object.defineProperty(window, "innerWidth", { value: width, configurable: true, writable: true }); });

  const form = () => document.querySelector('[data-testid="lead-form"]');
  const escape = async () => {
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await flush();
  };

  it("opens the form over the phone's own list, and closing it clears the link", async () => {
    navigate("/leads?action=new");
    await render(<LeadsPage />);
    await flush();
    expect(document.querySelector('[data-testid="mobile-lead-list"]')).not.toBeNull();
    expect(form()).not.toBeNull();
    await escape();
    expect(form()).toBeNull();
    expect(window.location.pathname + window.location.search).toBe("/leads");
  });

  it("asks before discarding, whichever box was typed in", async () => {
    navigate("/leads?action=new");
    await render(<LeadsPage />);
    await flush();
    const phone = document.querySelector<HTMLInputElement>('[data-testid="lead-form"] input[name="phone"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(phone, "5125550100");
      phone.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await escape();
    expect(form()).not.toBeNull();
    expect(document.body.textContent).toContain("Discard unsaved changes?");
  });

  it("plain /leads opens no form", async () => {
    navigate("/leads");
    await render(<LeadsPage />);
    await flush();
    expect(document.querySelector('[data-testid="mobile-lead-list"]')).not.toBeNull();
    expect(form()).toBeNull();
  });
});

it("closing keeps the page's other parameters", async () => {
  let close = () => {};
  function Probe() {
    const [open, setOpen] = useCreateDialog();
    close = () => setOpen(false);
    return <p>{open ? "open" : "closed"}</p>;
  }
  navigate("/deals?type=acquisition&action=new");
  await render(<Probe />);
  expect(document.body.textContent).toBe("open");
  await act(async () => close());
  expect(document.body.textContent).toBe("closed");
  expect(window.location.search).toBe("?type=acquisition");
});
