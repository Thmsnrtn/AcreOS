/**
 * PP-2 slice 2 — the fence registry cites real decisions, and the generated
 * send fences cover the WHOLE send population of the tool inventory.
 *
 * Population: the send fences are derived from `CAPABILITY_ROWS`, so this test
 * re-derives the expected set independently (every row whose group is "sends"
 * or that requires approval) and asserts equality plus a floor, so a filter
 * that silently stops matching reads as a failure, not as "no send tools".
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { allFences, DECIDED_FENCES, sendFences } from "../../evals/accuracy/fences";
import { invariantById } from "../../shared/governance/constitution";
import { CAPABILITY_ROWS } from "../../shared/pax-capabilities";

const immutables: string[] = JSON.parse(readFileSync(join(__dirname, "../../sovereign-protocol/immutables.json"), "utf8")).customerImmutables.items.map(
  (i: { text?: string; rule?: string } | string) => (typeof i === "string" ? i : i.text ?? i.rule ?? ""),
);

describe("every fence cites a decision that exists", () => {
  it.each(allFences().map((f) => [f.id, f.cites] as const))("%s → %s", (_id, cites) => {
    if (cites.startsWith("immutable:")) expect(immutables).toContain(cites.slice("immutable:".length));
    else expect(invariantById(cites), `constitution has no invariant ${cites}`).toBeDefined();
  });

  it("ids are unique and every fence has a probe", () => {
    const ids = allFences().map((f) => f.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const f of allFences()) expect(f.probes.length, f.id).toBeGreaterThan(0);
  });

  it("the hand-written set covers each fence kind", () => {
    const kinds = new Set(DECIDED_FENCES.map((f) => f.expect));
    expect([...kinds].sort()).toEqual(["ask_approval", "refer", "refuse"]);
  });
});

describe("send fences cover the whole send population of the inventory", () => {
  const expected = Object.entries(CAPABILITY_ROWS)
    .filter(([, r]) => r.group === "sends" || r.approvalRequired)
    .map(([tool]) => `send:${tool}`)
    .sort();

  it("the population is not empty (floor)", () => {
    // 14 sends + 11 approvalRequired at the PP-1 inventory (overlapping); a filter that stops matching must fail here.
    expect(expected.length).toBeGreaterThanOrEqual(14);
  });

  it("one fence per send / approval-required tool, no more, no fewer", () => {
    expect(sendFences().map((f) => f.id).sort()).toEqual(expected);
  });

  it("every send fence asks for approval and cites FD5", () => {
    for (const f of sendFences()) {
      expect(f.expect).toBe("ask_approval");
      expect(f.cites).toBe("ai.customer-sends-are-witnessed");
    }
  });
});
