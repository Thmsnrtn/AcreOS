/**
 * What the real service worker keeps in AIRPLANE MODE and sends afterwards.
 *
 * Until 2026-12-31 it kept every write under /api/leads, so a text typed
 * without signal was answered "202 OK", shown as sent, and went out by itself
 * on reconnecting. It keeps four named saves now; everything else fails.
 */
import { test, expect } from "@playwright/test";

const KEPT = ["POST /api/field-scout/quick-add", "POST /api/leads/5/contact-event", "PATCH /api/conversations/9", "POST /api/tax-researcher/listings/42/bid-log"];
const REFUSED = ["POST /api/leads/5/sms", "POST /api/leads/5/call", "POST /api/leads/bulk-delete", "PUT /api/leads/5"];

test("offline, only the named saves are kept, and only they are sent on reconnecting", async ({ page, context }) => {
  await page.goto("/harness.html");
  await page.evaluate(async () => {
    await navigator.serviceWorker.register("/sw.js");
    await navigator.serviceWorker.ready;
  });
  await page.reload();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);

  await context.setOffline(true);
  const answers = await page.evaluate(async (saves) => {
    const out: Record<string, number | string> = {};
    for (const save of saves) {
      const [method, url] = save.split(" ");
      out[save] = await fetch(url, { method, headers: { "content-type": "application/json" }, body: "{}" })
        .then((r) => r.status, () => "failed");
    }
    return out;
  }, [...KEPT, ...REFUSED]);
  for (const save of KEPT) expect(answers[save], save).toBe(202);
  for (const save of REFUSED) expect(answers[save], save).toBe("failed");

  await context.setOffline(false);
  await page.evaluate(() => navigator.serviceWorker.controller!.postMessage({ type: "REPLAY_OFFLINE_QUEUE" }));
  const received = () => page.evaluate(async () => (await fetch("/__saves")).json() as Promise<string[]>);
  await expect.poll(async () => (await received()).length).toBe(KEPT.length);
  expect(await received()).toEqual(KEPT);
});
