// @vitest-environment jsdom
/**
 * The Record-payment dialog tells the customer WHY, and never shows a negative
 * split.
 *
 * Found on staging 2026-12-04 (build 5317b6f0):
 *   P1  amount 0 → server 400 "amount must be greater than zero"; amount 999999
 *       → server 400 "This amount is more than the note's payoff…". The dialog
 *       showed NOTHING: the caller's message was "400: <sentence>", which the
 *       shared error copy collapses to "Something didn't work".
 *   P2  amount -50 → no request, no message (a native min="0" blocked the
 *       submit silently), and the preview read "Interest (est.) −$50.00 ·
 *       Total −$50.00".
 *
 * This renders the REAL dialog with the REAL `useRecordPayment` hook over a
 * mocked fetch, so a 400 travels the same path it does in the app.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RecordPaymentModal } from "../../client/src/components/record-payment-modal";
import { useRecordPayment } from "../../client/src/hooks/use-payments";

const NOTE = { id: 7, monthlyPayment: "250", interestRate: "9", currentBalance: "10000" };
let container: HTMLDivElement;
let root: Root;
let onClose: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;

function Harness() {
  const recordPayment = useRecordPayment();
  return React.createElement(RecordPaymentModal, { note: NOTE, recordPayment, onClose: onClose as unknown as () => void });
}

beforeEach(async () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  onClose = vi.fn();
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  // The extra-principal checkbox measures itself; jsdom has no ResizeObserver.
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  await act(async () => {
    root.render(React.createElement(QueryClientProvider, { client }, React.createElement(Harness)));
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

async function typeAmount(value: string) {
  const input = container.querySelector<HTMLInputElement>('[data-testid="input-payment-amount"]')!;
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit() {
  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-testid="button-submit-payment"]')!.click();
    await new Promise((r) => setTimeout(r, 0));
  });
}
const text = (id: string) => container.querySelector(`[data-testid="${id}"]`)?.textContent ?? null;
const serverRefusal = (status: number, message: string) =>
  new Response(JSON.stringify({ error: "BAD_REQUEST", message, statusCode: status }), { status, headers: { "Content-Type": "application/json" } });

describe("Record payment — a refusal is shown, the dialog stays open", () => {
  it("amount 0: a sentence, and no request is made for it", async () => {
    await typeAmount("0");
    await submit();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(text("text-payment-amount-problem")).toBe("Enter an amount greater than $0.");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a server 400 for an amount over the payoff shows the server's own sentence", async () => {
    const sentence = "This amount is more than the note's payoff. Record the payoff amount, and return or apply the excess outside this form.";
    fetchMock.mockResolvedValue(serverRefusal(400, sentence));
    await typeAmount("999999");
    await submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(text("text-payment-refused")).toBe(sentence);
    expect(onClose).not.toHaveBeenCalled();
    expect(container.querySelector('[data-testid="input-payment-amount"]')).not.toBeNull();
  });

  it("a server 400 'amount must be greater than zero' is shown verbatim, not as generic copy", async () => {
    fetchMock.mockResolvedValue(serverRefusal(400, "amount must be greater than zero"));
    await typeAmount("1");
    await submit();
    expect(text("text-payment-refused")).toBe("amount must be greater than zero");
    expect(text("text-payment-refused")).not.toMatch(/Something didn't work/);
  });

  it("editing the amount clears the previous refusal", async () => {
    fetchMock.mockResolvedValue(serverRefusal(400, "This note takes no payment here."));
    await typeAmount("5");
    await submit();
    expect(text("text-payment-refused")).not.toBeNull();
    await typeAmount("6");
    expect(text("text-payment-refused")).toBeNull();
  });
});

describe("Record payment — an amount that cannot be a payment", () => {
  it("-50: a sentence, no request, and the preview does not render a negative split", async () => {
    await typeAmount("-50");
    expect(text("text-payment-amount-problem")).toBe("Enter an amount greater than $0.");
    await submit();
    expect(fetchMock).not.toHaveBeenCalled();
    const dl = container.querySelector("dl")!.textContent!;
    expect(dl).not.toMatch(/-\s?\$|−\s?\$|\$-|\$−/);
    expect(dl).toMatch(/Principal \(est\.\)—/);
    expect(dl).toMatch(/Interest \(est\.\)—/);
    expect(dl).toMatch(/Total—/);
  });

  it("a real amount still previews a split and is recorded (the happy path is not broken)", async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 1 }), { status: 201, headers: { "Content-Type": "application/json" } }));
    await typeAmount("250");
    expect(container.querySelector("dl")!.textContent).toMatch(/Total\$250\.00/);
    await submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalled();
  });
});

describe("Record payment — the date received (DEFECT-0265 (3))", () => {
  const ok = () => new Response(JSON.stringify({ id: 1 }), { status: 201, headers: { "Content-Type": "application/json" } });
  const sentBody = () => JSON.parse(String((fetchMock.mock.calls[0][1] as RequestInit).body)) as Record<string, unknown>;
  const sentKey = (i: number) => new Headers((fetchMock.mock.calls[i][1] as RequestInit).headers).get("Idempotency-Key");
  async function setReceived(value: string) {
    const input = container.querySelector<HTMLInputElement>('[data-testid="input-payment-received-date"]')!;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  it("is a labelled date field, defaulting to today and capped at today", () => {
    const input = container.querySelector<HTMLInputElement>('[data-testid="input-payment-received-date"]')!;
    expect(input.type).toBe("date");
    const label = container.querySelector(`label[for="${input.id}"]`);
    expect(label?.textContent).toBe("Date received");
    const d = new Date();
    const today = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    expect(input.value).toBe(today);
    expect(input.max).toBe(today);
  });

  it("left at today, no date is sent — the server dates it the moment it is recorded", async () => {
    fetchMock.mockResolvedValue(ok());
    await typeAmount("250");
    await submit();
    expect(sentBody()).not.toHaveProperty("receivedDate");
  });

  it("an earlier day is sent as the date received", async () => {
    fetchMock.mockResolvedValue(ok());
    await typeAmount("250");
    await setReceived("2020-03-03");
    await submit();
    expect(sentBody()).toMatchObject({ noteId: 7, amount: "250", receivedDate: "2020-03-03" });
  });

  it("a different date is a different payment — its own idempotency key; the same date retried keeps it", async () => {
    fetchMock.mockResolvedValue(serverRefusal(400, "try again"));
    await typeAmount("250");
    await setReceived("2020-03-03");
    await submit();
    await submit();
    await setReceived("2020-03-04");
    await submit();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(sentKey(0)).toBeTruthy();
    expect(sentKey(1)).toBe(sentKey(0));
    expect(sentKey(2)).not.toBe(sentKey(0));
  });
});

describe("Record payment — extra principal", () => {
  const ok = () => new Response(JSON.stringify({ id: 1 }), { status: 201, headers: { "Content-Type": "application/json" } });
  const sentBody = (i: number) => JSON.parse(String((fetchMock.mock.calls[i][1] as RequestInit).body)) as Record<string, unknown>;
  const sentKey = (i: number) => new Headers((fetchMock.mock.calls[i][1] as RequestInit).headers).get("Idempotency-Key");
  const box = () => container.querySelector<HTMLButtonElement>('[data-testid="checkbox-extra-principal"]')!;
  const tick = () => act(async () => box().click());

  it("is a labelled checkbox, off unless ticked, and off it sends nothing new", async () => {
    expect(container.querySelector(`label[for="${box().id}"]`)?.textContent).toBe("Extra principal");
    expect(box().getAttribute("aria-checked")).toBe("false");
    fetchMock.mockResolvedValue(ok());
    await typeAmount("1000");
    await submit();
    expect(sentBody(0)).not.toHaveProperty("extraPrincipal");
  });

  it("ticked: the preview puts it all on principal, and it is a different payment from the same amount unticked", async () => {
    fetchMock.mockResolvedValue(serverRefusal(400, "try again"));
    await typeAmount("1000");
    expect(container.querySelector("dl")!.textContent).toMatch(/Interest \(est\.\)\$75\.00/);
    await submit();
    await tick();
    expect(container.querySelector("dl")!.textContent).toMatch(/Principal \(est\.\)\$1,000\.00/);
    expect(container.querySelector("dl")!.textContent).toMatch(/Interest \(est\.\)\$0\.00/);
    await submit();
    expect(sentBody(1)).toMatchObject({ noteId: 7, amount: "1000", extraPrincipal: true });
    expect(sentKey(1)).not.toBe(sentKey(0));
  });
});
