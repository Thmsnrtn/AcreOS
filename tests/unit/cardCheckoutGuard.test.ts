/**
 * DEFECT-0265 — the card Checkout side of "one installment, one payment".
 *
 * `achAutopayMoneyPath.test.ts` proves autopay waits for an open checkout and
 * re-reads the note after its claim. This file proves the checkout side of
 * the same handshake: a session is named on the note FIRST and the in-flight
 * debits are read SECOND, so whichever rail writes second sees the other; a
 * session that loses is expired; and a session the slot used to name is
 * expired when a newer one replaces it, because autopay can no longer see it.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../server/db", () => ({ db: {} }));

import {
  checkoutSessionStateOn,
  nameCardCheckoutOnNote,
  type CheckoutSessionsClient,
} from "../../server/services/borrower/cardCheckoutGuard";

function stripeError(code: string, statusCode: number): Error {
  return Object.assign(new Error(code), { code, statusCode });
}

class FakeStripe implements CheckoutSessionsClient {
  /** sessionId → accountId → status, or an Error to throw. */
  sessions = new Map<string, Map<string, string | Error>>();
  retrieves: Array<{ id: string; account: string }> = [];
  expires: Array<{ id: string; account: string }> = [];
  expireFails = false;
  log: string[];

  constructor(log: string[]) {
    this.log = log;
  }

  set(id: string, account: string, status: string | Error) {
    if (!this.sessions.has(id)) this.sessions.set(id, new Map());
    this.sessions.get(id)!.set(account, status);
  }

  checkout = {
    sessions: {
      retrieve: async (id: string, _p: undefined, o: { stripeAccount: string }) => {
        this.retrieves.push({ id, account: o.stripeAccount });
        const s = this.sessions.get(id)?.get(o.stripeAccount);
        if (s instanceof Error) throw s;
        if (s === undefined) throw stripeError("resource_missing", 404);
        return { status: s };
      },
      expire: async (id: string, _p: undefined, o: { stripeAccount: string }) => {
        this.expires.push({ id, account: o.stripeAccount });
        this.log.push(`expire:${id}`);
        if (this.expireFails) throw stripeError("checkout_session_not_open", 400);
        return {};
      },
    },
  };
}

describe("Stripe's session status, read for autopay", () => {
  const stateFor = async (status: string | null) => {
    const stripe = new FakeStripe([]);
    stripe.sessions.set("cs_1", new Map([["acct_1", status as string]]));
    return checkoutSessionStateOn(stripe, "cs_1", ["acct_1"]);
  };

  it("maps the three documented statuses", async () => {
    expect(await stateFor("open")).toBe("open");
    expect(await stateFor("complete")).toBe("complete");
    expect(await stateFor("expired")).toBe("expired");
  });

  it("reads an unknown or missing status as OPEN — not knowing is not 'cannot pay'", async () => {
    expect(await stateFor("some_future_status")).toBe("open");
    expect(await stateFor(null)).toBe("open");
  });
});

describe("checkoutSessionStateOn — which account holds the session", () => {
  let stripe: FakeStripe;
  beforeEach(() => {
    stripe = new FakeStripe([]);
  });

  it("answers from the first account that has the session", async () => {
    stripe.set("cs_1", "acct_current", "open");
    expect(await checkoutSessionStateOn(stripe, "cs_1", ["acct_current", "acct_mandate"])).toBe("open");
    expect(stripe.retrieves).toEqual([{ id: "cs_1", account: "acct_current" }]);
  });

  it("falls through to the mandate's account when the lender has reconnected", async () => {
    stripe.set("cs_1", "acct_old", "complete");
    expect(await checkoutSessionStateOn(stripe, "cs_1", ["acct_new", "acct_old"])).toBe("complete");
  });

  it("is ABSENT only when every account says the session does not exist", async () => {
    expect(await checkoutSessionStateOn(stripe, "cs_gone", ["acct_a", "acct_b"])).toBe("absent");
    expect(stripe.retrieves.map((r) => r.account)).toEqual(["acct_a", "acct_b"]);
  });

  it("skips a missing current account and asks a repeated account once", async () => {
    stripe.set("cs_1", "acct_m", "expired");
    expect(await checkoutSessionStateOn(stripe, "cs_1", [null, "acct_m", "acct_m"])).toBe("expired");
    expect(stripe.retrieves).toHaveLength(1);
  });

  it("THROWS on any error other than 'no such session' — the caller must not read it as absent", async () => {
    stripe.set("cs_1", "acct_a", stripeError("rate_limit", 429));
    await expect(checkoutSessionStateOn(stripe, "cs_1", ["acct_a", "acct_b"])).rejects.toThrow("rate_limit");
  });

  it("with no account to ask, the answer is absent (nothing could hold it)", async () => {
    expect(await checkoutSessionStateOn(stripe, "cs_1", [null, undefined])).toBe("absent");
  });
});

describe("nameCardCheckoutOnNote — the checkout half of the handshake", () => {
  let log: string[];
  let stripe: FakeStripe;
  let inFlight: boolean;
  const deps = () => ({
    writeSlot: async (noteId: number, orgId: number, id: string) => {
      log.push(`writeSlot:${noteId}:${orgId}:${id}`);
    },
    achDebitInFlight: async (orgId: number, noteId: number) => {
      log.push(`readInFlight:${orgId}:${noteId}`);
      return inFlight;
    },
  });

  beforeEach(() => {
    log = [];
    stripe = new FakeStripe(log);
    inFlight = false;
  });

  it("names the session BEFORE reading the in-flight debits — the order is what closes the race", async () => {
    const note = { id: 42, organizationId: 7, pendingCheckoutSessionId: null };
    expect(await nameCardCheckoutOnNote(stripe, note, "cs_new", "acct_1", deps())).toBe("named");
    expect(log).toEqual(["writeSlot:42:7:cs_new", "readInFlight:7:42"]);
    expect(stripe.expires).toHaveLength(0);
  });

  it("a debit claimed meanwhile: the new session is expired and the route is told to refuse", async () => {
    inFlight = true;
    const note = { id: 42, organizationId: 7, pendingCheckoutSessionId: null };
    expect(await nameCardCheckoutOnNote(stripe, note, "cs_new", "acct_1", deps())).toBe("ach_debit_in_flight");
    expect(stripe.expires).toEqual([{ id: "cs_new", account: "acct_1" }]);
  });

  it("a session the slot named before is expired when a newer one replaces it", async () => {
    const note = { id: 42, organizationId: 7, pendingCheckoutSessionId: "cs_older" };
    expect(await nameCardCheckoutOnNote(stripe, note, "cs_new", "acct_1", deps())).toBe("named");
    expect(stripe.expires).toEqual([{ id: "cs_older", account: "acct_1" }]);
    expect(log).toEqual(["writeSlot:42:7:cs_new", "readInFlight:7:42", "expire:cs_older"]);
  });

  it("re-naming the same session does not expire it", async () => {
    const note = { id: 42, organizationId: 7, pendingCheckoutSessionId: "cs_same" };
    await nameCardCheckoutOnNote(stripe, note, "cs_same", "acct_1", deps());
    expect(stripe.expires).toHaveLength(0);
  });

  it("an expire Stripe refuses (already paid or expired) is logged, not thrown", async () => {
    stripe.expireFails = true;
    const note = { id: 42, organizationId: 7, pendingCheckoutSessionId: "cs_older" };
    await expect(nameCardCheckoutOnNote(stripe, note, "cs_new", "acct_1", deps())).resolves.toBe("named");
    inFlight = true;
    await expect(nameCardCheckoutOnNote(stripe, note, "cs_new", "acct_1", deps())).resolves.toBe("ach_debit_in_flight");
  });
});
