/**
 * The telemetry ring buffer (getRecentSpans) records each request's route.
 * When a request matches no route, Express leaves req.route unset, and the
 * concrete path can carry a URL bearer secret (server/utils/urlSecrets.ts):
 * a borrower-portal access token, a shared-deal token. The exported span
 * already carries the masked path; the in-memory buffer must not keep the
 * raw one. Follow-up to the #1286 audit note N1.
 */
import express from "express";
import request from "supertest";
import { describe, it, expect } from "vitest";
import { tracingMiddleware, getRecentSpans } from "../../server/middleware/telemetry";
import { URL_SECRET_REGISTRY } from "../../server/utils/urlSecrets";

// One secret per case: the buffer is module-global, so a shared secret would
// let one case's leak fail the other and hide which shape regressed.
const UNMATCHED_SECRET = "tok_live_SPANBUFFER_unmatched_9f8e7d";
const MATCHED_SECRET = "tok_live_SPANBUFFER_matched_6c5b4a";

function app() {
  const a = express();
  a.use(tracingMiddleware);
  a.get("/api/shared/deal/:token", (_req, res) => res.json({ ok: true }));
  return a;
}

function spansMentioning(needle: string) {
  return getRecentSpans().filter((s) => JSON.stringify(s).includes(needle));
}

describe("telemetry span buffer never stores a URL bearer secret", () => {
  it("an UNMATCHED request with a secret-bearing path records the masked path", async () => {
    const res = await request(app()).get(`/api/portal/${UNMATCHED_SECRET}/payment`);
    expect(res.status).toBe(404);

    const recorded = getRecentSpans().filter((s) => String(s.attributes["http.route"]).startsWith("/api/portal/"));
    // Vacuity: the request WAS recorded — otherwise "no secret" proves nothing.
    expect(recorded.length).toBeGreaterThan(0);
    expect(spansMentioning(UNMATCHED_SECRET)).toEqual([]);
    expect(String(recorded.at(-1)!.attributes["http.route"])).toContain(URL_SECRET_REGISTRY.marker);
  });

  it("a MATCHED request records the route template, never the concrete token", async () => {
    const res = await request(app()).get(`/api/shared/deal/${MATCHED_SECRET}`);
    expect(res.status).toBe(200);

    const last = getRecentSpans().at(-1)!;
    expect(last.attributes["http.route"]).toBe("/api/shared/deal/:token");
    expect(spansMentioning(MATCHED_SECRET)).toEqual([]);
  });
});
