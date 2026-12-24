/**
 * Census slice 40 — the state-disclosure gate in
 * POST /api/generated-documents/:id/request-signature fails closed on an
 * UNVERIFIED registry entry by recognising its class, and answers any other
 * throw as a fault (500), never as a "disclosure missing" 422.
 *
 * Measured on main 537761d08 before the change: the gate's catch answered
 * EVERY throw from checkDisclosure with a 422 `DISCLOSURE_MISSING` payload
 * whose `friendlyName` — the label the operator UI shows as the disclosure to
 * add — was `e?.message`. A bug inside the check was therefore reported to the
 * operator as a missing statutory disclosure named by the bug's own text. The
 * registry's real refusal threw a plain Error, so the route had nothing but
 * the text to go on.
 *
 * Either answer refuses the dispatch (the gate fails closed both ways); what
 * changes is that a fault is a logged 500 and the 422 label is always
 * registry copy.
 *
 * The real handler is captured from registerDocSystemRoutes; the real
 * registry runs, wrapped only by a fault mode. Storage is faked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SENTINEL = "SENTINEL-dg40";
const NY_COPY = "NY § 307 disclosure registry incomplete — populate before sending notes in NY";

const h = vi.hoisted(() => ({
  fault: null as unknown,
  doc: null as Record<string, unknown> | null,
}));

// 2026-12-21: these routes also ask whether the caller is limited to their assigned leads. This one is not.
vi.mock("../../server/utils/assignedLeadScope", () => ({ leadViewerForRequest: async () => ({}), assignedLeadScopeForRequest: async () => undefined }));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/storage", () => ({
  storage: {
    getGeneratedDocument: async () => h.doc,
  },
}));
vi.mock("../../server/services/disclosureRegistry", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../server/services/disclosureRegistry")>();
  return {
    ...real,
    checkDisclosure: (...a: Parameters<typeof real.checkDisclosure>) => {
      if (h.fault) throw h.fault;
      return real.checkDisclosure(...a);
    },
  };
});

const registry = await import("../../server/services/disclosureRegistry");
const { registerDocSystemRoutes } = await import("../../server/routes-doc-system");

type Handler = (req: unknown, res: unknown) => Promise<unknown> | unknown;
const handlers = new Map<string, Handler>();
const recorder: Record<string, unknown> = {};
for (const m of ["get", "post", "put", "patch", "delete", "use", "all"]) {
  recorder[m] = (path: unknown, ...args: unknown[]) => {
    if (typeof path === "string" && args.length) handlers.set(`${m.toUpperCase()} ${path}`, args[args.length - 1] as Handler);
    return recorder;
  };
}
registerDocSystemRoutes(recorder as never);
const ROUTE = "POST /api/generated-documents/:id/request-signature";

async function requestSignature(): Promise<{ status: number; body: Record<string, unknown> }> {
  const handler = handlers.get(ROUTE);
  if (!handler) throw new Error(`${ROUTE} was not registered`);
  const out = { status: 200, body: {} as Record<string, unknown> };
  const res = {
    status(code: number) {
      out.status = code;
      return res;
    },
    json(b: Record<string, unknown>) {
      out.body = b;
      return res;
    },
    setHeader() {
      return res;
    },
    set() {
      return res;
    },
    headersSent: false,
  };
  const req = {
    params: { id: "12" },
    body: {},
    headers: {},
    query: {},
    organization: { id: 7, name: "Org Seven" },
    organizationId: 7,
    user: { id: "u1" },
    get: () => undefined,
  };
  await handler(req, res);
  return out;
}

const draft = (state: string, type: string) => ({
  id: 12,
  organizationId: 7,
  status: "draft",
  type,
  content: "body text",
  variables: { state },
});

const prevEnv = process.env.NODE_ENV;
beforeEach(() => {
  h.fault = null;
  h.doc = null;
  process.env.NODE_ENV = "production";
});
afterEach(() => {
  process.env.NODE_ENV = prevEnv;
});

describe("the registry throws its refusal as a class", () => {
  it("checkDisclosure on the unverified NY note entry rejects with DisclosureRegistryUnverifiedError", () => {
    let thrown: unknown;
    try {
      registry.checkDisclosure("NY", "note_dispatch", "any content");
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(registry.DisclosureRegistryUnverifiedError);
    expect((thrown as InstanceType<typeof registry.DisclosureRegistryUnverifiedError>).requirement.state).toBe("NY");
    expect((thrown as Error).message).toBe(NY_COPY);
  });
});

describe("the gate answers the unverified refusal with registry copy", () => {
  it("vacuity: a state with no registry entry passes the gate and reaches the signer parse", async () => {
    h.doc = draft("CA", "purchase_agreement");
    const res = await requestSignature();
    expect(res.status).toBe(400); // the empty signer list, read only AFTER every gate
    expect(JSON.stringify(res.body)).not.toContain("DISCLOSURE_MISSING");
  });

  it("the real unverified NY entry → 422 DISCLOSURE_MISSING labelled with the registry's reason", async () => {
    h.doc = draft("NY", "note_dispatch");
    const res = await requestSignature();
    expect(res.status).toBe(422);
    const text = JSON.stringify(res.body);
    expect(text).toContain("DISCLOSURE_MISSING");
    expect(text).toContain("registry-incomplete");
    expect(text).toContain(JSON.stringify(NY_COPY).slice(1, -1));
  });

  it("the label is built from the requirement, never from the thrown message", async () => {
    h.doc = draft("NY", "note_dispatch");
    const req = registry.findDisclosureRequirement("NY", "note_dispatch");
    expect(req).toBeTruthy();
    const e = new registry.DisclosureRegistryUnverifiedError({ ...req!, unverifiedReason: undefined, state: "ZZ" });
    Object.defineProperty(e, "message", { value: `tampered ${SENTINEL}` });
    h.fault = e;
    const res = await requestSignature();
    expect(res.status).toBe(422);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(SENTINEL);
    expect(text).toContain("Disclosure registry entry for ZZ note_dispatch is unverified");
  });
});

describe("anything else from the check is a fault: 500, never a 'missing disclosure'", () => {
  it("a plain Error worded exactly like the registry refusal → 500, not 422", async () => {
    h.doc = draft("NY", "note_dispatch");
    h.fault = new Error(`${NY_COPY} ${SENTINEL}`);
    const res = await requestSignature();
    expect(res.status).toBe(500);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("DISCLOSURE_MISSING");
    expect(text).not.toContain(SENTINEL);
  });

  it("a TypeError inside the check → 500 without its text", async () => {
    h.doc = draft("TX", "contract_for_deed");
    h.fault = new TypeError(`Cannot read properties of undefined (reading 'toUpperCase') ${SENTINEL}`);
    const res = await requestSignature();
    expect(res.status).toBe(500);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("DISCLOSURE_MISSING");
    expect(text).not.toMatch(new RegExp(`${SENTINEL}|toUpperCase`));
  });

  it("a thrown non-Error → 500, not the old 'Disclosure registry incomplete' fallback", async () => {
    h.doc = draft("NY", "note_dispatch");
    h.fault = `string fault ${SENTINEL}`;
    const res = await requestSignature();
    expect(res.status).toBe(500);
    const text = JSON.stringify(res.body);
    expect(text).not.toContain("Disclosure registry incomplete");
    expect(text).not.toContain(SENTINEL);
  });
});
