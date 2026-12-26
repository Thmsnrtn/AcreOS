// @vitest-environment jsdom
/**
 * A refused invitation is shown, not swallowed.
 *
 * The accept POST's failure was caught and ignored and the person was sent on
 * to /today, where a new empty organization was created for them. They believed
 * they had joined; the team still showed them as pending.
 *
 * Renders the REAL AuthPage over a faked fetch, with Clerk's widgets stubbed.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => {
  vi.stubEnv("VITE_CLERK_PUBLISHABLE_KEY", "pk_test_fake");
  return {
    user: { id: "u1", email: "jo@gmail.test" } as { id: string; email: string } | null,
    logout: vi.fn(async (_opts?: { inviteToken?: string }) => undefined),
    clerkSignOut: vi.fn(async () => undefined),
    accept: { status: 200, body: {} as unknown } as { status: number; body: unknown } | "offline",
    accepts: [] as unknown[],
  };
});

vi.mock("@clerk/react", () => ({
  SignIn: (p: { fallbackRedirectUrl: string }) => React.createElement("div", { "data-testid": "sign-in", "data-after": p.fallbackRedirectUrl }),
  SignUp: (p: { fallbackRedirectUrl: string }) => React.createElement("div", { "data-testid": "sign-up", "data-after": p.fallbackRedirectUrl }),
  useClerk: () => ({ signOut: h.clerkSignOut }),
  useUser: () => ({ isLoaded: true, isSignedIn: Boolean(h.user) }),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ user: h.user, isLoading: false, authFailCount: 0, logout: h.logout }),
}));

import { queryClient } from "@/lib/queryClient";
import AuthPage from "@/pages/auth-page";

let container: HTMLDivElement;
let root: Root;
const tid = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
const refusal = (status: number, message: string) => ({ status, body: { error: "X", message, statusCode: status } });

async function open(at: string) {
  window.history.replaceState(null, "", at);
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(AuthPage)));
  });
  await tick();
}
const press = async (id: string) => {
  expect(tid(id), `${id} is not on the page`).not.toBeNull();
  await act(async () => { tid(id)!.click(); });
  await tick();
};

beforeEach(() => {
  h.user = { id: "u1", email: "jo@gmail.test" };
  h.accepts = [];
  h.logout.mockClear();
  h.clerkSignOut.mockClear();
  sessionStorage.clear();
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) !== "/api/organization/invitations/accept") return new Response("{}", { status: 200 });
    h.accepts.push(JSON.parse(String(init?.body)));
    if (h.accept === "offline") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(h.accept.body), { status: h.accept.status });
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

describe("arriving at /auth?invite=…", () => {
  it.each([
    [403, "Invitation email does not match the signed-in account"],
    [400, "Invitation has expired"],
    [400, "Invitation is revoked"],
    [404, "Invitation not found"],
  ])("a %i refusal stays on the page and shows the server's reason: %s", async (status, message) => {
    h.accept = refusal(status, message);
    await open("/auth?invite=tok");
    expect(window.location.pathname).toBe("/auth");
    expect(tid("invite-failed-reason")?.textContent).toBe(message);
    expect(tid("invite-failed")?.textContent).toContain("jo@gmail.test");
    expect(tid("button-invite-retry")).toBeNull(); // the same refusal would come back
  });

  it("'Use a different account' signs out and keeps the invitation", async () => {
    h.accept = refusal(403, "Invitation email does not match the signed-in account");
    await open("/auth?invite=tok");
    await press("button-invite-other-account");
    expect(h.logout).toHaveBeenCalledWith({ inviteToken: "tok" });
    expect(window.location.pathname).toBe("/auth");
  });

  it("'Continue anyway' goes on to the app", async () => {
    h.accept = refusal(400, "Invitation has expired");
    await open("/auth?invite=tok");
    await press("button-invite-continue");
    expect(window.location.pathname).toBe("/today");
  });

  it("a lost connection offers a retry, and the retry can join", async () => {
    h.accept = "offline";
    await open("/auth?invite=tok");
    expect(tid("invite-failed-reason")?.textContent).toContain("couldn't reach the server");
    h.accept = { status: 200, body: {} };
    await press("button-invite-retry");
    expect(h.accepts).toEqual([{ token: "tok" }, { token: "tok" }]);
    expect(window.location.pathname).toBe("/today");
  });

  it("an accepted invitation still goes straight to the app", async () => {
    h.accept = { status: 200, body: {} };
    await open("/auth?invite=tok");
    expect(window.location.pathname).toBe("/today");
    expect(tid("invite-failed")).toBeNull();
  });

  it("signing in or up comes back to the invitation; without one it goes to /today", async () => {
    h.user = null;
    await open("/auth?invite=t%2Bk&_loggedout=1");
    expect(tid("sign-in")?.dataset.after).toBe("/auth?invite=t%2Bk");
    act(() => root.unmount());
    root = createRoot(container);
    await open("/auth");
    expect(tid("sign-in")?.dataset.after).toBe("/today");
  });

  it("right after signing out, the old account is not used again; the newly signed-in one is, and stays signed in", async () => {
    h.accept = { status: 200, body: {} };
    sessionStorage.setItem("acreos:just-logged-out", String(Date.now()));
    await open("/auth?invite=tok&_loggedout=1"); // Clerk revived the old session
    expect(h.accepts).toEqual([]);
    expect(tid("sign-in")).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    h.clerkSignOut.mockClear();
    await open("/auth?invite=tok"); // where Clerk returns to after a sign-in
    expect(h.accepts).toEqual([{ token: "tok" }]);
    expect(h.clerkSignOut).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe("/today");
  });
});
