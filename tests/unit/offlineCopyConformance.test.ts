/**
 * EL-P6-E copy conformance — memo E §4B items 1–7 (Option B, launch-quiet;
 * decided 2026-11-29, recommend-proceed §4E).
 *
 * The in-app offline copy must say only what is proven: changes are KEPT ON
 * THIS DEVICE and are sent when the user reconnects WITH ACREOS OPEN. The
 * pre-conformance copy promised automatic sync ("will save automatically",
 * "they'll sync when you're back", "Saved offline — will sync when online"),
 * which no proof leg supports. These pins keep the conformed strings exact
 * and the old promises out.
 *
 * Item 7: the service worker (post-OFF-DEF) posts OFFLINE_SYNC_AUTH_BLOCKED;
 * use-pwa must answer it with the sign-in toast, or the message is a dead
 * letter and an auth-blocked queue looks identical to a synced one.
 */
import { KEPT_NOT_RECORDED } from "../../client/src/hooks/useOfflineSync";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(__dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const installPrompt = read("client/src/components/pwa-install-prompt.tsx");
const indicator = read("client/src/components/offline-indicator.tsx");
const driveMode = read("client/src/components/mobile/DriveMode.tsx");
const courthouse = read("client/src/components/mobile/CourthouseMode.tsx");
const sw = read("client/public/sw.js");
const usePwa = read("client/src/hooks/use-pwa.ts");

describe("EL-P6-E §4B items 1–2 — install prompt makes no offline promise", () => {
  it("the Android branch carries the iOS branch's subtitle verbatim", () => {
    expect(installPrompt).toContain("Opens full-screen and launches like an app — no App Store needed.");
    expect(installPrompt).not.toContain("with offline access");
  });

  it("the 'works offline' benefit line is gone", () => {
    expect(installPrompt).not.toContain("Works offline for what you");
  });
});

describe("EL-P6-E §4B item 3 — offline indicator", () => {
  it("queued changes are 'kept on this device', with the reopen-to-send instruction", () => {
    expect(indicator).toContain("kept on this device. Reconnect and open RangeMeridian to send them.");
    // 2026-12-31: "Changes you make now are kept" was true of four saves and
    // false of every other one, so the sentence names them.
    expect(indicator).toContain(
      "Drive stops, courthouse results and logged calls and texts are kept on this device until you reconnect. Other changes won't save.",
    );
    expect(indicator).not.toContain("Changes you make now are kept");
    expect(indicator).not.toContain("they'll sync when you're back");
    expect(indicator).not.toContain("Changes will sync when reconnected.");
  });
});

describe("EL-P6-E §4B item 4 — DriveMode queued tail", () => {
  it("QUEUED_TAIL is the conformed sentence (toast + notice inherit it)", () => {
    expect(driveMode).toContain(
      'QUEUED_TAIL = "will be sent when this phone is back online with RangeMeridian open — check Leads afterwards to confirm."',
    );
    expect(driveMode).not.toContain("will save automatically");
  });
});

describe("EL-P6-E §4B item 5 — CourthouseMode", () => {
  it("the queued toast says kept-on-this-phone, not recorded yet", () => {
    // 2026-12-31: one wording, shared with the auction worksheet's own bid buttons.
    expect(KEPT_NOT_RECORDED).toEqual({
      title: "Kept on this phone — not recorded yet",
      description: "Reopen RangeMeridian with signal to send it. If it's refused then, you'll be told.",
    });
    expect(courthouse).toContain("toast(KEPT_NOT_RECORDED)");
  });

  it("the completion + status lines use the conformed wording", () => {
    expect(courthouse).toContain("Actions kept on this phone are sent when you reconnect with RangeMeridian open.");
    expect(courthouse).toContain("Offline — actions are kept on this phone until you reconnect");
    expect(courthouse).not.toContain("Actions saved offline are recorded when you reconnect.");
  });
});

describe("EL-P6-E §4B item 6 — service worker 202 receipt (landed after OFF-DEF, never alongside)", () => {
  it("the queued receipt message is the conformed one", () => {
    expect(sw).toContain("message: 'Kept on this device — not yet saved to RangeMeridian'");
    expect(sw).not.toContain("Saved offline — will sync when online");
  });
});

describe("EL-P6-E §4B item 7 — the AUTH_BLOCKED message has a listener", () => {
  it("use-pwa answers OFFLINE_SYNC_AUTH_BLOCKED with the sign-in toast", () => {
    expect(sw).toContain("OFFLINE_SYNC_AUTH_BLOCKED");
    expect(usePwa).toContain('event.data?.type === "OFFLINE_SYNC_AUTH_BLOCKED"');
    expect(usePwa).toContain("Sign in again to finish syncing your saved changes");
  });
});
