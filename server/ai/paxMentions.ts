/**
 * Records a customer @-mentions in a Pax message.
 *
 * The picker sends a type, an id and the label it showed. The id is what lets
 * Pax open the right record, so it goes to the model, but only once this
 * organization is shown to hold that record: the request body can name any
 * number. A mention that resolves to nothing here is dropped.
 */
import { storage } from "../storage";

const MAX_MENTIONS = 20;

const FIND: Record<string, (orgId: number, id: number) => Promise<{ id: number } | undefined>> = {
  lead: (orgId, id) => storage.getLead(orgId, id),
  property: (orgId, id) => storage.getProperty(orgId, id),
  deal: (orgId, id) => storage.getDeal(orgId, id),
};

export async function resolvePaxMentions(
  orgId: number,
  mentions: Array<{ type: string; id: number | string; name?: string }> | undefined,
): Promise<Array<{ type: string; id: number; name: string; preview: string }>> {
  const found = await Promise.all(
    (mentions ?? []).slice(0, MAX_MENTIONS).map(async ({ type, id, name }) => {
      const recordId = Number(id);
      const find = Object.hasOwn(FIND, type) ? FIND[type] : undefined;
      // int4 ids: a larger number is a database error, not a missing record.
      if (!find || !Number.isInteger(recordId) || recordId < 1 || recordId > 2_147_483_647) return null;
      const record = await find(orgId, recordId);
      return record ? { type, id: record.id, name: (name ?? "").slice(0, 200), preview: "" } : null;
    }),
  );
  return found.filter((m) => m !== null);
}
