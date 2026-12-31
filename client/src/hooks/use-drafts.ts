import { useCallback, useState } from "react";

/**
 * What has been typed but not sent, kept per conversation. Text written for one
 * person must never be on screen, or sent, under another: opening a second
 * conversation shows that conversation's own draft (or nothing), and going back
 * to the first finds its text again. In memory only: leaving the page drops it.
 *
 * A change names its conversation, so an answer that arrives late (a Pax draft,
 * a finished send) lands where it was asked for, whatever is open by then. Give
 * the pane a `key` for the same conversation, so its requests keep their own.
 *
 * `empty` is what an untouched conversation reads as: a constant.
 */
export function useDrafts<T>(empty: T) {
  const [drafts, setDrafts] = useState<Record<string, T>>({});
  const change = useCallback(
    (key: string | number, update: (draft: T) => T) =>
      setDrafts((all) => ({ ...all, [key]: update(all[key] ?? empty) })),
    [empty],
  );
  return { read: (key: string | number): T => drafts[key] ?? empty, change };
}
