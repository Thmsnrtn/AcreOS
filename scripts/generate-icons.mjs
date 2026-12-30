#!/usr/bin/env node
/**
 * Rasterize the RangeMeridian logo into EVERY image the products ship: the web
 * app's icons and launch images, the iOS and Android projects' icons and launch
 * images, the desktop shell's icons, the share card and the email logo. Run after editing
 * client/public/favicon.svg, favicon-maskable.svg or images/brand-logo.svg:
 *
 *   node scripts/generate-icons.mjs
 *
 * The target list is DERIVED, not typed: every PNG the web manifest lists
 * (by purpose), every `<link rel="icon" | "apple-touch-icon">` and every
 * `apple-touch-startup-image` in client/index.html, and every app-icon and
 * splash PNG that exists under ios/ and android/, redrawn at the size it has.
 * tests/unit/installedBrandAssets.test.ts checks that each one exists at its
 * declared size and carries the current mark.
 *
 * Static installed assets always carry the default Fieldstone identity.
 */
import sharp from "sharp";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const PUB = resolve(ROOT, "client/public");
const MASTER = readFileSync(resolve(PUB, "favicon.svg"));
const MASKABLE = readFileSync(resolve(PUB, "favicon-maskable.svg"));
const manifest = JSON.parse(readFileSync(resolve(PUB, "manifest.json"), "utf8"));
const html = readFileSync(resolve(ROOT, "client/index.html"), "utf8");

/** Fieldstone launch surface: forest and brass on limestone. */
export const SPLASH_BACKGROUND = "#F8F8F3";
const FOREST = "#123B32";
const LIMESTONE = "#F2F3EB";
// Brass, on a dark ground and on a light one (shared/brandLogo.ts).
const LIT_ON_DARK = "#D2B77C";
const LIT_ON_LIGHT = "#B79A5B";
const markSvg = (land, lit) => `<svg viewBox="0 0 32 32" xmlns="http://www.w3.org/2000/svg">
  <path d="M0 1h6.5v30h-6.5zM8.5 1L15 10.6V31h-6.5zM25.5 1h6.5v30h-6.5z" fill="${land}"/>
  <path d="M23.5 1L17 10.6V31h6.5z" fill="${lit}"/>
</svg>`;
const LOGO = readFileSync(resolve(PUB, "images/brand-logo.svg"), "utf8");

/** The browser-tab sizes. The app icon's margins would leave a 10px mark at
 *  16px, too small to read, so the mark fills more of the tile here. */
function smallTile(px) {
  const m = px <= 16 ? 14 : px * 0.75;
  const at = px <= 16 ? 1.5 : (px - m) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${px} ${px}"><rect width="${px}" height="${px}" fill="${FOREST}"/><svg x="${at}" y="${at}" width="${m}" height="${m}"${markSvg(LIMESTONE, LIT_ON_DARK).slice(4)}</svg>`;
}

/** Render an SVG to exactly w x h (vector-scaled, so edges stay crisp). */
const raster = (svg, w, h) => sharp(Buffer.from(svg), { density: 1200 }).resize(w, h).png().toBuffer();
/** A flat w x h canvas with one image centred on it, `lift` of the height above the middle. */
async function centred({ w, h, background, svg, mw, mh, lift = 0 }) {
  const input = await raster(svg, mw, mh);
  return sharp({ create: { width: w, height: h, channels: 4, background } }).composite([
    { input, left: Math.round((w - mw) / 2), top: Math.round((h - mh) / 2 - h * lift) },
  ]);
}
const splash = (w, h, lift) => {
  const m = Math.round(Math.min(w, h) * 0.28);
  return centred({ w, h, background: SPLASH_BACKGROUND, svg: markSvg(FOREST, LIT_ON_LIGHT), mw: m, mh: m, lift });
};

const targets = new Map(); // out -> { kind, w, h }
const add = (out, kind, w, h) => targets.set(out.replace(/^\//, ""), { kind, w, h });

// 1. Manifest icons (PNG only; the SVG entry is the master itself).
for (const icon of manifest.icons ?? []) {
  if (!icon.src.endsWith(".png")) continue;
  const [w, h] = icon.sizes.split("x").map(Number);
  add(icon.src, icon.purpose === "maskable" ? "maskable" : "icon", w, h);
}
// Shortcut icons reuse manifest PNGs; include any new one they name.
for (const sc of manifest.shortcuts ?? []) {
  for (const icon of sc.icons ?? []) {
    if (!icon.src.endsWith(".png") || targets.has(icon.src.replace(/^\//, ""))) continue;
    const [w, h] = icon.sizes.split("x").map(Number);
    add(icon.src, "icon", w, h);
  }
}
// 2. <link rel="icon"> / apple-touch-icon PNGs in index.html.
for (const m of html.matchAll(/<link\s+rel="(icon|apple-touch-icon)"[^>]*href="([^"]+\.png)"/g)) {
  const href = m[2];
  if (targets.has(href.replace(/^\//, ""))) continue;
  const size = href.includes("apple-touch-icon") ? 180 : /(\d+)/.exec(href)?.[1] ? Number(/(\d+)/.exec(href)[1]) : 16;
  add(href, "icon", size, size);
}
// Small favicon sizes some browsers request directly.
if (!targets.has("favicon-32.png")) add("/favicon-32.png", "icon", 32, 32);
// 3. iOS launch images — size from the file name (…-WxH.png).
for (const m of html.matchAll(/rel="apple-touch-startup-image"[^>]*href="([^"]+)"/g)) {
  const [, w, h] = /(\d+)x(\d+)\.png$/.exec(m[1]) ?? [];
  if (w) add(m[1], "splash", Number(w), Number(h));
}

for (const [out, { kind, w, h }] of targets) {
  const file = resolve(PUB, out);
  if (kind === "splash") {
    await (await splash(w, h, 0.04)).png({ compressionLevel: 9 }).toFile(file);
  } else if (kind === "icon" && w <= 32) {
    await sharp(await raster(smallTile(w), w, h)).png({ compressionLevel: 9 }).toFile(file);
  } else {
    await sharp(kind === "maskable" ? MASKABLE : MASTER, { density: 384 })
      .resize(w, h, { fit: "cover" })
      .png({ compressionLevel: 9 })
      .toFile(file);
  }
  console.log(`✓ ${out} (${w}×${h}, ${kind})`);
}

// 4. The iOS and Android projects. Each PNG is redrawn at the size it already
//    has. iOS refuses an icon with an alpha channel, so opaque images stay so.
const pngsUnder = (dir) =>
  readdirSync(resolve(ROOT, dir), { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(".png"))
    .map((f) => join(dir, f));
/** The app icon cut to a shape, for launchers older than adaptive icons. */
async function shaped(w, h, radius) {
  const inset = Math.round(w / 24);
  const d = w - inset * 2;
  const mask = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${d}" height="${d}"><rect width="${d}" height="${d}" rx="${d * radius}"/></svg>`);
  const cut = await sharp(MASTER, { density: 384 }).resize(d, d).composite([{ input: mask, blend: "dest-in" }]).png().toBuffer();
  return sharp({ create: { width: w, height: h, channels: 4, background: "#00000000" } }).composite([{ input: cut, left: inset, top: inset }]);
}
let native = 0;
for (const rel of [...pngsUnder("ios/App/App/Assets.xcassets"), ...pngsUnder("android/app/src/main/res")]) {
  const file = resolve(ROOT, rel);
  const { width: w, height: h } = await sharp(readFileSync(file)).metadata();
  const name = basename(rel);
  let img;
  if (name.startsWith("splash")) {
    img = (await splash(w, h, 0)).removeAlpha();
  } else if (name === "ic_launcher_foreground.png") {
    // Adaptive icon: 108dp canvas, of which launchers may show only the
    // central 66dp circle. The background color is values/ic_launcher_background.xml.
    const m = Math.round(w * 0.39);
    img = await centred({ w, h, background: "#00000000", svg: markSvg(LIMESTONE, LIT_ON_DARK), mw: m, mh: m });
  } else if (name === "ic_launcher_round.png") {
    img = await shaped(w, h, 0.5);
  } else if (name === "ic_launcher.png") {
    img = await shaped(w, h, 0.2);
  } else if (name.startsWith("AppIcon")) {
    img = sharp(MASTER, { density: 384 }).resize(w, h).removeAlpha();
  } else {
    throw new Error(`${rel}: no rule for this image. Add one so it cannot keep an old logo.`);
  }
  await img.png({ compressionLevel: 9 }).toFile(file);
  native += 1;
  console.log(`✓ ${rel} (${w}×${h})`);
}

// 5. The desktop shell. Its icons are rounded tiles; 128x128@2x is 256px.
//    .icns is a list of PNGs; .ico holds bitmaps up to 128px and a PNG at 256.
const desktop = async (px) => (await shaped(px, px, 0.2)).png({ compressionLevel: 9 }).toBuffer();
const TAURI = resolve(ROOT, "src-tauri/icons");
const u32be = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
for (const [name, px] of [["32x32.png", 32], ["128x128.png", 128], ["128x128@2x.png", 256]]) {
  writeFileSync(join(TAURI, name), await desktop(px));
}
const icnsParts = [];
for (const [type, px] of [["ic11", 32], ["ic12", 64], ["ic07", 128], ["ic13", 256], ["ic08", 256], ["ic14", 512], ["ic09", 512], ["ic10", 1024]]) {
  const png = await desktop(px);
  icnsParts.push(Buffer.from(type), u32be(png.length + 8), png);
}
const icnsBody = Buffer.concat(icnsParts);
writeFileSync(join(TAURI, "icon.icns"), Buffer.concat([Buffer.from("icns"), u32be(icnsBody.length + 8), icnsBody]));

/** One uncompressed icon layer: a header, bottom-up BGRA rows, an empty mask. */
async function icoBitmap(px) {
  const rgba = await sharp(await desktop(px)).ensureAlpha().raw().toBuffer();
  const head = Buffer.alloc(40);
  head.writeUInt32LE(40, 0);
  head.writeInt32LE(px, 4);
  head.writeInt32LE(px * 2, 8);
  head.writeUInt16LE(1, 12);
  head.writeUInt16LE(32, 14);
  const bgra = Buffer.alloc(px * px * 4);
  for (let y = 0; y < px; y++) {
    for (let x = 0; x < px; x++) {
      const from = ((px - 1 - y) * px + x) * 4;
      const to = (y * px + x) * 4;
      bgra[to] = rgba[from + 2];
      bgra[to + 1] = rgba[from + 1];
      bgra[to + 2] = rgba[from];
      bgra[to + 3] = rgba[from + 3];
    }
  }
  return Buffer.concat([head, bgra, Buffer.alloc(Math.ceil(px / 32) * 4 * px)]);
}
const icoSizes = [32, 16, 24, 48, 64, 256]; // 32 first: Tauri shows the first one in development
const icoLayers = [];
for (const px of icoSizes) icoLayers.push(px === 256 ? await desktop(px) : await icoBitmap(px));
const icoHead = Buffer.alloc(6 + 16 * icoSizes.length);
icoHead.writeUInt16LE(1, 2);
icoHead.writeUInt16LE(icoSizes.length, 4);
let icoAt = icoHead.length;
icoSizes.forEach((px, i) => {
  const at = 6 + 16 * i;
  icoHead[at] = icoHead[at + 1] = px % 256; // 0 means 256
  icoHead.writeUInt16LE(1, at + 4);
  icoHead.writeUInt16LE(32, at + 6);
  icoHead.writeUInt32LE(icoLayers[i].length, at + 8);
  icoHead.writeUInt32LE(icoAt, at + 12);
  icoAt += icoLayers[i].length;
});
writeFileSync(join(TAURI, "icon.ico"), Buffer.concat([icoHead, ...icoLayers]));
console.log("✓ src-tauri/icons (3 PNG, icon.icns, icon.ico)");

// 6. The link-preview card (og:image) and the logo mail clients can draw.
const limestoneLogo = LOGO.replaceAll(FOREST, LIMESTONE).replaceAll(LIT_ON_LIGHT, LIT_ON_DARK);
await (await centred({ w: 1200, h: 630, background: FOREST, svg: limestoneLogo, mw: 896, mh: 136 }))
  .removeAlpha()
  .png({ compressionLevel: 9 })
  .toFile(resolve(PUB, "images/brand-share.png"));
await sharp(await raster(LOGO, 896, 136))
  .extend({ top: 24, bottom: 24, left: 0, right: 24, background: "#FFFFFF" })
  .flatten({ background: "#FFFFFF" })
  .png({ compressionLevel: 9 })
  .toFile(resolve(PUB, "images/brand-logo-email.png"));
console.log(`${targets.size + native + 7} images written.`);
