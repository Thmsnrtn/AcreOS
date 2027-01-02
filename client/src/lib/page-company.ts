/**
 * The company this page was loaded for.
 *
 * The choice of company is one cookie shared by every tab, so switching in one
 * tab changes it under the others. Each page therefore keeps the company its
 * first answer came from and names it with every change it sends
 * (./csrf-fetch.ts); the server refuses a change made for another one.
 */
import { COMPANY_CHANGED, PAGE_COMPANY_HEADER } from "@shared/pageCompany";

let pageCompany: string | null = null;
let refused = false;
const watchers = new Set<() => void>();

function setRefused(next: boolean): void {
  refused = next;
  for (const watcher of watchers) watcher();
}

/** This tab moved to another company itself: it switched, or joined one. */
export function setPageCompany(companyId: number): void {
  pageCompany = String(companyId);
  setRefused(false);
}

export function namePageCompany(headers: Headers): void {
  if (pageCompany) headers.set(PAGE_COMPANY_HEADER, pageCompany);
}

/**
 * Learn the company from the page's first answer. Later answers never move it.
 * An answer the browser may keep and give again (`max-age`) is passed over: it
 * can be from before a switch, and would have every change refused.
 */
export function learnPageCompany(res: Response): void {
  if (res.headers?.get("cache-control")?.includes("max-age")) return;
  pageCompany ??= res.headers?.get(PAGE_COMPANY_HEADER) || null;
}

/** Notice a change the server refused because this page shows another company. */
export async function noticeRefusal(res: Response): Promise<void> {
  if (res.status !== 409) return;
  const body: { error?: string } | null = await res.clone().json().catch(() => null);
  if (body?.error === COMPANY_CHANGED) setRefused(true);
}

export const pageCompanyRefused = (): boolean => refused;
export const dismissPageCompanyRefusal = (): void => setRefused(false);
export function watchPageCompany(watcher: () => void): () => void {
  watchers.add(watcher);
  return () => watchers.delete(watcher);
}
