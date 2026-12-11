/**
 * Tracerfy DNC/litigator scrub adapter (server/services/compliance/tracerfyDncProvider.ts)
 * and its behavior at the gate (server/services/compliance/dncScrub.ts).
 *
 * The load-bearing property under test: this adapter NEVER reports "clean" for
 * a number it did not actually get a verdict on. Missing key, a non-200
 * (401/402/429/5xx), a malformed body, a missing verdict field, a vendor
 * error body, a timeout — all of them must surface as `error`
 * (= UNAVAILABLE / not checked), and an unavailable verdict must not open
 * the gate for lead-matched marketing traffic.
 *
 * The response fixtures below are the REAL shapes captured from Tracerfy's
 * free mock sandbox (https://mock.tracerfy.com) on 2026-12-09:
 *   4805551234 → national + state (PA) DNC, not clean
 *   8451462704 → litigator, not clean
 *   2125559876 → all flags false, is_clean true
 * No network in this suite: `fetch` is stubbed. No DB: pure mapping + pure
 * gate policy only. (The live-mock probe through the real adapter is a
 * separate staging proof — see the build record, not this suite.)
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildTracerfyLookupUrl,
  mapTracerfyLookupResponse,
  tracerfyBaseUrl,
  tracerfyDncProvider,
  TRACERFY_API_BASE_URL_ENV,
  TRACERFY_API_KEY_ENV,
  TRACERFY_DEFAULT_BASE_URL,
  TRACERFY_LOOKUP_PATH,
} from "../../server/services/compliance/tracerfyDncProvider";
import {
  evaluateDncGate,
  getConfiguredDncProvider,
  type DncScrubOutcome,
} from "../../server/services/compliance/dncScrub";

const API_KEY = TRACERFY_API_KEY_ENV;
const BASE_URL = TRACERFY_API_BASE_URL_ENV;

/** A mock-captured v2 lookup body, with the verdict fields overridden. */
function lookupBody(overrides: Record<string, unknown> = {}) {
  return {
    phone: "4805551234",
    hit: true,
    national_dnc: false,
    state_dnc: false,
    state_dnc_list: [] as string[],
    litigator: false,
    is_clean: true,
    credits_deducted: 5,
    meta: {
      request_id: "req_00000000000000000000000000000000",
      timestamp: "2026-12-10T02:36:05Z",
      api_version: "2026-03-21",
    },
    ...overrides,
  };
}

/** The exact body the mock returned for 4805551234 on 2026-12-09. */
const MOCK_DNC_BODY = lookupBody({
  national_dnc: true,
  state_dnc: true,
  state_dnc_list: ["PA"],
  is_clean: false,
});

/** The exact verdict fields the mock returned for 8451462704 on 2026-12-09. */
const MOCK_LITIGATOR_BODY = lookupBody({ phone: "8451462704", litigator: true, is_clean: false });

/** The exact verdict fields the mock returned for 2125559876 on 2026-12-09. */
const MOCK_CLEAN_BODY = lookupBody({ phone: "2125559876" });

function stubFetchJson(body: unknown, ok = true, status = 200) {
  const fn = vi.fn(async () => ({
    ok,
    status,
    json: async () => body,
  })) as unknown as typeof fetch;
  vi.stubGlobal("fetch", fn);
  return fn as unknown as ReturnType<typeof vi.fn>;
}

function withKey() {
  process.env[API_KEY] = "test-api-key";
}

/** Run the adapter's verdict through the real gate as MARKETING traffic. */
function gateAsMarketing(outcome: Omit<DncScrubOutcome, "provider" | "fromCache">) {
  return evaluateDncGate(
    { ...outcome, provider: "tracerfy" },
    // hasConsent:true is the hostile case — the send has cleared every other
    // TCPA gate, so only the scrub stands between it and the carrier.
    { leadMatched: true, hasConsent: true },
  );
}

beforeEach(() => {
  delete process.env[API_KEY];
  delete process.env[BASE_URL];
  delete process.env.DNC_SCRUB_PROVIDER;
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete process.env[API_KEY];
  delete process.env[BASE_URL];
  delete process.env.DNC_SCRUB_PROVIDER;
});

describe("tracerfy request construction", () => {
  it("defaults to the production host and the v2 lookup path", () => {
    expect(tracerfyBaseUrl()).toBe(TRACERFY_DEFAULT_BASE_URL);
    expect(buildTracerfyLookupUrl()).toBe(`${TRACERFY_DEFAULT_BASE_URL}${TRACERFY_LOOKUP_PATH}`);
  });

  it("honours the base-URL override (the staging mock sandbox) and strips trailing slashes", () => {
    process.env[BASE_URL] = "https://mock.tracerfy.com/";
    expect(buildTracerfyLookupUrl()).toBe(`https://mock.tracerfy.com${TRACERFY_LOOKUP_PATH}`);
  });

  it("POSTs the single-number JSON body with Bearer auth", async () => {
    withKey();
    const fetchMock = stubFetchJson(MOCK_CLEAN_BODY);

    await tracerfyDncProvider.scrub("2125559876");

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${TRACERFY_DEFAULT_BASE_URL}${TRACERFY_LOOKUP_PATH}`);
    expect(init.method).toBe("POST");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer test-api-key");
    expect(JSON.parse(init.body as string)).toEqual({ phone: "2125559876" });
  });

  it("is unconfigured until the API key is present", () => {
    expect(tracerfyDncProvider.isConfigured()).toBe(false);
    withKey();
    expect(tracerfyDncProvider.isConfigured()).toBe(true);
  });
});

describe("(a) a listed number is BLOCKED", () => {
  it("maps the mock's litigator verdict to litigator and blocks even with express consent", async () => {
    withKey();
    stubFetchJson(MOCK_LITIGATOR_BODY);

    const verdict = await tracerfyDncProvider.scrub("8451462704");
    expect(verdict.status).toBe("litigator");
    expect(verdict.listSource).toBe("tracerfy-litigator");

    const gate = gateAsMarketing(verdict);
    expect(gate.allowed).toBe(false);
    expect(gate.scrubbed).toBe(true);
    expect(gate.reason).toMatch(/litigator/i);
  });

  it("maps the mock's national+state DNC verdict to dnc_listed with the raw lists preserved", async () => {
    withKey();
    stubFetchJson(MOCK_DNC_BODY);

    const verdict = await tracerfyDncProvider.scrub("4805551234");
    expect(verdict.status).toBe("dnc_listed");
    // The raw vendor flags survive into the audit trail.
    expect(verdict.listSource).toBe("tracerfy-dnc:FED,PA");

    const gate = evaluateDncGate(
      { ...verdict, provider: "tracerfy" },
      { leadMatched: true, hasConsent: false },
    );
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toMatch(/DNC-listed/i);
  });

  it("lets express consent override a DNC listing (but never a litigator)", async () => {
    withKey();
    stubFetchJson(MOCK_DNC_BODY);
    const verdict = await tracerfyDncProvider.scrub("4805551234");
    expect(gateAsMarketing(verdict)).toEqual({ allowed: true, scrubbed: true });
  });

  it("maps a state-only listing using the state codes, and a bare STATE when no codes are given", () => {
    expect(
      mapTracerfyLookupResponse(lookupBody({ state_dnc: true, state_dnc_list: ["TX"], is_clean: false })),
    ).toMatchObject({ status: "dnc_listed", listSource: "tracerfy-dnc:TX" });
    expect(
      mapTracerfyLookupResponse(lookupBody({ state_dnc: true, state_dnc_list: [], is_clean: false })),
    ).toMatchObject({ status: "dnc_listed", listSource: "tracerfy-dnc:STATE" });
  });

  it("trusts the list flags over a contradictory is_clean=true", () => {
    expect(
      mapTracerfyLookupResponse(lookupBody({ national_dnc: true, is_clean: true })).status,
    ).toBe("dnc_listed");
    expect(mapTracerfyLookupResponse(lookupBody({ litigator: true, is_clean: true })).status).toBe(
      "litigator",
    );
  });
});

describe("(b) a clean number PASSES", () => {
  it("maps the mock's clean verdict to clean and opens the gate", async () => {
    withKey();
    const fetchMock = stubFetchJson(MOCK_CLEAN_BODY);

    const verdict = await tracerfyDncProvider.scrub("2125559876");
    expect(verdict.status).toBe("clean");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect(gateAsMarketing(verdict)).toEqual({ allowed: true, scrubbed: true });
  });
});

describe("(c) a MISSING KEY yields unavailable and does NOT pass the gate", () => {
  it("returns error (not clean) and never calls the API", async () => {
    const fetchMock = stubFetchJson(MOCK_CLEAN_BODY);

    const verdict = await tracerfyDncProvider.scrub("2125559876");
    expect(verdict.status).toBe("error");
    expect(verdict.status).not.toBe("clean");
    expect(verdict.reason).toMatch(/not configured|NOT checked/i);
    expect(fetchMock).not.toHaveBeenCalled();

    const gate = gateAsMarketing(verdict);
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toMatch(/fail closed/i);
  });

  it("does NOT let the seam fall back to inert allow-all when tracerfy is selected without a key", async () => {
    process.env.DNC_SCRUB_PROVIDER = "tracerfy";
    // The dangerous regression this guards: getConfiguredDncProvider() returning
    // null here would make scrubPhone() return null → gate allows everything
    // while an operator believes numbers are being scrubbed.
    const provider = getConfiguredDncProvider();
    expect(provider).not.toBeNull();
    expect(provider!.name).toBe("tracerfy");

    const verdict = await provider!.scrub("2125559876");
    expect(verdict.status).toBe("error");
    expect(gateAsMarketing({ ...verdict }).allowed).toBe(false);
  });

  it("still resolves the real adapter once the key is present", () => {
    process.env.DNC_SCRUB_PROVIDER = "tracerfy";
    withKey();
    expect(getConfiguredDncProvider()).toBe(tracerfyDncProvider);
  });
});

describe("(d) an API ERROR yields unavailable and does NOT pass the gate", () => {
  const cases: Array<[string, () => void]> = [
    ["401 bad token", () => stubFetchJson({ detail: "Invalid token." }, false, 401)],
    ["402 insufficient credits (live host)", () => stubFetchJson({}, false, 402)],
    ["429 rate limit", () => stubFetchJson({}, false, 429)],
    ["non-200 response", () => stubFetchJson({}, false, 500)],
    [
      "network failure / timeout",
      () =>
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => {
            throw new Error("The operation was aborted due to timeout");
          }),
        ),
    ],
    [
      "body that is not JSON",
      () =>
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => ({
            ok: true,
            status: 200,
            json: async () => {
              throw new SyntaxError("Unexpected token < in JSON");
            },
          })),
        ),
    ],
    // The mock's real validation/auth error shapes (captured 2026-12-09).
    ["vendor error body", () => stubFetchJson({ error: "Missing 'phone' field." })],
    ["vendor detail body", () => stubFetchJson({ detail: "Authentication credentials were not provided." })],
    ["missing verdict fields", () => stubFetchJson({ phone: "2125559876", hit: true })],
    ["a verdict field of the wrong type", () => stubFetchJson(lookupBody({ litigator: "false" }))],
    ["is_clean=false with no flag set (contradiction)", () => stubFetchJson(lookupBody({ is_clean: false }))],
    ["completely empty body", () => stubFetchJson(null)],
  ];

  for (const [label, arrange] of cases) {
    it(`${label} → error, and the marketing gate stays shut`, async () => {
      withKey();
      arrange();

      const verdict = await tracerfyDncProvider.scrub("2125559876");
      expect(verdict.status, `${label} must not report clean`).toBe("error");

      const gate = gateAsMarketing(verdict);
      expect(gate.allowed, `${label} must not open the gate`).toBe(false);
      expect(gate.scrubbed).toBe(true);
      expect(gate.reason).toMatch(/fail closed/i);
    });
  }

  it("never produces a clean verdict from any malformed shape", () => {
    const shapes: unknown[] = [
      null,
      undefined,
      "",
      "OK",
      42,
      {},
      [],
      { phone: "2125559876" },
      lookupBody({ national_dnc: undefined }),
      lookupBody({ state_dnc: undefined }),
      lookupBody({ is_clean: undefined }),
      lookupBody({ is_clean: "true" }),
    ];
    for (const shape of shapes) {
      expect(mapTracerfyLookupResponse(shape).status, JSON.stringify(shape)).toBe("error");
    }
  });
});
