// @vitest-environment jsdom
/**
 * The signing page carries the name of the business that sent the document, in
 * the header and the browser tab, and never ours (founder decision 2026-12-28).
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { PRODUCT_NAME } from "../../shared/brand";

vi.mock("wouter", async (importOriginal) => ({ ...(await importOriginal<object>()), useParams: () => ({ docId: "7" }) }));
import SignDocumentPage from "../../client/src/pages/sign-document";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let host: HTMLElement;
let answer: () => Response;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const header = () => host.querySelector('nav[aria-label="Signing header"]')!;
const open = () => act(async () => {
  root.render(<SignDocumentPage />);
  await new Promise((r) => setTimeout(r, 0));
});

beforeEach(() => {
  window.history.replaceState(null, "", "/sign/7?s=a&t=b");
  vi.stubGlobal("fetch", vi.fn(async (url: string) => (String(url).startsWith("/api/public/sign/7") ? answer() : json({ esignConsentRequired: false }))));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("shows who sent the document", async () => {
  answer = () => json({
    document: { id: 7, name: "Purchase agreement", type: "purchase_agreement", content: "Price: $80,000.", contentHash: "h", status: "pending_signature" },
    organization: { name: "Smith Land LLC" },
    signer: { id: "a", name: "Sue", email: "sue@example.test", role: "seller", signedAt: null },
    signersTotal: 1, signersCompleted: 0,
  });
  await open();
  expect(host.querySelector('[data-testid="text-signing-sender"]')!.textContent).toBe("Smith Land LLC");
  expect(header().textContent).not.toContain(PRODUCT_NAME);
  expect(header().querySelector("img")).toBeNull();
  expect(document.title).toBe("Sign document · Smith Land LLC");
});

it("a link that does not open shows a plain heading, not our name", async () => {
  answer = () => json({ message: "This link has expired." }, 410);
  await open();
  expect(host.textContent).toContain("This link has expired.");
  expect(header().textContent).toContain("Document signing");
  expect(header().textContent).not.toContain(PRODUCT_NAME);
});
