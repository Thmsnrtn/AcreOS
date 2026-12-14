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
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

// The population scan below strips every server file; declared, not inherited.
vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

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
  /** The note's slot as the database holds it; writeSlot swaps it, as `swapCardCheckoutSlot` does. */
  let slot: string | null;
  const deps = () => ({
    writeSlot: async (noteId: number, orgId: number, id: string) => {
      log.push(`writeSlot:${noteId}:${orgId}:${id}`);
      const replaced = slot;
      slot = id;
      return replaced;
    },
    achDebitInFlight: async (orgId: number, noteId: number) => {
      log.push(`readInFlight:${orgId}:${noteId}`);
      return inFlight;
    },
  });
  const note = { id: 42, organizationId: 7 };

  beforeEach(() => {
    log = [];
    stripe = new FakeStripe(log);
    inFlight = false;
    slot = null;
  });

  it("names the session BEFORE reading the in-flight debits — the order is what closes the race", async () => {
    expect(await nameCardCheckoutOnNote(stripe, note, "cs_new", "acct_1", deps())).toBe("named");
    expect(log).toEqual(["writeSlot:42:7:cs_new", "readInFlight:7:42"]);
    expect(stripe.expires).toHaveLength(0);
  });

  it("a debit claimed meanwhile: the new session is expired and the route is told to refuse", async () => {
    inFlight = true;
    expect(await nameCardCheckoutOnNote(stripe, note, "cs_new", "acct_1", deps())).toBe("ach_debit_in_flight");
    expect(stripe.expires).toEqual([{ id: "cs_new", account: "acct_1" }]);
  });

  it("a session the slot named before is expired when a newer one replaces it", async () => {
    slot = "cs_older";
    expect(await nameCardCheckoutOnNote(stripe, note, "cs_new", "acct_1", deps())).toBe("named");
    expect(stripe.expires).toEqual([{ id: "cs_older", account: "acct_1" }]);
    expect(log).toEqual(["writeSlot:42:7:cs_new", "readInFlight:7:42", "expire:cs_older"]);
  });

  it("the session it expires is the one the WRITE replaced, not the one the route read earlier", async () => {
    // The route read the note when the slot named cs_stale. A second "Pay"
    // click then replaced it with cs_raced before this write ran. Expiring
    // cs_stale (already replaced, and expired by that click) would leave
    // cs_raced payable with no note naming it.
    const routeRead = { ...note, pendingCheckoutSessionId: "cs_stale" };
    slot = "cs_raced";
    expect(await nameCardCheckoutOnNote(stripe, routeRead, "cs_new", "acct_1", deps())).toBe("named");
    expect(stripe.expires).toEqual([{ id: "cs_raced", account: "acct_1" }]);
  });

  it("two racing clicks: whichever writes second expires the first's session, so exactly one stays payable", async () => {
    slot = "cs_orig";
    await nameCardCheckoutOnNote(stripe, note, "cs_a", "acct_1", deps());
    await nameCardCheckoutOnNote(stripe, note, "cs_b", "acct_1", deps());
    expect(stripe.expires.map((e) => e.id)).toEqual(["cs_orig", "cs_a"]);
    expect(slot).toBe("cs_b");
  });

  it("re-naming the same session does not expire it", async () => {
    slot = "cs_same";
    await nameCardCheckoutOnNote(stripe, note, "cs_same", "acct_1", deps());
    expect(stripe.expires).toHaveLength(0);
  });

  it("an expire Stripe refuses (already paid or expired) is logged, not thrown", async () => {
    stripe.expireFails = true;
    slot = "cs_older";
    await expect(nameCardCheckoutOnNote(stripe, note, "cs_new", "acct_1", deps())).resolves.toBe("named");
    inFlight = true;
    await expect(nameCardCheckoutOnNote(stripe, note, "cs_new2", "acct_1", deps())).resolves.toBe("ach_debit_in_flight");
  });
});

describe("the checkout routes write the slot through the atomic swap", () => {
  it("routes-borrower's one naming helper hands writeSlot to swapCardCheckoutSlot, and nothing else in the server writes a session into the slot", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { stripComments } = await import("../helpers/stripComments");
    const route = stripComments(readFileSync("server/routes-borrower.ts", "utf8"));
    const helper = route.slice(route.indexOf("function nameCardCheckoutOnNote("));
    const body = helper.slice(0, helper.indexOf("\n}\n"));
    expect(body).toMatch(/writeSlot:\s*\([^)]*\)\s*=>\s*swapCardCheckoutSlot\(/);
    expect(body).not.toMatch(/updateNote\(/);

    // Population: every server file. A session id may enter the slot only
    // through swapCardCheckoutSlot's own write. Every other write must clear it.
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) walk(p);
        else if (p.endsWith(".ts")) files.push(p);
      }
    };
    walk("server");
    expect(files.length).toBeGreaterThan(500);
    // The swap lives in the note repository (with the other legacy `notes` writes).
    const GUARD = join("server", "storage", "noteRepo.ts");
    const offenders: string[] = [];
    const clearsIn = new Set<string>();
    let sanctioned = 0;
    for (const f of files) {
      const src = stripComments(readFileSync(f, "utf8"));
      // The swap's body, the one span allowed to write a session id.
      let swapStart = -1;
      let swapEnd = -1;
      if (f === GUARD) {
        swapStart = src.indexOf("export async function swapCardCheckoutSlot(");
        swapEnd = src.indexOf("\n}\n", swapStart);
      }
      // `pendingCheckoutSessionId: <value>` inside an object literal handed to
      // an update. Type annotations (`: string`) and select maps
      // (`: notes.pendingCheckoutSessionId`) are not writes.
      // Also `x.pendingCheckoutSessionId = <value>` assignments.
      for (const m of src.matchAll(/pendingCheckoutSessionId(\??:|\s*=(?!=))\s*([^,;\n}]+)/g)) {
        const value = m[2].trim();
        if (value === "null") { clearsIn.add(f); continue; }
        if (m[1] !== "=" && /^(string( \| null)?|null;|notes\.pendingCheckoutSessionId)$/.test(value)) continue;
        if (m.index! > swapStart && m.index! < swapEnd && value === "sessionId") { sanctioned++; continue; }
        offenders.push(`${f}: pendingCheckoutSessionId${m[1]} ${value}`);
      }
      // The column by its SQL name, in a raw statement.
      for (const m of src.matchAll(/pending_checkout_session_id\s*=(?!=)\s*([^,;\n)]+)/gi)) {
        const value = m[1].trim();
        if (/^null\b/i.test(value)) { clearsIn.add(f); continue; }
        offenders.push(`${f}: pending_checkout_session_id = ${value}`);
      }
    }
    expect(offenders).toEqual([]);
    // Vacuity guard: the swap's own write is still found, exactly once.
    expect(sanctioned).toBe(1);
    // Vacuity guard: the two clears this scan must recognise (autopay's
    // conditional clear of a dead session, and the posting's clear of the
    // session it posted) are still read as clears.
    expect([...clearsIn].sort()).toEqual(
      expect.arrayContaining(["server/services/achAutopay.ts", "server/services/borrower/portalPaymentPosting.ts"]),
    );
  });
});
