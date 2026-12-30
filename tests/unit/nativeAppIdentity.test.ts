/**
 * The phone app and the desktop app each have ONE identity.
 *
 * An app ID is written in nine places across the config, the iOS project and
 * the Android project, and a build only fails (or worse, ships as a different
 * app) when two of them disagree. This reads every one of them.
 *
 * Mutation probes: change the ID in the Release block of project.pbxproj only;
 * move MainActivity.java back to another package directory; put the old scheme
 * back in tauri.conf.json.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import config from "../../capacitor.config";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");
const all = (src: string, re: RegExp) => [...src.matchAll(re)].map((m) => m[1]);
const TEXT = /\.(ts|json|toml|rs|xml|plist|gradle|java|kt|swift|pbxproj|storyboard|xcconfig|pro|properties|entitlements)$/;
const filesUnder = (dir: string) =>
  (fs.readdirSync(path.join(ROOT, dir), { recursive: true }) as string[]).map((f) => path.join(dir, f)).filter((f) => TEXT.test(f));

const APP_ID = "com.rangemeridian.app";
const NAME = "RangeMeridian";

describe("the phone app", () => {
  it("has one ID in the config, the iOS project and the Android project", () => {
    const gradle = read("android/app/build.gradle");
    const strings = read("android/app/src/main/res/values/strings.xml");
    const sources = filesUnder("android/app/src/main/java").filter((f) => /MainActivity\.(java|kt)$/.test(f));
    const found: Record<string, string[]> = {
      "capacitor.config.ts appId": [config.appId ?? ""],
      "build.gradle namespace": all(gradle, /namespace\s*=?\s*"([^"]+)"/g),
      "build.gradle applicationId": all(gradle, /applicationId\s*=?\s*"([^"]+)"/g),
      "strings.xml package_name": all(strings, /name="package_name">([^<]+)</g),
      "strings.xml custom_url_scheme": all(strings, /name="custom_url_scheme">([^<]+)</g),
      "MainActivity package": sources.flatMap((f) => all(read(f), /^package ([\w.]+)/gm)),
      "MainActivity directory": sources.map((f) => path.dirname(path.relative("android/app/src/main/java", f)).split(path.sep).join(".")),
      "project.pbxproj bundle IDs": [...new Set(all(read("ios/App/App.xcodeproj/project.pbxproj"), /PRODUCT_BUNDLE_IDENTIFIER = "?([^;"]+)"?;/g))],
      "the rollout guide": all(read("docs/mobile/capacitor-rollout.md"), /appId `([^`]+)`/g),
    };
    expect(found).toEqual(Object.fromEntries(Object.keys(found).map((k) => [k, [APP_ID]])));
    // Debug and Release both name it.
    expect(all(read("ios/App/App.xcodeproj/project.pbxproj"), /(PRODUCT_BUNDLE_IDENTIFIER) =/g)).toHaveLength(2);
    expect(read("ios/App/App/Info.plist")).toContain("<string>$(PRODUCT_BUNDLE_IDENTIFIER)</string>");
  });

  it("shows one name", () => {
    const strings = read("android/app/src/main/res/values/strings.xml");
    expect(config.appName).toBe(NAME);
    expect(all(strings, /name="(?:app_name|title_activity_main)">([^<]+)</g)).toEqual([NAME, NAME]);
    expect(all(read("ios/App/App/Info.plist"), /<key>CFBundleDisplayName<\/key>\s*<string>([^<]+)</g)).toEqual([NAME]);
    const asks = all(read("ios/App/App/Info.plist"), /<key>NS\w+UsageDescription<\/key>\s*<string>([^<]+)</g);
    expect(asks.length).toBe(6);
    for (const a of asks) expect(a.startsWith(`${NAME} `), a).toBe(true);
  });
});

describe("the desktop app", () => {
  it("has one ID, name and link scheme", () => {
    const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
    expect(conf.identifier).toBe("com.rangemeridian.desktop");
    expect(conf.productName).toBe(`${NAME} Desktop`);
    expect(conf.app.windows.map((w: { title: string }) => w.title)).toEqual([`${NAME} Desktop`]);
    expect(conf.app.trayIcon.title).toBe(NAME);
    expect(conf.plugins["deep-link"].desktop.schemes).toEqual(["rangemeridian"]);
    expect(conf.bundle.fileAssociations.map((f: { ext: string[] }) => f.ext)).toEqual([["rangemeridian"]]);
    expect(all(read("src-tauri/Cargo.toml"), /^name = "([^"]+)"/gm)).toEqual(["rangemeridian"]);
  });
});

it("no native file still carries the old name, apart from web addresses", () => {
  const files = ["capacitor.config.ts", ...filesUnder("ios"), ...filesUnder("android"), ...filesUnder("src-tauri")];
  expect(files.length).toBeGreaterThan(25);
  const left = files.filter((f) => /acreos/i.test(read(f).replace(/https:\/\/(?:[a-z]+\.)?acreos\.io/g, "")));
  expect(left).toEqual([]);
});
