import { useEffect, useState } from "react";
import { PRODUCT_NAME } from "@shared/brand";

const BASE_TITLE = `${PRODUCT_NAME} — The Operating System for Land Investors`;

/**
 * Set document.title for the lifetime of a page component.
 * On unmount, restores the base title.
 *
 *   useDocumentTitle("Pricing");        // "Pricing · RangeMeridian"
 *   useDocumentTitle("Pricing", true);  // "Pricing" (bare — no base)
 */
export function useDocumentTitle(title: string | null | undefined, bare = false) {
  useEffect(() => {
    if (!title) return;
    // Some pages spell the product's name themselves; it is added once.
    const own = ` — ${PRODUCT_NAME}`;
    const next = bare ? title : `${title.endsWith(own) ? title.slice(0, -own.length) : title} · ${PRODUCT_NAME}`;
    const prev = document.title;
    document.title = next;
    return () => {
      // Only restore if nothing else claimed the title in between.
      if (document.title === next) {
        document.title = prev || BASE_TITLE;
      }
    };
  }, [title, bare]);
}

/** The page's own name out of document.title, or "" while no page has given one. */
function pageName(): string {
  if (typeof document === "undefined") return "";
  const title = document.title.trim();
  const suffix = ` · ${PRODUCT_NAME}`;
  if (title.endsWith(suffix)) return title.slice(0, -suffix.length).trim();
  return title === PRODUCT_NAME || title.startsWith(`${PRODUCT_NAME} — `) ? "" : title;
}

/**
 * The name of the page on screen, followed as it changes. A page sets its title
 * AFTER the shell around it has drawn, so reading document.title once gives the
 * page before, or the product's tagline on a fresh load.
 */
export function usePageName(): string {
  const [name, setName] = useState(pageName);
  useEffect(() => {
    const update = () => setName(pageName());
    update();
    const titleEl = document.querySelector("title");
    if (!titleEl) return;
    const obs = new MutationObserver(update);
    obs.observe(titleEl, { childList: true, characterData: true, subtree: true });
    return () => obs.disconnect();
  }, []);
  return name;
}

/**
 * Set the <meta name="description"> for the lifetime of a page component.
 * Link previews (Slack, iMessage, Twitter) and search snippets pull from
 * this tag — good per-page descriptions meaningfully lift CTR.
 * On unmount, restores the previous value so the base landing-page
 * description survives back-nav.
 */
export function usePageDescription(description: string | null | undefined) {
  useEffect(() => {
    if (!description) return;
    let tag = document.head.querySelector<HTMLMetaElement>('meta[name="description"]');
    if (!tag) {
      tag = document.createElement("meta");
      tag.setAttribute("name", "description");
      document.head.appendChild(tag);
    }
    const prev = tag.getAttribute("content") || "";
    tag.setAttribute("content", description);
    return () => {
      if (tag && tag.getAttribute("content") === description) {
        tag.setAttribute("content", prev);
      }
    };
  }, [description]);
}

/**
 * Combined helper — most pages want both at once.
 */
export function usePageMeta(title: string, description?: string) {
  useDocumentTitle(title);
  usePageDescription(description);
}
