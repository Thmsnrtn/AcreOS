/**
 * PUT /api/generated-documents/:id — the status an edit may set.
 *
 * A document's signing statuses (pending_signature, partially_signed, signed,
 * final) are the signing flow's record of the signatures it holds. The
 * general document update takes `status` from the request body, so it may set
 * only the operator's own filing statuses (draft, archived, cancelled), and a
 * document the signing flow has frozen can only be archived.
 *
 * Driven through the REAL route registrar with supertest; storage is an
 * in-memory fake that records every update it is asked to make, so "nothing
 * was written" is observed, not inferred.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";

const H = vi.hoisted(() => {
  const state = {
    doc: null as null | Record<string, any>,
    updates: [] as Array<{ id: number; patch: Record<string, any>; orgId: unknown }>,
    withdrawn: [] as Array<{ orgId: number; id: number | null }>,
  };
  const storageMock: any = {
    getGeneratedDocument: async (orgId: number, id: number) =>
      state.doc && state.doc.organizationId === orgId && state.doc.id === id ? { ...state.doc } : undefined,
    updateGeneratedDocument: async (id: number, patch: Record<string, any>, orgId: unknown) => {
      state.updates.push({ id, patch, orgId });
      Object.assign(state.doc!, patch);
      return { ...state.doc };
    },
  };
  return { state, storageMock };
});

// 2026-12-21: these routes also ask whether the caller is limited to their assigned leads. This one is not.
vi.mock("../../server/utils/assignedLeadScope", () => ({ leadViewerForRequest: async () => ({}), assignedLeadScopeForRequest: async () => undefined }));
// 2026-12-26: an edit that changes the status also ends the document's signing links. What that does to
// the row is documentsComeBackFromSigning.realdb.test.ts; here, when it is asked for, and that a refused edit never asks.
vi.mock("../../server/services/esign/withdrawFromSigning", () => ({
  withdrawFromSigning: async (_db: unknown, orgId: number, id: number | null) => { H.state.withdrawn.push({ orgId, id }); return "not_out"; },
}));
vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({ storage: H.storageMock, db: {} }));
vi.mock("../../server/middleware/idempotency", () => ({
  idempotencyMiddleware: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/auth", () => ({
  isAuthenticated: (req: any, _res: any, next: any) => {
    req.user = { id: "7", email: "member@example.com" };
    next();
  },
}));
vi.mock("../../server/middleware/getOrCreateOrg", () => ({
  getOrCreateOrg: (req: any, _res: any, next: any) => {
    req.organization = { id: 42, name: "Org 42" };
    next();
  },
}));

import { registerDocSystemRoutes } from "../../server/routes-doc-system";
import { checkOperatorStatusChange } from "../../server/services/documents/operatorStatusChange";

/** The filing statuses an edit may set — stated here, not imported, so the test does not agree with whatever the module says. */
const OPERATOR_SETTABLE_DOCUMENT_STATUSES = ["draft", "archived", "cancelled"] as const;
/** What the signing flow freezes — the same three the database trigger protects. */
const FROZEN_DOCUMENT_STATUSES: ReadonlySet<string> = new Set(["signed", "partially_signed", "final"]);

const app = express();
app.use(express.json());
registerDocSystemRoutes(app);

const SIGNING_FLOW_STATUSES = ["pending_signature", "partially_signed", "signed", "final"] as const;
const put = (body: unknown) => request(app).put("/api/generated-documents/5").send(body as object);

function seed(status: string) {
  H.state.doc = { id: 5, organizationId: 42, name: "Purchase agreement", type: "purchase_agreement", content: "body", status, signers: [] };
  H.state.updates = [];
  H.state.withdrawn = [];
}

beforeEach(() => seed("draft"));

describe("an edit cannot record signing progress", () => {
  it.each(SIGNING_FLOW_STATUSES)("draft → %s is refused and nothing is written", async (status) => {
    const res = await put({ status });
    expect(res.status).toBe(422);
    expect(H.state.updates).toHaveLength(0);
    expect(H.state.withdrawn).toHaveLength(0);
    expect(H.state.doc!.status).toBe("draft");
  });

  it.each(["pending_signature", "archived", "cancelled"])("from %s, an edit still cannot mark the document signed", async (from) => {
    seed(from);
    const res = await put({ status: "signed" });
    expect(res.status).toBe(422);
    expect(H.state.updates).toHaveLength(0);
    expect(H.state.withdrawn).toHaveLength(0);
    expect(H.state.doc!.status).toBe(from);
  });

  it("a refused status takes the whole edit with it — the name is not changed either", async () => {
    const res = await put({ name: "Renamed", status: "signed" });
    expect(res.status).toBe(422);
    expect(H.state.updates).toHaveLength(0);
    expect(H.state.withdrawn).toHaveLength(0);
    expect(H.state.doc!.name).toBe("Purchase agreement");
  });

  it.each(["", "SIGNED", " signed", "Signed ", "complete", null, 1, true, ["signed"], { value: "signed" }])(
    "a status that is not one of the filing statuses is refused: %j",
    async (status) => {
      const res = await put({ status });
      expect(res.status).toBe(422);
      expect(H.state.updates).toHaveLength(0);
      expect(H.state.withdrawn).toHaveLength(0);
    },
  );
});

describe("a frozen document can only be archived", () => {
  it.each([...FROZEN_DOCUMENT_STATUSES])("%s → draft or cancelled is refused", async (frozen) => {
    for (const status of ["draft", "cancelled"]) {
      seed(frozen);
      const res = await put({ status });
      expect(res.status, `${frozen} → ${status}`).toBe(422);
      expect(H.state.updates).toHaveLength(0);
      expect(H.state.withdrawn).toHaveLength(0);
      expect(H.state.doc!.status).toBe(frozen);
    }
  });

  it.each([...FROZEN_DOCUMENT_STATUSES])("%s → archived is allowed", async (frozen) => {
    seed(frozen);
    const res = await put({ status: "archived" });
    expect(res.status).toBe(200);
    expect(H.state.updates).toEqual([{ id: 5, patch: { status: "archived" }, orgId: 42 }]);
    expect(H.state.withdrawn).toEqual([{ orgId: 42, id: 5 }]);
  });
});

describe("what an edit could always do, it still does", () => {
  it.each(OPERATOR_SETTABLE_DOCUMENT_STATUSES)("draft → %s is written", async (status) => {
    const res = await put({ status });
    expect(res.status).toBe(200);
    expect(H.state.updates).toEqual([{ id: 5, patch: { status }, orgId: 42 }]);
    expect(H.state.withdrawn).toHaveLength(status === "draft" ? 0 : 1);
  });

  it("an edit with no status changes content and name, and leaves the status alone", async () => {
    const res = await put({ name: "Renamed", content: "new body" });
    expect(res.status).toBe(200);
    expect(H.state.updates).toEqual([{ id: 5, patch: { name: "Renamed", content: "new body" }, orgId: 42 }]);
    expect(H.state.withdrawn).toHaveLength(0);
    expect(H.state.doc!.status).toBe("draft");
  });

  it("a document awaiting signature can be cancelled or returned to draft", async () => {
    for (const status of ["cancelled", "draft"]) {
      seed("pending_signature");
      const res = await put({ status });
      expect(res.status, status).toBe(200);
      expect(H.state.doc!.status).toBe(status);
      expect(H.state.withdrawn, "its signing links are ended").toEqual([{ orgId: 42, id: 5 }]);
    }
  });
});

describe("the rule itself", () => {
  it("the two sets do not overlap, and no signing status is settable", () => {
    for (const s of OPERATOR_SETTABLE_DOCUMENT_STATUSES) expect(FROZEN_DOCUMENT_STATUSES.has(s), s).toBe(false);
    for (const s of SIGNING_FLOW_STATUSES) {
      expect((OPERATOR_SETTABLE_DOCUMENT_STATUSES as readonly string[]).includes(s), s).toBe(false);
      for (const from of ["draft", "archived", "cancelled", ...SIGNING_FLOW_STATUSES, "", null, undefined]) {
        // Re-stating a status the document already has is the only "yes" a
        // signing status ever gets, and it is settable-only, so never here.
        expect(checkOperatorStatusChange(from, s, FROZEN_DOCUMENT_STATUSES).ok, `${String(from)} → ${s}`).toBe(false);
      }
    }
  });
  it("an absent status is not a change", () => {
    expect(checkOperatorStatusChange("signed", undefined, FROZEN_DOCUMENT_STATUSES)).toEqual({ ok: true });
  });
});
