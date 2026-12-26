/**
 * Where an opportunity Pax noticed can be opened.
 *
 * An observation may name one record, and that record is not always a lead:
 * portfolio health and the disposition optimizer name deals and properties.
 * Both suggestion feeds used to label every one "View Lead" and send the id to
 * the Leads list, which reads no such parameter.
 */
const RECORD_PAGES: Record<string, { label: string; path: string }> = {
  lead: { label: "Open lead", path: "/leads" },
  property: { label: "Open property", path: "/parcels" },
  deal: { label: "Open deal", path: "/deals" },
};

export function linkToObservedRecord(metadata: unknown): { actionLabel: string; actionUrl: string } {
  const m = metadata as { relatedEntityType?: unknown; relatedEntityId?: unknown } | null | undefined;
  const page = typeof m?.relatedEntityType === "string" ? RECORD_PAGES[m.relatedEntityType] : undefined;
  const id = Number(m?.relatedEntityId);
  if (page && Number.isSafeInteger(id) && id > 0) {
    return { actionLabel: page.label, actionUrl: `${page.path}/${id}` };
  }
  return { actionLabel: "Open leads", actionUrl: "/leads" };
}
