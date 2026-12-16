/**
 * Census slice 25 — createExperiment never reports an experiment it did not
 * create. On main 804abc17a it answered `row?.id ?? 0`, so an insert that
 * returned no row was reported to the founder as experiment 0, created.
 *
 * The database is faked; the service is real.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ returned: [] as Array<{ id: number }>, inserts: 0 }));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/db", () => ({
  db: {
    insert: () => ({
      values: () => ({
        returning: async () => {
          h.inserts++;
          return h.returned;
        },
      }),
    }),
  },
}));

import { createExperiment } from "../../server/services/decisionExperiments";
import { variantWeightsSumTo100 } from "../../server/services/decisionExperimentRules";

const INPUT = {
  name: "Offer tone",
  description: "",
  category: "offers",
  variants: [
    { key: "warm", label: "Warm", weight: 50, config: {} },
    { key: "brief", label: "Brief", weight: 50, config: {} },
  ],
  successMetric: "outcome_score_positive",
};

beforeEach(() => {
  h.returned = [];
  h.inserts = 0;
});

describe("createExperiment", () => {
  it("an insert that returns no row is a fault, never id 0", async () => {
    await expect(createExperiment(INPUT)).rejects.toThrow(/returned no row/);
    expect(h.inserts).toBe(1);
  });

  it("returns the inserted id", async () => {
    h.returned = [{ id: 12 }];
    await expect(createExperiment(INPUT)).resolves.toBe(12);
  });

  it("refuses weights that do not sum to 100 before inserting", async () => {
    await expect(
      createExperiment({ ...INPUT, variants: [{ ...INPUT.variants[0], weight: 10 }, INPUT.variants[1]] }),
    ).rejects.toThrow(/sum to 100/);
    expect(h.inserts).toBe(0);
  });
});

describe("variantWeightsSumTo100 (the route and the service share it)", () => {
  it.each([
    [[50, 50], true],
    [[33, 33, 34], true],
    [[33, 33, 33], true],
    [[50, 49], true],
    [[50, 48], false],
    [[60, 50], false],
  ])("%j → %s", (weights, ok) => {
    expect(variantWeightsSumTo100(weights.map((weight) => ({ weight })))).toBe(ok);
  });
});
