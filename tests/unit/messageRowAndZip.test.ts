/** What an uploaded message row and an uploaded ZIP are read as (2026-12-31). */
import { describe, expect, it, vi } from "vitest";
import JSZip from "jszip";

vi.mock("../../server/db", () => ({ db: {}, pool: {} }));
vi.mock("../../server/storage", () => ({ storage: {} }));
import { MessageRowError, readMessageRow } from "../../server/services/imports/messageRow";
import { buildZipArchive, readZipArchive } from "../../server/services/migrationJobs";

const now = new Date("2026-12-31T12:00:00Z");
const read = (over: Record<string, string>, timeZone = "America/New_York") =>
  readMessageRow({ leadEmail: "A@B.test", channel: "sms", body: "hi", sentAt: "2025-03-14", direction: "sent", ...over }, { timeZone, now });

describe("a message row", () => {
  it.each([["Sent", "outbound"], ["OUTGOING", "outbound"], ["outbound", "outbound"], ["Received", "inbound"], ["incoming", "inbound"], ["In", "inbound"]])("%s is %s", (word, way) => {
    expect(read({ direction: word }).direction).toBe(way);
  });

  it.each([
    ["2025-03-14", "2025-03-14T04:00:00.000Z"],
    ["2025-03-14 16:05", "2025-03-14T20:05:00.000Z"],
    ["12/31/2025, 9:30 PM", "2026-01-01T02:30:00.000Z"],
    ["2025-03-14T16:05:00Z", "2025-03-14T16:05:00.000Z"],
    ["2025-03-14T16:05:00-06:00", "2025-03-14T22:05:00.000Z"],
    ["Fri, 14 Mar 2025 16:05:00 +0000", "2025-03-14T16:05:00.000Z"],
    ["03-14-2025", "2025-03-14T04:00:00.000Z"],
    // The days the clocks change.
    ["2025-03-09 15:00", "2025-03-09T19:00:00.000Z"],
    ["2025-03-09 23:30", "2025-03-10T03:30:00.000Z"],
    ["2025-11-02 23:30", "2025-11-03T04:30:00.000Z"],
    // A long date keeps the zone written in it. (The audit of 2026-12-31: it was read on the company's clock.)
    ["Fri Mar 14 2025 16:05:00 GMT-0400 (Eastern Daylight Time)", "2025-03-14T20:05:00.000Z"],
    ["Fri Mar 14 2025 16:05:00 GMT-0700 (Mountain Standard Time)", "2025-03-14T23:05:00.000Z"],
    // The zone only in brackets was dropped, and the time read on the company's clock.
    ["Fri Mar 14 2025 16:05:00 GMT+0200 (Eastern European Standard Time)", "2025-03-14T14:05:00.000Z"],
    ["2025-03-14 16:05 (UTC)", "2025-03-14T16:05:00.000Z"],
    ["2025-03-14 16:05 (Coordinated Universal Time)", "2025-03-14T16:05:00.000Z"],
    ["3/14/2025 4:05 PM (PDT)", "2025-03-14T23:05:00.000Z"],
    ["2025-03-14 16:05:00 (Mountain Standard Time)", "2025-03-14T23:05:00.000Z"],
    ["2025-03-14 16:05 (Fri)", "2025-03-14T20:05:00.000Z"],
    ["2025-03-14 16:05:00.123 UTC", "2025-03-14T16:05:00.123Z"],
    ["2025-03-14 4:05 PM PDT", "2025-03-14T23:05:00.000Z"],
    ["2025-03-14T16:05:00+0530", "2025-03-14T10:35:00.000Z"],
    ["Friday, March 14, 2025 at 4:05\u202fPM", "2025-03-14T20:05:00.000Z"],
    ["Sept. 3rd, 2025", "2025-09-03T04:00:00.000Z"],
    ["14 Mar 2025 12:05 a.m.", "2025-03-14T04:05:00.000Z"],
    ["3/14/25 4 PM", "2025-03-14T20:00:00.000Z"],
    ["2/29/2024", "2024-02-29T05:00:00.000Z"],
    ["1741968300000", "2025-03-14T16:05:00.000Z"],
    ["1741968300", "2025-03-14T16:05:00.000Z"],
  ])("%s is %s in New York", (raw, iso) => {
    expect(read({ sentAt: raw }).sentAt.toISOString()).toBe(iso);
  });

  it.each(["45000", "yesterday", "2027-06-01", "0001-01-01", "3",
    // The audit of 2026-12-31: dates like these were stored, as 2001 or as the next month.
    "Mar 14, 4:05 PM", "Mar 14", "3/14", "row 5", "2/30/2025", "2025-02-30", "2/29/2025", "14/03/2025", "14.03.2025", "Mar 2025", "2025", "March 14 25",
    "Marble 14, 2025", "2025-03-14 25:00", "2025-03-14 16:75", "3/14/2025 13:05 PM", "3/14/2025 16", "2025-03-14 or 2025-03-15", "sent 2025-03-14",
    "2025-03-14 16:05 (Pacific Time)", "2025-03-14 16:05 (IST)", "2025-03-14 16:05 (GMT-4)",
    "2025-03-14 16:05 IST", "2025-03-14 16:05 EST-0500", "2025-03-14T16:05:00+99:00"])("the date %s is refused, not guessed", (raw) => {
    expect(() => read({ sentAt: raw })).toThrow(MessageRowError);
  });

  it.each<Record<string, string>>([{ leadEmail: "" }, { body: " " }, { channel: "" }, { direction: "" }, { direction: "me" }, { sentAt: "" }])("%o is refused", (over) => {
    expect(() => read(over)).toThrow(MessageRowError);
  });

  it("reads the columns other tools write", () => {
    expect(readMessageRow({ "Contact Email": "x@y.test", Channel: "Text Message", "Message Body": "yo", "Date Sent": "2025-03-14", Direction: "received" }, { timeZone: "UTC", now }))
      .toMatchObject({ email: "x@y.test", channel: "sms", body: "yo", direction: "inbound" });
  });
});

describe("an uploaded ZIP", () => {
  const files = { "lead_a@b.test.pdf": "the deed ".repeat(50), "property_12-3.txt": "x" };
  const zipOf = (streamFiles: boolean) => {
    const zip = new JSZip();
    zip.folder("Docs");
    for (const [name, text] of Object.entries(files)) zip.file(`Docs/${name}`, text);
    zip.file("__MACOSX/Docs/._lead_a@b.test.pdf", "junk");
    zip.file("Docs/.DS_Store", "junk");
    return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", streamFiles });
  };

  it("written as it went, with no sizes in front of each file, holds its files and nothing a Mac added", async () => {
    const buf = await zipOf(true);
    expect(buf.readUInt32LE(18), "this ZIP really has no size up front").toBe(0);
    expect(readZipArchive(buf).map((e) => [e.name, e.data.toString()])).toEqual(Object.entries(files).map(([n, t]) => [`Docs/${n}`, t]));
    expect(readZipArchive(await zipOf(false))).toHaveLength(2);
  });

  it("with one damaged file still gives the others", async () => {
    const buf = await buildZipArchive([{ name: "lead_a.pdf", data: Buffer.from("one ".repeat(40)) }, { name: "lead_b.pdf", data: Buffer.from("two ".repeat(40)) }]);
    buf[30 + "lead_a.pdf".length + 3] ^= 0xff;
    const [a, b] = readZipArchive(buf);
    expect(a.problem).toMatch(/lead_a\.pdf is damaged/);
    expect(b).toMatchObject({ name: "lead_b.pdf", data: Buffer.from("two ".repeat(40)) });
  });

  it("cut short, or far too big once unpacked, is refused in words", async () => {
    const buf = await buildZipArchive([{ name: "a.txt", data: Buffer.alloc(200_000) }]);
    expect(() => readZipArchive(buf.subarray(0, buf.length - 30))).toThrow("incomplete or damaged");
    expect(() => readZipArchive(buf, 1000)).toThrow(/unpacks to more than we can take/);
  });
});
