/**
 * A file for a ZIP, compressed as it is written, so a file far larger than this
 * machine's memory can go into an archive a page at a time.
 */
import { once } from "node:events";
import { createDeflateRaw } from "node:zlib";

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c >>> 0;
  }
  return t;
})();

/** CRC-32 of `buf`; pass the last answer as `before` to carry on through a file read in parts. */
export function crc32(buf: Buffer, before = 0): number {
  let c = (before ^ 0xffffffff) >>> 0;
  for (let i = 0; i < buf.length; i++) {
    c = (CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface PackedFile {
  deflated: Buffer;
  /** Of the file as it will be read, before compression. */
  size: number;
  crc: number;
}

export class FilePacker {
  private readonly stream = createDeflateRaw();
  private readonly chunks: Buffer[] = [];
  private readonly failed: Promise<never>;
  private size = 0;
  private crc = 0;
  /** Compressed bytes held so far. The compressor keeps the newest part back, so this runs a little behind. */
  packedBytes = 0;

  constructor() {
    this.stream.on("data", (chunk: Buffer) => {
      this.chunks.push(chunk);
      this.packedBytes += chunk.length;
    });
    this.failed = once(this.stream, "error").then(([err]) => { throw err; });
    this.failed.catch(() => undefined); // read by add() and finish()
  }

  async add(text: string): Promise<void> {
    const data = Buffer.from(text, "utf8");
    this.size += data.length;
    this.crc = crc32(data, this.crc);
    await Promise.race([new Promise<void>((done) => this.stream.write(data, () => done())), this.failed]);
  }

  async finish(): Promise<PackedFile> {
    const ended = once(this.stream, "end");
    this.stream.end();
    await Promise.race([ended, this.failed]);
    return { deflated: Buffer.concat(this.chunks), size: this.size, crc: this.crc };
  }

  /** Let go of what was packed so far. */
  drop(): void {
    this.stream.destroy();
    this.chunks.length = 0;
  }
}
