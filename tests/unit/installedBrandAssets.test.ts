/**
 * One Eighty Chains mark, and every image that ships actually carries it.
 *
 * Rewritten 2026-12-21: the product was renamed and got a new logo. The rules
 * are the ones this file always held (one geometry in every carrier, every
 * referenced image present at its declared size in the current identity), now
 * for the new mark, and the population grew: the iOS, Android and desktop
 * images, the share card and the email logo had no check at all.
 *
 *   - mark: the land path AND the lit-parcel path appear verbatim in every
 *     static carrier, with exactly ONE lit parcel, painted the logo's lime.
 *   - name: always the outlined lettering, never live text; the 4 KB path is in
 *     the server's copy and the hosted SVG, never in a browser bundle.
 *   - assets: each PNG has the right size, ground, land and lit parcel.
 *   - the old drawings appear nowhere in the app.
 *
 * Mutation probes: change one coordinate in favicon.svg; light a second parcel
 * in eighty-chains-mark.svg; import EIGHTY_CHAINS_NAME_PATH in the client;
 * restore one old iOS splash from git; put a letter tile back in LandingNav.
 */
import { describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { EIGHTY_CHAINS_MARK_PATHS } from "../../client/src/components/eighty-chains-logo";
import { EIGHTY_CHAINS_NAME_PATH, LIT_PARCEL_COLOR, LOGO_FOREST, LOGO_LIMESTONE } from "../../shared/brandLogo";
import { COLORWAYS } from "../../shared/appearance";
import { stripComments } from "../helpers/stripComments";
import { REPO_SWEEP_TIMEOUT_MS } from "../helpers/sweepBudget";

vi.setConfig({ testTimeout: REPO_SWEEP_TIMEOUT_MS });

const ROOT = path.resolve(__dirname, "../..");
const PUB = path.join(ROOT, "client/public");
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), "utf8");
const fieldstone = COLORWAYS.find((c) => c.id === "fieldstone")!;

const { land, parcel } = EIGHTY_CHAINS_MARK_PATHS;
const count = (src: string, needle: string) => src.split(needle).length - 1;

function filesUnder(dir: string, ext: RegExp): string[] {
  return (fs.readdirSync(path.join(ROOT, dir), { recursive: true }) as string[])
    .map((f) => path.join(dir, f))
    .filter((f) => ext.test(f) && !f.includes("node_modules"));
}

describe("one mark", () => {
  const carriers = [
    "client/public/favicon.svg",
    "client/public/favicon-maskable.svg",
    "client/public/images/eighty-chains-mark.svg",
    "client/public/images/eighty-chains-logo.svg",
    "scripts/generate-icons.mjs",
  ];
  for (const file of carriers) {
    it(`${file} draws the land and exactly one lit parcel`, () => {
      const src = read(file);
      expect(count(src, `d="${land}"`)).toBe(1);
      expect(count(src, `d="${parcel}"`)).toBe(1);
      expect(src).toContain(`<path d="${parcel}" fill="${LIT_PARCEL_COLOR}"/>`);
      expect(count(src.toUpperCase(), LIT_PARCEL_COLOR), "one lit parcel, no more").toBe(1);
    });
  }

  it("the logo colors are the kit's, and the ground is Fieldstone's rail", () => {
    expect(LIT_PARCEL_COLOR).toBe("#BFE04A");
    expect(LOGO_FOREST).toBe(fieldstone.light.rail.toUpperCase());
  });

  it("the headers render the shared logo, not a letter tile or typed name", () => {
    for (const file of [
      "client/src/pages/landing/LandingNav.tsx",
      "client/src/pages/landing/Footer.tsx",
      "client/src/pages/onboarding-v2.tsx",
      "client/src/components/layout-sidebar.tsx",
    ]) {
      const src = stripComments(read(file));
      expect(src, file).toContain("<EightyChainsLogo");
      expect(src, file).not.toMatch(/logo-mark[^>]*>\s*A\s*</);
    }
    const loader = stripComments(read("client/src/components/page-loader.tsx"));
    expect(loader).toContain("<EightyChainsMark");
    expect(loader).not.toMatch(/>\s*A\s*</);
  });

  it("the hosted logo and the server draw the same outlined name", () => {
    const svg = read("client/public/images/eighty-chains-logo.svg");
    const name = /<path id="name"[^>]*\bd="([^"]+)"/.exec(svg) ?? /<path[^>]*\bd="([^"]+)"[^>]*id="name"/.exec(svg);
    expect(name?.[1]).toBe(EIGHTY_CHAINS_NAME_PATH);
    expect(svg).not.toMatch(/<text/);
    expect(read("client/src/components/eighty-chains-logo.tsx")).toContain("/images/eighty-chains-logo.svg#name");
  });

  it("no client module pulls the name's outlines into a browser bundle", () => {
    const files = filesUnder("client/src", /\.tsx?$/);
    expect(files.length).toBeGreaterThan(600);
    const offenders = files.filter((f) => {
      const src = stripComments(read(f));
      return src.includes("EIGHTY_CHAINS_NAME_PATH") || src.includes(EIGHTY_CHAINS_NAME_PATH.slice(0, 40)) || /import \* as \w+ from "@shared\/brandLogo"/.test(src);
    });
    expect(offenders).toEqual([]);
  });

  it("the old marks are gone from everything that ships", () => {
    // The two lines the retired mark was drawn with, its component and file.
    const OLD = [/M3\.5 27 L13\.4 5|M10\.6 27 L17\.3 12\.6/, /ACREOS_MARK_PATHS|AcreosMark|AcreosLogo/, /components\/acreos-logo|images\/acreos-mark/, /#C45C3E/i];
    const files = [
      ...filesUnder("client", /\.(tsx?|css|html|svg|json)$/),
      ...filesUnder("server", /\.ts$/),
      ...filesUnder("shared", /\.ts$/),
      ...filesUnder("scripts", /\.(mjs|js|ts)$/),
    ];
    expect(files.length).toBeGreaterThan(1500);
    expect(files.filter((f) => OLD.some((re) => re.test(read(f))))).toEqual([]);
    for (const f of ["client/src/components/acreos-logo.tsx", "client/public/images/acreos-mark.svg"]) {
      expect(fs.existsSync(path.join(ROOT, f)), f).toBe(false);
    }
  });
});

const hex = (rgb: number[]) => "#" + rgb.slice(0, 3).map((c) => c.toString(16).padStart(2, "0")).join("").toUpperCase();
async function pixel(file: string, left: number, top: number): Promise<string> {
  const data = await sharp(fs.readFileSync(file)).ensureAlpha().extract({ left, top, width: 1, height: 1 }).raw().toBuffer();
  return data[3] === 0 ? "clear" : hex([...data]);
}

/**
 * Finds the lit parcel by its color, then checks the mark around it: a square
 * blob where the parcel is, land where the parcels beside it are. An old image
 * has no lime square, so it fails here whatever its corner color is.
 */
async function expectCurrentMark(file: string, landColor: string) {
  const { data, info } = await sharp(fs.readFileSync(file)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => {
    const i = (Math.round(y) * info.width + Math.round(x)) * 4;
    return hex([data[i], data[i + 1], data[i + 2]]);
  };
  let [x0, y0, x1, y1, n] = [Infinity, Infinity, -1, -1, 0];
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      if (at(x, y) !== LIT_PARCEL_COLOR) continue;
      x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); n++;
    }
  }
  expect(n, `${file}: no lit parcel — run node scripts/generate-icons.mjs`).toBeGreaterThan(0);
  const [w, h] = [x1 - x0 + 1, y1 - y0 + 1];
  // A solid square (scaling may soften a corner pixel). A second lit parcel
  // would stretch the box far past the pixels in it.
  expect(w * h - n, `${file}: more than one lit parcel`).toBeLessThanOrEqual(2);
  expect(Math.abs(w - h), `${file}: the lit parcel is not square`).toBeLessThanOrEqual(1);
  // One mark unit in pixels (the parcel is 6.5 units), then two land parcels.
  const u = w / 6.5;
  const [cx, cy] = [x0 + w / 2, y0 + h / 2];
  expect(at(cx - 12.75 * u, cy - 4.25 * u), `${file}: land, top left`).toBe(landColor);
  expect(at(cx + 4.25 * u, cy + 12.75 * u), `${file}: land, bottom right`).toBe(landColor);
}

describe("every referenced installed image exists, at size, in the current identity", () => {
  const manifest = JSON.parse(read("client/public/manifest.json"));
  const html = read("client/index.html");
  const refs = new Map<string, { w: number; h: number; kind: "icon" | "splash" }>();
  for (const icon of manifest.icons) {
    if (!icon.src.endsWith(".png")) continue;
    const [w, h] = icon.sizes.split("x").map(Number);
    refs.set(icon.src.replace(/^\//, ""), { w, h, kind: "icon" });
  }
  for (const m of html.matchAll(/<link\s+rel="apple-touch-icon"[^>]*href="\/([^"]+\.png)"/g)) refs.set(m[1], { w: 180, h: 180, kind: "icon" });
  for (const m of html.matchAll(/rel="apple-touch-startup-image"[^>]*href="\/([^"]+?(\d+)x(\d+)\.png)"/g)) {
    refs.set(m[1], { w: Number(m[2]), h: Number(m[3]), kind: "splash" });
  }

  it("found the population (manifest icons + touch icon + launch images)", () => {
    expect([...refs.values()].filter((r) => r.kind === "splash").length).toBeGreaterThanOrEqual(8);
    expect([...refs.values()].filter((r) => r.kind === "icon").length).toBeGreaterThanOrEqual(5);
  });

  for (const [file, ref] of refs) {
    it(`${file} is ${ref.w}×${ref.h} and current`, async () => {
      const full = path.join(PUB, file);
      expect(fs.existsSync(full), `${file} is referenced but missing — run node scripts/generate-icons.mjs`).toBe(true);
      const meta = await sharp(full).metadata();
      expect([meta.width, meta.height]).toEqual([ref.w, ref.h]);
      const expected = ref.kind === "splash" ? fieldstone.light.page : fieldstone.light.rail;
      expect(await pixel(full, 0, 0), `${file} corner is not the Fieldstone ${ref.kind === "splash" ? "limestone" : "forest"} — stale image`).toBe(expected.toUpperCase());
      await expectCurrentMark(full, ref.kind === "splash" ? LOGO_FOREST : LOGO_LIMESTONE);
    });
  }

  it("manifest colours are the Fieldstone identity", () => {
    expect(manifest.theme_color).toBe(fieldstone.light.rail);
    expect(manifest.background_color).toBe(fieldstone.light.page);
  });
});

describe("the iOS, Android and desktop images carry the current mark", () => {
  const ios = filesUnder("ios/App/App/Assets.xcassets", /\.png$/);
  const android = filesUnder("android/app/src/main/res", /\.png$/);
  const DENSITY: Record<string, number> = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
  const SPLASH: Record<string, [number, number]> = {
    mdpi: [320, 480], hdpi: [480, 800], xhdpi: [720, 1280], xxhdpi: [960, 1600], xxxhdpi: [1280, 1920],
  };
  function expectedSize(f: string): [number, number] {
    const name = path.basename(f);
    if (name.startsWith("AppIcon-512@2x")) return [1024, 1024];
    if (name.startsWith("splash-2732x2732")) return [2732, 2732];
    const d = /-(\w*dpi)$/.exec(path.basename(path.dirname(f)))?.[1];
    if (name === "splash.png") {
      if (!d) return [480, 320];
      const [w, h] = SPLASH[d];
      return f.includes("-land-") ? [h, w] : [w, h];
    }
    const px = (name === "ic_launcher_foreground.png" ? 108 : 48) * DENSITY[d!];
    return [px, px];
  }

  it("found the population", () => {
    expect(ios.length).toBe(4);
    expect(android.length).toBe(26);
  });

  for (const f of [...ios, ...android]) {
    it(`${f} is current`, async () => {
      const full = path.join(ROOT, f);
      const meta = await sharp(fs.readFileSync(full)).metadata();
      expect([meta.width, meta.height]).toEqual(expectedSize(f));
      const splash = path.basename(f).startsWith("splash");
      const shaped = path.basename(f).startsWith("ic_launcher");
      if (!shaped) expect(meta.hasAlpha, "stores refuse an icon with transparency").toBe(false);
      expect(await pixel(full, 0, 0)).toBe(shaped ? "clear" : splash ? fieldstone.light.page.toUpperCase() : LOGO_FOREST);
      await expectCurrentMark(full, splash ? LOGO_FOREST : LOGO_LIMESTONE);
    });
  }

  it("the Android adaptive icon and both native launch screens use the kit's grounds", async () => {
    expect(read("android/app/src/main/res/values/ic_launcher_background.xml")).toContain(`>${LOGO_FOREST}<`);
    expect(read("android/app/src/main/res/values/splash_background.xml")).toContain(`>${fieldstone.light.page.toUpperCase()}<`);
    const { default: cap } = await import("../../capacitor.config");
    expect(cap.plugins?.SplashScreen?.backgroundColor).toBe(fieldstone.light.page.toUpperCase());
    expect(cap.plugins?.StatusBar?.backgroundColor).toBe(LOGO_FOREST);
    expect(cap.plugins?.LocalNotifications?.iconColor).toBe(LOGO_FOREST);
  });

  it("every icon the desktop shell names is real and current", async () => {
    const conf = JSON.parse(read("src-tauri/tauri.conf.json"));
    const icons: string[] = conf.bundle.icon;
    expect(icons).toContain(conf.app.trayIcon.iconPath);
    const sizes: Record<string, number> = { "icons/32x32.png": 32, "icons/128x128.png": 128, "icons/128x128@2x.png": 256 };
    let pngs = 0;
    for (const icon of icons) {
      const full = path.join(ROOT, "src-tauri", icon);
      const buf = fs.readFileSync(full);
      if (icon.endsWith(".png")) {
        const meta = await sharp(buf).metadata();
        expect([meta.width, meta.height, meta.hasAlpha], icon).toEqual([sizes[icon], sizes[icon], true]);
        await expectCurrentMark(full, LOGO_LIMESTONE);
        pngs++;
      } else if (icon.endsWith(".icns")) {
        expect(buf.toString("latin1", 0, 4)).toBe("icns");
        expect(buf.readUInt32BE(4), "declared length").toBe(buf.length);
        const widths: number[] = [];
        for (let at = 8; at < buf.length; at += buf.readUInt32BE(at + 4)) {
          const part = buf.subarray(at + 8, at + buf.readUInt32BE(at + 4));
          widths.push((await sharp(part).metadata()).width!);
        }
        expect(widths).toEqual([32, 64, 128, 256, 256, 512, 512, 1024]);
        // The first layer is the same drawing as the 32px PNG.
        const first = buf.subarray(16, 8 + buf.readUInt32BE(12));
        expect(first.equals(fs.readFileSync(path.join(ROOT, "src-tauri/icons/32x32.png")))).toBe(true);
      } else {
        expect([buf.readUInt16LE(0), buf.readUInt16LE(2), buf.readUInt16LE(4)], ".ico header").toEqual([0, 1, 6]);
        const entry = (i: number) => ({ px: buf[6 + 16 * i] || 256, len: buf.readUInt32LE(14 + 16 * i), at: buf.readUInt32LE(18 + 16 * i) });
        expect([0, 1, 2, 3, 4, 5].map((i) => entry(i).px)).toEqual([32, 16, 24, 48, 64, 256]);
        const big = entry(5);
        expect(big.at + big.len, "the last layer ends the file").toBe(buf.length);
        expect(buf.subarray(big.at).equals(fs.readFileSync(path.join(ROOT, "src-tauri/icons/128x128@2x.png")))).toBe(true);
      }
    }
    expect(pngs).toBe(3);
  });
});

describe("the share card and the email logo", () => {
  it("every page that sets a share image uses the card, at the declared size", async () => {
    const html = read("client/index.html");
    const file = /property="og:image" content="[^"]*(\/images\/[^"]+)"/.exec(html)?.[1];
    expect(file).toBe("/images/eighty-chains-share.png");
    expect(/name="twitter:image" content="[^"]*(\/images\/[^"]+)"/.exec(html)?.[1]).toBe(file);
    expect(read("client/src/components/seo/OpenGraph.tsx")).toContain(file);
    const meta = await sharp(path.join(PUB, file!)).metadata();
    const declared = ["width", "height"].map((k) => Number(new RegExp(`og:image:${k}" content="(\\d+)"`).exec(html)?.[1]));
    expect([meta.width, meta.height]).toEqual(declared);
    expect(await pixel(path.join(PUB, file!), 0, 0)).toBe(LOGO_FOREST);
    await expectCurrentMark(path.join(PUB, file!), LOGO_LIMESTONE);
  });

  it("the email logo is the green logo on white, and email uses it", async () => {
    const { emailLogoHtml } = await import("../../server/utils/emailLogo");
    const html = emailLogoHtml();
    const [, src, w, h] = /src="https?:\/\/[^/"]+(\/[^"]+)" width="(\d+)" height="(\d+)" alt="Eighty Chains"/.exec(html) ?? [];
    const file = path.join(PUB, src);
    const meta = await sharp(file).metadata();
    expect(meta.width! / meta.height!).toBeCloseTo(Number(w) / Number(h), 1);
    expect(await pixel(file, meta.width! - 1, 0)).toBe("#FFFFFF");
    await expectCurrentMark(file, LOGO_FOREST);
    for (const f of ["server/services/emailRegistry.ts", "server/services/emailService.ts"]) {
      expect(stripComments(read(f)), f).toContain("${emailLogoHtml()}");
    }
  });
});
