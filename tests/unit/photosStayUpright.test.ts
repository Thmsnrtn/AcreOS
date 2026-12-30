/**
 * A phone stores a portrait photo on its side with a note saying how to turn
 * it. The upload check took that note out with the location data, so every
 * portrait photo was stored, and shown, sideways. Read here through the real
 * upload check, and judged by the pixels a viewer would draw. The second half
 * covers details hidden anywhere else in the file, and in PNG and WebP.
 */
import { crc32 } from "node:zlib";

import { describe, expect, it, vi } from "vitest";
import sharp from "sharp";

import { stripImageMetadata, validateFileMiddleware } from "../../server/middleware/fileUploadSecurity";
import { stripAndHash } from "../../server/services/imagePipeline";

const RED = { r: 230, g: 20, b: 20 };
const BLUE = { r: 20, g: 20, b: 230 };

/** 40x20 as stored: red on the left, blue on the right, with a camera, a place and a turn. */
async function phonePhoto(orientation?: number): Promise<Buffer> {
  const half = (background: object) => ({ create: { width: 20, height: 20, channels: 3 as const, background } });
  const img = sharp({ create: { width: 40, height: 20, channels: 3, background: RED } })
    .composite([{ input: half(BLUE), left: 20, top: 0 }])
    .withExif({ IFD0: { Make: "SecretCam", Copyright: "Pat Sample" }, IFD3: { GPSLatitudeRef: "N", GPSLatitude: "30/1 15/1 0/1" } })
    .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><SecretXmp/></x:xmpmeta>');
  return (orientation ? img.withMetadata({ orientation }) : img).withIccProfile("p3").jpeg({ quality: 95 }).toBuffer();
}
/** The upload check, as a route mounts it. */
function uploaded(buffer: Buffer): Buffer {
  const file = { buffer, originalname: "image.jpg" } as Express.Multer.File;
  const next = vi.fn();
  validateFileMiddleware(["image"])({ files: [file] } as never, {} as never, next);
  expect(next).toHaveBeenCalledTimes(1);
  return file.buffer;
}
/** What a viewer draws: the size, and whether the first corner is the red one. */
async function drawn(buffer: Buffer) {
  const { data, info } = await sharp(buffer).rotate().toColourspace("srgb").raw().toBuffer({ resolveWithObject: true });
  const at = (x: number, y: number) => (data[(y * info.width + x) * info.channels] > 128 ? "red" : "blue");
  return { width: info.width, height: info.height, corners: [at(3, 3), at(info.width - 4, 3), at(3, info.height - 4)] };
}

/** An EXIF segment written by hand, in either byte order. */
function exifSegment(little: boolean, orientation: number, over: { ifd?: number; entries?: number; tag?: number } = {}): Buffer {
  const t = Buffer.alloc(38);
  const u16 = (v: number, at: number) => (little ? t.writeUInt16LE(v, at) : t.writeUInt16BE(v, at));
  const u32 = (v: number, at: number) => (little ? t.writeUInt32LE(v, at) : t.writeUInt32BE(v, at));
  t.write(little ? "II" : "MM", 0, "latin1");
  u16(42, 2); u32(over.ifd ?? 8, 4); u16(over.entries ?? 2, 8);
  u16(0x010f, 10); u16(2, 12); u32(4, 14); t.write("Cam", 18, "latin1");
  u16(over.tag ?? 0x0112, 22); u16(3, 24); u32(1, 26); u16(orientation, 30);
  const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), t]);
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0xffe1, 0); head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
}
const withSegments = (jpeg: Buffer, ...segments: Buffer[]) => Buffer.concat([jpeg.subarray(0, 2), ...segments, jpeg.subarray(2)]);
const plain = () => sharp({ create: { width: 40, height: 20, channels: 3, background: RED } }).jpeg().toBuffer();
const turn = async (b: Buffer) => (await sharp(b).metadata()).orientation;

describe("an uploaded photo", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("is drawn the same way up after the check as before it (turn %i)", async (orientation) => {
    const before = await phonePhoto(orientation);
    const after = uploaded(before);
    expect(await drawn(after)).toEqual(await drawn(before));
  });

  it("a portrait phone photo really is portrait", async () => {
    expect(await drawn(uploaded(await phonePhoto(6)))).toMatchObject({ width: 20, height: 40 });
  });

  it("loses the camera, the place, the owner and the edit history", async () => {
    const before = await phonePhoto(6);
    for (const secret of ["SecretCam", "Pat Sample", "SecretXmp"]) {
      expect(before.includes(secret), `the sample carries ${secret}`).toBe(true);
      expect(uploaded(before).includes(secret), secret).toBe(false);
    }
    const exif = (await sharp(uploaded(before)).metadata()).exif!;
    expect(exif.length, "the turn and nothing else").toBeLessThanOrEqual(36);
  });

  it("carries no EXIF at all when there is nothing to turn", async () => {
    for (const o of [undefined, 1]) expect((await sharp(uploaded(await phonePhoto(o))).metadata()).exif, String(o)).toBeUndefined();
  });

  it("keeps its color profile, and Adobe's color marker", async () => {
    const before = await phonePhoto();
    expect((await sharp(before).metadata()).icc).toBeDefined();
    expect((await sharp(uploaded(before)).metadata()).icc).toEqual((await sharp(before).metadata()).icc);
    const adobe = Buffer.concat([Buffer.from([0xff, 0xee, 0, 14]), Buffer.from("Adobe\0d\0\0\0\0\x01", "latin1")]);
    const other = Buffer.concat([Buffer.from([0xff, 0xed, 0, 14]), Buffer.from("PhotoshopXYZ", "latin1")]);
    const out = uploaded(withSegments(await plain(), adobe, other));
    expect([out.includes("Adobe"), out.includes("Photoshop")]).toEqual([true, false]);
  });

  it("reads the turn in either byte order, once, and ignores a damaged note", async () => {
    const jpeg = await plain();
    for (const little of [true, false]) {
      expect(await turn(uploaded(withSegments(jpeg, exifSegment(little, 8)))), String(little)).toBe(8);
    }
    const twice = uploaded(withSegments(jpeg, exifSegment(true, 6), exifSegment(true, 3)));
    expect(twice.toString("latin1").split("Exif").length - 1).toBe(1);
    expect(await turn(twice)).toBe(6);
    for (const bad of [exifSegment(true, 9), exifSegment(true, 0), exifSegment(true, 6, { ifd: 0xfffffff0 }), exifSegment(true, 6, { entries: 65_535, tag: 0x0113 }), Buffer.from([0xff, 0xe1, 0, 10, 69, 120, 105, 102, 0, 0, 73, 73])]) {
      const out = uploaded(withSegments(jpeg, bad));
      expect(out.includes("Exif")).toBe(false);
      expect((await sharp(out).metadata()).width).toBe(40);
    }
  });

  it("the field-visit path turns the pixels, which only works if the turn survives the check", async () => {
    const { stripped } = await stripAndHash(uploaded(await phonePhoto(6)), "image/jpeg");
    const meta = await sharp(stripped).metadata();
    expect([meta.width, meta.height, meta.exif]).toEqual([20, 40, undefined]);
  });

  // 2026-12-29: this used to say a PNG comes back untouched, details and all.
  it("leaves alone what is not a photo", async () => {
    const gif = await sharp({ create: { width: 4, height: 4, channels: 3, background: RED } }).gif().toBuffer();
    expect(stripImageMetadata(gif, "image/gif")).toBe(gif);
    const sound = Buffer.from("RIFF\x08\0\0\0WAVEfmt ", "latin1");
    expect(stripImageMetadata(sound, "image/webp")).toBe(sound);
    for (const mime of ["image/jpeg", "image/png", "image/webp"]) expect(stripImageMetadata(Buffer.from("no"), mime).toString()).toBe("no");
  });
});

/** A JPEG segment: a marker, its length, its body. */
const segment = (marker: number, body: string) => {
  const b = Buffer.from(body, "latin1");
  return Buffer.concat([Buffer.from([0xff, marker, (b.length + 2) >> 8, (b.length + 2) & 0xff]), b]);
};
/** A PNG chunk, checksum and all. */
const chunk = (name: string, body: string | Buffer) => {
  const b = Buffer.from(body as string, "latin1");
  const named = Buffer.concat([Buffer.from(name, "latin1"), b]);
  const [length, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
  length.writeUInt32BE(b.length);
  sum.writeUInt32BE(crc32(named));
  return Buffer.concat([length, named, sum]);
};
const pixels = (b: Buffer) => sharp(b, { failOn: "warning" }).raw().toBuffer();
const SECRET = "SecretPlace";

describe("a detail hidden elsewhere in the file", () => {
  it.each<[string, (jpeg: Buffer) => Buffer]>([
    ["a comment", (j) => withSegments(j, segment(0xfe, SECRET))],
    ["the first segment, when it is not the standard header", (j) => withSegments(j, segment(0xe0, `JFXX\0${SECRET}`))],
    ["a small copy of the picture in the standard header", (j) => Buffer.concat([j.subarray(0, 2), segment(0xe0, `JFIF\0\x01\x01\0\0\x01\0\x01\x01\x02${SECRET}`), j.subarray(20)])],
    ["a second photo or a video after the end", (j) => Buffer.concat([j, Buffer.from(SECRET), j])],
    ["loose bytes between segments", (j) => Buffer.concat([j.subarray(0, 20), Buffer.from(SECRET), segment(0xe1, SECRET), j.subarray(20)])],
    ["a note after the picture data", (j) => Buffer.concat([j.subarray(0, -2), segment(0xe1, `Exif\0\0${SECRET}`), j.subarray(-2)])],
  ])("is taken out of a JPEG: %s", async (_where, hide) => {
    const jpeg = withSegments(await plain(), segment(0xe0, "JFIF\0\x01\x01\0\0\x01\0\x01\0\0"));
    const before = hide(jpeg);
    expect(before.includes(SECRET)).toBe(true);
    const after = uploaded(before);
    expect(after.includes(SECRET)).toBe(false);
    expect(after, "the standard header and the picture").toEqual(jpeg);
  });

  it("is taken out between the scans of a progressive JPEG, and no scan is lost", async () => {
    const noise = Buffer.from(Array.from({ length: 64 * 64 * 3 }, (_, i) => (i * 7919) % 251));
    const jpeg = await sharp(noise, { raw: { width: 64, height: 64, channels: 3 } }).jpeg({ progressive: true }).toBuffer();
    const second = jpeg.indexOf(Buffer.from([0xff, 0xc4]), jpeg.indexOf(Buffer.from([0xff, 0xda])));
    expect(second).toBeGreaterThan(0);
    const after = uploaded(Buffer.concat([jpeg.subarray(0, second), segment(0xe1, SECRET), jpeg.subarray(second)]));
    expect(after.includes(SECRET)).toBe(false);
    expect(await pixels(after)).toEqual(await pixels(jpeg));
  });

  it("a JPEG with restart points in its picture data keeps all of it", async () => {
    const jpeg = await plain();
    const start = jpeg.indexOf(Buffer.from([0xff, 0xda]));
    const data = Buffer.concat([jpeg.subarray(0, start + 14), Buffer.from([1, 0xff, 0, 2, 0xff, 0xd0, 3, 0xff, 0xff, 0xd7, 4, 0xff, 0xd9])]);
    expect(uploaded(data)).toEqual(data);
  });

  it.each(["png", "webp"] as const)("is taken out of a %s, which stays the right way up and keeps its colors", async (kind) => {
    const image = sharp(await phonePhoto(6)).keepMetadata();
    const before = await (kind === "png" ? image.png() : image.webp({ lossless: true })).toBuffer();
    expect((await sharp(before).metadata()).orientation, "the sample is turned").toBe(6);
    expect((await sharp(before).metadata()).xmp, "the sample has an edit history").toBeDefined();
    const after = uploaded(before);
    for (const secret of ["SecretCam", "Pat Sample"]) {
      expect(before.includes(secret), `the sample carries ${secret}`).toBe(true);
      expect(after.includes(secret), secret).toBe(false);
    }
    const meta = await sharp(after).metadata();
    expect([meta.orientation, meta.xmp]).toEqual([6, undefined]);
    expect(meta.icc).toEqual((await sharp(before).metadata()).icc);
    expect(await pixels(after)).toEqual(await pixels(before));
    expect(await drawn(after)).toEqual(await drawn(before));
    if (kind === "png") {
      const at = after.indexOf("eXIf");
      expect(after.readUInt32BE(at + 30), "a viewer checks the sum").toBe(crc32(after.subarray(at, at + 30)));
    } else {
      expect(after[20] & 0b1100, "says it has a turn, and no edit history").toBe(0b1000);
    }
    expect(uploaded(after), "checking it again changes nothing").toEqual(after);
  });

  it("is taken out of a PNG's text, private data and tail; see-through parts stay", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 4, background: { ...RED, alpha: 0.5 } } }).png().toBuffer();
    const notes = [chunk("tEXt", `Author\0${SECRET}`), chunk("iTXt", SECRET), chunk("tIME", SECRET), chunk("prVt", SECRET)];
    const before = Buffer.concat([png.subarray(0, 33), ...notes, png.subarray(33), Buffer.from(SECRET)]);
    expect(uploaded(before)).toEqual(png);
    expect(uploaded(Buffer.concat([png, chunk("IDAT", SECRET)])), "a piece after the end, under a name that draws").toEqual(png);
    // With a color table, see-through parts are a chunk of their own.
    const table = await sharp(png).png({ palette: true }).toBuffer();
    expect(table.includes("tRNS")).toBe(true);
    expect(uploaded(table)).toEqual(table);
  });

  it("is taken out of a WebP's private data and tail; a picture with none is byte for byte the same", async () => {
    const webp = await sharp({ create: { width: 4, height: 4, channels: 4, background: { ...RED, alpha: 0.5 } } }).webp().toBuffer();
    expect(uploaded(webp)).toEqual(webp);
    const odd = Buffer.concat([Buffer.from("PRVT", "latin1"), Buffer.from([11, 0, 0, 0]), Buffer.from(SECRET), Buffer.from([0])]);
    for (const longer of [Buffer.concat([webp, odd]), Buffer.concat([webp.subarray(0, 12), odd, webp.subarray(12)])]) {
      longer.writeUInt32LE(longer.length - 8, 4);
      const tail = Buffer.concat([Buffer.from("ICCP", "latin1"), Buffer.from([11, 0, 0, 0]), Buffer.from(SECRET)]);
      expect(uploaded(Buffer.concat([longer, tail]))).toEqual(webp);
    }
  });

  it("a moving picture keeps every frame", async () => {
    const frames = Buffer.concat([RED, BLUE, RED].map((c) => Buffer.alloc(8 * 8 * 3, Buffer.from([c.r, c.g, c.b]))));
    const before = await sharp(frames, { raw: { width: 8, height: 24, channels: 3, pageHeight: 8 } }).webp({ lossless: true, delay: [100, 200, 300] }).toBuffer();
    expect((await sharp(before, { animated: true }).metadata()).pages).toBe(3);
    expect(uploaded(before)).toEqual(before);
  });

  it("a file cut short or damaged never breaks the upload", async () => {
    const image = sharp(await phonePhoto(6)).keepMetadata();
    const all: [string, Buffer][] = [["image/jpeg", await phonePhoto(6)], ["image/png", await image.clone().png().toBuffer()], ["image/webp", await image.clone().webp().toBuffer()]];
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (const [mime, whole] of all) {
      for (let i = 0; i < 600; i++) {
        const b = Buffer.from(whole.subarray(0, i % 2 ? whole.length : next(whole.length)));
        for (let k = 0; k < i % 5 && b.length; k++) b[next(b.length)] = next(256);
        expect(stripImageMetadata(b, mime).length, `${mime} ${i}`).toBeLessThanOrEqual(b.length + 64);
      }
    }
  });
});
