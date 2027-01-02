/**
 * A stand-in database for the buyer-blast route: the reads that come before the
 * blast are handed out in order from `selects`; once the blast is saved, its own
 * rows are kept here, because the sender reads back who is still to be emailed
 * and works out the counts from them (2027-01-02).
 */
import { buyerBlastRecipients, buyerBlasts, buyerProfiles, outwardActions } from "@shared/schema";

type Row = Record<string, unknown>;

export function blastDb(S: { selects: unknown[][]; inserts?: number; blastSets?: Row[]; recipientSets?: Row[] }) {
  let blast: Row | null = null;
  let recipients: Row[] = [];
  /** Every value bound in a condition, to find the row an update names. */
  const bound = (node: unknown, out: unknown[] = [], seen = new Set<unknown>()): unknown[] => {
    if (!node || typeof node !== "object" || seen.has(node)) return out;
    seen.add(node);
    if (Array.isArray(node)) node.forEach((n) => bound(n, out, seen));
    else {
      if ("value" in node && "encoder" in node) out.push((node as Row).value);
      if ("queryChunks" in node) bound((node as Row).queryChunks, out, seen);
    }
    return out;
  };
  const read = (table: unknown, grouped: boolean): unknown[] => {
    if (!blast) return S.selects.shift() ?? [];
    if (table === buyerBlasts) return [blast];
    if (table === outwardActions) return [];
    if (table === buyerProfiles) return recipients.map((r) => ({ id: r.buyerProfileId }));
    if (table === buyerBlastRecipients && grouped) return [...new Set(recipients.map((r) => r.status))].map((status) => ({ status, n: recipients.filter((r) => r.status === status).length }));
    if (table === buyerBlastRecipients) return recipients.filter((r) => r.status === "queued").slice(0, 5);
    return S.selects.shift() ?? [];
  };
  const db = {
    execute: async () => undefined,
    select: () => {
      let table: unknown;
      let grouped = false;
      const c: Record<string, unknown> = {};
      for (const m of ["innerJoin", "leftJoin", "where", "orderBy", "limit"]) c[m] = () => c;
      c.from = (t: unknown) => ((table = t), c);
      c.groupBy = () => ((grouped = true), c);
      c.then = (ok: (v: unknown) => unknown, no: (e: unknown) => unknown) => Promise.resolve().then(() => read(table, grouped)).then(ok, no);
      return c;
    },
    insert: (t: unknown) => {
      if (S.inserts !== undefined) S.inserts += 1;
      return {
        values: (v: Row | Row[]) => {
          if (t === buyerBlasts) blast = { id: "blast-1", ...(v as Row) };
          if (t === buyerBlastRecipients) recipients = (v as Row[]).map((r, i) => ({ id: `recipient-${i + 1}`, ...r }));
          return Object.assign(Promise.resolve(undefined), { returning: async () => [blast] });
        },
      };
    },
    update: (t: unknown) => ({
      set: (patch: Row) => ({
        where: (cond: unknown) => {
          if (t === buyerBlasts) {
            S.blastSets?.push(patch);
            blast = { ...blast, ...patch };
          }
          if (t === buyerBlastRecipients) {
            S.recipientSets?.push(patch);
            const named = bound(cond);
            recipients = recipients.map((r) => (named.includes(r.id) ? { ...r, ...patch } : r));
          }
          return Object.assign(Promise.resolve(undefined), { returning: async () => [blast] });
        },
      }),
    }),
  };
  return { db, reset: () => { blast = null; recipients = []; } };
}
