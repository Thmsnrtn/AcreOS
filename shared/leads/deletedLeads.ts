/** Where deleted leads are brought back. Every message about deleting a lead says it this way. */
export const WHERE_DELETED_LEADS_ARE = "To bring deleted leads back, choose Deleted in the filter on the Leads page.";

/** A deleted lead as that list shows it. */
export interface DeletedLead {
  id: number;
  firstName: string | null;
  lastName: string | null;
  email: string | null;
  phone: string | null;
  city: string | null;
  state: string | null;
  deletedAt: string | Date | null;
}
