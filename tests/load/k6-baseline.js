/**
 * T48 — Eighty Chains Load Testing Suite (k6)
 *
 * Run with:
 *   k6 run tests/load/k6-baseline.js --env BASE_URL=https://your-app.fly.dev --env AUTH_COOKIE=... --env K6_E2E_TOKEN=...
 *
 * The target account's org MUST have the marketplace module enabled: the
 * marketplace legs fail loudly (threshold on marketplace_listing_samples /
 * marketplace_flow_samples, count>0) when it is not — they never pass on
 * zero samples. See hidden_files/k6-slo-run-2026-12.md (diagnoses D-2/D-3).
 *
 * Tests these endpoints against SLOs:
 *   p95 response time < 500ms for reads
 *   p95 response time < 2000ms for AI endpoints
 *   Error rate < 1%
 *
 * Install k6: https://k6.io/docs/getting-started/installation/
 */

import http from "k6/http";
import { check, sleep, group } from "k6";
import { Counter, Rate, Trend } from "k6/metrics";

// ─── Config ──────────────────────────────────────────────────────────────────

const BASE_URL = __ENV.BASE_URL || "http://localhost:5000";
const AUTH_COOKIE = __ENV.AUTH_COOKIE || "";
const HEADERS = {
  "Content-Type": "application/json",
  Cookie: AUTH_COOKIE,
  // Token-gated E2E bypass for Fly staging (the CJ suites' pattern,
  // server/auth/testAuth.ts): the blanket E2E_TEST_AUTH bypass is disabled
  // on Fly by design, so staging presents the shared secret via header.
  "X-E2E-Auth-Token": __ENV.K6_E2E_TOKEN || "",
};

// ─── CSRF (double-submit) ────────────────────────────────────────────────────
//
// The app's CSRF contract (server/middleware/csrf.ts): on safe methods the
// server issues a `csrf_token` cookie, and every mutating request must
// mirror that value back in the `x-csrf-token` header. The CJ/E2E suites
// carry the same cookie+header pair. Without it every POST in this script
// died 403 "CSRF token validation failed" before reaching a handler
// (k6-slo-run-2026-12.md, diagnosis D-3). Each VU bootstraps its token once
// from a GET response's Set-Cookie and reuses it for its POST legs; if no
// token was issued, postHeaders() falls back to HEADERS and the POST checks
// fail loudly on the resulting 403.
let csrfToken = "";
function postHeaders() {
  if (!csrfToken) {
    const boot = http.get(`${BASE_URL}/api/dashboard/stats`, { headers: HEADERS });
    const issued = boot.cookies && boot.cookies["csrf_token"];
    if (issued && issued.length > 0 && issued[0].value) {
      csrfToken = issued[0].value;
    }
  }
  if (!csrfToken) return HEADERS;
  const cookie = AUTH_COOKIE
    ? `${AUTH_COOKIE}; csrf_token=${csrfToken}`
    : `csrf_token=${csrfToken}`;
  return { ...HEADERS, Cookie: cookie, "X-CSRF-Token": csrfToken };
}

// ─── Custom metrics ───────────────────────────────────────────────────────────

const errorRate = new Rate("error_rate");
const leadListTrend = new Trend("lead_list_p95");
const dashboardTrend = new Trend("dashboard_stats_p95");
const searchTrend = new Trend("search_p95");
const aiChatTrend = new Trend("ai_chat_p95");
const marketplaceListingTrend = new Trend("marketplace_listing_p95");
const marketplaceBidTrend = new Trend("marketplace_bid_p95");
const marketplaceFlowTrend = new Trend("marketplace_flow_p95");
// Sample counters: a Trend with zero samples passes its p(95) threshold
// vacuously, which is how the marketplace flow "passed" the 2026-12-04 run
// while aborting at its first step on every iteration (diagnosis D-2). The
// count>0 thresholds below make zero marketplace samples a loud failure.
const marketplaceListingSamples = new Counter("marketplace_listing_samples");
const marketplaceFlowSamples = new Counter("marketplace_flow_samples");

// ─── Test scenarios ───────────────────────────────────────────────────────────

export const options = {
  scenarios: {
    // Smoke test: 5 VUs for 30s — basic sanity check
    smoke: {
      executor: "constant-vus",
      vus: 5,
      duration: "30s",
      tags: { scenario: "smoke" },
    },
    // Load test: ramp to 50 VUs over 2 min, hold 3 min, ramp down
    load: {
      executor: "ramping-vus",
      startVUs: 0,
      stages: [
        { duration: "2m", target: 50 },
        { duration: "3m", target: 50 },
        { duration: "1m", target: 0 },
      ],
      tags: { scenario: "load" },
    },
    // Spike test: sudden 100 VU spike for 30s
    spike: {
      executor: "constant-vus",
      vus: 100,
      duration: "30s",
      startTime: "7m", // after load test
      tags: { scenario: "spike" },
    },
  },

  thresholds: {
    http_req_duration: [
      "p(95)<500", // 95th percentile < 500ms for all requests
    ],
    "http_req_duration{endpoint:ai}": [
      "p(95)<2000", // AI endpoints get 2s budget
    ],
    "http_req_duration{endpoint:marketplace}": [
      "p(95)<800", // marketplace endpoints < 800ms
    ],
    error_rate:              ["rate<0.01"], // < 1% error rate
    http_req_failed:         ["rate<0.01"],
    marketplace_listing_p95: ["p(95)<800"],
    marketplace_bid_p95:     ["p(95)<1000"],
    marketplace_flow_p95:    ["p(95)<2000"],
    marketplace_listing_samples: ["count>0"], // never pass on 0 samples
    marketplace_flow_samples:    ["count>0"], // never pass on 0 samples
  },
};

// ─── Test scenarios ───────────────────────────────────────────────────────────

export default function () {
  group("Dashboard", () => {
    const res = http.get(`${BASE_URL}/api/dashboard/stats`, { headers: HEADERS });
    check(res, { "dashboard 200": r => r.status === 200 });
    errorRate.add(res.status !== 200);
    dashboardTrend.add(res.timings.duration);
    sleep(0.5);
  });

  group("Lead List", () => {
    const res = http.get(`${BASE_URL}/api/leads?limit=50`, { headers: HEADERS });
    check(res, {
      "leads 200": r => r.status === 200,
      "leads returns array": r => {
        try {
          const body = JSON.parse(r.body);
          // The API's actual envelope is { data: [...] } (diagnosis D-4);
          // bare-array / .leads shapes stay accepted for older surfaces.
          return Array.isArray(body?.data) || Array.isArray(body) || Array.isArray(body?.leads);
        } catch {
          return false;
        }
      },
    });
    errorRate.add(res.status !== 200);
    leadListTrend.add(res.timings.duration);
    sleep(0.3);
  });

  group("Property List", () => {
    const res = http.get(`${BASE_URL}/api/properties?limit=50`, { headers: HEADERS });
    check(res, { "properties 200": r => r.status === 200 });
    errorRate.add(res.status !== 200);
    sleep(0.3);
  });

  group("Full-Text Search", () => {
    const queries = ["smith", "texas", "APN 123", "agricultural"];
    const q = queries[Math.floor(Math.random() * queries.length)];
    const res = http.get(`${BASE_URL}/api/search?q=${encodeURIComponent(q)}&limit=20`, {
      headers: HEADERS,
    });
    check(res, { "search 200": r => r.status === 200 });
    errorRate.add(res.status !== 200);
    searchTrend.add(res.timings.duration);
    sleep(0.5);
  });

  group("Deal List", () => {
    const res = http.get(`${BASE_URL}/api/deals?limit=20`, { headers: HEADERS });
    check(res, { "deals 200": r => r.status === 200 });
    errorRate.add(res.status !== 200);
    sleep(0.3);
  });

  group("Health Check", () => {
    const res = http.get(`${BASE_URL}/api/health/cached`);
    check(res, { "health 200": r => r.status === 200 });
    sleep(1);
  });

  // AI endpoint (rate-limited — only some VUs hit it)
  if (Math.random() < 0.1) {
    group("AI Chat", () => {
      const payload = JSON.stringify({
        message: "What are the key metrics I should review today?",
        context: "quick",
      });
      const res = http.post(`${BASE_URL}/api/ai/chat`, payload, {
        headers: { ...postHeaders(), endpoint: "ai" },
        tags: { endpoint: "ai" },
        timeout: "30s",
      });
      check(res, { "ai chat 200": r => r.status === 200 || r.status === 429 });
      if (res.status === 200) {
        aiChatTrend.add(res.timings.duration);
      }
    });
  }

  // ── Marketplace: listing browse ───────────────────────────────────────────
  group("Marketplace Listings", () => {
    // Literal query string: k6's goja runtime has no URL-search-params
    // global — the verbatim script threw on every iteration (Run 1).
    const res = http.get(
      `${BASE_URL}/api/marketplace/listings?limit=20&status=active&sort=listed_at&order=desc`,
      { headers: HEADERS, tags: { endpoint: "marketplace" } }
    );
    // Non-vacuous: a 404 FEATURE_NOT_AVAILABLE means the fixture org lacks
    // the marketplace module — that is a failed leg, not a pass, and it
    // must not feed the listing trend or leave the sample counter at a
    // "passing" zero. Samples are counted ONLY on a real 200, and the
    // count>0 threshold on marketplace_listing_samples fails the run when
    // no listing sample was ever recorded.
    const moduleUnavailable =
      res.status === 404 && typeof res.body === "string" && res.body.includes("FEATURE_NOT_AVAILABLE");
    check(res, {
      "marketplace listings 200": r => r.status === 200,
      "marketplace module available": () => !moduleUnavailable,
      "marketplace listings has data": r => {
        try {
          const body = JSON.parse(r.body);
          return Array.isArray(body) || Array.isArray(body?.listings) || body?.total !== undefined;
        } catch {
          return false;
        }
      },
    });
    if (res.status === 200) {
      marketplaceListingSamples.add(1);
      marketplaceListingTrend.add(res.timings.duration);
    }
    errorRate.add(res.status >= 500 || moduleUnavailable);
    sleep(0.3);
  });

  // ── Marketplace: single listing detail ───────────────────────────────────
  group("Marketplace Listing Detail", () => {
    // Use a static listing ID for repeatability; swap for dynamic if needed
    const listingId = Math.floor(Math.random() * 50) + 1;
    const res = http.get(
      `${BASE_URL}/api/marketplace/listings/${listingId}`,
      { headers: HEADERS, tags: { endpoint: "marketplace" } }
    );
    check(res, {
      "listing detail 200 or 404": r => r.status === 200 || r.status === 404,
      "listing detail < 500ms": r => r.timings.duration < 500,
    });
    errorRate.add(res.status >= 500);
    marketplaceListingTrend.add(res.timings.duration);
    sleep(0.2);
  });

  // ── Marketplace: bidding (sampled — 20% of VUs) ───────────────────────────
  if (Math.random() < 0.2) {
    group("Marketplace Bid", () => {
      const listingId = Math.floor(Math.random() * 50) + 1;
      const bidPayload = JSON.stringify({
        listingId,
        amount: Math.floor(Math.random() * 500_000) + 100_000,
        message: "Interested in this parcel. Please contact me.",
      });
      const res = http.post(
        `${BASE_URL}/api/marketplace/listings/${listingId}/bids`,
        bidPayload,
        {
          headers: postHeaders(),
          tags: { endpoint: "marketplace" },
          timeout: "15s",
        }
      );
      check(res, {
        "bid 200/201 or auth error": r =>
          r.status === 200 ||
          r.status === 201 ||
          r.status === 401 ||
          r.status === 403 ||
          r.status === 422,
      });
      // Only count as error on server failures
      errorRate.add(res.status >= 500);
      marketplaceBidTrend.add(res.timings.duration);
      sleep(0.5);
    });
  }

  // ── Marketplace: full flow (browse → detail → bid) — 10% of VUs ──────────
  if (Math.random() < 0.1) {
    group("Marketplace Full Flow", () => {
      const flowStart = Date.now();

      // Step 1: Search listings
      const searchRes = http.get(
        `${BASE_URL}/api/marketplace/listings?limit=10&status=active`,
        { headers: HEADERS, tags: { endpoint: "marketplace" } }
      );
      if (searchRes.status !== 200) {
        // Loud, not vacuous: the failed step is a failed check, and no flow
        // sample is recorded — the count>0 threshold on
        // marketplace_flow_samples fails the run if NO flow ever completes.
        check(searchRes, {
          "flow: listings step ok": r => r.status === 200,
        });
        errorRate.add(true);
        return;
      }
      errorRate.add(false);
      marketplaceListingSamples.add(1);

      let listingId = 1;
      try {
        const body = JSON.parse(searchRes.body);
        const listings = Array.isArray(body) ? body : (body?.listings ?? body?.data ?? []);
        if (listings.length > 0) {
          listingId = listings[Math.floor(Math.random() * listings.length)].id ?? 1;
        }
      } catch { /* use default */ }

      sleep(0.2);

      // Step 2: View listing detail
      const detailRes = http.get(
        `${BASE_URL}/api/marketplace/listings/${listingId}`,
        { headers: HEADERS, tags: { endpoint: "marketplace" } }
      );
      check(detailRes, {
        "flow: detail ok": r => r.status === 200 || r.status === 404,
      });

      sleep(0.3);

      // Step 3: Place bid
      const bidRes = http.post(
        `${BASE_URL}/api/marketplace/listings/${listingId}/bids`,
        JSON.stringify({ listingId, amount: 250_000 }),
        { headers: postHeaders(), tags: { endpoint: "marketplace" }, timeout: "15s" }
      );
      check(bidRes, {
        "flow: bid submitted": r => r.status < 500,
      });

      const flowDuration = Date.now() - flowStart;
      marketplaceFlowSamples.add(1);
      marketplaceFlowTrend.add(flowDuration);
      sleep(0.5);
    });
  }
}

export function handleSummary(data) {
  return {
    "tests/load/results/baseline-summary.json": JSON.stringify(data, null, 2),
    stdout: textSummary(data, { indent: " ", enableColors: true }),
  };
}

// k6 built-in text summary helper
function textSummary(data, opts) {
  const { indent = "", enableColors = false } = opts || {};
  const lines = ["Eighty Chains Load Test Summary", "========================"];
  lines.push(`Total requests: ${data.metrics.http_reqs?.values?.count ?? 0}`);
  lines.push(`Error rate: ${((data.metrics.http_req_failed?.values?.rate ?? 0) * 100).toFixed(2)}%`);
  lines.push(`p95 response: ${(data.metrics.http_req_duration?.values?.["p(95)"] ?? 0).toFixed(0)}ms`);
  return lines.join("\n");
}
