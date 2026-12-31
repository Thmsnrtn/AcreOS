/**
 * useOfflineSync: what the offline banner knows.
 *
 * The saves kept on this device live in one place: the service worker's queue
 * (client/public/sw.js, store 'pending-requests'). Only the worker adds to it
 * and only the worker sends it. This hook counts it, asks the worker to send
 * it, and says so when a kept save was refused while the app was closed.
 *
 * Until 2026-12-31 it counted a second queue that nothing ever wrote to, so
 * the banner never mentioned a waiting save, and it downloaded 100 leads,
 * properties and deals every five minutes into a cache nothing ever read.
 */

import { useState, useEffect, useCallback, useRef } from 'react';
import { clientLogger } from "@/lib/clientLogger";
import { toast } from "@/hooks/use-toast";

const DB_NAME = 'acreos-offline';
// Shared with the service worker (client/public/sw.js): the same name, the same
// version, and both openers create ALL THREE stores with the same shapes
// (A11-01), so whichever runs first leaves a complete database. 'mutations'
// has no reader or writer; it stays because dropping it needs a new version.
const DB_VERSION = 3;
const RECHECK_MS = 5 * 60 * 1000;
/** The longest the "Sync now" button waits for the worker to answer. */
const SYNC_ANSWER_MS = 30_000;

/**
 * What the worker is asked by, in a message and as a BackgroundSync tag (A11-02).
 *
 * Renamed 2026-12-31 on purpose. On the first opening after an update the old
 * worker is still in charge until the new one has loaded, and it would send
 * what it kept, an old text included. It doesn't know this name, so it does
 * nothing; the page reloads when the new worker takes over, and asks again.
 */
export const SEND_KEPT_SAVES = 'SEND_KEPT_SAVES';

/**
 * True when a response is the service worker's offline-queue receipt
 * (HTTP 202 `{ offline: true, queued: true }`) rather than a real
 * server save. Callers must surface this as "queued", never as
 * "saved" — the queued body carries no server-assigned ids (A11-03).
 */
export function isOfflineQueuedResponse(
  status: number,
  body: unknown,
): boolean {
  if (status !== 202 || !body || typeof body !== 'object') return false;
  const b = body as { offline?: unknown; queued?: unknown };
  return b.offline === true && b.queued === true;
}

/** What a screen says when a save was only kept. Never "saved", "logged" or "recorded". */
export const KEPT_NOT_RECORDED = {
  title: "Kept on this phone — not recorded yet",
  description: "Reopen RangeMeridian with signal to send it. If it's refused then, you'll be told.",
};

/**
 * Texts and changes an earlier version kept on this device (2026-12-31). They
 * are not sent: what a person typed days ago shouldn't go out by itself.
 */
export function toastNotSent({ texts, changes }: { texts: number; changes: number }): void {
  if (texts + changes === 0) return;
  const many = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  const what = [texts > 0 && many(texts, "text"), changes > 0 && many(changes, "change")].filter(Boolean).join(" and ");
  toast({
    title: `${what} made without signal ${texts + changes === 1 ? "was" : "were"} not sent`,
    description: `RangeMeridian no longer sends these by itself later.${texts > 0 ? " Send a text again if you still want it to go." : ""}${changes > 0 ? " Check your records and make a change again if it's missing." : ""}`,
    variant: "destructive",
    duration: 15000,
  });
}

/**
 * Ask the service worker to replay ITS queue (the 'pending-requests'
 * store drained by sw.js). Service workers receive no 'online' event,
 * so the window side has to trigger replay explicitly: a postMessage
 * (works everywhere) plus a BackgroundSync registration where the
 * browser supports it (fires even if this tab closes). Best-effort —
 * failures are swallowed because the next 'online'/mount retries.
 */
type RegistrationWithSync = ServiceWorkerRegistration & {
  sync?: { register: (tag: string) => Promise<void> };
};

export function requestServiceWorkerReplay(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  try {
    const sw = navigator.serviceWorker;
    sw.controller?.postMessage({ type: SEND_KEPT_SAVES });
    // BackgroundSync unsupported → this rejects / sync is undefined and
    // the postMessage above remains the trigger. Best effort throughout:
    // the next 'online'/mount retries.
    void sw.ready
      .then((registration) => (registration as RegistrationWithSync).sync?.register(SEND_KEPT_SAVES))
      .catch(() => undefined);
  } catch {
    /* best effort */
  }
}

async function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const db = (e.target as IDBOpenDBRequest).result;
      if (!db.objectStoreNames.contains('cache')) {
        db.createObjectStore('cache', { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains('mutations')) {
        const store = db.createObjectStore('mutations', { keyPath: 'id' });
        store.createIndex('timestamp', 'timestamp');
      }
      // A11-01: the service worker's queue store — created here too so
      // the shared DB is complete whichever opener creates it first.
      // Shape must stay identical to sw.js's upgrade path.
      if (!db.objectStoreNames.contains('pending-requests')) {
        db.createObjectStore('pending-requests', { autoIncrement: true });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function withDb<T>(run: (db: IDBDatabase) => Promise<T>): Promise<T> {
  const db = await openDB();
  try {
    return await run(db);
  } finally {
    db.close();
  }
}

/** How many saves the service worker is keeping on this device. */
export function countKeptSaves(): Promise<number> {
  return withDb((db) => new Promise((resolve, reject) => {
    const req = db.transaction('pending-requests', 'readonly').objectStore('pending-requests').count();
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
}

/**
 * Kept saves dropped while no window was open, as the worker counted them.
 * Reading empties the store, which also removes the copies of records that
 * older versions of this hook left there.
 */
function takeDroppedWhileClosed(): Promise<{ refused: number; texts: number; changes: number }> {
  return withDb((db) => new Promise((resolve, reject) => {
    const tx = db.transaction('cache', 'readwrite');
    const store = tx.objectStore('cache');
    const [refused, texts, changes] = ['refused', 'unsent-texts', 'unsent-changes'].map((key) => store.get(key));
    changes.onsuccess = () => store.clear();
    const count = (req: IDBRequest) => Number((req.result as { value?: number } | undefined)?.value) || 0;
    tx.oncomplete = () => resolve({ refused: count(refused), texts: count(texts), changes: count(changes) });
    tx.onerror = () => reject(tx.error);
  }));
}

export interface UseOfflineSyncResult {
  isOnline: boolean;
  /** True from "Sync now" until the worker has been through its queue. */
  isSyncing: boolean;
  syncNow: () => void;
  /** Saves kept on this device that have not reached the server. */
  queuedCount: number;
}

export function useOfflineSync(): UseOfflineSyncResult {
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  const [isSyncing, setIsSyncing] = useState(false);
  const [queuedCount, setQueuedCount] = useState(0);
  const answerTimer = useRef<number>();

  const recount = useCallback(async () => {
    if (typeof indexedDB === 'undefined') return;
    try {
      setQueuedCount(await countKeptSaves());
    } catch (err) {
      clientLogger.warn('[OfflineSync] Could not count kept saves:', err);
    }
  }, []);

  const syncDone = useCallback(() => {
    window.clearTimeout(answerTimer.current);
    setIsSyncing(false);
  }, []);

  useEffect(() => {
    const onOnline = () => {
      setIsOnline(true);
      // A11-02: the worker gets no 'online' event of its own.
      requestServiceWorkerReplay();
    };
    const onOffline = () => setIsOnline(false);
    const onWorkerMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'OFFLINE_QUEUE_CHANGED') return;
      syncDone();
      void recount();
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    navigator.serviceWorker?.addEventListener('message', onWorkerMessage);

    void recount();
    // Mounted online with saves still kept (the app was closed when the
    // connection returned): send them now, and look again now and then.
    if (navigator.onLine) requestServiceWorkerReplay();
    const recheck = window.setInterval(() => {
      if (navigator.onLine) requestServiceWorkerReplay();
    }, RECHECK_MS);

    if (typeof indexedDB !== 'undefined') {
      takeDroppedWhileClosed()
        .then(({ refused, texts, changes }) => {
          // One message shows at a time, and texts matter most. A refused save
          // beside them is a change that didn't go through either.
          if (texts + changes > 0) return toastNotSent({ texts, changes: changes + refused });
          if (refused === 0) return;
          toast({
            title: refused === 1 ? "A saved change wasn't accepted" : `${refused} saved changes weren't accepted`,
            description: refused === 1
              ? "You made it offline, and it was refused when it was sent. Check the record and enter it again."
              : "You made them offline, and they were refused when they were sent. Check the records and enter them again.",
            variant: "destructive",
            duration: 15000,
          });
        })
        .catch((err) => clientLogger.warn('[OfflineSync] Could not read refused saves:', err));
    }

    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
      navigator.serviceWorker?.removeEventListener('message', onWorkerMessage);
      window.clearInterval(recheck);
      window.clearTimeout(answerTimer.current);
    };
  }, [recount, syncDone]);

  const syncNow = useCallback(() => {
    setIsSyncing(true);
    window.clearTimeout(answerTimer.current);
    answerTimer.current = window.setTimeout(syncDone, SYNC_ANSWER_MS);
    requestServiceWorkerReplay();
  }, [syncDone]);

  return { isOnline, isSyncing, syncNow, queuedCount };
}
