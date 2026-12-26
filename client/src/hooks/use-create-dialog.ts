import { useCallback, useEffect, useState } from "react";
import { useSearch } from "wouter";

/**
 * Open state for a page's "create" dialog, opened by a link carrying
 * `?action=new` (the ⌘K verbs), also when that page is already on screen.
 *
 * The param is dropped when the dialog CLOSES, never when it opens: during a
 * route change on a phone the page renders once in the outgoing layer and is
 * then mounted again, and the second mount must still find it (measured
 * 2026-11-03, see handleImportOpenChange in pages/notes.tsx).
 */
export function useCreateDialog(openOnArrival = false): [boolean, (open: boolean) => void] {
  const asked = new URLSearchParams(useSearch()).get("action") === "new";
  const [isOpen, setIsOpen] = useState(asked || openOnArrival);

  useEffect(() => {
    if (asked) setIsOpen(true);
  }, [asked]);

  const setOpen = useCallback((open: boolean) => {
    setIsOpen(open);
    if (open) return;
    const params = new URLSearchParams(window.location.search);
    if (params.get("action") !== "new") return;
    params.delete("action");
    const rest = params.toString();
    window.history.replaceState(window.history.state, "", window.location.pathname + (rest ? `?${rest}` : "") + window.location.hash);
  }, []);

  return [isOpen, setOpen];
}
