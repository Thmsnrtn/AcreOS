/**
 * Vitest global setup
 *
 * Runs before each test file. Sets NODE_ENV and provides
 * shared utilities for integration tests.
 */

process.env.NODE_ENV = "test";
process.env.SESSION_SECRET = "test-session-secret";
process.env.ENCRYPTION_KEY = "test-encryption-key-32-bytes-long!!";
process.env.FOUNDER_EMAIL = "thmsnrtn@gmail.com";
process.env.FOUNDER_EMAILS = "founder@test.com";
// Dummy DATABASE_URL so db.ts module doesn't throw on import.
// Actual DB calls should be mocked in individual tests.
process.env.DATABASE_URL = "postgresql://test:test@localhost:5432/acreos_test";

// The sidebar route-hiding registry ships as served data in the browser:
// the Vite plugin inlines client/src/lib/sidebar-hidden-routes-data.json
// into both SPA shells as window.__SIDEBAR_HIDDEN_ROUTES__ before the
// bundle runs, and client/src/lib/sidebar-hidden-routes-runtime.ts reads
// it at module init. Seed the same global here, from the same committed
// asset, so component tests resolve against the real registry exactly as
// a served shell presents it.
import { readFileSync } from "node:fs";
import path from "node:path";
(globalThis as Record<string, unknown>).__SIDEBAR_HIDDEN_ROUTES__ = JSON.parse(
  readFileSync(
    path.resolve(__dirname, "../client/src/lib/sidebar-hidden-routes-data.json"),
    "utf8",
  ),
);

// The persona vocabulary table ships as served data on the same
// discipline: the Vite plugin inlines
// client/src/lib/persona-vocabulary-data.json into both SPA shells as
// window.__PERSONA_VOCABULARY__ before the bundle runs, and
// client/src/lib/personaVocabulary-runtime.ts reads it at module init.
// Seed the same global here, from the same committed asset, so
// component tests resolve persona terms against the real table exactly
// as a served shell presents them.
(globalThis as Record<string, unknown>).__PERSONA_VOCABULARY__ = JSON.parse(
  readFileSync(
    path.resolve(__dirname, "../client/src/lib/persona-vocabulary-data.json"),
    "utf8",
  ),
);
