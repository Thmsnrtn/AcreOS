/**
 * The text of a CSV, whatever encoding the spreadsheet saved it in.
 *
 * Excel on Windows saves "CSV (Comma delimited)" in windows-1252, not UTF-8, so
 * reading every file as UTF-8 stored "Peña" as "Pe?a". A file that is UTF-8
 * is read as UTF-8. One damaged byte in a UTF-8 file costs that character, not
 * every other accent in it.
 */
export function decodeCsvText(bytes: Uint8Array): string {
  // Excel's "Unicode Text".
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  const utf8 = new TextDecoder("utf-8").decode(bytes);
  const damaged = utf8.split("\uFFFD").length - 1;
  if (damaged === 0) return utf8;
  const accents = (utf8.match(/[^\u0000-\u007f\uFFFD]/g) ?? []).length;
  return accents > damaged ? utf8 : new TextDecoder("windows-1252").decode(bytes);
}

/** The same, for a file somebody picked in the browser. */
export async function readCsvFile(file: Blob): Promise<string> {
  return decodeCsvText(new Uint8Array(await file.arrayBuffer()));
}
