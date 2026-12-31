// @vitest-environment jsdom
/**
 * `/leads/1` and `/leads/2` are one route, so the page stayed mounted between
 * them and a note typed on the first lead was in the box, and saved, on the
 * second. The real ProtectedRoute from App.tsx, on a page with one text box.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Route, Router, Switch } from "wouter";
import { memoryLocation } from "wouter/memory-location";

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { id: "u-1" }, isLoading: false, authFailCount: 0 }) }));

import { ProtectedRoute } from "../../client/src/App";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let mounts = 0;
function Page() {
  const [note, setNote] = useState("");
  React.useEffect(() => { mounts++; }, []);
  return <input aria-label="Note" value={note} onChange={(e) => setNote(e.target.value)} />;
}

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  mounts = 0;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => { act(() => root.unmount()); container.remove(); });

const box = () => container.querySelector("input")!;
function open(path: string) {
  const loc = memoryLocation({ path });
  act(() => root.render(
    <Router hook={loc.hook}>
      <Switch>
        <Route path="/leads/:id">{() => <ProtectedRoute component={Page} />}</Route>
        <Route path="/leads">{() => <ProtectedRoute component={Page} />}</Route>
      </Switch>
    </Router>,
  ));
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(), "Call after 5");
    box().dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(box().value).toBe("Call after 5");
  return (to: string) => act(() => loc.navigate(to));
}

describe("a record page", () => {
  it("starts clean for the next record", () => {
    const go = open("/leads/1");
    go("/leads/2");
    expect(box().value).toBe("");
  });
  it("is kept as it is while its own address changes only in the query", () => {
    const go = open("/leads/1");
    go("/leads/1?tab=notes");
    expect(box().value).toBe("Call after 5");
    expect(mounts).toBe(1);
  });
});
