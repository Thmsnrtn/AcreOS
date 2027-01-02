/**
 * A contract assignment follows the signing state of its own document
 * (server/services/wholesale/assignmentSigningMirror.ts).
 *
 * The wholesale walk of 2026-12-03 (step 8) signed document 2 end to end on the
 * native rail while assignment 6, linked to it, still read `doc_generated`: the
 * rail never wrote back. Three things are pinned here.
 *
 *   1. THE RULE. Which assignment states each document event advances, and that
 *      `cancelled` and `signed` are never moved.
 *   2. THE WIRING, over the population. Every unit in server/ that derives a
 *      document's completion (`statusPatchFor(`) must also mirror "completed",
 *      and every unit that dispatches an existing document
 *      (`updateGeneratedDocument(…, { status: "pending_signature" … })`) must
 *      mirror "dispatched". Parsed with the TypeScript compiler, never scanned,
 *      so a comment naming the call is not a call. Floors and canaries keep the
 *      parse honest: a walker that stops matching reads like a clean tree.
 *   3. THE ESIGN STATUS. The completion patch moves `esign_status` with
 *      `status`, so a signed document no longer reads `esign_status: pending`.
 *
 * The WHERE-clause behaviour (org scope, compare-and-set, cancelled untouched)
 * is proved against a real database in
 * tests/integration/assignmentFollowsItsDocument.db.test.ts.
 */
import fs from "node:fs";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";
import { listServerSources, parseSource, rel } from "../helpers/serverPopulation";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

vi.mock("../../server/db", () => ({ db: {} }));
vi.mock("../../server/storage", () => ({ storage: { getSignatures: vi.fn(async () => []) } }));

// ── 1. the rule ─────────────────────────────────────────────────────────────

describe("the transition rule", () => {
  it("dispatch moves draft and doc_generated to sent_for_signature, nothing else", async () => {
    const { nextAssignmentStatus } = await import("../../shared/wholesale/assignmentSigningRule");
    expect(nextAssignmentStatus("draft", "dispatched")).toBe("sent_for_signature");
    expect(nextAssignmentStatus("doc_generated", "dispatched")).toBe("sent_for_signature");
    expect(nextAssignmentStatus("sent_for_signature", "dispatched")).toBeNull();
    expect(nextAssignmentStatus("signed", "dispatched")).toBeNull();
    expect(nextAssignmentStatus("cancelled", "dispatched")).toBeNull();
  });

  it("completion moves every live state to signed, and never touches cancelled or signed", async () => {
    const { nextAssignmentStatus } = await import("../../shared/wholesale/assignmentSigningRule");
    expect(nextAssignmentStatus("draft", "completed")).toBe("signed");
    expect(nextAssignmentStatus("doc_generated", "completed")).toBe("signed");
    expect(nextAssignmentStatus("sent_for_signature", "completed")).toBe("signed");
    expect(nextAssignmentStatus("signed", "completed")).toBeNull();
    expect(nextAssignmentStatus("cancelled", "completed")).toBeNull();
  });

  it("covers every assignment status the schema defines", async () => {
    const { nextAssignmentStatus } = await import("../../shared/wholesale/assignmentSigningRule");
    const { CONTRACT_ASSIGNMENT_STATUSES } = await import("../../shared/schema");
    // A new status added to the enum must be classified here on purpose: it
    // reads as "not advanced" by default, and this list says which those are.
    const NEVER_ADVANCED_BY_COMPLETION = ["signed", "cancelled"];
    for (const st of CONTRACT_ASSIGNMENT_STATUSES) {
      const next = nextAssignmentStatus(st, "completed");
      expect(next === null, `completion on "${st}"`).toBe(NEVER_ADVANCED_BY_COMPLETION.includes(st));
    }
  });
});

// ── 2. the wiring, over the population ──────────────────────────────────────

type Site = { unit: string; kind: "completion" | "dispatch"; mirrored: boolean };

/**
 * The function a site belongs to. The function handed to a transaction is part
 * of the one around it (2027-01-01: a signature is saved in one transaction,
 * and its assignment is told once that is done; 2027-01-02: `sendDraft` holds
 * the deal the same way while a draft goes out).
 */
function enclosingBody(node: ts.Node): ts.Node | null {
  let n: ts.Node | undefined = node.parent;
  while (n) {
    const ofTransaction = n.parent && ts.isCallExpression(n.parent) && n.parent.arguments.some((a) => a === n) && ["withTransaction", "transaction", "sendDraft"].includes(calleeName(n.parent));
    if (!ofTransaction && (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n))) {
      return n;
    }
    n = n.parent;
  }
  return null;
}

function calleeName(call: ts.CallExpression): string {
  const e = call.expression;
  if (ts.isIdentifier(e)) return e.text;
  if (ts.isPropertyAccessExpression(e)) return e.name.text;
  return "";
}

function hasMirrorCall(scope: ts.Node, event: "completed" | "dispatched", after: number): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (
      ts.isCallExpression(n) &&
      calleeName(n) === "mirrorAssignmentsForDocument" &&
      n.getStart() > after &&
      n.arguments.length === 3 &&
      ts.isStringLiteral(n.arguments[2]) &&
      n.arguments[2].text === event
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(scope);
  return found;
}

function isPendingSignaturePatch(arg: ts.Expression | undefined): boolean {
  if (!arg || !ts.isObjectLiteralExpression(arg)) return false;
  return arg.properties.some(
    (p) =>
      ts.isPropertyAssignment(p) &&
      ts.isIdentifier(p.name) &&
      p.name.text === "status" &&
      ts.isStringLiteral(p.initializer) &&
      p.initializer.text === "pending_signature",
  );
}

/** Every completion and dispatch site in one source text. */
function sitesIn(fileName: string, text: string): Site[] {
  const sf = parseSource(fileName, text);
  const out: Site[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      let kind: Site["kind"] | null = null;
      if (name === "statusPatchFor") kind = "completion";
      if (name === "updateGeneratedDocument" && isPendingSignaturePatch(n.arguments[1])) kind = "dispatch";
      if (kind) {
        const scope = enclosingBody(n);
        const line = sf.getLineAndCharacterOfPosition(n.getStart()).line + 1;
        out.push({
          unit: `${fileName}:${line}`,
          kind,
          mirrored: !!scope && hasMirrorCall(scope, kind === "completion" ? "completed" : "dispatched", n.getStart()),
        });
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const SIGNING_PROGRESS = "server/services/esign/signingProgress.ts";

describe("every completion and dispatch of a document reaches its assignment", () => {
  const files = listServerSources();
  const sites = files.flatMap((f) => (rel(f) === SIGNING_PROGRESS ? [] : sitesIn(rel(f), fs.readFileSync(f, "utf8"))));

  it("reads the whole server tree (vacuity floor)", () => {
    expect(files.length).toBeGreaterThan(1000);
  });

  it("finds the completion sites it is about (per-shape floor)", () => {
    const completion = sites.filter((s) => s.kind === "completion");
    // The public signing page and the operator signature route.
    expect(new Set(completion.map((s) => s.unit.split(":")[0]))).toEqual(
      new Set(["server/routes-public-sign.ts", "server/routes-doc-system.ts"]),
    );
  });

  it("finds the dispatch sites it is about (per-shape floor)", () => {
    const dispatch = sites.filter((s) => s.kind === "dispatch");
    // request-signature and the legacy send-for-signature, both in doc-system.
    expect(dispatch.length).toBe(2);
    expect(new Set(dispatch.map((s) => s.unit.split(":")[0]))).toEqual(new Set(["server/routes-doc-system.ts"]));
  });

  it("each site mirrors its event to the linked assignment", () => {
    const unmirrored = sites.filter((s) => !s.mirrored).map((s) => `${s.kind} @ ${s.unit}`);
    expect(unmirrored, "a document signing transition that never reaches contract_assignments").toEqual([]);
  });

  describe("canaries: the checker sees each shape it relies on", () => {
    const completionNoMirror = `
      app.post("/x", async (req, res) => {
        // mirrorAssignmentsForDocument(org.id, doc.id, "completed") — a comment is not a call
        const progress = await loadSigningProgress(1, 2, []);
        await storage.updateGeneratedDocument(2, statusPatchFor(progress));
      });`;
    const completionWrongEvent = `
      app.post("/x", async (req, res) => {
        const progress = await loadSigningProgress(1, 2, []);
        await storage.updateGeneratedDocument(2, statusPatchFor(progress));
        if (progress.allSigned) await mirrorAssignmentsForDocument(1, 2, "dispatched");
      });`;
    const completionMirroredBeforeNotAfter = `
      app.post("/x", async (req, res) => {
        await mirrorAssignmentsForDocument(1, 2, "completed");
        const progress = await loadSigningProgress(1, 2, []);
        await storage.updateGeneratedDocument(2, statusPatchFor(progress));
      });`;
    const dispatchNoMirror = `
      app.post("/x", async (req, res) => {
        const updated = await storage.updateGeneratedDocument(id, { status: "pending_signature", sentAt: now }, org.id);
        res.json(updated);
      });`;
    const dispatchMirrored = `
      app.post("/x", async (req, res) => {
        const updated = await storage.updateGeneratedDocument(id, { status: "pending_signature", sentAt: now }, org.id);
        await mirrorAssignmentsForDocument(org.id, id, "dispatched");
        res.json(updated);
      });`;
    const completionMirrored = `
      app.post("/x", async (req, res) => {
        const progress = await loadSigningProgress(1, 2, []);
        await storage.updateGeneratedDocument(2, statusPatchFor(progress));
        if (progress.allSigned) {
          await mirrorAssignmentsForDocument(1, 2, "completed");
        }
      });`;

    const inTransaction = (after: string) => `
      app.post("/x", async (req, res) => {
        const saved = await withTransaction(async (tx) => {
          const progress = await loadSigningProgress(1, 2, [], tx);
          await storage.updateGeneratedDocument(2, statusPatchFor(progress), 1, undefined, undefined, tx);
          return progress;
        });
        ${after}
      });
      app.post("/y", async (req, res) => { await mirrorAssignmentsForDocument(1, 2, "completed"); });`;

    it("a completion saved in a transaction is judged by the handler around it", () => {
      expect(sitesIn("t1.ts", inTransaction(""))).toEqual([expect.objectContaining({ kind: "completion", mirrored: false })]);
      expect(sitesIn("t2.ts", inTransaction('if (saved.allSigned) await mirrorAssignmentsForDocument(1, 2, "completed");'))).toEqual([expect.objectContaining({ mirrored: true })]);
    });
    it("a completion with no mirror (a comment naming it does not count) is red", () => {
      expect(sitesIn("c1.ts", completionNoMirror)).toEqual([expect.objectContaining({ kind: "completion", mirrored: false })]);
    });
    it("a completion mirroring the wrong event is red", () => {
      expect(sitesIn("c2.ts", completionWrongEvent)).toEqual([expect.objectContaining({ mirrored: false })]);
    });
    it("a mirror that runs before the completion is derived is red", () => {
      expect(sitesIn("c3.ts", completionMirroredBeforeNotAfter)).toEqual([expect.objectContaining({ mirrored: false })]);
    });
    it("a dispatch with no mirror is red", () => {
      expect(sitesIn("d1.ts", dispatchNoMirror)).toEqual([expect.objectContaining({ kind: "dispatch", mirrored: false })]);
    });
    it("a draft sent while its deal is held is judged by the handler around it", () => {
      const sent = (after: string) => `
      app.post("/x", async (req, res) => {
        const updated = await sendDraft(org.id, doc, false, (tx) => storage.updateGeneratedDocument(id, { status: "pending_signature" }, org.id, undefined, undefined, tx));
        ${after}
      });`;
      expect(sitesIn("s1.ts", sent(""))).toEqual([expect.objectContaining({ kind: "dispatch", mirrored: false })]);
      expect(sitesIn("s2.ts", sent('await mirrorAssignmentsForDocument(org.id, id, "dispatched");'))).toEqual([expect.objectContaining({ kind: "dispatch", mirrored: true })]);
    });
    it("the mirrored shapes are green", () => {
      expect(sitesIn("d2.ts", dispatchMirrored)).toEqual([expect.objectContaining({ kind: "dispatch", mirrored: true })]);
      expect(sitesIn("c4.ts", completionMirrored)).toEqual([expect.objectContaining({ kind: "completion", mirrored: true })]);
    });
  });
});

// ── 3. esign_status moves with status ───────────────────────────────────────

describe("the completion patch moves esign_status with status", () => {
  it("signed and partially signed both carry the rail's own status", async () => {
    const { statusPatchFor } = await import("../../server/services/esign/signingProgress");
    const all = statusPatchFor({ allSigned: true } as never);
    expect(all.status).toBe("signed");
    expect(all.esignStatus).toBe("signed");
    const part = statusPatchFor({ allSigned: false } as never);
    expect(part.status).toBe("partially_signed");
    expect(part.esignStatus).toBe("partially_signed");
  });
});
