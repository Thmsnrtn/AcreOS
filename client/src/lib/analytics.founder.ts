/**
 * The founder console's analytics surface: the same exports as
 * `./analytics`, and every one of them does nothing.
 *
 * Founder ruling 2026-12-20 (#1043 7889212889, bundle Slice 2 option A): the
 * founder console does not load PostHog. It has one user, and posthog-js was
 * ~105 KB of its entry chunk. The founder build (vite.founder.config.ts →
 * buildConfig("founder")) resolves every import of `client/src/lib/analytics.ts`
 * to this file instead (`founderNoAnalyticsPlugin` in vite.config.ts), so
 * shared modules such as `use-auth` and `lib/telemetry` keep their imports and
 * simply record nothing in the founder console. The customer build is
 * untouched. Sentry error reporting stays in both.
 *
 * Keep the export list identical to ./analytics.ts. A missing export would
 * fail the founder build at link time, and
 * tests/unit/founderConsoleLoadsNoPosthog.test.ts pins parity.
 */
import type { CanonicalEvent } from "./analytics";

export type { CanonicalEvent };

export function initAnalytics(): void {}

export function trackEvent(_name: string, _props?: Record<string, unknown>): void {}

export function trackCanonicalEvent(_name: CanonicalEvent, _props?: Record<string, unknown>): void {}

export function identifyUser(_id: string, _traits?: Record<string, unknown>): void {}

export function resetAnalytics(): void {}
