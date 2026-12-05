import type { ReactNode } from "react";

/**
 * The ONE place a customer door decides whether to show its explanatory
 * sentence. Founder ruling: intro blurbs are for new pages only — AUTOMATIC,
 * no dismiss button, no per-user setting, no local-storage flag. The sentence
 * is derived from the page's own data-loaded state:
 *
 *   loading → title only (never flash an intro that is about to collapse)
 *   error   → title only (a FAILED load is not an empty org)
 *   data    → title only (sample / demo rows count as data)
 *   empty   → title + ONE intro sentence
 *
 * A page renders at most one intro: this component is the only thing that
 * draws one, and it draws a single paragraph.
 */
export type DoorDataState = "loading" | "error" | "empty" | "data";

export interface DoorQueryFacts {
  /** The query has no result yet (first load). */
  isLoading?: boolean;
  /** The query failed. */
  isError?: boolean;
  /**
   * Rows the org has, or undefined when the query has not produced a result.
   * Pass the UNFILTERED total — a filter that matches nothing is not a new org.
   */
  count: number | undefined;
}

/** Fold a query's facts into one state. Unknown never reads as empty. */
export function doorDataState({ isLoading, isError, count }: DoorQueryFacts): DoorDataState {
  if (isError) return "error";
  if (isLoading || count === undefined) return "loading";
  return count > 0 ? "data" : "empty";
}

/** The whole rule, in one place. */
export function doorIntroVisible(state: DoorDataState): boolean {
  return state === "empty";
}

interface DoorHeadingProps {
  /** The page title. Always rendered. */
  title: ReactNode;
  /** The single explanatory sentence. Rendered only while the page is empty. */
  intro: ReactNode;
  state: DoorDataState;
  /** h1 on a page, h2 when the door is embedded inside another page. */
  as?: "h1" | "h2";
  titleTestId?: string;
  className?: string;
  /**
   * The host page already owns the title (a door embedded as a tab). Render
   * the intro alone so the page never shows its name twice.
   */
  omitTitle?: boolean;
}

export function DoorHeading({ title, intro, state, as: Tag = "h1", titleTestId, className, omitTitle }: DoorHeadingProps) {
  const showIntro = doorIntroVisible(state);
  return (
    <div className={className}>
      {!omitTitle && (
        <Tag className="acr-cc-greeting text-hero" data-testid={titleTestId}>
          {title}
        </Tag>
      )}
      {showIntro && (
        <p className="acr-cc-subline text-muted-foreground" data-testid="door-intro">
          {intro}
        </p>
      )}
    </div>
  );
}
