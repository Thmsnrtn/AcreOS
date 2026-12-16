/**
 * Census slice 27 — the org-wide forecast with nothing to forecast throws the
 * typed refusal, not a plain Error.
 *
 * The route answers CashFlowNothingToForecastError as a 422 in fixed copy and
 * every other throw as a 500. If the service went back to `throw new Error(…)`
 * the route test would stay green (it fakes the service) while an org with no
 * notes read a 500 — so the service's own throw is pinned here, against the
 * real generateForecast with an org that holds nothing.
 */
import { describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ selects: 0, inserts: 0 }));

vi.mock("../../server/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../../server/utils/openaiClient", () => ({ getOpenAIClient: () => null }));
vi.mock("../../server/db", () => ({
  db: {
    // The org holds no active note and no owned property.
    select: () => ({
      from: () => ({
        where: () => {
          h.selects += 1;
          return Promise.resolve([]);
        },
      }),
    }),
    insert: () => {
      h.inserts += 1;
      throw new Error("a forecast with nothing in it must never be written");
    },
  },
}));

import {
  cashFlowForecasterService,
  CashFlowNothingToForecastError,
} from "../../server/services/cashFlowForecaster";
import { NOTHING_TO_FORECAST_COPY } from "../../server/services/cashFlowRefusals";

describe("generateForecast with nothing to forecast", () => {
  it("throws the typed refusal, reads both books, and writes nothing", async () => {
    const err = await cashFlowForecasterService
      .generateForecast(42, { periodMonths: 12 })
      .then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(CashFlowNothingToForecastError);
    expect((err as CashFlowNothingToForecastError).code).toBe("nothing_to_forecast");
    expect((err as Error).message).toBe(NOTHING_TO_FORECAST_COPY);
    expect(h.selects, "vacuity: the notes and properties queries both ran").toBe(2);
    expect(h.inserts).toBe(0);
  });
});
