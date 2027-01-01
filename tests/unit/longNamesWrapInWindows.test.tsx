// @vitest-environment jsdom
/**
 * A window's title is often something a customer typed, or a file's own name.
 * One long word with no spaces pushed the title, the photo and the Remove
 * button off the side of a phone (audit of the rehab photos, 2027-01-01).
 *
 * jsdom has no layout, so this pins the class that wraps it, on what each
 * shared window really renders. The widths were measured in a browser.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AlertDialog, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Drawer, DrawerContent, DrawerDescription, DrawerTitle } from "@/components/ui/drawer";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const LONG = "IMG_20261231_kitchen_cabinets_before_demo_final_version_copy_2.jpeg";
const WRAPS = "[overflow-wrap:anywhere]";

const WINDOWS = {
  "dialog.tsx": <Dialog open><DialogContent><DialogTitle>{LONG}</DialogTitle><DialogDescription>{LONG}</DialogDescription></DialogContent></Dialog>,
  "alert-dialog.tsx": <AlertDialog open><AlertDialogContent><AlertDialogTitle>{LONG}</AlertDialogTitle><AlertDialogDescription>{LONG}</AlertDialogDescription></AlertDialogContent></AlertDialog>,
  "sheet.tsx": <Sheet open><SheetContent><SheetTitle>{LONG}</SheetTitle><SheetDescription>{LONG}</SheetDescription></SheetContent></Sheet>,
  "drawer.tsx": <Drawer open><DrawerContent><DrawerTitle>{LONG}</DrawerTitle><DrawerDescription>{LONG}</DrawerDescription></DrawerContent></Drawer>,
};

describe("a long name wraps inside a window", () => {
  let root: Root;
  beforeEach(() => {
    window.matchMedia ??= (() => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })) as never;
    root = createRoot(document.body.appendChild(document.createElement("div")));
  });
  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = "";
  });

  it.each(Object.entries(WINDOWS))("%s: its title and its description", (_file, ui) => {
    act(() => root.render(ui));
    const texts = [...document.querySelectorAll("h2, p")].filter((el) => el.textContent === LONG);
    expect(texts.map((el) => el.tagName)).toEqual(["H2", "P"]);
    for (const el of texts) expect([...el.classList]).toContain(WRAPS);
  });

  it("covers every shared window there is", () => {
    const dir = path.resolve(__dirname, "../../client/src/components/ui");
    const windows = fs.readdirSync(dir).filter((f) => /^import .* from "(@radix-ui\/react-(alert-)?dialog|vaul)"/m.test(fs.readFileSync(path.join(dir, f), "utf8")));
    expect(windows.filter((f) => f !== "command.tsx").sort()).toEqual(Object.keys(WINDOWS).sort());
  });
});
