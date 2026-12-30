/**
 * A note id from a URL, for routes on loans the lender wrote themselves.
 *
 * Those ids are whole numbers; a bought note's id is a UUID, and both live
 * under /api/notes/. `parseInt("5af34fd6-…")` is 5, so reading a bought note's
 * id that way answers with loan 5: someone else's borrower. Anything that is
 * not entirely a whole number is null here, and the route answers "not found".
 */
export function originatedNoteId(raw: unknown): number | null {
  const s = String(raw ?? "");
  if (!/^[1-9][0-9]{0,9}$/.test(s)) return null;
  const n = Number(s);
  return Number.isSafeInteger(n) && n <= 2_147_483_647 ? n : null;
}
