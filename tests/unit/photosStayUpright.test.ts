/**
 * A phone stores a portrait photo on its side with a note saying how to turn
 * it. The upload check took that note out with the location data, so every
 * portrait photo was stored, and shown, sideways. Read here through the real
 * upload check, and judged by the pixels a viewer would draw.
 */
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

  it("leaves other kinds of picture as they were", async () => {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: RED } }).png().toBuffer();
    expect(stripImageMetadata(png, "image/png")).toBe(png);
  });
});
