/**
 * Shown under the Create Note property picker when the chosen property already
 * has a note. It warns and doesn't stop the save: a second loan on one property
 * is allowed.
 */
import { NOTE_STATUSES_TAKING_PAYMENT } from "@shared/forms/entity-forms";
import { useNotes } from "@/hooks/use-notes";

/** A loan that has ended is no reason to stop: a new note on the property is expected. */
const stillRuns = (status: string) => status === "pending" || NOTE_STATUSES_TAKING_PAYMENT.has(status);

export function PropertyHasNoteWarning({ propertyId }: { propertyId: number | null | undefined }) {
  const { data: notes, isError } = useNotes();
  if (!propertyId) return null;
  const numbers = (notes ?? []).filter((n) => n.propertyId === propertyId && stillRuns(n.status)).map((n) => `#${n.id}`);
  let text: string | null = null;
  if (numbers.length > 0) {
    text = `This property already has ${numbers.length === 1 ? "a note" : "notes"}: ${numbers.join(", ")}. Create another only if this is a separate loan.`;
  } else if (isError && !notes) {
    text = "We couldn't check whether this property already has a note.";
  }
  return (
    <p role="status" className="text-sm text-acr-warn empty:hidden" data-testid="property-has-note">
      {text}
    </p>
  );
}
